import assert from 'node:assert/strict'
import test from 'node:test'
import { createDevServer } from '../packages/dev-runtime/src/index'

function fixture(t: { after(fn: () => void): void }) {
  const server = createDevServer({ clock: 'real' })
  const world = server.createWorld({ id: 'W' })
  const main = world.createChannel({ id: 'main' })
  const side = world.createChannel({ id: 'side' })
  const frontend = ['backend.call', 'events.subscribe', 'events.publish', 'context.read']
  const app = world.installApp({
    schemaVersion: 1, kind: 'sealchat-channel-app', id: 'test.stream', name: 'Stream',
    frontend: { entry: 'frontend/index.html', capabilities: frontend },
    backend: { entry: 'backend/worker.js', capabilities: ['realtime', 'state', 'events.publish', 'storage.read', 'storage.write'] },
  }, { approve: 'all', backend: `
    sealchat.realtime.handle('mouse', async (ctx, p) => {
      await sealchat.realtime.broadcast('mouse', p)
      await sealchat.realtime.broadcast('secret', p, { audience: 'managers' })
      await sealchat.realtime.sendTo('player', 'direct', p)
    })
    sealchat.rpc.handle('patch', (_, p) => sealchat.state.patch('doc', p.changes, { ifRevision: p.rev }))
    sealchat.rpc.handle('flush', () => sealchat.state.flush('doc'))
  ` })
  const instance = main.installInstance(app, { scope: 'world' })
  const clients = [main.connect({ userId: 'gm', role: 'owner' }), main.connect({ userId: 'player', role: 'member' }),
    side.connect({ userId: 'player' })]
  t.after(() => { clients.forEach(c => c.close()); instance.stopBackend() })
  return { server, world, frontend, app, instance, clients, opened: clients.map(c => c.openApp(instance).client) }
}

test('realtime coalesces, cancels and filters by channel, role and recipient', async t => {
  const { server, world, app, frontend, opened } = fixture(t)
  const [gm, player] = opened
  const events = opened.map(() => [] as string[])
  opened.forEach((c, i) => {
    c.realtime.on('mouse', p => events[i].push(`mouse:${p}`))
    c.realtime.on('direct', p => events[i].push(`direct:${p}`))
    c.realtime.on('secret', p => events[i].push(`secret:${p}`), { audience: 'managers' })
  })
  await server.flush()
  const first = gm.realtime.send('mouse', 1)
  const second = gm.realtime.send('mouse', 2)
  const cancelled = gm.realtime.send('mouse', 3, 'another')
  gm.realtime.cancel('mouse', 'another')
  assert.deepEqual(await Promise.all([first, second, cancelled]), [false, true, false])
  await server.flush()
  assert.deepEqual(events, [['mouse:2', 'secret:2'], ['mouse:2', 'direct:2'], []])
  await assert.rejects(player.events.publish('sc.gm.secret', 1), { code: 'INVALID_PARAMS' })
  await assert.rejects(player.realtime.send('mouse', 'x'.repeat(16384)), { code: 'PAYLOAD_TOO_LARGE' })
  world.setChannelManager('player', 'main', true)
  await server.flush()
  assert.equal(await gm.realtime.send('mouse', 4), true)
  await server.flush()
  assert.ok(events[1].includes('secret:4'))
  world.setChannelManager('player', 'main', false)
  await server.flush()
  await gm.realtime.send('mouse', 5)
  await server.flush()
  assert.ok(!events[1].includes('secret:5'))
  app.approve(frontend)
  await server.flush()
  await assert.rejects(gm.realtime.send('mouse', 6), { code: 'CAPABILITY_DENIED' })
  await assert.rejects(gm.state.get('doc'), { code: 'CAPABILITY_DENIED' })
})

test('concurrent patches of a cold document have a single winner', async t => {
  const { opened: [gm, player] } = fixture(t)
  const results = await Promise.allSettled([gm, player].map((client, i) =>
    client.backend.call('patch', { changes: { x: i }, rev: 0 })))
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  const conflict = results.find(r => r.status === 'rejected')
  assert.ok(conflict?.status === 'rejected' && conflict.reason.code === 'REVISION_CONFLICT')
  assert.equal((await player.state.get('doc')).revision, 1)
})

test('state watch recovers from gaps and disconnect; only flush survives restart', async t => {
  const { server, clients, instance, opened: [gm, player, other] } = fixture(t)
  const patch = (rev: number, changes: Record<string, unknown>) => gm.backend.call('patch', { rev, changes })
  const observed: number[] = []
  const errors: unknown[] = []
  const off = player.state.watch('doc', doc => observed.push(doc.revision), e => errors.push(e))
  const waitFor = async (revision: number) => {
    for (let i = 0; i < 100 && observed.at(-1) !== revision; i++) {
      await server.flush()
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.deepEqual(errors, [])
    assert.equal(observed.at(-1), revision)
  }
  await waitFor(0)
  clients[1].setFaults({ dropNotifications: 1 })
  await patch(0, { x: 5 })
  await patch(1, { y: 6 })
  await waitFor(2)
  assert.deepEqual(observed, [0, 2])
  await assert.rejects(patch(0, { x: 0 }), { code: 'REVISION_CONFLICT' })
  await assert.rejects(patch(2, { text: 'a'.repeat(12001) }), { code: 'PAYLOAD_TOO_LARGE' })
  assert.deepEqual(await other.state.get('doc'), { revision: 0, value: {} })
  clients[1].disconnect()
  await patch(2, { x: 7 })
  await gm.backend.call('flush')
  clients[1].reconnect()
  await waitFor(3)
  off()
  await patch(3, { x: 8 })
  await server.flush()
  assert.equal(observed.at(-1), 3)
  instance.stopBackend()
  assert.deepEqual(await player.state.get('doc'), { revision: 3, value: { x: 7, y: 6 } })
})
