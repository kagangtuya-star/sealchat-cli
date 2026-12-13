// Contract tests: generated SDK files match the canonical source, the public
// IIFE speaks the same handshake/MessagePort protocol, the shared fixture
// agrees with the TS validator, and SDK resync never regresses.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import { createDevServer } from '../packages/dev-runtime/src/index'
import { ChannelEmbedClient, type ChannelClientTransport } from '../packages/sdk/src/frontend'
import {
  CHANNEL_APP_BACKEND_CAPABILITIES,
  CHANNEL_APP_FRONTEND_CAPABILITIES,
  CHANNEL_APP_THREE_VERSION,
  ManifestError,
  validateManifest,
} from '../packages/sdk/src/manifest'
import { CHANNEL_EMBED_EVENT, CHANNEL_EMBED_RESPONSE } from '../packages/sdk/src/protocol'

const toolRoot = process.cwd()
const repoRoot = path.resolve(process.env.SEALCHAT_REPO_DIR || path.join(toolRoot, '../..'))
const fixture = JSON.parse(fs.readFileSync(path.join(toolRoot, 'packages/sdk/fixtures/contract-v1.json'), 'utf8'))

test('generated SDK files are fresh builds of the canonical source', () => {
  const result = spawnSync(process.execPath, ['ui/scripts/build-sdk.mjs', '--check'], { cwd: repoRoot, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  for (const dir of ['src', 'schema', 'fixtures']) {
    const source = path.join(toolRoot, 'packages/sdk', dir)
    const snapshot = path.join(repoRoot, 'ui/channel-sdk', dir)
    assert.deepEqual(fs.readdirSync(snapshot).sort(), fs.readdirSync(source).sort())
    for (const file of fs.readdirSync(source)) {
      const read = (root: string) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n')
      assert.equal(read(snapshot), read(source), `stale SDK snapshot: ${file}`)
    }
  }
  const esm = fs.readFileSync(path.join(repoRoot, 'api/embed/channel-app-sdk.mjs'), 'utf8')
  for (const name of ['SealChatEmbed', 'SealChatEmbedError', 'ChannelEmbedClient', 'resolveAppAssetURL', 'CHANNEL_EMBED_VERSION']) {
    assert.match(esm, new RegExp(`\\b${name}\\b`), `ESM SDK exports ${name}`)
  }
  for (const file of ['ui/src/bridge/channelEmbedProtocol.ts', 'ui/src/bridge/channelEmbedSdk.ts']) {
    const source = fs.readFileSync(path.join(repoRoot, file), 'utf8')
    assert.match(source, /@channel-sdk\//, `${file} re-exports the canonical SDK`)
    assert.doesNotMatch(source, /class ChannelEmbedClient/, `${file} must not keep a second SDK copy`)
  }
})

test('shared contract fixture matches protocol, capabilities and manifest validator', () => {
  const protocol = fs.readFileSync(path.join(toolRoot, 'packages/sdk/src/protocol.ts'), 'utf8')
  const union = /export type EmbedErrorCode =([\s\S]*?)\n\n/.exec(protocol)![1]
  assert.deepEqual([...union.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]), fixture.errorCodes)
  assert.deepEqual([...CHANNEL_APP_FRONTEND_CAPABILITIES], fixture.frontendCapabilities)
  assert.deepEqual([...CHANNEL_APP_BACKEND_CAPABILITIES], fixture.backendCapabilities)
  assert.equal(CHANNEL_APP_THREE_VERSION, fixture.threeVersion)
  for (const item of fixture.manifests.valid) assert.doesNotThrow(() => validateManifest(item.manifest), item.name)
  for (const item of fixture.manifests.invalid) assert.throws(() => validateManifest(item.manifest), ManifestError, item.name)
  const schema = JSON.parse(fs.readFileSync(path.join(toolRoot, 'packages/sdk/schema/manifest-v1.schema.json'), 'utf8'))
  assert.deepEqual(Object.keys(schema.properties).sort(), ['backend', 'builtins', 'configSchema', 'frontend', 'id', 'interop', 'kind', 'name', 'network', 'schemaVersion', 'version'])
  assert.equal(schema.properties.backend.properties.entry.const, 'backend/worker.js')
  assert.equal(JSON.stringify(schema).includes(fixture.threeVersion), true)
})

test('public IIFE SDK handshakes over MessagePort with a Dev Runtime host', async () => {
  const server = createDevServer({ clock: 'real' })
  const world = server.createWorld({ id: 'W' })
  const channel = world.createChannel({ id: 'C' })
  world.setRole('u', 'member')
  const app = world.installApp({ schemaVersion: 1, kind: 'sealchat-channel-app', id: 'iife', name: 'IIFE', frontend: { entry: 'frontend/index.html', capabilities: ['context.read', 'storage.read', 'storage.write', 'backend.call'] } }, { approve: 'all' })
  const instance = channel.installInstance(app)
  const client = channel.connect({ userId: 'u' })
  const listeners = new Set<(event: any) => void>()
  const parent = {
    postMessage(message: any) {
      const { port1, port2 } = new MessageChannel()
      const session = client.openSession(instance, (out) => port1.postMessage(out))
      port1.onmessage = (event) => session.receive(event.data)
      const ack = session.handshake(message)
      setTimeout(() => listeners.forEach((listener) => listener({ source: parent, origin: 'https://host.test', data: ack, ports: [port2] })), 0)
    },
  }
  const sandbox: any = { setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, crypto: globalThis.crypto, console, parent }
  sandbox.window = sandbox
  sandbox.addEventListener = (type: string, listener: any) => { if (type === 'message') listeners.add(listener) }
  sandbox.removeEventListener = (type: string, listener: any) => { if (type === 'message') listeners.delete(listener) }
  vm.runInNewContext(fs.readFileSync(path.join(repoRoot, 'api/embed/channel-embed-sdk.js'), 'utf8'), sandbox)
  assert.equal(typeof sandbox.SealChatEmbed?.connect, 'function')
  assert.equal(typeof sandbox.SealChatEmbedError, 'function')
  const embed = await sandbox.SealChatEmbed.connect({ timeoutMs: 2000 })
  try {
    for (const method of ['context', 'storage', 'events', 'messages', 'members', 'characters', 'characterCard', 'permissions', 'theater', 'attachments', 'connection', 'session', 'backend', 'assets']) {
      assert.ok(embed[method], `IIFE client keeps ${method}`)
    }
    const set = await embed.storage.set('k', { v: 1 }, { ifRevision: 0 })
    assert.equal(set.revision, 1)
    assert.deepEqual((await embed.storage.get('k')).value, { v: 1 })
    await assert.rejects(embed.storage.set('k', 2, { ifRevision: 0 }), (error: any) => error.code === 'REVISION_CONFLICT' && error instanceof sandbox.SealChatEmbedError)
    await assert.rejects(embed.backend.call('x'), (error: any) => error.code === 'NOT_SUPPORTED')
    assert.equal((await embed.context.get()).currentUser.id, 'u')
  } finally {
    embed.close()
    server.close()
  }
})

test('SDK resync ignores a snapshot older than already applied events', async () => {
  const sent: any[] = []
  const transport: ChannelClientTransport = { onmessage: null, postMessage: (message) => sent.push(message), close: () => undefined }
  const sdk = new ChannelEmbedClient(transport, 's', 1, ['storage.read'])
  const changes: any[] = []
  sdk.storage.onChanged((change) => changes.push(change))
  const event = (seq: number, value: number) => transport.onmessage!({ data: { type: CHANNEL_EMBED_EVENT, version: 1, sessionId: 's', eventId: `e${seq}-${value}`, topic: 'storage.changed', seq, payload: { key: 'k', op: 'set', value }, at: 0 } } as MessageEvent)
  event(1, 1)
  event(3, 3) // gap -> SDK asks for a snapshot
  const snapshotRequest = sent.find((message) => message.method === 'storage.snapshot')
  assert.ok(snapshotRequest)
  event(2, 2)
  event(3, 3)
  event(4, 4)
  transport.onmessage!({ data: { type: CHANNEL_EMBED_RESPONSE, version: 1, sessionId: 's', requestId: snapshotRequest.requestId, ok: true, result: { seq: 3, documents: [{ key: 'k', value: 3, revision: 3 }] } } } as MessageEvent)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(changes.map((change) => change.seq), [1, 2, 3, 4], 'late snapshot must not move state back to seq 3')
  event(5, 5)
  assert.equal(changes.at(-1).seq, 5)
  sdk.close()
})
