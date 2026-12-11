#!/usr/bin/env node
// Server-side client for the external-sync app (Node 22+, no dependencies).
// REST uses `Authorization: Bearer`; the WebSocket sends the same header in
// its handshake. The token is read from the environment only: never put it
// in the URL or on the command line.
//
//   SEALCHAT_URL=https://chat.example.com \
//   SEALCHAT_WORLD_APP=<worldAppId> SEALCHAT_INSTANCE=<instanceId> \
//   SEALCHAT_APP_TOKEN=<token> [SEALCHAT_CHANNEL=<channelId>] \
//   node clients/node-client.mjs "new status text"
//
// Prints one JSON summary line; exits non-zero when a step fails.

const env = (name, required = true) => {
  const value = (process.env[name] || '').trim()
  if (!value && required) throw new Error(`${name} is required`)
  return value
}

const base = env('SEALCHAT_URL').replace(/\/+$/, '')
const token = env('SEALCHAT_APP_TOKEN')
const channel = env('SEALCHAT_CHANNEL', false)
const root = `${base}/api/v1/channel-apps/${encodeURIComponent(env('SEALCHAT_WORLD_APP'))}/instances/${encodeURIComponent(env('SEALCHAT_INSTANCE'))}/external`
const query = channel ? `?channel_id=${encodeURIComponent(channel)}` : ''
const text = process.argv[2] || `node ${new Date().toISOString()}`

async function rest(method, path, body) {
  const response = await fetch(`${root}${path}${query}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok) throw Object.assign(new Error(`${method} ${path}: HTTP ${response.status} ${payload?.code || ''}`), { status: response.status, payload })
  return { status: response.status, etag: response.headers.get('etag'), body: payload }
}

// openSocket resolves with helpers once the gateway sent `ready`.
function openSocket() {
  const url = `${root.replace(/^http/, 'ws')}/live${query}`
  // Node's WebSocket accepts handshake headers; browsers cannot (see browser-client.mjs).
  const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
  const inbox = []
  const waiters = []
  socket.addEventListener('message', (event) => {
    const frame = JSON.parse(String(event.data))
    const message = frame.type === 'message' ? { ...JSON.parse(frame.data), frame: 'message' } : frame
    const index = waiters.findIndex((waiter) => waiter.match(message))
    if (index >= 0) waiters.splice(index, 1)[0].resolve(message)
    else inbox.push(message)
  })
  const next = (match, ms = 5000) => {
    const index = inbox.findIndex(match)
    if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const waiter = { match, resolve }
      waiters.push(waiter)
      setTimeout(() => { if (waiters.includes(waiter)) reject(new Error('timed out waiting for a frame')) }, ms)
    })
  }
  const send = (payload) => socket.send(JSON.stringify({ type: 'message', data: JSON.stringify(payload) }))
  const closed = new Promise((resolve) => socket.addEventListener('close', (event) => resolve(event.code)))
  return new Promise((resolve, reject) => {
    socket.addEventListener('error', () => reject(new Error('websocket error')), { once: true })
    next((frame) => frame.type === 'ready').then((ready) => resolve({ socket, ready, next, send, closed }), reject)
  })
}

async function main() {
  const before = await rest('GET', '/status')
  const live = await openSocket()
  const hello = await live.next((message) => message.type === 'hello')
  const put = await rest('PUT', '/status', { text, source: 'node', ifRevision: before.body.status.revision })
  const pushed = await live.next((message) => message.type === 'status' && message.status.revision === put.body.status.revision)
  live.send({ type: 'whoami' })
  const whoami = await live.next((message) => message.type === 'whoami')
  live.send({ type: 'set', text: `${text} (ws)`, source: 'node-ws' })
  const wsWrite = await live.next((message) => message.type === 'status' && message.status.source === 'node-ws')
  live.send({ type: 'set', text: 'stale', ifRevision: 0 })
  const conflict = await live.next((message) => message.type === 'error')
  live.send({ type: 'bye' })
  const closeCode = await live.closed
  console.log(JSON.stringify({
    ok: true,
    before: before.body.status.revision,
    etag: before.etag,
    ready: { instanceId: live.ready.instanceId, channelId: live.ready.channelId },
    hello: hello.status.revision,
    put: put.body.status,
    restUser: put.body.executionUser,
    pushed: pushed.status.revision,
    whoami: { executionUser: whoami.executionUser, kind: whoami.kind, messagesSend: whoami.messagesSend },
    wsWrite: wsWrite.status,
    conflict: conflict.code,
    closeCode,
  }))
}

main().catch((error) => {
  console.log(JSON.stringify({ ok: false, error: error.message, status: error.status, code: error.payload?.code }))
  process.exitCode = 1
})
