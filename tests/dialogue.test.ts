import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDevServer } from '../packages/dev-runtime/src/index'

test('dialogue and roster are scoped to the channel, capability and current subscription', async () => {
  const server = createDevServer({ clock: 'manual' })
  const world = server.createWorld({ id: 'W', name: 'World' })
  const room = world.createChannel({ id: 'C' })
  const other = world.createChannel({ id: 'D' })
  const capabilities = ['characters.read', 'members.read', 'theater.dialogue.subscribe']
  const app = world.installApp({ schemaVersion: 1, kind: 'sealchat-channel-app', id: 'dialogue', name: 'Dialogue',
    frontend: { entry: 'frontend/index.html', capabilities } }, { approve: 'all' })
  const instance = room.installInstance(app, { scope: 'world' })
  const gm = room.connect({ userId: 'gm', role: 'owner' })
  const player = room.connect({ userId: 'player', role: 'member' })
  const elsewhere = other.connect({ userId: 'other', role: 'member' })
  for (const [user, id] of [['gm', 'a'], ['gm', 'b'], ['player', 'c'], ['player', 'private'], ['other', 'd']]) {
    server.addIdentity(user, { id, displayName: 'Same name' })
  }
  const client = gm.openApp(instance).client
  const dialogue = client.theater.dialogue
  const seen: string[] = []
  dialogue.onCreated(m => seen.push(`${m.actor.identityId}:${m.contentText}`))
  const roster = await server.run(client.characters.listRoster())
  assert.deepEqual(roster.map(r => [r.identityId, r.isMine]), [['a', true], ['b', true], ['c', false]])
  assert.deepEqual(await server.run(dialogue.subscribeMany({ identityIds: [' a ', 'b', 'a', 'd'] })), { identityIds: ['a', 'b', 'd'] })
  for (const identityIds of [[' '], ['x'.repeat(101)], Array(257).fill('a')]) {
    await assert.rejects(server.run(dialogue.subscribeMany({ identityIds })), { code: 'INVALID_PARAMS' })
  }
  server.sendMessage(gm, { identityId: 'a', text: 'one' })
  server.sendMessage(gm, { identityId: 'b', text: 'two' })
  server.sendMessage(gm, { identityId: 'b', text: 'ooc', icMode: 'ooc' })
  server.sendMessage(elsewhere, { identityId: 'd', text: 'wrong channel' })
  server.sendMessage(player, { identityId: 'c', text: 'unsubscribed' })
  assert.deepEqual(await server.run(dialogue.subscribe({ identityId: 'c' })), { identityId: 'c' })
  server.sendMessage(gm, { identityId: 'a', text: 'replaced' })
  server.sendMessage(player, { identityId: 'c', text: 'three' })
  await server.run(dialogue.subscribeMany({ identityIds: [] }))
  server.sendMessage(player, { identityId: 'c', text: 'empty' })
  await server.run(dialogue.subscribe({ identityId: 'c' }))
  await server.run(dialogue.unsubscribe())
  server.sendMessage(player, { identityId: 'c', text: 'cancelled' })
  app.approve(['characters.read'])
  await server.flush()
  await assert.rejects(server.run(client.characters.listRoster()), { code: 'CAPABILITY_DENIED' })
  await assert.rejects(server.run(dialogue.subscribeMany({ identityIds: ['a'] })), { code: 'CAPABILITY_DENIED' })
  assert.deepEqual(seen, ['a:one', 'b:two', 'c:three'])
})
