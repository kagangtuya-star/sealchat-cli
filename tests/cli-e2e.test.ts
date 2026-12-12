import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const repoRoot = path.resolve(process.cwd())
const cliBin = path.join(repoRoot, 'dist/cli/bin.mjs')

function runCli(args: string[], options: { cwd?: string; env?: Record<string, string>; input?: string } = {}): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliBin, ...args], {
      cwd: options.cwd || repoRoot,
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`CLI timed out: ${args.join(' ')}`))
    }, 60_000)
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (err) => { clearTimeout(timer); reject(err) })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ status: code ?? -1, stdout, stderr })
    })
    if (options.input !== undefined) {
      child.stdin.end(options.input)
    } else {
      child.stdin.end()
    }
  })
}

function startFullMockSealChat() {
  const events: string[] = []
  const toolCalls: Array<{ name: string; args: any }> = []
  let layoutRevision = 0

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const raw = Buffer.concat(chunks)

    if (req.headers.authorization !== 'Bearer sc_mcp_dev.topsecret') {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 'invalid_key', message: 'bad key' }))
      return
    }

    if (url.pathname === '/api/v1/mcp/uploads') {
      events.push(`upload:${url.searchParams.get('profile')}`)
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'upl_zip_42', filename: 'bundle.zip', size: raw.length, mimeType: 'application/zip', isTemp: true }))
      return
    }

    if (url.pathname === '/mcp') {
      const rpc = JSON.parse(raw.toString('utf8'))
      const ok = (payload: any) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] },
          }),
        )
      }

      if (rpc.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } }))
        return
      }
      if (rpc.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                { name: 'sealchat_me', description: 'Current actor', annotations: { readOnlyHint: true } },
                { name: 'sealchat_capabilities', description: 'Scopes & limits', annotations: { readOnlyHint: true } },
                { name: 'world_list', description: 'List worlds', annotations: { readOnlyHint: true } },
                { name: 'channel_list', description: 'List channels', annotations: { readOnlyHint: true } },
                { name: 'channel_app_read', description: 'Read channel apps', annotations: { readOnlyHint: true } },
                {
                  name: 'channel_app_manage',
                  description: 'Manage channel apps',
                  annotations: { readOnlyHint: false },
                  inputSchema: {
                    oneOf: [
                      {
                        type: 'object',
                        required: ['operation', 'worldId'],
                        properties: { operation: { const: 'world_install' }, worldId: { type: 'string' } },
                      },
                    ],
                  },
                },
                { name: 'workbench_read', description: 'Read workbench', annotations: { readOnlyHint: true } },
                { name: 'workbench_edit', description: 'Edit workbench', annotations: { readOnlyHint: false } },
              ],
            },
          }),
        )
        return
      }

      if (rpc.method === 'tools/call') {
        const { name, arguments: args } = rpc.params
        events.push(`tool:${name}:${args?.operation || '-'}`)
        toolCalls.push({ name, args })
        switch (name) {
          case 'sealchat_me':
            return ok({ userId: 'u_admin', username: 'GM', keyId: 'dev' })
          case 'sealchat_capabilities':
            return ok({ scopes: ['file:write', 'channel_app:read', 'channel_app:write', 'workbench:read', 'workbench:write'] })
          case 'world_list':
            return ok({ items: [{ id: 'W1', name: 'Test World', role: 'owner' }] })
          case 'channel_list':
            return ok({ items: [{ id: 'C1', name: 'Lobby', displayMode: 'chat' }] })
          case 'file_upload_info':
            return ok({ path: `/api/v1/mcp/uploads?profile=${args?.profile || 'attachment'}`, method: 'POST', field: 'file', maxBytes: 33554432 })
          case 'channel_app_read':
            return ok({
              templates: [],
              runtimeLimits: { maxSourceBytes: 5242880, sliceBudgetMs: 800, initBudgetMs: 2000, callTimeoutMs: 30000, maxPayloadBytes: 131072 },
              packageLimits: { zipMaxBytes: 33554432 },
            })
          case 'channel_app_manage':
            return ok({
              sourceAction: 'imported',
              instanceAction: 'created',
              worldAppId: 'wa_101',
              instanceId: 'inst_202',
              instance: { id: 'inst_202', name: 'My Counter' },
              warnings: [],
            })
          case 'workbench_read':
            return ok({ item: { displayMode: 'chat', layoutRevision, layout: { version: 1, grid: { columns: 24, rows: 12, gap: 8 }, panels: [] } } })
          case 'workbench_edit':
            if ((args?.operation === 'patch_layout' || args?.operation === 'save_layout') && !args?.dryRun) {
              layoutRevision += 1
            }
            return ok({ ok: true, worldId: args.worldId, channelId: args.channelId, layoutRevision, displayMode: args.displayMode || 'workbench', dryRun: Boolean(args.dryRun) })
          default:
            return ok({ ok: true })
        }
      }
    }

    res.writeHead(404)
    res.end('not found')
  })

  return new Promise<{ url: string; events: string[]; toolCalls: Array<{ name: string; args: any }>; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as any
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        events,
        toolCalls,
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

test('End-to-end CLI: init workspace, docs discovery, app create/test/pack, auth login, mcp & deploy with workbench mount', async () => {
  const mock = await startFullMockSealChat()
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sealchat-cli-e2e-'))
  const configDir = path.join(tmpRoot, '.sealchat-home')
  const wsDir = path.join(tmpRoot, 'my-workspace')
  const env = { SEALCHAT_CONFIG_DIR: configDir, SEALCHAT_URL: '', SEALCHAT_MCP_KEY: '', SEALCHAT_TOKEN: '' }

  try {
    // 1. init workspace
    const initRes = await runCli(['init', wsDir, '--with-app', 'demo-counter', '--template', 'backend', '--json'], { env })
    assert.equal(initRes.status, 0, initRes.stderr)
    const initJson = JSON.parse(initRes.stdout)
    assert.equal(initJson.ok, true)
    assert.ok(fs.existsSync(path.join(wsDir, 'AGENTS.md')))
    assert.ok(fs.existsSync(path.join(wsDir, 'CLAUDE.md')))
    assert.ok(initJson.files.includes('CAPABILITIES.md'))
    const overview = fs.readFileSync(path.join(wsDir, 'CAPABILITIES.md'), 'utf8')
    assert.match(overview, /Goja/)
    assert.ok(overview.length < 1000, 'keep the planning overview short')
    assert.ok(fs.existsSync(path.join(wsDir, '.agents/skills/sealchat-channel-app/SKILL.md')))
    assert.ok(fs.existsSync(path.join(wsDir, '.agents/skills/sealchat-mcp-cli/SKILL.md')))
    assert.ok(fs.existsSync(path.join(wsDir, '.agents/skills/sealchat-theater-room/SKILL.md')))
    assert.ok(fs.existsSync(path.join(wsDir, 'docs/INDEX.md')))
    assert.ok(fs.existsSync(path.join(wsDir, 'docs/catalog.json')))
    const initCfg = JSON.parse(fs.readFileSync(path.join(wsDir, '.sealchat.json'), 'utf8'))
    assert.equal('profile' in initCfg, false, 'init should not pin profile unless --profile is specified')

    // 2. progressive-disclosure docs CLI
    const docsIdx = await runCli(['docs', 'index', '--json'], { cwd: wsDir, env })
    assert.equal(docsIdx.status, 0, docsIdx.stderr)
    assert.ok(JSON.parse(docsIdx.stdout).count >= 15)

    const docsSec = await runCli(['docs', 'read', 'mcp', '--section', 'Scopes', '--json'], { cwd: wsDir, env })
    assert.equal(docsSec.status, 0, docsSec.stderr)
    assert.match(JSON.parse(docsSec.stdout).content, /channel_app_manage/)

    // 3. standalone app create includes AGENTS.md + CLAUDE.md
    const standaloneApp = path.join(tmpRoot, 'standalone-app')
    const standaloneRes = await runCli(['app', 'create', standaloneApp, '--template', 'basic', '--json'], { env })
    assert.equal(standaloneRes.status, 0, standaloneRes.stderr)
    assert.ok(fs.existsSync(path.join(standaloneApp, 'AGENTS.md')))
    assert.ok(fs.existsSync(path.join(standaloneApp, 'CLAUDE.md')))

    // 4. headless automated app test on backend template (runs manifest + build + pack + DevRuntime + dev/test-cases.json)
    const appDir = path.join(wsDir, 'apps/demo-counter')
    const testRes = await runCli(['app', 'test', appDir, '--json'], { cwd: wsDir, env })
    assert.equal(testRes.status, 0, `${testRes.stdout}\n${testRes.stderr}`)
    const testJson = JSON.parse(testRes.stdout)
    assert.equal(testJson.ok, true)
    assert.ok(testJson.summary.passed >= 8, `expected >= 8 checks, got ${JSON.stringify(testJson)}`)

    // 5. auth login into a named profile (becomes default) — works in new workspace without --profile
    const loginRes = await runCli(['auth', 'login', '--url', mock.url, '--profile', 'live', '--key-stdin', '--json'], {
      cwd: wsDir,
      env,
      input: 'sc_mcp_dev.topsecret\n',
    })
    assert.equal(loginRes.status, 0, loginRes.stderr)
    assert.equal(JSON.parse(loginRes.stdout).ok, true)

    // auth login also supports --token, --token-stdin, --token-env, and SEALCHAT_TOKEN
    const loginTokenDirect = await runCli(
      ['auth', 'login', '--url', mock.url, '--profile', 'tok-direct', '--token', 'sc_mcp_dev.topsecret', '--no-default', '--json'],
      { cwd: wsDir, env },
    )
    assert.equal(loginTokenDirect.status, 0, loginTokenDirect.stderr)
    assert.equal(JSON.parse(loginTokenDirect.stdout).profile, 'tok-direct')

    const loginTokenStdin = await runCli(
      ['auth', 'login', '--url', mock.url, '--profile', 'tok-stdin', '--token-stdin', '--no-default', '--json'],
      { cwd: wsDir, env, input: 'sc_mcp_dev.topsecret\n' },
    )
    assert.equal(loginTokenStdin.status, 0, loginTokenStdin.stderr)
    assert.equal(JSON.parse(loginTokenStdin.stdout).profile, 'tok-stdin')

    const loginTokenEnv = await runCli(
      ['auth', 'login', '--url', mock.url, '--profile', 'tok-env', '--token-env', 'CUSTOM_SC_TOKEN', '--no-default', '--json'],
      { cwd: wsDir, env: { ...env, CUSTOM_SC_TOKEN: 'sc_mcp_dev.topsecret' } },
    )
    assert.equal(loginTokenEnv.status, 0, loginTokenEnv.stderr)
    assert.equal(JSON.parse(loginTokenEnv.stdout).profile, 'tok-env')

    const statusWithToken = await runCli(
      ['auth', 'status', '--url', mock.url, '--token', 'sc_mcp_dev.topsecret', '--json'],
      { cwd: wsDir, env },
    )
    assert.equal(statusWithToken.status, 0, statusWithToken.stderr)
    assert.equal(JSON.parse(statusWithToken.stdout).source, 'flag')

    const worldsWithToken = await runCli(
      ['worlds', '--url', mock.url, '--token', 'sc_mcp_dev.topsecret', '--json'],
      { cwd: tmpRoot, env: { ...env, SEALCHAT_CONFIG_DIR: path.join(tmpRoot, '.empty-cfg') } },
    )
    assert.equal(worldsWithToken.status, 0, worldsWithToken.stderr)
    assert.equal(JSON.parse(worldsWithToken.stdout).items[0].id, 'W1')

    // Missing explicit profile gives targeted error
    const missingProfileRes = await runCli(['worlds', '--profile', 'ghost', '--json'], { cwd: wsDir, env })
    assert.notEqual(missingProfileRes.status, 0)
    assert.match(JSON.parse(missingProfileRes.stderr).error.message, /Auth profile "ghost" not found.*Available profiles: .*live/)

    // 6. mcp tools + schema --op branch + upload profile disambiguation
    const schemaRes = await runCli(['mcp', 'schema', 'channel_app_manage', '--op', 'world_install', '--json'], { cwd: wsDir, env })
    assert.equal(schemaRes.status, 0, schemaRes.stderr)
    assert.equal(JSON.parse(schemaRes.stdout).operation, 'world_install')

    const sampleTxt = path.join(tmpRoot, 'note.txt')
    fs.writeFileSync(sampleTxt, 'hello sealchat\n')
    const uploadExplicit = await runCli(['mcp', 'upload', sampleTxt, '--upload-profile', 'text', '--profile', 'live', '--json'], {
      cwd: wsDir,
      env,
    })
    assert.equal(uploadExplicit.status, 0, uploadExplicit.stderr)
    assert.equal(JSON.parse(uploadExplicit.stdout).id, 'upl_zip_42')
    assert.ok(mock.events.includes('upload:text'))

    const uploadShorthand = await runCli(['mcp', 'upload', sampleTxt, '--profile', 'text', '--json'], {
      cwd: wsDir,
      env,
    })
    assert.equal(uploadShorthand.status, 0, uploadShorthand.stderr)
    assert.equal(JSON.parse(uploadShorthand.stdout).id, 'upl_zip_42')

    // Duplicate --profile on upload must fail explicitly instead of silently falling back to attachment
    const uploadDup = await runCli(['mcp', 'upload', sampleTxt, '--profile', 'text', '--profile', 'live', '--json'], {
      cwd: wsDir,
      env,
    })
    assert.notEqual(uploadDup.status, 0)
    assert.match(uploadDup.stdout + uploadDup.stderr, /--upload-profile/)

    // 7. worlds & channels shortcuts
    const worldsRes = await runCli(['worlds', '--json'], { cwd: wsDir, env })
    assert.equal(worldsRes.status, 0, worldsRes.stderr)
    assert.equal(JSON.parse(worldsRes.stdout).items[0].id, 'W1')

    // 8. full deploy pipeline with window options, allow-popout, and workbench mounting
    const deployRes = await runCli(
      [
        'app', 'deploy', appDir,
        '--world', 'W1',
        '--channel', 'C1',
        '--scope', 'channel',
        '--update',
        '--approve-requested',
        '--default-width', '960',
        '--default-height', '640',
        '--default-floating', 'true',
        '--allow-popout', 'true',
        '--mount-workbench',
        '--json',
      ],
      { cwd: wsDir, env },
    )
    assert.equal(deployRes.status, 0, `${deployRes.stdout}\n${deployRes.stderr}`)
    const deployJson = JSON.parse(deployRes.stdout)
    assert.equal(deployJson.ok, true)
    assert.equal(deployJson.worldAppId, 'wa_101')
    assert.equal(deployJson.instanceId, 'inst_202')
    assert.equal(deployJson.workbench.mounted, true)
    assert.ok(deployJson.instanceUpdate, 'expected instanceUpdate when --allow-popout is set')
    assert.ok(fs.existsSync(path.join(appDir, '.sealchat/deploy-state.json')))
    assert.ok(mock.events.includes('tool:channel_app_read:catalog'))
    assert.ok(mock.events.includes('upload:channel_app'))
    assert.ok(mock.events.includes('tool:channel_app_manage:world_install'))
    assert.ok(mock.events.includes('tool:channel_app_manage:instance_update'))
    assert.ok(mock.events.includes('tool:workbench_edit:patch_layout'))
    assert.ok(mock.events.includes('tool:workbench_edit:set_mode'))

    const installCall = mock.toolCalls.find((c) => c.name === 'channel_app_manage' && c.args?.operation === 'world_install')
    assert.equal(installCall?.args?.defaultWidth, 960)
    assert.equal(installCall?.args?.defaultHeight, 640)
    assert.equal(installCall?.args?.defaultFloating, true)
    assert.equal('allowPopout' in (installCall?.args || {}), false)
    const updateCall = mock.toolCalls.find((c) => c.name === 'channel_app_manage' && c.args?.operation === 'instance_update')
    assert.deepEqual(updateCall?.args, {
      operation: 'instance_update',
      worldId: 'W1',
      instanceId: 'inst_202',
      allowPopout: true,
    })

    // 9. mcp call --input @file.json & clear JSON parse error
    const callInputPath = path.join(tmpRoot, 'call-input.json')
    fs.writeFileSync(callInputPath, JSON.stringify({ worldId: 'W1' }))
    const callAtRes = await runCli(['mcp', 'call', 'channel_list', '--input', `@${callInputPath}`, '--json'], { cwd: wsDir, env })
    assert.equal(callAtRes.status, 0, callAtRes.stderr)
    assert.equal(JSON.parse(callAtRes.stdout).data.items[0].id, 'C1')

    const badJsonRes = await runCli(['mcp', 'call', 'channel_list', '--input', '{bad json}', '--json'], { cwd: wsDir, env })
    assert.notEqual(badJsonRes.status, 0)
    assert.match(badJsonRes.stderr, /Invalid JSON.*--input-file/)

    // 10. workbench save (--layout @file.json + --layout-file) & present --action reset without --panel-id
    const layoutPath = path.join(tmpRoot, 'layout.json')
    const sampleLayout = { version: 1, grid: { columns: 24, rows: 12, gap: 8 }, settings: {}, panels: [] }
    fs.writeFileSync(layoutPath, JSON.stringify(sampleLayout))

    const saveAtRes = await runCli(
      ['workbench', 'save', '--world', 'W1', '--channel', 'C1', '--layout', `@${layoutPath}`, '--dry-run', '--json'],
      { cwd: wsDir, env },
    )
    assert.equal(saveAtRes.status, 0, saveAtRes.stderr)
    assert.equal(JSON.parse(saveAtRes.stdout).dryRun, true)

    const saveFileRes = await runCli(
      ['workbench', 'save', '--world', 'W1', '--channel', 'C1', '--layout-file', layoutPath, '--expected-revision', '1', '--json'],
      { cwd: wsDir, env },
    )
    assert.equal(saveFileRes.status, 0, saveFileRes.stderr)
    const saveCall = mock.toolCalls.filter((c) => c.name === 'workbench_edit' && c.args?.operation === 'save_layout').pop()
    assert.equal(saveCall?.args?.expectedRevision, 1)
    assert.deepEqual(saveCall?.args?.layout, sampleLayout)

    const presentResetRes = await runCli(
      ['workbench', 'present', '--world', 'W1', '--channel', 'C1', '--action', 'reset', '--json'],
      { cwd: wsDir, env },
    )
    assert.equal(presentResetRes.status, 0, presentResetRes.stderr)
    const presentCall = mock.toolCalls.filter((c) => c.name === 'workbench_edit' && c.args?.operation === 'presentation').pop()
    assert.equal(presentCall?.args?.action, 'reset')
    assert.equal('panelId' in (presentCall?.args || {}), false)
  } finally {
    await mock.close()
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})
