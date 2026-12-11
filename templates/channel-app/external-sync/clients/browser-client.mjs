// Browser client for the external-sync app. Browsers cannot set headers on a
// WebSocket handshake, so the socket authenticates with its first frame:
// {"type":"auth","token":"..."} within 5 seconds of opening. It is the same
// world app token used with `Authorization: Bearer`; it never goes into the
// URL. Keep the token out of pages other people can open.

export function connectExternalSync({ base, worldAppId, instanceId, token, channelId = '' }) {
  const root = new URL(`/api/v1/channel-apps/${encodeURIComponent(worldAppId)}/instances/${encodeURIComponent(instanceId)}/external/live`, base)
  root.protocol = root.protocol === 'https:' ? 'wss:' : 'ws:'
  if (channelId) root.searchParams.set('channel_id', channelId)
  const socket = new WebSocket(root)
  const listeners = new Set()
  const inbox = []
  let readyResolve
  let readyReject
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject })
  socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'auth', token })))
  socket.addEventListener('message', (event) => {
    const frame = JSON.parse(String(event.data))
    if (frame.type === 'ready') return readyResolve(frame)
    const message = frame.type === 'message' ? JSON.parse(frame.data) : frame
    inbox.push(message)
    listeners.forEach((listener) => listener(message))
  })
  const closed = new Promise((resolve) => socket.addEventListener('close', (event) => {
    readyReject(Object.assign(new Error(`closed before ready (${event.code} ${event.reason})`), { code: event.code, reason: event.reason }))
    resolve({ code: event.code, reason: event.reason })
  }))
  const next = (match, ms = 5000) => {
    const index = inbox.findIndex(match)
    if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const listener = (message) => {
        if (!match(message)) return
        listeners.delete(listener)
        inbox.splice(inbox.indexOf(message), 1)
        resolve(message)
      }
      listeners.add(listener)
      setTimeout(() => { if (listeners.delete(listener)) reject(new Error('timed out waiting for a frame')) }, ms)
    })
  }
  return {
    ready,
    closed,
    next,
    onMessage: (listener) => listeners.add(listener),
    send: (payload) => socket.send(JSON.stringify({ type: 'message', data: JSON.stringify(payload) })),
    close: () => socket.close(1000),
  }
}

// runExternalSync performs one round trip and reports what it saw.
export async function runExternalSync(options, text = 'browser') {
  const live = connectExternalSync(options)
  const ready = await live.ready
  const hello = await live.next((message) => message.type === 'hello')
  live.send({ type: 'set', text, source: 'browser' })
  const written = await live.next((message) => message.type === 'status' && message.status.source === 'browser')
  live.send({ type: 'whoami' })
  const whoami = await live.next((message) => message.type === 'whoami')
  live.close()
  const closed = await live.closed
  return { ready: { instanceId: ready.instanceId, channelId: ready.channelId }, hello: hello.status.revision, written: written.status, whoami, closed: closed.code }
}
