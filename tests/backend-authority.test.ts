import assert from 'node:assert/strict'
import test from 'node:test'
import { createDevServer } from '../packages/dev-runtime/src/index'

test('backend identity, presence, approval revocation and scoped events', async (t) => {
  const server = createDevServer({ clock: 'real' })
  const world = server.createWorld({ id: 'W' })
  const main = world.createChannel({ id: 'main' })
  const side = world.createChannel({ id: 'side' })
  const frontend = ['backend.call', 'context.read', 'events.subscribe']
  const app = world.installApp({
    schemaVersion: 1, kind: 'sealchat-channel-app', id: 'test.scoped', name: 'Scoped', version: '1.0.0',
    frontend: { entry: 'frontend/index.html', capabilities: frontend },
    backend: { entry: 'backend/worker.js', capabilities: ['permissions.read', 'members.read', 'events.publish'] },
  }, { approve: 'all', backend: `
    sealchat.rpc.handle('who', async ctx => ({
      user: ctx.executionUser, frozen: Object.isFrozen(ctx.executionUser),
      fresh: await sealchat.permissions.getCurrent(), caps: await sealchat.capabilities.list(),
      members: await sealchat.members.listOnline()
    }))
    sealchat.rpc.handle('id', ctx => ctx.executionUser)
    sealchat.rpc.handle('online', () => sealchat.members.listOnline())
    sealchat.rpc.handle('one', (_, id) => sealchat.events.publishTo(id, 'play', 'one'))
    sealchat.rpc.handle('here', () => sealchat.events.publishChannel('play', 'here'))
    sealchat.rpc.handle('all', () => sealchat.events.publish('play', 'all'))
  ` })
  const instance = main.installInstance(app, { scope: 'world' })
  const clients = [main.connect({ userId: 'gm', role: 'owner' }), main.connect({ userId: 'p', role: 'member' }),
    side.connect({ userId: 'p' }), side.connect({ userId: 'other', role: 'spectator' })]
  t.after(() => { clients.forEach(c => c.close()); instance.stopBackend() })
  const opened = clients.map(c => c.openApp(instance).client)
  const deliveries = opened.map(() => 0)
  opened.forEach((c, i) => c.events.on('play', () => { deliveries[i]++ }))
  const [gm, player, other] = opened.map(c => c.backend)
  const info = await player.call<any>('who', { canManageWorld: true, id: 'gm' })
  assert.deepEqual(info.user, { id: 'p', worldRole: 'member', canManageWorld: false, canManageChannel: false, canSendMessage: true })
  assert.equal(info.frozen, true)
  assert.deepEqual(info.user, { ...info.fresh, id: 'p' })
  assert.deepEqual(info.members.items.map((m: { userId: string }) => m.userId), ['gm', 'p'])
  assert.ok(!info.caps.includes('backend.call'))
  await assert.rejects(gm.call('one', ''), { code: 'INVALID_PARAMS' })
  await gm.call('one', 'p')
  await gm.call('here', {})
  await gm.call('all', {})
  await server.scheduler.flush()
  assert.deepEqual(deliveries, [2, 3, 1, 1])
  world.setChannelManager('p', 'main', true)
  await server.scheduler.flush()
  assert.equal((await player.call<any>('id', {})).canManageChannel, true)
  assert.equal((await other.call<any>('id', {})).canManageChannel, false)
  app.approve(frontend)
  await server.scheduler.flush()
  assert.deepEqual(await player.call('id', {}), { id: 'p' })
  for (const method of ['who', 'online', 'here', 'one']) {
    await assert.rejects(player.call(method, 'p'), { code: 'CAPABILITY_DENIED' })
  }
})
