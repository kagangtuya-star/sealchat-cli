// Node 24+. Only the shared template backend uses a token.
const url = new URL(process.env.SEALCHAT_BACKEND_URL || 'ws://127.0.0.1:5180/api/v1/channel-apps/templates/dev/backend/ws')
const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
if (url.protocol !== 'wss:' && !(local && url.protocol === 'ws:')) throw Error('remote backends require WSS')
const token = local ? process.env.SEALCHAT_DEV_BACKEND_TOKEN || process.env.SEALCHAT_BACKEND_TOKEN : process.env.SEALCHAT_BACKEND_TOKEN
if (!token) throw Error('missing backend token')

const counts = new Map()
const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })

socket.onmessage = ({ data }) => {
  const frame = JSON.parse(data)
  if (frame.type === 'ready') {
    console.log('backend ready')
    return
  }
  if (frame.type !== 'request') return

  // The host envelope selects the world; payload fields cannot override it.
  const { requestId, worldId, payload } = frame
  const operation = payload?.operation
  const respond = (status, body) => socket.send(JSON.stringify({ type: 'response', requestId, status, body }))
  if (typeof worldId !== 'string' || !worldId || (operation !== 'get' && operation !== 'increment')) {
    respond(400, { error: 'invalid counter request' })
    return
  }

  let count = counts.get(worldId) ?? 0
  if (operation === 'increment') {
    // No async work between reading and setting: one message handler owns the update.
    counts.set(worldId, ++count)
  }
  respond(200, { count })
}

socket.onerror = () => {
  console.error('backend connection failed')
  process.exitCode = 1
}
socket.onclose = () => console.log('backend disconnected')
