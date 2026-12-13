// Headless multi-client tests: every client is the real SDK
// (ChannelEmbedClient) speaking the embed protocol to one shared DevServer.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDevServer } from '../packages/dev-runtime/src/index'
import type { SealChatEmbedError } from '../packages/sdk/src/frontend'

const manifest = {
  schemaVersion: 1 as const,
  kind: 'sealchat-channel-app' as const,
  id: 'board',
  name: 'Board',
  frontend: { entry: 'frontend/index.html', capabilities: ['context.read', 'permissions.read', 'storage.read', 'storage.write', 'events.publish', 'events.subscribe', 'messages.send', 'backend.call'] },
}

const fixture = (seed = 42) => {
  const server = createDevServer({ seed, clock: 'manual' })
  const world = server.createWorld({ id: 'W', name: 'World' })
  const c1 = world.createChannel({ id: 'C1' })
  const c2 = world.createChannel({ id: 'C2' })
  world.setRole('alice', 'owner')
  world.setRole('bob', 'member')
  world.setRole('carol', 'spectator')
  const app = world.installApp(manifest, { approve: 'all' })
  return { server, world, c1, c2, app }
}

const code = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return (error as SealChatEmbedError).code
  }
  return 'OK'
}

test('three clients share one world instance state and converge', async () => {
  const { server, c1, c2, app } = fixture()
  const instance = c1.installInstance(app, { scope: 'world' })
  const alice = c1.connect({ userId: 'alice' }).openApp(instance)
  const bob = c1.connect({ userId: 'bob' }).openApp(instance)
  const carol = c2.connect({ userId: 'carol' }).openApp(instance)
  const seen: Record<string, unknown[]> = { alice: [], bob: [], carol: [] }
  for (const [name, view] of Object.entries({ alice, bob, carol })) view.client.storage.onChanged((change) => seen[name].push(change))

  const created = await server.run(alice.client.storage.set('round', 1, { ifRevision: 0 })) as any
  assert.equal(created.revision, 1)
  await server.flush()
  assert.equal(((await server.run(bob.client.storage.get('round'))) as any).value, 1)
  assert.equal(((await server.run(carol.client.storage.get('round'))) as any).value, 1, 'world instance state is visible from another channel')
  assert.ok(seen.bob.some((change: any) => change.key === 'round' && change.value === 1))
  assert.ok(seen.carol.some((change: any) => change.key === 'round' && change.value === 1))

  // Context is per client: same app, different users/roles/channels.
  const [ctxA, ctxB, ctxC] = await server.run(Promise.all([alice.client.context.get(), bob.client.context.get(), carol.client.context.get()])) as any[]
  assert.deepEqual([ctxA.currentUser.id, ctxB.currentUser.id, ctxC.currentUser.id], ['alice', 'bob', 'carol'])
  assert.deepEqual([ctxA.channel.id, ctxC.channel.id], ['C1', 'C2'])
  assert.equal(ctxA.permissions.isWorldOwner, true)
  assert.equal(ctxC.permissions.canWriteStorage, false)

  // Spectators read but cannot write; the app cannot choose its identity.
  assert.equal(await code(server.run(carol.client.storage.set('round', 9))), 'PERMISSION_DENIED')
  assert.equal(await code(server.run(carol.client.messages.send({ text: 'hi' }))), 'PERMISSION_DENIED')
  assert.equal(await code(server.run(bob.client.messages.send({ text: 'hi', identityId: 'someone-else' }))), 'PERMISSION_DENIED')
  const sent = await server.run(bob.client.messages.send({ text: 'hello from app', icMode: 'ooc' })) as any
  assert.ok(sent.messageId)
  assert.equal(server.messages.at(-1)?.userId, 'bob')

  // An app without a backend gets neither backend.call nor a fake success.
  assert.equal(app.backendStatus, 'none')
  assert.ok(!alice.client.capabilities.includes('backend.call'))
  assert.equal(await code(server.run(alice.client.backend.call('ping'))), 'NOT_SUPPORTED')

  // Refreshing one client does not clear shared state for the others.
  alice.client.close()
  await server.flush()
  const again = c1.connect({ userId: 'alice' }).openApp(instance)
  assert.equal(((await server.run(again.client.storage.get('round'))) as any).value, 1)
  assert.equal(((await server.run(bob.client.storage.get('round'))) as any).value, 1)
})

test('barrier: concurrent CAS writes produce exactly one REVISION_CONFLICT', async () => {
  const { server, c1, app } = fixture()
  const instance = c1.installInstance(app, { scope: 'channel' })
  const a = c1.connect({ userId: 'alice' }).openApp(instance)
  const b = c1.connect({ userId: 'bob' }).openApp(instance)
  await server.run(a.client.storage.set('score', 0, { ifRevision: 0 }))
  // Barrier: both read the same revision before either writes.
  const [ra, rb] = await server.run(Promise.all([a.client.storage.get('score'), b.client.storage.get('score')])) as any[]
  assert.equal(ra.revision, rb.revision)
  const results = await server.run(Promise.allSettled([
    a.client.storage.set('score', 10, { ifRevision: ra.revision }),
    b.client.storage.set('score', 20, { ifRevision: rb.revision }),
  ]))
  const ok = results.filter((r) => r.status === 'fulfilled')
  const conflicts = results.filter((r) => r.status === 'rejected' && (r.reason as SealChatEmbedError).code === 'REVISION_CONFLICT')
  assert.equal(ok.length, 1)
  assert.equal(conflicts.length, 1)
  const winner = (ok[0] as PromiseFulfilledResult<any>).value
  const finalA = await server.run(a.client.storage.get('score')) as any
  const finalB = await server.run(b.client.storage.get('score')) as any
  assert.deepEqual([finalA.value, finalA.revision], [winner.value, 2])
  assert.deepEqual(finalB, finalA)
  assert.equal(await code(server.run(a.client.storage.set('fresh', 1, { ifRevision: 3 }))), 'REVISION_CONFLICT')
})

test('seq gaps resync, duplicates do not replay and late snapshots never regress', async () => {
  const { server, c1, app } = fixture(7)
  const instance = c1.installInstance(app, { scope: 'channel' })
  const writer = c1.connect({ userId: 'alice' }).openApp(instance)
  const readerClient = c1.connect({ userId: 'bob' })
  const reader = readerClient.openApp(instance)
  const changes: any[] = []
  reader.client.storage.onChanged((change) => changes.push(change))

  // Duplicate notification: applied once.
  readerClient.setFaults({ duplicateNotifications: 1 })
  await server.run(writer.client.storage.set('k', 1))
  await server.flush()
  assert.equal(changes.filter((c) => c.kind === 'set' && c.seq === 1).length, 1)

  // Lost notification -> next seq is a gap -> host resyncs with a snapshot.
  // The first snapshot (seq 3) is slow; a second gap requests another one
  // (seq 4) that overtakes it. The late seq-3 snapshot must be ignored.
  readerClient.setFaults({ dropNotifications: 1, responseDelayMs: { 'storage.snapshot': 50 } })
  const p2 = writer.client.storage.set('k', 2)
  const p3 = writer.client.storage.set('k', 3)
  await server.scheduler.advance(1)
  readerClient.setFaults({ responseDelayMs: { 'storage.snapshot': 5 } })
  const p4 = writer.client.storage.set('k', 4)
  await server.scheduler.advance(1)
  await server.run(Promise.all([p2, p3, p4]))
  await server.flush()
  assert.ok(server.inspector.filter((r) => r.dir === 'resync' && r.clientId === readerClient.id).length >= 2, 'two overlapping resyncs')
  const resynced = changes.filter((c) => c.kind === 'resynced')
  assert.ok(resynced.length >= 1, 'gap triggers resync')
  const seqs = changes.map((c) => c.seq)
  assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y), `observed seq must be monotonic: ${seqs}`)
  const last = changes.at(-1)
  const lastValue = last.kind === 'resynced' ? last.snapshot.documents.find((d: any) => d.key === 'k').value : last.value
  assert.equal(lastValue, 4, 'final view matches server state')
  assert.equal(((await server.run(reader.client.storage.get('k'))) as any).value, 4)
})

test('disconnect, reconnect, context change and channel switch', async () => {
  const { server, world, c1, c2, app } = fixture()
  const instance = c1.installInstance(app, { scope: 'world' })
  const bobClient = c1.connect({ userId: 'bob' })
  const bob = bobClient.openApp(instance)
  const alice = c1.connect({ userId: 'alice' }).openApp(instance)
  const connection: string[] = []
  bob.client.connection.onChanged((state) => connection.push(state.state))
  const resynced: any[] = []
  bob.client.storage.onChanged((change) => { if (change.kind === 'resynced') resynced.push(change) })

  bobClient.disconnect()
  await server.flush()
  assert.equal(await code(server.run(bob.client.storage.get('x'))), 'WS_OFFLINE')
  await server.run(alice.client.storage.set('x', 'while-offline'))
  bobClient.reconnect()
  await server.flush()
  assert.deepEqual(connection, ['disconnected', 'connected'])
  assert.equal(resynced.at(-1)?.snapshot.documents[0].value, 'while-offline', 'reconnect delivers a snapshot')

  // Role change bumps the context: an in-flight request from the old
  // context is answered CONTEXT_CHANGED, never with a stale success.
  bobClient.setFaults({ responseDelayMs: { 'storage.get': 20 } })
  const inFlight = bob.client.storage.get('x')
  inFlight.catch(() => undefined)
  await server.scheduler.advance(1)
  world.setRole('bob', 'spectator')
  assert.equal(await code(server.run(inFlight)), 'CONTEXT_CHANGED')
  const ctx = await server.run(bob.client.context.get()) as any
  assert.equal(ctx.permissions.canWriteStorage, false)
  bobClient.setFaults({ responseDelayMs: { 'storage.get': 0 } })

  // Switching channel closes the session; old responses are discarded.
  bobClient.setFaults({ responseDelayMs: { 'storage.list': 20 } })
  const old = bob.client.storage.list()
  old.catch(() => undefined)
  let closed = false
  bob.client.session.onClosed(() => { closed = true })
  bobClient.switchChannel(c2)
  assert.equal(await code(server.run(old)), 'SESSION_EXPIRED')
  assert.ok(closed)
  const reopened = bobClient.openApp(instance)
  const state = await server.run(reopened.client.channel.getState()) as any
  assert.equal(state.id, 'C2')
  assert.equal(((await server.run(reopened.client.storage.get('x'))) as any).value, 'while-offline')
})

test('channel instances are isolated, events respect subscriptions, TTL expires', async () => {
  const { server, c1, c2, app } = fixture()
  const i1 = c1.installInstance(app, { scope: 'channel' })
  const i2 = c2.installInstance(app, { scope: 'channel' })
  const a1 = c1.connect({ userId: 'alice' }).openApp(i1)
  const b1 = c1.connect({ userId: 'bob' }).openApp(i1)
  const a2 = c2.connect({ userId: 'alice' }).openApp(i2)
  await server.run(a1.client.storage.set('k', 'c1'))
  await server.run(a2.client.storage.set('k', 'c2'))
  assert.equal(((await server.run(b1.client.storage.get('k'))) as any).value, 'c1')
  assert.equal(((await server.run(a2.client.storage.get('k'))) as any).value, 'c2')
  const c2Client = c2.connect({ userId: 'bob' })
  assert.throws(() => c2Client.openApp(i1), /NOT_FOUND/)

  const got: unknown[] = []
  b1.client.events.on('dice', (payload) => got.push(payload))
  await server.flush()
  await server.run(a1.client.events.publish('dice', { face: 6 }))
  await server.run(a1.client.events.publish('other', { face: 1 }))
  await server.flush()
  assert.deepEqual(got, [{ face: 6 }])
  assert.equal(await code(server.run(a1.client.events.publish('bad topic', 1))), 'INVALID_PARAMS')

  await server.run(a1.client.request('storage.set', { key: 'temp', value: true, ttlMs: 1000 }))
  const deletions: any[] = []
  b1.client.storage.onChanged((change) => { if (change.kind === 'delete') deletions.push(change) })
  await server.advance(1500)
  await server.flush()
  assert.equal(await server.run(b1.client.storage.get('temp')), null)
  assert.equal(deletions.at(-1)?.key, 'temp')

  // Unapproved capability: revoking approval updates live sessions.
  app.approve(['context.read', 'storage.read'])
  await server.flush()
  assert.equal(await code(server.run(a1.client.storage.set('k', 'x'))), 'CAPABILITY_DENIED')
  assert.deepEqual([...a1.client.capabilities].sort(), ['context.read', 'storage.read'])
  assert.throws(() => app.approve(['root.shell']), /INVALID_PARAMS/)
})
