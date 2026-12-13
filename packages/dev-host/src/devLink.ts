// Control link between the Dev Host page and the Dev Runtime. The token is
// written into this page only; app iframes never receive it.
import { reactive } from 'vue'
import { attachmentHasFile, validateAttachmentParams } from '../../sdk/src/attachments'
import { CHANNEL_EMBED_REQUEST, CHANNEL_EMBED_RESPONSE, isEmbedRequest, randomEmbedId, type EmbedRequest, type EmbedResponse } from '../../sdk/src/protocol'
import type { EmbedAttachment } from '../../sdk/src/types'

declare global {
  interface Window { __DEV_HOST__?: { token: string; appEntryUrl: string; entries?: Record<string, string>; wsPath: string } }
}

export interface RuntimeState {
  attachments: Array<EmbedAttachment & { creator: string; instanceId: string; owner: string }>
  attachmentFault: string
  attachmentError: string
  now: number
  worlds: Array<{
    id: string; name: string
    channels: Array<{ id: string; name: string }>
    roles: Record<string, string>
    apps: Array<{ id: string; appId: string; name: string; enabled: boolean; approved: string[]; capabilities: string[]; backendStatus: string; backendLoaded?: boolean; generation?: string }>
    instances: Array<{ id: string; appId: string; scope: 'world' | 'channel'; channelId?: string; name: string }>
  }>
  clients: Array<{
    id: string; userId: string; displayName: string; worldId: string; channelId: string; role: string | null; canSend: boolean; connected: boolean
    faults: { latencyMs: number; jitterMs: number; dropNotifications: number; duplicateNotifications: number; responseDelayMs: Record<string, number> }
    sessions: Array<{ id: string; instanceId: string; contextVersion: number; storageSeq: number; topics: string[] }>
  }>
  messages: Array<{ id: string; channelId: string; userId: string; text: string; icMode: string; viaInstanceId?: string; at: number }>
  storage: Array<{ id: string; seq: number; documents: Array<{ key: string; value: unknown; revision: number }> }>
}

export interface InspectorRecord { id: number; at: number; dir: string; clientId?: string; sessionId?: string; instanceId?: string; requestId?: string; method?: string; topic?: string; contextVersion?: number; seq?: number; revision?: number; error?: string; durationMs?: number; message?: string }

const config = window.__DEV_HOST__
export const appEntryUrl = config?.appEntryUrl || ''
export const appEntryFor = (id: string) => config?.entries?.[id] ?? appEntryUrl

export const link = reactive({
  connected: false,
  state: null as RuntimeState | null,
  records: [] as InspectorRecord[],
})

const ports = new Map<string, MessagePort>()
const pending = new Map<number, (value: any) => void>()
let socket: WebSocket | null = null
let counter = 0

export function connectLink() {
  if (!config) throw new Error('Dev Host config missing')
  const url = new URL(config.wsPath, location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('token', config.token)
  socket = new WebSocket(url)
  socket.onopen = () => { link.connected = true; send({ op: 'hello' }) }
  socket.onclose = async () => {
    link.connected = false
    if (!import.meta.hot) return
    // A restarted runtime issues a new token; reconnect by bootstrapping the page again.
    for (let i = 0; i < 60 && !link.connected; i++) {
      await new Promise(resolve => setTimeout(resolve, 500))
      try {
        const response = await fetch('/', { cache: 'no-store' })
        if (response.ok && (await response.text()).includes('window.__DEV_HOST__=')) {
          location.reload()
          return
        }
      } catch { /* server still restarting */ }
    }
  }
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data))
    if (message.replyTo !== undefined) { pending.get(message.replyTo)?.(message); pending.delete(message.replyTo) }
    switch (message.op) {
      case 'state': link.state = message.state; break
      case 'records': link.records = message.records; break
      case 'record':
        link.records.push(message.record)
        if (link.records.length > 1000) link.records.splice(0, link.records.length - 1000)
        break
      case 'post': deliver(message.message); break
    }
  }
}

export function send(message: Record<string, unknown>) {
  socket?.send(JSON.stringify(message))
}

export function call(message: Record<string, unknown>): Promise<any> {
  const id = ++counter
  return new Promise((resolve, reject) => {
    pending.set(id, (reply) => (reply.op === 'error' ? reject(new Error(reply.error)) : resolve(reply)))
    send({ ...message, id })
  })
}

const debugRequests = new Map<string, (response: EmbedResponse) => void>()
function deliver(message: EmbedResponse | import('../../sdk/src/protocol').EmbedEvent) {
  const debug = message.type === CHANNEL_EMBED_RESPONSE && debugRequests.get(message.requestId)
  if (debug && message.type === CHANNEL_EMBED_RESPONSE) debug(message)
  else ports.get(message.sessionId)?.postMessage(message)
}

async function forward(message: EmbedRequest) {
  const { sessionId, requestId, method } = message
  if (!attachmentHasFile(method)) return send({ op: 'request', sessionId, message })
  try {
    const params = message.params as Record<string, unknown>
    validateAttachmentParams(method, params)
    const file = params.file as Blob
    if (file.size > 16 * 1024 * 1024) throw Error('PAYLOAD_TOO_LARGE')
    if (file.type.startsWith('image/')) {
      try { (await createImageBitmap(file)).close() } catch { throw Error('INVALID_PARAMS') }
    }
    if (!ports.has(sessionId)) return
    const filename = params.filename || (file instanceof File ? file.name : undefined)
    const header = { ...message, params: { ...params, filename, file: undefined } }
    const response = await fetch('/__devhost/upload', { method: 'POST', body: file, headers: {
      Authorization: `Bearer ${config!.token}`, 'X-Embed-Request': encodeURIComponent(JSON.stringify(header)),
    } })
    if (!response.ok) throw Error(await response.text())
  } catch (err) {
    const code = err instanceof Error && /^[A-Z_]+$/.test(err.message) ? err.message : 'INTERNAL_ERROR'
    deliver({ type: CHANNEL_EMBED_RESPONSE, version: 1, sessionId, requestId, ok: false, error: { code, message: code } })
  }
}

export function debugAttachment(sessionId: string, method: string, params: Record<string, unknown>) {
  const session = link.state?.clients.flatMap(c => c.sessions).find(s => s.id === sessionId)
  if (!session || !ports.has(sessionId)) throw Error('SESSION_EXPIRED')
  const requestId = randomEmbedId('debug')
  return new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => { debugRequests.delete(requestId); reject(Error('TIMEOUT')) }, 60_000)
    debugRequests.set(requestId, response => {
      clearTimeout(timer)
      debugRequests.delete(requestId)
      if (!response.ok) reject(Error(response.error?.message))
      else resolve(!!(response.result as { cleanupPending?: boolean })?.cleanupPending)
    })
    void forward({ type: CHANNEL_EMBED_REQUEST, version: 1, sessionId, contextVersion: session.contextVersion, requestId, method, params })
  })
}

export const localSession = (id: string) => ports.has(id)

// bindSession forwards one app MessagePort to the runtime session.
export function bindSession(sessionId: string, port: MessagePort) {
  ports.set(sessionId, port)
  port.onmessage = ({ data }) => {
    if (isEmbedRequest(data) && data.sessionId === sessionId) void forward(data)
  }
  return () => {
    ports.delete(sessionId)
    port.close()
    send({ op: 'detach', sessionId })
  }
}
