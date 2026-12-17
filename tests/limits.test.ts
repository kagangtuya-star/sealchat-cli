import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { defaultBackendLimits, normalizeBackendLimits, validateBackend, NodeBackendRuntime, MemoryBackendHost, type BackendLimits } from '../packages/dev-runtime/src/backend'
import { ChannelEmbedClient } from '../packages/sdk/src/frontend'
import { createDevServer } from '../packages/dev-runtime/src/index'
import { readBackendLimits } from '../packages/app-tools/src/build'
import { packApp } from '../packages/app-tools/src/pack'
// @ts-ignore -- existing tool dependency resolver
import { repoRoot } from '../scripts/deps.mjs'

const instance = { id: 'I', appId: 'limits', scope: 'channel' as const, worldId: 'W', ownerChannelId: 'C', generation: 'g' }
const invoke = (name: string, input: unknown) => ({ kind: 'foreground' as const, target: { type: 'rpc' as const, name }, userId: 'A', lease: 'L', input })
const worker = `sealchat.rpc.handle('spin', (ctx, ms) => { const until = Date.now() + ms; while (Date.now() < until) {} return 'ok' }); sealchat.rpc.handle('echo', (ctx, input) => input)`

test('Node defaults, invalid fallback and deployment overrides match worker policy', () => {
  const defaults = defaultBackendLimits()
  assert.equal(defaults.maxSourceBytes, 5 << 20)
  assert.equal(defaults.sliceBudgetMs, 2000)
  assert.equal(defaults.sliceBurstMs, 3000)
  for (const value of [-1, 0, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER]) {
    const invalid = Object.fromEntries(Object.keys(defaults).map(key => [key, value]))
    assert.deepEqual(normalizeBackendLimits(invalid), defaults)
  }
  assert.deepEqual(normalizeBackendLimits({ sliceBudgetMs: 1200 }), { ...defaults, sliceBudgetMs: 1200, sliceBurstMs: 0 })
})

test('source and payload overrides cross former fixed caps in Node, pack and Goja', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-limits-'))
  try {
    fs.mkdirSync(path.join(dir, 'backend'))
    fs.mkdirSync(path.join(dir, 'frontend'))
    const source = worker + '\n//' + 'x'.repeat((6 << 20) - Buffer.byteLength(worker) - 3)
    const workerFile = path.join(dir, 'backend/worker.js')
    fs.writeFileSync(workerFile, source)
    const limitsFile = path.join(dir, 'limits.json')
    fs.writeFileSync(limitsFile, JSON.stringify({ channelApp: { maxSourceBytes: 6 << 20, maxPayloadBytes: 256 << 10, sliceBudgetMs: 1200 } }))
    const limits = readBackendLimits(limitsFile)
    assert.throws(() => validateBackend(source), { code: 'PAYLOAD_TOO_LARGE' })
    assert.deepEqual(validateBackend(source, limits).rpc, ['echo', 'spin'])
    assert.throws(() => validateBackend(source + 'x', limits), { code: 'PAYLOAD_TOO_LARGE' })
    const manifest = { schemaVersion: 1, kind: 'sealchat-channel-app', id: 'limits', name: 'Limits', frontend: { entry: 'frontend/index.html', capabilities: ['backend.call'] }, backend: { entry: 'backend/worker.js' } }
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest))
    fs.writeFileSync(path.join(dir, 'frontend/index.html'), '<!doctype html><title>limits</title>')
    await assert.rejects(packApp(dir), /exceeds 5242880 bytes/)
    assert.ok((await packApp(dir, { limits })).entries.includes('backend/worker.js'))
    const runtime = new NodeBackendRuntime(source, new MemoryBackendHost(), instance, { limits })
    try { assert.equal(await runtime.invoke(invoke('echo', 'x'.repeat(200000))), 'x'.repeat(200000)) } finally { runtime.close() }
    const server = createDevServer({ backendLimits: limits })
    try {
      const world = server.createWorld({ id: 'W' })
      const channel = world.createChannel({ id: 'C' })
      const app = world.installApp({ manifest }, { approve: 'all', backend: source })
      const session = channel.connect({ userId: 'A', role: 'owner' }).openApp(channel.installInstance(app, { scope: 'channel' }))
      assert.equal(await server.run(session.client.backend.call('echo', 'x'.repeat(200000))), 'x'.repeat(200000))
    } finally { server.close() }
    const cases = path.join(dir, 'cases.json')
    fs.writeFileSync(cases, JSON.stringify({ instance, steps: [{ id: 'echo', invoke: invoke('echo', 'x'.repeat(200000)) }] }))
    const result = spawnSync('go', ['run', './tools/channel-app-checker', '-limits', limitsFile, '-cases', cases, workerFile], {
      cwd: repoRoot, encoding: 'utf8', env: { ...process.env, GOPROXY: 'off', GOSUMDB: 'off', GOFLAGS: '-mod=readonly' },
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const report = JSON.parse(result.stdout)
    assert.equal(report.results[0].value.length, 200000)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('continuous execution boundaries match Node and Goja under default and overridden budgets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-budget-'))
  try {
    const workerFile = path.join(dir, 'worker.js')
    fs.writeFileSync(workerFile, worker)
    for (const [limits, ms, code] of [
      [{}, 500, undefined],
      [{ sliceBudgetMs: 40 }, 200, 'TIMEOUT'],
      [{ sliceBudgetMs: 40, sliceBurstMs: 300 }, 120, undefined],
      [{ sliceBudgetMs: 40, sliceBurstMs: 60 }, 250, 'TIMEOUT'],
      [{ callTimeoutMs: 40 }, 200, 'TIMEOUT'],
      [{ sliceBudgetMs: 1500 }, 900, undefined],
    ] as Array<[Partial<BackendLimits>, number, string | undefined]>) {
      const runtime = new NodeBackendRuntime(worker, new MemoryBackendHost(), instance, { limits })
      try {
        if (code) await assert.rejects(runtime.invoke(invoke('spin', ms)), { code })
        else assert.equal(await runtime.invoke(invoke('spin', ms)), 'ok')
      } finally { runtime.close() }
      const cases = path.join(dir, 'cases.json')
      fs.writeFileSync(cases, JSON.stringify({ instance, limits, steps: [{ id: 'spin', invoke: invoke('spin', ms) }] }))
      const result = spawnSync('go', ['run', './tools/channel-app-checker', '-cases', cases, workerFile], {
        cwd: repoRoot, encoding: 'utf8', env: { ...process.env, GOPROXY: 'off', GOSUMDB: 'off', GOFLAGS: '-mod=readonly' },
      })
      assert.equal(result.status, 0, result.stderr || result.stdout)
      assert.equal(JSON.parse(result.stdout).results[0].code, code)
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('SDK backend calls have no independent default cutoff, explicit waits and session cleanup work', async () => {
  let last: any
  const transport = { onmessage: null, postMessage(value: unknown) { last = value }, close() {} }
  const client = new ChannelEmbedClient(transport, 'S', 1)
  const originalTimer = globalThis.setTimeout
  const delays: number[] = []
  globalThis.setTimeout = ((fn: (...args: any[]) => void, delay?: number, ...args: any[]) => { delays.push(delay || 0); return originalTimer(fn, delay, ...args) }) as typeof setTimeout
  try {
    const pending = client.backend.call('echo')
    assert.deepEqual(delays, [])
    client.close()
    await assert.rejects(pending, { code: 'SESSION_EXPIRED' })
    const explicit = new ChannelEmbedClient(transport, 'S2', 1)
    await assert.rejects(explicit.backend.call('echo', {}, { timeoutMs: 5 }), { code: 'TIMEOUT' })
    assert.equal(last.method, 'backend.call')
    assert.equal(delays[0], 5)
    explicit.close()
  } finally { globalThis.setTimeout = originalTimer }
})
