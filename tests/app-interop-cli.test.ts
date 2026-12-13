// sealchat app interop commands against a mock SealChat MCP endpoint: tool
// selection by method access, write confirmation, JSON error envelope for
// APP_AMBIGUOUS, and APP_INTEROP_NOT_SUPPORTED on an older server.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const repoRoot = path.resolve(process.cwd())
const cliBin = path.join(repoRoot, 'dist/cli/bin.mjs')
const KEY = 'sc_mcp_dev.topsecret'

function runCli(args: string[], input?: string): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sealchat-interop-home-'))
    const child = spawn(process.execPath, [cliBin, ...args], {
      cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home, SEALCHAT_CONFIG_DIR: path.join(home, '.sealchat') },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error(`CLI timed out: ${args.join(' ')}`)) }, 30_000)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code ?? -1, stdout, stderr }) })
    child.stdin.end(input ?? '')
  })
}

const describe = (instanceId: string) => ({
  appId: 'demo.character', instanceId, name: '第一小队', scope: 'world', channelId: null, apiVersion: '1.2.0', resolvedBy: 'explicit',
  exports: {
    rpc: [
      { name: 'character.get', access: 'read', approved: true, allowed: true, inputSchema: { type: 'object' } },
      { name: 'character.damage', access: 'write', approved: true, allowed: true },
    ],
    storage: [{ prefix: 'public/', access: 'read' }],
    events: [{ topic: 'character.changed' }],
  },
  caller: { type: 'mcp', canWrite: true },
})

function startServer(options: { interop: boolean }) {
  const calls: Array<{ name: string; args: any }> = []
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    if (req.headers.authorization !== `Bearer ${KEY}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 'invalid_key', message: 'bad key' }))
      return
    }
    const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const reply = (result: any) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }))
    }
    const ok = (payload: any) => reply({ structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] })
    const fail = (payload: any) => reply({ isError: true, structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] })
    if (rpc.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} } })
    if (rpc.method === 'tools/list') {
      const tools = [{ name: 'sealchat_me' }, { name: 'channel_app_read' }]
      if (options.interop) tools.push({ name: 'channel_app_interop_read' }, { name: 'channel_app_interop_write' })
      return reply({ tools })
    }
    if (rpc.method !== 'tools/call') return reply({})
    const { name, arguments: args } = rpc.params
    calls.push({ name, args })
    if (!options.interop && name.startsWith('channel_app_interop')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32602, message: `tool ${name} not found` } }))
      return
    }
    const op = args.operation
    if (name === 'channel_app_interop_read' && (op === 'resolve' || op === 'describe' || op === 'call') && args.appId === 'demo.character' && !args.instanceId) {
      return fail({ code: 'APP_AMBIGUOUS', message: 'Multiple accessible instances found', details: { appId: 'demo.character', candidates: [{ instanceId: 'ins_001', name: '第一小队' }, { instanceId: 'ins_002', name: '第二小队' }] } })
    }
    if (op === 'list') return ok({ items: [{ appId: 'demo.character', status: 'ambiguous', apiVersion: '1.2.0', instances: [{ appId: 'demo.character', instanceId: 'ins_001', name: '第一小队', scope: 'world', channelId: null }] }] })
    if (op === 'describe') return ok(describe(args.instanceId))
    if (op === 'call') return ok({ result: { tool: name, method: args.method, params: args.params ?? null, requestId: args.requestId ?? null } })
    if (op === 'storage_set') return ok({ key: args.key, value: args.value, revision: args.ifRevision + 1 })
    if (op === 'storage_list') return ok({ items: [{ key: 'public/a', revision: 1 }], nextCursor: null })
    if (op === 'binding_set') return ok({ alias: args.alias, level: args.level || 'personal', target: { appId: args.appId, instanceId: args.instanceId } })
    return ok({ op })
  })
  return new Promise<{ url: string; calls: typeof calls; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as any).port
      resolve({ url: `http://127.0.0.1:${port}`, calls, close: () => new Promise((done) => server.close(() => done())) })
    })
  })
}

test('app interop commands use the interop MCP tools as the key owner', async () => {
  const server = await startServer({ interop: true })
  const base = ['--url', server.url, '--key', KEY, '--world', 'W', '--json']
  try {
    const ambiguous = await runCli(['app', 'resolve', 'demo.character', ...base])
    assert.equal(ambiguous.status, 1)
    const envelope = JSON.parse(ambiguous.stderr)
    assert.equal(envelope.ok, false)
    assert.equal(envelope.error.code, 'APP_AMBIGUOUS')
    assert.deepEqual(envelope.error.details.candidates.map((c: any) => c.instanceId), ['ins_001', 'ins_002'])

    const instances = await runCli(['app', 'instances', 'demo.character', ...base])
    assert.equal(instances.status, 0, instances.stderr)
    assert.equal(JSON.parse(instances.stdout).items[0].instanceId, 'ins_001')

    const inspect = await runCli(['app', 'inspect', 'demo.character', '--instance', 'ins_001', ...base])
    assert.equal(inspect.status, 0, inspect.stderr)
    assert.equal(JSON.parse(inspect.stdout).exports.rpc[0].name, 'character.get')

    // A read method goes through the read tool; params from stdin.
    const readCall = await runCli(['app', 'call', 'demo.character', 'character.get', '--instance', 'ins_001', '--params-file', '-', ...base], '{"id":"123"}')
    assert.equal(readCall.status, 0, readCall.stderr)
    assert.deepEqual(JSON.parse(readCall.stdout).result, { tool: 'channel_app_interop_read', method: 'character.get', params: { id: '123' }, requestId: null })

    // A write method needs explicit confirmation outside a TTY.
    const unconfirmed = await runCli(['app', 'call', 'demo.character', 'character.damage', '--instance', 'ins_001', '--params', '{"amount":5}', ...base])
    assert.equal(unconfirmed.status, 1)
    assert.equal(JSON.parse(unconfirmed.stderr).error.code, 'CONFIRMATION_REQUIRED')
    assert.equal(server.calls.some((c) => c.name === 'channel_app_interop_write'), false)
    const writeCall = await runCli(['app', 'call', 'demo.character', 'character.damage', '--instance', 'ins_001', '--params', '{"amount":5}', '--request-id', 'req-1', '--yes', ...base])
    assert.equal(writeCall.status, 0, writeCall.stderr)
    assert.deepEqual(JSON.parse(writeCall.stdout).result, { tool: 'channel_app_interop_write', method: 'character.damage', params: { amount: 5 }, requestId: 'req-1' })

    const set = await runCli(['app', 'storage', 'set', 'demo.character', 'shared/x', '--instance', 'ins_001', '--value', '{"hp":15}', '--if-revision', '0', '--request-id', 'storage-1', '--yes', ...base])
    assert.equal(set.status, 0, set.stderr)
    assert.equal(server.calls.find(c => c.args.operation === 'storage_set')?.args.requestId, 'storage-1')
    assert.deepEqual(JSON.parse(set.stdout), { key: 'shared/x', value: { hp: 15 }, revision: 1 })
    const missingRevision = await runCli(['app', 'storage', 'delete', 'demo.character', 'shared/x', '--yes', ...base])
    assert.equal(missingRevision.status, 1)
    assert.match(missingRevision.stderr, /--if-revision/)
    const list = await runCli(['app', 'storage', 'list', 'demo.character', '--instance', 'ins_001', '--prefix', 'public/', '--limit', '10', ...base])
    assert.equal(list.status, 0, list.stderr)
    const listArgs = server.calls.filter((c) => c.args.operation === 'storage_list').pop()!.args
    assert.deepEqual({ prefix: listArgs.prefix, limit: listArgs.limit, tool: server.calls.filter((c) => c.args.operation === 'storage_list').pop()!.name }, { prefix: 'public/', limit: 10, tool: 'channel_app_interop_read' })

    const binding = ['app', 'binding', 'set', 'character', 'demo.character', '--source-instance', 'SRC', '--instance', 'ins_002', ...base]
    assert.equal((await runCli(binding)).status, 1)
    assert.equal(server.calls.some(c => c.args.operation === 'binding_set'), false)
    const bind = await runCli([...binding, '--yes'])
    assert.equal(bind.status, 0, bind.stderr)
    assert.deepEqual(server.calls.filter((c) => c.args.operation === 'binding_set').pop()!.args, { operation: 'binding_set', worldId: 'W', sourceInstanceId: 'SRC', alias: 'character', appId: 'demo.character', instanceId: 'ins_002' })

    // The key never reaches tool arguments or output.
    assert.equal(JSON.stringify(server.calls).includes(KEY), false)
  } finally {
    await server.close()
  }
})

test('older server without interop tools reports APP_INTEROP_NOT_SUPPORTED', async () => {
  const server = await startServer({ interop: false })
  try {
    const result = await runCli(['app', 'resolve', 'demo.character', '--url', server.url, '--key', KEY, '--world', 'W', '--json'])
    assert.equal(result.status, 1)
    assert.equal(JSON.parse(result.stderr).error.code, 'APP_INTEROP_NOT_SUPPORTED')
    // No fallback to other tools (no External Token / admin path).
    assert.deepEqual([...new Set(server.calls.map((c) => c.name))], ['channel_app_interop_read'])
  } finally {
    await server.close()
  }
})
