// Backend parity: the same worker.js and contract cases run on the Node
// adapter (dev-runtime/src/backend.ts + MemoryBackendHost) and on the locked
// Goja executor (tools/channel-app-checker + channelapp.MemoryHost). Results,
// error codes, registrations and the identities of user actions must match.
// The Goja half is skipped only when no Go toolchain is available.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { BackendError, type BackendInvocation, MemoryBackendHost, NodeBackendRuntime, validateBackend } from '../packages/dev-runtime/src/backend'
import { createDevServer } from '../packages/dev-runtime/src/index'
// @ts-ignore -- plain ESM helper
import { repoRoot } from '../scripts/deps.mjs'

const temps: string[] = []
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-app-parity-'))
  temps.push(dir)
  return dir
}
after(() => temps.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })))

const WORKER = String.raw`
let initHostError = null
sealchat.storage.get('x').catch((error) => { initHostError = error.code })
let initTimerError = null
try { setTimeout(() => {}, 1) } catch (error) { initTimerError = error.code }
const held = []
let lastLate = null
let lateError = null
let timerResult = null
let timerContext = null
const events = []

sealchat.rpc.handle('echo', (ctx, input) => ({ input, kind: ctx.kind, source: ctx.source, channelId: ctx.channelId, user: ctx.executionUser, instance: ctx.instance, frozen: Object.isFrozen(ctx) && Object.isFrozen(ctx.instance) }))
const initContext = sealchat.currentContext()
sealchat.rpc.handle('globals', () => ({ require: typeof require, process: typeof process, module: typeof module, wasm: typeof WebAssembly, initHostError, initTimerError, current: initContext === null }))
sealchat.rpc.handle('registerLate', () => { try { sealchat.rpc.handle('late', () => 1) } catch (error) { return error.code } return 'registered' })
sealchat.rpc.handle('cas', async () => {
  const first = await sealchat.storage.set('round', { n: 1 }, { ifRevision: 0 })
  let conflict = null
  try { await sealchat.storage.set('round', { n: 2 }, { ifRevision: 0 }) } catch (error) { conflict = { code: error.code, details: error.details, name: error.name } }
  const read = await sealchat.storage.get('round')
  const listed = await sealchat.storage.list({ prefix: 'ro' })
  const removed = await sealchat.storage.delete('round', { ifRevision: read.revision })
  return { first, conflict, read, listed, removed }
})
sealchat.rpc.handle('config', async () => ({ all: await sealchat.config.get(), mode: await sealchat.config.get('mode'), missing: await sealchat.config.get('nope'), secret: await sealchat.secrets.get('token') }))
sealchat.rpc.handle('channel', () => sealchat.channel.get())
sealchat.rpc.handle('publish', (ctx, input) => sealchat.events.publish('score', input))
sealchat.rpc.handle('denied', () => sealchat.net.fetch('https://example.com/'))
sealchat.rpc.handle('hold', async (ctx, input) => {
  await new Promise((resolve) => held.push(resolve))
  const after = sealchat.currentContext()
  const sent = await sealchat.messages.send({ text: 'from ' + input.who })
  return { who: input.who, user: after.executionUser && after.executionUser.id, sent }
})
sealchat.rpc.handle('release', () => { const resolve = held.shift(); resolve(); return held.length })
sealchat.rpc.handle('stash', (ctx, input) => {
  new Promise((resolve) => held.push(resolve)).then(() => sealchat.messages.send({ text: 'late ' + input.who })).then((value) => { lastLate = value }, (error) => { lateError = error.code })
  return 'stashed'
})
sealchat.rpc.handle('lateResult', () => ({ lastLate, lateError }))
sealchat.rpc.handle('send', (ctx, input) => sealchat.messages.send({ text: input.text, icMode: input.icMode }))
sealchat.rpc.handle('timerSend', () => {
  setTimeout((tag) => {
    timerContext = sealchat.currentContext()
    sealchat.messages.send({ text: 'timer ' + tag }).then(() => { timerResult = 'sent' }, (error) => { timerResult = error.code })
  }, 1, 'x')
  return 'armed'
})
sealchat.rpc.handle('timerResult', () => ({ timerResult, kind: timerContext && timerContext.kind, source: timerContext && timerContext.source, user: timerContext && timerContext.executionUser }))
sealchat.events.on('dice.rolled', async (ctx, payload) => {
  let send = null
  try { await sealchat.messages.send({ text: 'event' }) } catch (error) { send = error.code }
  events.push({ kind: ctx.kind, source: ctx.source, channelId: ctx.channelId, user: ctx.executionUser, payload, send })
})
sealchat.events.on('dice.rolled', () => { events.push('second') })
sealchat.rpc.handle('events', () => events)
sealchat.external.rest('POST', '/hook', (ctx, input) => ({ kind: ctx.kind, user: ctx.executionUser, input }))
sealchat.external.ws('/live', { onMessage: async (ctx, input) => {
  await ctx.connection.send('echo:' + input.data)
  let big = null
  try { await ctx.connection.send('x'.repeat(70000)) } catch (error) { big = error.code }
  let notText = null
  try { await ctx.connection.send({ data: 1 }) } catch (error) { notText = error.code }
  let badClose = null
  try { await ctx.connection.close(1001) } catch (error) { badClose = error.code }
  await ctx.connection.close(4000, 'done')
  return { connection: ctx.connection.id, kind: ctx.kind, user: ctx.executionUser, big, notText, badClose }
} })
sealchat.rpc.handle('throwPublic', () => { const error = new Error('stale'); error.code = 'REVISION_CONFLICT'; error.details = { currentRevision: 3 }; throw error })
sealchat.rpc.handle('throwPrivate', () => { const error = new Error('boom'); error.code = 'SQL_LEAK'; throw error })
sealchat.rpc.handle('throwString', () => { throw 'plain' })
sealchat.rpc.handle('rejectEmpty', () => Promise.reject())
sealchat.rpc.handle('fn', () => () => 1)
sealchat.rpc.handle('bigint', () => ({ n: BigInt(1) }))
sealchat.rpc.handle('medium', () => 'x'.repeat(70000))
sealchat.rpc.handle('huge', () => 'x'.repeat(140000))
sealchat.rpc.handle('evalOk', () => new Function('a', 'return a * 2')(21) + eval('1'))
sealchat.rpc.handle('spin', () => { for (;;) {} })
`

const fg = (id: string, user: string, lease: string, name: string, input: unknown = {}) => ({ id, invoke: { kind: 'foreground', target: { type: 'rpc', name }, userId: user, channelId: 'C1', lease, input } })
const bg = (id: string, name: string, input: unknown = {}) => ({ id, invoke: { kind: 'background', target: { type: 'rpc', name }, input } })

const CASES = {
  instance: { id: 'I1', appId: 'parity', scope: 'channel', worldId: 'W1', ownerChannelId: 'C1', generation: 'g1' },
  host: {
    config: { mode: 'fast', rounds: 3 },
    secrets: { token: 'server-only' },
    capabilities: ['storage.read', 'storage.write', 'events.publish', 'secrets.read', 'messages.send', 'external.ws'],
  },
  steps: [
    fg('echo', 'A', 'LA', 'echo', { n: 1 }),
    bg('echo-bg', 'echo'),
    bg('globals', 'globals'),
    bg('registerLate', 'registerLate'),
    fg('cas', 'A', 'LA', 'cas'),
    bg('config', 'config'),
    bg('channel', 'channel'),
    bg('publish', 'publish', { a: 1 }),
    bg('denied', 'denied'),
    bg('missing', 'nope'),
    // A suspends; B releases it from its own execution. Each continuation
    // keeps its own user.
    { parallel: [fg('hold-A', 'A', 'LA', 'hold', { who: 'A' }), fg('release-B', 'B', 'LB', 'release')], staggerMs: 80 },
    // A's execution has ended; B resolving its stashed promise must not give
    // the late continuation any identity.
    fg('stash-A', 'A', 'LA', 'stash', { who: 'A' }),
    fg('release-late-B', 'B', 'LB', 'release'),
    bg('lateResult', 'lateResult'),
    { revoke: 'LR' },
    fg('send-revoked', 'R', 'LR', 'send', { text: 'nope' }),
    fg('send-badmode', 'A', 'LA', 'send', { text: 'x', icMode: 'loud' }),
    fg('send-ok', 'B', 'LB', 'send', { text: 'ok', icMode: 'ooc' }),
    bg('send-bg', 'send', { text: 'bg' }),
    bg('timerSend', 'timerSend'),
    { sleepMs: 150 },
    bg('timerResult', 'timerResult'),
    { id: 'event', invoke: { kind: 'background', target: { type: 'event', name: 'dice.rolled' }, channelId: 'C2', input: { total: 7 } } },
    bg('events', 'events'),
    { id: 'rest', invoke: { kind: 'external', target: { type: 'external.rest', method: 'post', path: '/hook' }, input: { q: 1 } } },
    { id: 'rest-fg', invoke: { kind: 'foreground', target: { type: 'external.rest', method: 'POST', path: '/hook' }, userId: 'A', lease: 'LA', input: {} } },
    { id: 'ws', invoke: { kind: 'external', target: { type: 'external.ws', name: 'message', path: '/live' }, input: { connectionId: 'conn1', data: 'hi' } } },
    { id: 'fg-nolease', invoke: { kind: 'foreground', target: { type: 'rpc', name: 'echo' }, userId: 'A', input: {} } },
    { id: 'bg-user', invoke: { kind: 'background', target: { type: 'rpc', name: 'echo' }, userId: 'A', input: {} } },
    bg('throwPublic', 'throwPublic'),
    bg('throwPrivate', 'throwPrivate'),
    bg('throwString', 'throwString'),
    bg('rejectEmpty', 'rejectEmpty'),
    bg('fn', 'fn'),
    bg('bigint', 'bigint'),
    bg('medium', 'medium'),
    bg('huge', 'huge'),
    bg('evalOk', 'evalOk'),
    bg('spin', 'spin'),
    bg('after-fault', 'echo'),
  ],
}

type Report = { ok: boolean; error?: { code: string }; registrations?: unknown; results?: Array<{ id: string; ok: boolean; value?: unknown; code?: string; details?: unknown }>; messages?: Array<Record<string, string>>; events?: unknown[]; frames?: unknown[] }

// Volatile fields (random ids, absolute deadlines) are blanked before
// comparison; everything else must be identical.
const normalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, ['executionId', 'deadline', 'eventId', 'clientId'].includes(key) ? '<volatile>' : normalize(item)]))
  }
  return value
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function runNode(source: string, cases: typeof CASES): Promise<Report> {
  let registrations
  try { registrations = validateBackend(source) } catch (error) { return { ok: false, error: { code: (error as BackendError).code } } }
  const host = new MemoryBackendHost()
  host.config = cases.host.config
  host.secrets = cases.host.secrets
  host.capabilities = new Set(cases.host.capabilities)
  const runtime = new NodeBackendRuntime(source, host, cases.instance as any)
  const invoke = async (id: string, invocation: BackendInvocation) => {
    try {
      return { id, ok: true, value: await runtime.invoke(invocation) }
    } catch (error) {
      const typed = error as BackendError
      return { id, ok: false, code: typed.code, ...(typed.details !== undefined ? { details: typed.details } : {}) }
    }
  }
  const results = []
  for (const step of cases.steps as any[]) {
    if (step.revoke) host.revokeLease(step.revoke)
    else if (step.sleepMs) await sleep(step.sleepMs)
    else if (step.invoke) results.push(await invoke(step.id, step.invoke))
    else if (step.parallel) {
      const running = []
      for (const item of step.parallel) {
        running.push(invoke(item.id, item.invoke))
        if (step.staggerMs) await sleep(step.staggerMs)
      }
      results.push(...await Promise.all(running))
    }
  }
  runtime.close()
  return {
    ok: true, registrations, results,
    messages: host.messages.map((message) => ({ userId: message.userId, channelId: message.channelId, text: message.text, ...(message.icMode ? { icMode: message.icMode } : {}) })),
    events: host.events,
    frames: host.frames,
  }
}

let checkerPath: string | null | undefined
const goChecker = () => {
  if (checkerPath !== undefined) return checkerPath
  const out = path.join(tmp(), process.platform === 'win32' ? 'checker.exe' : 'checker')
  const build = spawnSync('go', ['build', '-o', out, './tools/channel-app-checker'], { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=readonly' } })
  if (build.error || build.status !== 0) {
    if ((build.error as any)?.code === 'ENOENT') { checkerPath = null; return null }
    throw new Error(`go build checker failed: ${build.stderr || build.error}`)
  }
  checkerPath = out
  return out
}

const runGoja = (source: string, cases?: unknown): Report => {
  const dir = tmp()
  const worker = path.join(dir, 'worker.js')
  fs.writeFileSync(worker, source)
  const args = [worker]
  if (cases) {
    fs.writeFileSync(path.join(dir, 'cases.json'), JSON.stringify(cases))
    args.unshift('-cases', path.join(dir, 'cases.json'))
  }
  const result = spawnSync(goChecker()!, args, { encoding: 'utf8', timeout: 60_000 })
  return JSON.parse(result.stdout)
}

test('Node adapter and Goja produce the same contract results', async (t) => {
  const node = await runNode(WORKER, CASES)
  const byId = Object.fromEntries((node.results || []).map((result) => [result.id, result]))
  // Node-side expectations (they hold for Goja through the deep comparison).
  assert.deepEqual(byId.echo.value, { input: { n: 1 }, kind: 'foreground', source: 'rpc', channelId: 'C1', user: { id: 'A' }, instance: { ...CASES.instance }, frozen: true })
  assert.equal((byId['echo-bg'].value as any).channelId, 'C1', 'background work of a channel instance runs in its owner channel')
  assert.equal((byId['echo-bg'].value as any).user, null)
  assert.deepEqual(byId.globals.value, { require: 'undefined', process: 'undefined', module: 'undefined', wasm: 'undefined', initHostError: 'NOT_SUPPORTED', initTimerError: 'NOT_SUPPORTED', current: true })
  assert.equal(byId.registerLate.value, 'NOT_SUPPORTED')
  assert.deepEqual((byId.cas.value as any).conflict, { code: 'REVISION_CONFLICT', details: { currentRevision: 1 }, name: 'SealChatError' })
  assert.equal(byId.denied.code, 'CAPABILITY_DENIED')
  assert.equal(byId.missing.code, 'NOT_FOUND')
  assert.deepEqual(byId['hold-A'].value, { who: 'A', user: 'A', sent: { userId: 'A', channelId: 'C1', text: 'from A' } })
  assert.deepEqual(byId.lateResult.value, { lastLate: null, lateError: 'SESSION_EXPIRED' })
  assert.equal(byId['send-revoked'].code, 'SESSION_EXPIRED')
  assert.equal(byId['send-badmode'].code, 'INVALID_PARAMS')
  assert.equal(byId['send-bg'].code, 'USER_CONTEXT_REQUIRED')
  assert.deepEqual(byId.timerResult.value, { timerResult: 'USER_CONTEXT_REQUIRED', kind: 'background', source: 'timer', user: null })
  assert.deepEqual(byId.events.value, ['second', { kind: 'background', source: 'event', channelId: 'C2', user: null, payload: { total: 7 }, send: 'USER_CONTEXT_REQUIRED' }])
  assert.deepEqual(byId.rest.value, { kind: 'external', user: null, input: { q: 1 } })
  assert.equal(byId['rest-fg'].code, 'INVALID_PARAMS')
  assert.deepEqual(byId.ws.value, { connection: 'conn1', kind: 'external', user: null, big: 'PAYLOAD_TOO_LARGE', notText: 'INVALID_PARAMS', badClose: 'INVALID_PARAMS' })
  assert.deepEqual(node.frames, [{ connectionId: 'conn1', data: 'echo:hi' }, { connectionId: 'conn1', close: 4000 }])
  assert.equal(byId['fg-nolease'].code, 'USER_CONTEXT_REQUIRED')
  assert.equal(byId['bg-user'].code, 'INVALID_PARAMS')
  assert.deepEqual([byId.throwPublic.code, byId.throwPublic.details], ['REVISION_CONFLICT', { currentRevision: 3 }])
  assert.deepEqual([byId.throwPrivate.code, byId.throwString.code, byId.rejectEmpty.code], ['APP_ERROR', 'APP_ERROR', 'APP_ERROR'])
  assert.equal(byId.fn.value, null)
  assert.equal(byId.bigint.code, 'INVALID_PARAMS')
  assert.equal((byId.medium.value as string).length, 70000)
  assert.equal(byId.huge.code, 'PAYLOAD_TOO_LARGE')
  assert.equal(byId.evalOk.value, 43)
  assert.equal(byId.spin.code, 'TIMEOUT')
  assert.equal(byId['after-fault'].code, 'TIMEOUT', 'a faulted runtime rejects later work with its fault')
  assert.deepEqual(node.messages, [{ userId: 'A', channelId: 'C1', text: 'from A' }, { userId: 'B', channelId: 'C1', text: 'ok', icMode: 'ooc' }])

  if (goChecker() === null) { t.skip('go toolchain not available; Goja half not run'); return }
  const goja = runGoja(WORKER, CASES)
  assert.equal(goja.ok, true, JSON.stringify(goja.error))
  assert.deepEqual(normalize(goja.registrations), normalize(node.registrations))
  const gojaById = Object.fromEntries((goja.results || []).map((result) => [result.id, result]))
  for (const result of node.results || []) {
    const other = gojaById[result.id]
    assert.ok(other, `goja result ${result.id}`)
    assert.deepEqual(normalize({ ok: other.ok, value: other.value ?? undefined, code: other.code, details: other.details }), normalize({ ok: result.ok, value: result.value ?? undefined, code: result.code, details: result.details }), `step ${result.id}`)
  }
  assert.deepEqual(goja.messages, node.messages)
  assert.deepEqual(goja.events, node.events)
  assert.deepEqual(goja.frames, node.frames)
})

test('Node adapter and Goja reject the same broken workers', () => {
  const broken = {
    syntax: 'sealchat.rpc.handle(',
    duplicate: "sealchat.rpc.handle('a', () => 1); sealchat.rpc.handle('a', () => 2)",
    badName: "sealchat.rpc.handle('1bad', () => 1)",
    notFunction: "sealchat.rpc.handle('a', 1)",
    initThrow: "throw new Error('init failed')",
    initSpin: 'for (;;) {}',
    badRoute: "sealchat.external.rest('GET', '/../x', () => 1)",
    wsNoMessage: "sealchat.external.ws('/x', {})",
    esm: 'export const x = 1',
  }
  const codes: Record<string, string> = {}
  for (const [name, source] of Object.entries(broken)) {
    try { validateBackend(source); codes[name] = 'ok' } catch (error) { codes[name] = (error as BackendError).code }
  }
  const expected: Record<string, string> = { syntax: 'INVALID_PARAMS', duplicate: 'INVALID_PARAMS', badName: 'INVALID_PARAMS', notFunction: 'INVALID_PARAMS', initThrow: 'INVALID_PARAMS', initSpin: 'TIMEOUT', badRoute: 'INVALID_PARAMS', wsNoMessage: 'INVALID_PARAMS', esm: 'INVALID_PARAMS' }
  assert.deepEqual(codes, expected)
  if (goChecker() === null) return
  for (const [name, source] of Object.entries(broken)) {
    const goja = runGoja(source)
    assert.equal(goja.ok ? 'ok' : goja.error?.code, codes[name], name)
  }
  // Known difference: Goja rejects import() when parsing, Node only rejects
  // the returned promise at run time. Neither loads a module; the Goja
  // checker is the authority for "Goja compatible".
  assert.equal(runGoja("import('node:fs')").error?.code, 'INVALID_PARAMS')
})

test('a sourceMappingURL never makes the Node adapter read a file', () => {
  const dir = tmp()
  const fifo = path.join(dir, 'probe.map')
  const made = spawnSync('mkfifo', [fifo])
  if (made.status !== 0) return
  const comment = `//# sourceMappingURL=file://${fifo}`
  // Opening the FIFO for reading would block; reaching the assertions means
  // the adapter never touched it (compile, eval and new Function included).
  const source = `sealchat.rpc.handle('probe', () => { eval('1\\n${comment}'); new Function('${comment}'); try { null.x } catch (error) { return String(error.stack).length > 0 } })\n${comment}\n`
  const runtime = new NodeBackendRuntime(source, new MemoryBackendHost(), { id: 'I', appId: 'a', scope: 'world', worldId: 'W', generation: 'g' })
  return runtime.invoke({ kind: 'background', target: { type: 'rpc', name: 'probe' } }).then((value) => {
    assert.equal(value, true)
    runtime.close()
  })
})

test('Dev Runtime backend.call runs as the calling user and dies with the session', async () => {
  const server = createDevServer({ seed: 7 })
  const world = server.createWorld({ id: 'W' })
  const channel = world.createChannel({ id: 'C1' })
  const other = world.createChannel({ id: 'C2' })
  const manifest = {
    schemaVersion: 1, kind: 'sealchat-channel-app', id: 'dice', name: 'Dice',
    frontend: { entry: 'frontend/index.html', capabilities: ['context.read', 'events.publish', 'backend.call'] },
    backend: { entry: 'backend/worker.js', subscriptions: ['dice.rolled'], capabilities: ['messages.send', 'storage.write', 'storage.read', 'events.subscribe'] },
    configSchema: { sides: { type: 'number', required: true } },
  } as any
  const worker = String.raw`
    const seen = []
    sealchat.rpc.handle('roll', async (ctx, input) => {
      const sides = await sealchat.config.get('sides')
      const sent = await sealchat.messages.send({ text: 'rolled d' + sides + ' for ' + input.label })
      await sealchat.storage.set('last', { by: ctx.executionUser.id })
      return { user: ctx.executionUser.id, channelId: ctx.channelId, sent: sent.userId }
    })
    let release = null
    sealchat.rpc.handle('slow', () => new Promise((resolve) => { release = resolve }).then(() => sealchat.messages.send({ text: 'late' })))
    sealchat.events.on('dice.rolled', (ctx, payload) => { seen.push({ kind: ctx.kind, user: ctx.executionUser, payload }) })
    sealchat.rpc.handle('seen', () => seen)
  `
  const app = world.installApp(manifest, { approve: 'all', backend: worker })
  assert.equal(app.backendStatus, 'config-required')
  const instance = channel.installInstance(app, { scope: 'world' })
  const alice = channel.connect({ userId: 'alice', role: 'owner' })
  const bob = channel.connect({ userId: 'bob', role: 'member' })
  const a = alice.openApp(instance)
  const b = bob.openApp(instance)
  assert.ok(a.client.capabilities.includes('backend.call'))
  const code = async (pending: Promise<unknown>) => { try { await pending; return 'ok' } catch (error: any) { return error.code } }
  assert.equal(await code(server.run(a.client.backend.call('roll', { label: 'x' }))), 'CONFIG_REQUIRED')
  app.configure({ config: { sides: 20 } })
  assert.equal(app.backendStatus, 'enabled')

  const [ra, rb] = await Promise.all([server.run(a.client.backend.call('roll', { label: 'a' })), server.run(b.client.backend.call('roll', { label: 'b' }))])
  assert.deepEqual(ra, { user: 'alice', channelId: 'C1', sent: 'alice' })
  assert.deepEqual(rb, { user: 'bob', channelId: 'C1', sent: 'bob' })
  assert.deepEqual(server.messages.map((message) => [message.userId, message.text, message.viaInstanceId]), [['alice', 'rolled d20 for a', instance.id], ['bob', 'rolled d20 for b', instance.id]])

  // A frontend event reaches the subscribed backend without a user.
  await server.run(a.client.events.publish('dice.rolled', { total: 3 }))
  await server.flush()
  assert.deepEqual(await server.run(b.client.backend.call('seen')), [{ kind: 'background', user: null, payload: { total: 3 } }])

  // Switching channel closes the session: the in-flight call is cancelled
  // and its lease can no longer send as bob.
  const slow = code(b.client.backend.call('slow'))
  await server.flush()
  bob.switchChannel(other)
  await server.flush()
  assert.equal(await slow, 'SESSION_EXPIRED')
  assert.equal(server.messages.length, 2)
  assert.equal(server.backendLeases.size, 0)

  // Approval changes restart the backend in a new generation.
  const generation = app.generation
  app.approve(['context.read', 'backend.call'])
  assert.notEqual(app.generation, generation)
  const a2 = alice.openApp(instance)
  assert.equal(await code(server.run(a2.client.backend.call('roll', { label: 'c' }))), 'CAPABILITY_DENIED')
  server.close()
})

test('external-sync example runs the same on Node and Goja', async (t) => {
  const worker = fs.readFileSync(path.join(process.cwd(), 'templates/channel-app/external-sync/backend/worker.js'), 'utf8')
  const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'templates/channel-app/external-sync/manifest.json'), 'utf8'))
  const rest = (id: string, method: string, body: unknown = null) => ({ id, invoke: { kind: 'external', target: { type: 'external.rest', method, path: '/status' }, input: { method, path: '/status', query: {}, channelId: null, contentType: body === null ? '' : 'application/json', body } } })
  const ws = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, invoke: { kind: 'external', target: { type: 'external.ws', name, path: '/live' }, input: { connectionId: 'c1', path: '/live', ...extra } } })
  const cases = {
    instance: { id: 'I1', appId: manifest.id, scope: 'world', worldId: 'W1', generation: 'g1' },
    host: { config: {}, secrets: {}, capabilities: manifest.backend.capabilities },
    steps: [
      rest('get-empty', 'GET'),
      ws('open', 'open'),
      rest('put', 'PUT', { text: 'hello', source: 'rest', userId: 'A' }),
      rest('put-invalid', 'PUT', { text: '' }),
      rest('put-stale', 'PUT', { text: 'late', ifRevision: 0 }),
      ws('set', 'message', { data: JSON.stringify({ type: 'set', text: 'from ws' }) }),
      ws('whoami', 'message', { data: JSON.stringify({ type: 'whoami', userId: 'A' }) }),
      ws('garbage', 'message', { data: 'not json' }),
      ws('bye', 'message', { data: JSON.stringify({ type: 'bye' }) }),
      ws('closed', 'close', { code: 4000, reason: 'bye' }),
      rest('put-after-close', 'PUT', { text: 'quiet' }),
      { id: 'fg', invoke: { kind: 'foreground', target: { type: 'external.rest', method: 'GET', path: '/status' }, userId: 'A', lease: 'LA', input: {} } },
    ],
  }
  const node = await runNode(worker, cases as any)
  assert.equal(node.ok, true, JSON.stringify(node.error))
  const registrations = node.registrations as any
  assert.deepEqual([registrations.externalRest, registrations.externalWs], [[{ method: 'GET', path: '/status' }, { method: 'PUT', path: '/status' }], ['/live']])
  const byId = Object.fromEntries((node.results || []).map((result) => [result.id, result]))
  assert.deepEqual(byId['get-empty'].value, { status: 200, body: { status: { text: '', source: null, revision: 0 }, channelId: null }, headers: { etag: '"0"' } })
  assert.deepEqual(byId.put.value, { status: 200, body: { status: { text: 'hello', source: 'rest', revision: 1 }, executionUser: null } })
  assert.equal((byId['put-invalid'].value as any).status, 400)
  assert.deepEqual([byId['put-stale'].code, byId['put-stale'].details], ['REVISION_CONFLICT', { currentRevision: 1 }])
  assert.equal(byId.fg.code, 'INVALID_PARAMS', 'external handlers never run as a user')
  assert.deepEqual(node.messages, [], 'no external execution sent a message')
  const frames = (node.frames || []) as Array<{ connectionId: string; data?: string; close?: number }>
  const messages = frames.filter((frame) => frame.data).map((frame) => JSON.parse(frame.data!))
  assert.deepEqual(messages.map((message) => message.type), ['hello', 'status', 'status', 'whoami', 'error'])
  assert.deepEqual(messages[3], { type: 'whoami', executionUser: null, kind: 'external', messagesSend: 'USER_CONTEXT_REQUIRED' })
  assert.deepEqual(frames.at(-1), { connectionId: 'c1', close: 4000 })
  assert.equal(frames.filter((frame) => frame.data?.includes('quiet')).length, 0, 'a closed connection gets no broadcast')

  if (goChecker() === null) { t.skip('go toolchain not available; Goja half not run'); return }
  const goja = runGoja(worker, cases)
  assert.equal(goja.ok, true, JSON.stringify(goja.error))
  assert.deepEqual(normalize(goja.registrations), normalize(node.registrations))
  const gojaById = Object.fromEntries((goja.results || []).map((result) => [result.id, result]))
  for (const result of node.results || []) {
    const other = gojaById[result.id]
    assert.ok(other, `goja result ${result.id}`)
    assert.deepEqual(normalize({ ok: other.ok, value: other.value ?? undefined, code: other.code, details: other.details }), normalize({ ok: result.ok, value: result.value ?? undefined, code: result.code, details: result.details }), `step ${result.id}`)
  }
  assert.deepEqual(goja.frames || [], node.frames)
  assert.deepEqual(goja.messages || [], node.messages)
})
