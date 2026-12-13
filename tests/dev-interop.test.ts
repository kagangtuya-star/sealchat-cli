import test from 'node:test'
import assert from 'node:assert/strict'
import { createDevServer } from '../packages/dev-runtime/src/server'
import type { ChannelEmbedClient } from '../packages/sdk/src/frontend'

function changed(client: ChannelEmbedClient) {
  return new Promise<void>(resolve => {
    const off = client.on('capabilities.changed', () => { off(); resolve() })
  })
}

function fixture(t: test.TestContext) {
  const server = createDevServer({ clock: 'real' })
  t.after(() => server.close())
  const world = server.createWorld({ id: 'W' })
  const a = world.createChannel({ id: 'a' })
  const b = world.createChannel({ id: 'b' })
  const common = { schemaVersion: 1, kind: 'sealchat-channel-app', name: 'Test',
    frontend: { entry: 'frontend/index.html', capabilities: ['backend.call'] },
    backend: { entry: 'backend/worker.js', capabilities: ['storage.write', 'permissions.read'] } }
  const storage = [{ prefix: 'shared/', access: 'readwrite' }]
  const events = ['changed']
  const target = world.installApp({ manifest: { ...common, id: 'target', interop: { apiVersion: '1.0.0', exports: {
    rpc: { who: { access: 'read' }, mutate: { access: 'write', inputSchema: { type: 'integer', minimum: 1 }, outputSchema: { type: 'integer' } },
      denied: { access: 'read' }, nested: { access: 'read' } }, storage, events,
  } } } }, { approve: 'all', backend: `
    let n = 0
    sealchat.rpc.handle('who', ctx => [ctx.executionUser.id, ctx.caller.appId, ctx.channelId, ctx.executionUser.canManageChannel])
    sealchat.rpc.handle('mutate', async () => { await sealchat.interop.publish('changed', ++n); return n })
    sealchat.rpc.handle('denied', () => sealchat.storage.set('private', 1))
    sealchat.rpc.handle('nested', () => sealchat.apps.list())
  ` })
  const source = world.installApp({ manifest: { ...common, id: 'source', interop: {
    imports: { target: { rpc: ['who', 'mutate', 'denied', 'nested'], storage, events } },
  } } }, { approve: 'all', backend: `
    sealchat.rpc.handle('proxy', async (ctx, id) => (await sealchat.apps.resolve({appId:'target', instanceId:id})).call('who'))
    sealchat.rpc.handle('world', async () => (await sealchat.apps.resolve({appId:'target', scope:'world', channelId:'b'})).call('who'))
    sealchat.interop.on('target','changed', (ctx, event) => sealchat.storage.set('noticed', [ctx.executionUser, event.payload]))
  ` })
  const local = a.installInstance(source)
  const remote = b.installInstance(target, { id: 'remote' })
  const open = (userId: string) => a.connect({ userId, role: 'member' }).openApp(local).client
  const user = open('alice')
  return { server, world, a, b, target, source, local, remote, user, open }
}

test('SDK and worker use real target permissions and independent runtimes', async t => {
  const { world, open, user, source } = fixture(t)
  const bob = open('bob')
  const ready = Promise.all([changed(user), changed(bob)])
  world.setChannelManager('alice', 'a', true)
  world.setRole('bob', 'member')
  world.setChannelManager('bob', 'b', true)
  await ready
  const app = await user.apps.resolve('target')
  assert.deepEqual(await Promise.all([app.call('who'), bob.backend.call('proxy', 'remote')]),
    [['alice', 'source', 'b', false], ['bob', 'source', 'b', true]])
  await assert.rejects(app.call('denied'), { code: 'READ_ONLY' })
  await assert.rejects(app.call('nested'), { code: 'CALL_DEPTH_EXCEEDED' })
  const revoked = changed(user)
  source.approve(source.approved.filter(c => !c.endsWith('/who')))
  await revoked
  await assert.rejects(app.call('who'), { code: 'CAPABILITY_DENIED' })
})

test('world handles retain the chosen execution channel in both realms', async t => {
  const { a, user, target } = fixture(t)
  a.installInstance(target, { id: 'global', scope: 'world' })
  const handle = await user.apps.resolve({ appId: 'target', scope: 'world', channelId: 'b' })
  assert.equal(handle.instanceId, 'global')
  assert.deepEqual(await handle.call('who'), ['alice', 'source', 'b', false])
  assert.deepEqual(await user.backend.call('world'), ['alice', 'source', 'b', false])
})

test('ambiguity, private channels and stale bindings never silently retarget', async t => {
  const { world, user, a, target } = fixture(t)
  a.installInstance(target, { id: 'other' })
  await assert.rejects(user.apps.resolve('target'), (error: any) => {
    assert.equal(error.code, 'APP_AMBIGUOUS')
    assert.equal(error.details.total, 2)
    assert.deepEqual(error.details.candidates.map((item: { instanceId: string }) => item.instanceId), ['other', 'remote'])
    return true
  })
  await user.apps.bind('pick', { appId: 'target', instanceId: 'remote' })
  assert.equal((await user.apps.bound('pick')).instanceId, 'remote')
  await assert.rejects(user.apps.bind('pick', { instanceId: 'remote' }, { level: 'instance' }), { code: 'PERMISSION_DENIED' })
  world.readers.set('b', new Set())
  assert.equal((await user.apps.resolve('target')).instanceId, 'other')
  await assert.rejects(user.apps.bound('pick'), { code: 'INSTANCE_NOT_FOUND' })
  world.instances.delete('remote')
  await assert.rejects(user.apps.bound('pick'), { code: 'APP_BINDING_STALE' })
})

test('storage CAS, prefix, attribution and scoped cursor', async t => {
  const { user, open } = fixture(t)
  const { storage } = await user.apps.resolve('target')
  await assert.rejects(storage.get('private'), { code: 'APP_STORAGE_DENIED' })
  const item = await storage.set('shared/a', 1, { ifRevision: 0 })
  assert.equal(item.updatedBy, 'alice')
  await assert.rejects(storage.set('shared/a', 2, { ifRevision: 0 }), { code: 'REVISION_CONFLICT' })
  await storage.set('shared/b', 2, { ifRevision: 0 })
  const { cursor } = await storage.list({ prefix: 'shared/', limit: 1 })
  assert.ok(cursor)
  const other = await open('bob').apps.resolve('target')
  await assert.rejects(other.storage.list({ prefix: 'shared/', cursor }), { code: 'INVALID_PARAMS' })
  assert.equal((await storage.list({ prefix: 'shared/', cursor })).items[0].value, 2)
  await storage.delete(item.key, { ifRevision: item.revision })
  assert.equal(await storage.get(item.key), null)
})

test('concurrent retry publishes once, background receives no user', async t => {
  const { user, server, local } = fixture(t)
  const app = await user.apps.resolve('target')
  const seen: unknown[] = []
  const drop = await app.on('changed', () => seen.push('removed'))
  const off = await app.on('changed', e => seen.push(e.payload))
  drop()
  drop()
  const call = (n: number) => app.call('mutate', n, { requestId: 'retry' })
  await assert.rejects(call(0), { code: 'INVALID_PARAMS' })
  assert.deepEqual(await Promise.all([call(1), call(1)]), [1, 1])
  await assert.rejects(call(2), { code: 'IDEMPOTENCY_CONFLICT' })
  off()
  assert.deepEqual(seen, [1])
  assert.deepEqual(server.storage.get(local.owner(), 'noticed')?.value, [null, 1])
})
