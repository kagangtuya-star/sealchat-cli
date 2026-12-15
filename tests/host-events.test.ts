import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDevServer } from '../packages/dev-runtime/src/index'

test('host subscriptions respect visibility, scope, revocation, offline and unsubscribe', async () => {
  const server = createDevServer({ clock: 'manual' })
  const world = server.createWorld({ id: 'W', name: 'World' })
  const room = world.createChannel({ id: 'C' })
  const other = world.createChannel({ id: 'D' })
  world.setRole('gm', 'owner')
  world.setRole('player', 'member')
  const app = world.installApp({ schemaVersion: 1, kind: 'sealchat-channel-app', id: 'journal', name: 'Journal',
    frontend: { entry: 'frontend/index.html', capabilities: ['context.read', 'notes.read', 'notes.write', 'notes.push',
      'clues.read', 'clues.write', 'clues.publish', 'notifications.push', 'notifications.read'] } }, { approve: 'all' })
  const instance = room.installInstance(app, { scope: 'world' })
  const gm = room.connect({ userId: 'gm' }).openApp(instance).client
  const tab = room.connect({ userId: 'player' })
  const player = tab.openApp(instance).client
  const elsewhere = other.connect({ userId: 'player' }).openApp(instance).client
  const seen: string[] = []
  const subs = (['notes.*', 'clues.*', 'notifications.received', 'system.resync'] as const)
    .map(pattern => player.hostEvents.on(pattern, e => seen.push(e.type)))
  await server.run(Promise.all(subs.map(off => off.ready)))
  const n = await server.run(gm.notes.create({ title: 'private' }))
  const c = await server.run(gm.clues.create({ title: 'secret' }))
  assert.deepEqual(await server.run(player.notes.list()), [])
  assert.deepEqual(await server.run(player.clues.list()), [])
  assert.deepEqual(seen, [])
  await server.run(gm.notes.push({ noteId: n.id, targetUserIds: ['player'] }))
  assert.deepEqual(await server.run(elsewhere.notes.list()), [])
  await server.run(gm.clues.reveal({ clueId: c.id, expectedPublishSeq: 0, targetUserIds: ['player'] }))
  assert.equal((await server.run(elsewhere.clues.get({ clueId: c.id }))).title, 'secret')
  await server.run(gm.clues.unpublish({ clueId: c.id, expectedPublishSeq: 1 }))
  const notify = () => server.run(gm.notifications.push({ target: { type: 'users', userIds: ['player'] }, title: 'test', content: 'online' }))
  await notify()
  await server.flush()
  assert.deepEqual(seen, ['notes.pushed', 'clues.revealed', 'clues.deleted', 'notifications.received'])
  tab.disconnect()
  await notify()
  tab.reconnect()
  await server.flush()
  assert.equal(seen.at(-1), 'system.resync')
  subs.forEach(off => off())
  await server.flush()
  await notify()
  await server.flush()
  assert.equal(seen.length, 5)
})
