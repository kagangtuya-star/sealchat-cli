// Node 24+. Never include production credentials in a scenario or in the ZIP.
const url = new URL(process.env.SEALCHAT_BACKEND_URL || 'ws://127.0.0.1:5180/api/v1/channel-apps/templates/dev/backend/ws')
const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
if (url.protocol !== 'wss:' && !(local && url.protocol === 'ws:')) throw Error('remote backends require WSS')
const token = local ? process.env.SEALCHAT_DEV_BACKEND_TOKEN || process.env.SEALCHAT_BACKEND_TOKEN : process.env.SEALCHAT_BACKEND_TOKEN
if (!token) throw Error('missing backend token')
const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
socket.onmessage = ({ data }) => {
  const frame = JSON.parse(data)
  if (frame.type === 'ready') { console.log('backend ready'); return }
  if (frame.type !== 'request') return
  socket.send(JSON.stringify({ type: 'response', requestId: frame.requestId, status: 200,
    body: { worldId: frame.worldId, instanceId: frame.instanceId, text: frame.payload?.text } }))
}
socket.onerror = () => { console.error('backend connection failed'); process.exitCode = 1 }
socket.onclose = () => console.log('backend disconnected')
