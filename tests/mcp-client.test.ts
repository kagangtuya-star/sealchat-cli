import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  redactText,
  resolveConnection,
  saveAuthProfile,
  SealChatMCPClient,
  SealChatMCPError,
} from '../packages/mcp-client/src/index'

function startMockMcpServer() {
  const receivedUploads: Array<{ profile: string; contentType: string; bytes: number }> = []
  const calls: Array<{ name: string; args: any }> = []

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const auth = req.headers.authorization || ''
    if (auth !== 'Bearer sc_mcp_pub123.secret456') {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 'invalid_key', message: 'unauthorized' }))
      return
    }

    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const raw = Buffer.concat(chunks)

    if (url.pathname === '/sub/api/v1/mcp/uploads') {
      receivedUploads.push({
        profile: url.searchParams.get('profile') || 'attachment',
        contentType: String(req.headers['content-type'] || ''),
        bytes: raw.length,
      })
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'upl_mock_001',
          filename: 'app.zip',
          size: raw.length,
          mimeType: 'application/zip',
          isTemp: true,
        }),
      )
      return
    }

    if (url.pathname === '/sub/mcp') {
      const rpc = JSON.parse(raw.toString('utf8'))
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
                { name: 'sealchat_me', description: 'Current user', annotations: { readOnlyHint: true } },
                { name: 'file_upload_info', description: 'Upload metadata', annotations: { readOnlyHint: true } },
              ],
            },
          }),
        )
        return
      }
      if (rpc.method === 'tools/call') {
        const { name, arguments: args } = rpc.params
        calls.push({ name, args })
        if (name === 'file_upload_info') {
          const profile = args?.profile || 'attachment'
          const payload = {
            path: `/sub/api/v1/mcp/uploads?profile=${profile}`,
            method: 'POST',
            field: 'file',
            maxBytes: 32 * 1024 * 1024,
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] } }))
          return
        }
        if (name === 'conflict_tool') {
          const errPayload = { code: 'conflict', message: 'already exists', details: { worldAppId: 'wa_99' } }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { isError: true, structuredContent: errPayload, content: [{ type: 'text', text: JSON.stringify(errPayload) }] } }))
          return
        }
        const okPayload = { userId: 'u_1', keyId: 'pub123' }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: okPayload, content: [{ type: 'text', text: JSON.stringify(okPayload) }] } }))
        return
      }
    }

    res.writeHead(404)
    res.end('not found')
  })

  return new Promise<{ url: string; calls: typeof calls; receivedUploads: typeof receivedUploads; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as any
      resolve({
        url: `http://127.0.0.1:${addr.port}/sub`,
        calls,
        receivedUploads,
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

test('MCP client handles subpath URL, tools/list, structured conflict errors, and multipart upload', async () => {
  const mock = await startMockMcpServer()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealchat-mcp-test-'))
  try {
    const client = new SealChatMCPClient({ url: `${mock.url}/mcp`, apiKey: 'sc_mcp_pub123.secret456' })
    assert.equal(client.baseUrl, mock.url)
    assert.equal(client.mcpUrl, `${mock.url}/mcp`)

    const tools = await client.listTools()
    assert.equal(tools.length, 2)

    const me = await client.callTool<any>('sealchat_me', {})
    assert.equal(me.data.userId, 'u_1')

    await assert.rejects(
      () => client.callTool('conflict_tool', {}),
      (err: any) => err instanceof SealChatMCPError && err.code === 'conflict' && err.details?.worldAppId === 'wa_99',
    )

    const fakeZip = path.join(tmpDir, 'sample.zip')
    fs.writeFileSync(fakeZip, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]))
    const uploaded = await client.uploadFile(fakeZip, 'channel_app')
    assert.equal(uploaded.id, 'upl_mock_001')
    assert.equal(mock.receivedUploads.length, 1)
    assert.equal(mock.receivedUploads[0].profile, 'channel_app')
    assert.match(mock.receivedUploads[0].contentType, /multipart\/form-data/)
  } finally {
    await mock.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('redactText masks all SealChat token formats and profile storage resolves securely', () => {
  const raw = 'Authorization: Bearer sc_mcp_abc.def123 scapp_xyz999 scrb_rev888'
  const clean = redactText(raw)
  assert.ok(!clean.includes('secret'))
  assert.ok(!clean.includes('def123'))
  assert.ok(!clean.includes('xyz999'))
  assert.ok(!clean.includes('rev888'))

  const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'sealchat-cfg-'))
  const prevDir = process.env.SEALCHAT_CONFIG_DIR
  const prevUrl = process.env.SEALCHAT_URL
  const prevKey = process.env.SEALCHAT_MCP_KEY
  const prevToken = process.env.SEALCHAT_TOKEN
  process.env.SEALCHAT_CONFIG_DIR = tmpCfg
  delete process.env.SEALCHAT_URL
  delete process.env.SEALCHAT_MCP_KEY
  delete process.env.SEALCHAT_TOKEN
  try {
    saveAuthProfile('staging', 'https://staging.example/mcp', 'sc_mcp_test.secretval')
    const conn = resolveConnection({ profile: 'staging', cwd: tmpCfg })
    assert.equal(conn.url, 'https://staging.example')
    assert.equal(conn.apiKey, 'sc_mcp_test.secretval')
    assert.equal(conn.source, 'profile:staging')

    // Default profile resolves when workspace .sealchat.json does not pin a profile
    const ws = path.join(tmpCfg, 'ws')
    fs.mkdirSync(ws, { recursive: true })
    fs.writeFileSync(path.join(ws, '.sealchat.json'), JSON.stringify({ schemaVersion: 1, url: 'https://staging.example' }))
    const fallbackConn = resolveConnection({ cwd: ws })
    assert.equal(fallbackConn.profile, 'staging')
    assert.equal(fallbackConn.source, 'profile:staging')

    // SEALCHAT_TOKEN works as env fallback while SEALCHAT_MCP_KEY keeps higher precedence
    process.env.SEALCHAT_TOKEN = 'sc_mcp_env.tokenval'
    const tokenEnvConn = resolveConnection({ cwd: ws })
    assert.equal(tokenEnvConn.apiKey, 'sc_mcp_env.tokenval')
    assert.equal(tokenEnvConn.source, 'env')

    process.env.SEALCHAT_MCP_KEY = 'sc_mcp_env.keyval'
    const keyEnvConn = resolveConnection({ cwd: ws })
    assert.equal(keyEnvConn.apiKey, 'sc_mcp_env.keyval')
    assert.equal(keyEnvConn.source, 'env')
    delete process.env.SEALCHAT_MCP_KEY
    delete process.env.SEALCHAT_TOKEN

    // .env.local supports SEALCHAT_TOKEN fallback
    const dotenvWs = path.join(tmpCfg, 'dotenv-ws')
    fs.mkdirSync(dotenvWs, { recursive: true })
    fs.writeFileSync(
      path.join(dotenvWs, '.env.local'),
      'SEALCHAT_URL=https://dotenv.example\nSEALCHAT_TOKEN=sc_mcp_dotenv.tokenval\n',
    )
    const dotenvConn = resolveConnection({ cwd: dotenvWs })
    assert.equal(dotenvConn.url, 'https://dotenv.example')
    assert.equal(dotenvConn.apiKey, 'sc_mcp_dotenv.tokenval')
    assert.equal(dotenvConn.source, '.env.local')

    // Explicit nonexistent profile produces a targeted error naming the profile & available options
    assert.throws(
      () => resolveConnection({ profile: 'nonexistent', cwd: ws }),
      /Auth profile "nonexistent" not found\..*Available profiles: staging/,
    )
  } finally {
    if (prevDir === undefined) delete process.env.SEALCHAT_CONFIG_DIR
    else process.env.SEALCHAT_CONFIG_DIR = prevDir
    if (prevUrl !== undefined) process.env.SEALCHAT_URL = prevUrl
    if (prevKey !== undefined) process.env.SEALCHAT_MCP_KEY = prevKey
    if (prevToken !== undefined) process.env.SEALCHAT_TOKEN = prevToken
    fs.rmSync(tmpCfg, { recursive: true, force: true })
  }
})
