import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDevServer } from '../packages/dev-runtime/src/index'

test('world member summaries require management and include offline members but not spectators', async () => {
  const server = createDevServer({ clock: 'manual' })
  const world = server.createWorld({ id: 'W', name: 'World' })
  const room = world.createChannel({ id: 'C' })
  const app = world.installApp({ schemaVersion: 1, kind: 'sealchat-channel-app', id: 'members', name: 'Members',
    frontend: { entry: 'frontend/index.html', capabilities: ['members.read'] } }, { approve: 'all' })
  const instance = room.installInstance(app, { scope: 'channel' })
  const owner = room.connect({ userId: 'gm', role: 'owner' }).openApp(instance).client
  const admin = room.connect({ userId: 'admin', role: 'admin' }).openApp(instance).client
  const player = room.connect({ userId: 'pl', role: 'member' }).openApp(instance).client
  world.setRole('offline', 'member')
  world.setRole('watcher', 'spectator')
  server.createWorld({ id: 'other', name: 'Other' }).setRole('outsider', 'member')
  const list = (client: typeof owner) => server.run(client.members.list({ scope: 'world-members' }))
  const expected = ['gm', 'admin', 'pl', 'offline'].map(userId => ({ userId, displayName: server.user(userId).displayName }))
  assert.deepEqual(await list(owner), expected)
  assert.deepEqual(await list(admin), expected)
  await assert.rejects(list(player), { code: 'PERMISSION_DENIED' })
  world.setRole('admin', 'member')
  await server.flush()
  await assert.rejects(list(admin), { code: 'PERMISSION_DENIED' })
  app.approve([])
  await server.flush()
  await assert.rejects(list(owner), { code: 'CAPABILITY_DENIED' })
})
