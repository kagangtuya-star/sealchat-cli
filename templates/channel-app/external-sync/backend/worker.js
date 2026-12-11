// External sync: an outside system (bot, script, browser dashboard) reads and
// writes one status document through the world app's token. Every handler
// here runs as an external execution: ctx.executionUser is always null and
// user actions such as messages.send are refused by the host.

const STATUS_KEY = 'status'
const MAX_TEXT = 2000
// Gateway connections of this instance, by connection id. A handle may be
// stale after a token reset (onClose does not run then), so sends prune it.
const sockets = new Map()

const readStatus = async () => {
  const doc = await sealchat.storage.get(STATUS_KEY)
  return doc ? { text: doc.value.text, source: doc.value.source, revision: doc.revision } : { text: '', source: null, revision: 0 }
}

const broadcast = async (payload) => {
  const frame = JSON.stringify(payload)
  for (const [id, connection] of sockets) {
    try { await connection.send(frame) } catch (error) { sockets.delete(id) }
  }
}

// writeStatus is a compare-and-set on the document revision; a stale writer
// gets REVISION_CONFLICT with the current revision in details.
const writeStatus = async (text, source, ifRevision) => {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) {
    const error = new Error('text must be 1-' + MAX_TEXT + ' characters')
    error.code = 'INVALID_PARAMS'
    throw error
  }
  const options = Number.isInteger(ifRevision) ? { ifRevision } : undefined
  const saved = await sealchat.storage.set(STATUS_KEY, { text, source }, options)
  const status = { text, source, revision: saved.revision }
  await broadcast({ type: 'status', status })
  return status
}

sealchat.external.rest('GET', '/status', async (ctx) => {
  const status = await readStatus()
  return { status: 200, body: { status, channelId: ctx.channelId }, headers: { etag: '"' + status.revision + '"' } }
})

sealchat.external.rest('PUT', '/status', async (ctx, request) => {
  const body = request.body || {}
  try {
    const status = await writeStatus(body.text, String(body.source || 'rest'), body.ifRevision)
    return { status: 200, body: { status, executionUser: ctx.executionUser } }
  } catch (error) {
    if (error.code === 'INVALID_PARAMS') return { status: 400, body: { code: error.code, message: error.message } }
    throw error
  }
})

sealchat.external.ws('/live', {
  onOpen: async (ctx, input) => {
    sockets.set(input.connectionId, ctx.connection)
    await ctx.connection.send(JSON.stringify({ type: 'hello', status: await readStatus(), channelId: ctx.channelId }))
  },
  onMessage: async (ctx, input) => {
    let message
    try { message = JSON.parse(input.data) } catch (error) { message = null }
    if (!message || typeof message !== 'object') return ctx.connection.send(JSON.stringify({ type: 'error', code: 'INVALID_PARAMS' }))
    if (message.type === 'get') return ctx.connection.send(JSON.stringify({ type: 'status', status: await readStatus() }))
    if (message.type === 'set') {
      try {
        await writeStatus(message.text, String(message.source || 'ws'), message.ifRevision)
      } catch (error) {
        await ctx.connection.send(JSON.stringify({ type: 'error', code: error.code || 'APP_ERROR', details: error.details || null }))
      }
      return
    }
    if (message.type === 'whoami') {
      let send = 'sent'
      try { await sealchat.messages.send({ text: 'external' }) } catch (error) { send = error.code }
      return ctx.connection.send(JSON.stringify({ type: 'whoami', executionUser: ctx.executionUser, kind: ctx.kind, messagesSend: send }))
    }
    if (message.type === 'bye') return ctx.connection.close(4000, 'bye')
    return ctx.connection.send(JSON.stringify({ type: 'error', code: 'NOT_FOUND' }))
  },
  onClose: (ctx, input) => { sockets.delete(input.connectionId) },
})
