import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { randomEmbedId } from '../../sdk/src/protocol'
import { interopVersionSatisfies } from '../../sdk/src/manifest'
import type { ChannelAppInteropTargetRef, ChannelAppInteropStorageRule } from '../../sdk/src/types'
import { BackendError, interopEventTopic, type BackendExecutionInfo } from './backend'
import type { DevInstance, DevServer } from './server'
import type { HostSession } from './session'

type Args = {
  appId?: string; target?: ChannelAppInteropTargetRef; method?: string; params?: unknown; requestId?: string
  key?: string; prefix?: string; cursor?: string; limit?: number; ifRevision?: number; value?: unknown
  alias?: string; level?: string; topic?: string; payload?: unknown
}
type Binding = { user: string; target: DevInstance; alias: string; updatedAt: number }
type Subscription = { target: DevInstance; channel: string; generation: string; sourceGeneration: string }
type Entry = { input: unknown; result: Promise<unknown>; expires: number }
function fail(code: string, details?: unknown): never { throw new BackendError(code, code, details) }

// The simulator has no full JSON Schema engine. Reject unsupported contracts
// before dispatch (including output contracts), rather than skip assertions.
type Check = (value: unknown) => boolean
const supported = new Set(['type', 'required', 'properties', 'additionalProperties', 'items', 'enum', 'const',
  'minimum', 'maximum', 'minLength', 'maxLength', 'title', 'description', 'default', 'examples', '$comment'])
function compileCheck(raw: unknown): Check {
  if (raw === undefined || raw === true) return () => true
  if (raw === false) return () => false
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('INVALID_PARAMS')
  const schema = raw as Record<string, unknown>
  for (const keyword of Object.keys(schema)) if (!supported.has(keyword)) fail('NOT_SUPPORTED', { keyword })
  const types = Array.isArray(schema.type) ? schema.type : [schema.type]
  const fields = new Map(Object.entries(schema.properties ?? {}).map(([key, spec]) => [key, compileCheck(spec)]))
  const extra = compileCheck(schema.additionalProperties)
  const item = compileCheck(schema.items)
  return value => {
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    if (schema.type !== undefined && !types.includes(type) && !(types.includes('integer') && Number.isInteger(value))) return false
    if (Object.hasOwn(schema, 'const') && !isDeepStrictEqual(value, schema.const)) return false
    if (Array.isArray(schema.enum) && !schema.enum.some(v => isDeepStrictEqual(v, value))) return false
    if (typeof value === 'number') return !(typeof schema.minimum === 'number' && value < schema.minimum)
      && !(typeof schema.maximum === 'number' && value > schema.maximum)
    if (typeof value === 'string') {
      const length = [...value].length
      return !(typeof schema.minLength === 'number' && length < schema.minLength)
        && !(typeof schema.maxLength === 'number' && length > schema.maxLength)
    }
    if (Array.isArray(value)) return value.every(item)
    if (!value || typeof value !== 'object') return true
    if (Array.isArray(schema.required) && !schema.required.every(k => Object.hasOwn(value, k))) return false
    return Object.entries(value).every(([key, child]) => (fields.get(key) ?? extra)(child))
  }
}
function candidate(i: DevInstance) {
  return { appId: i.app.appId, instanceId: i.id, name: i.name, scope: i.scope, channelId: i.channelId ?? null }
}
function valid(i: DevInstance) { return i.app.enabled && i.app.world.instances.get(i.id) === i }
function imported(source: DevInstance, id: string) {
  const imports = source.app.manifest.interop?.imports
  return imports && Object.hasOwn(imports, id) ? imports[id] : undefined
}
function eventAllowed(source: DevInstance, target: DevInstance, topic: string) {
  return valid(source) && valid(target) && source.app.world === target.app.world
    && interopVersionSatisfies(imported(source, target.app.appId)?.apiVersion, target.app.manifest.interop?.apiVersion)
    && source.app.approved.includes(`import:${target.app.appId}/events/${topic}`)
    && target.app.approved.includes(`export:events/${topic}`)
}
function storageAllowed(source: DevInstance, target: DevInstance, key: string, write: boolean) {
  if (!key || /^scstate:|[\0\r\n]/.test(key)) return false
  const covers = (instance: DevInstance, rules: ChannelAppInteropStorageRule[] | undefined, side: string) =>
    rules?.some(rule => key.startsWith(rule.prefix) && (!write || rule.access === 'readwrite')
      && instance.app.approved.includes(`${side}storage.${write ? 'write' : 'read'}/${rule.prefix}`)) ?? false
  return covers(target, target.app.manifest.interop?.exports?.storage, 'export:')
    && covers(source, imported(source, target.app.appId)?.storage, `import:${target.app.appId}/`)
}

// All handles are re-resolved in the caller's world. Never retain a worker,
// a user permission snapshot or a credential in a binding.
export class DevInterop {
  private readonly bindings = new WeakMap<DevInstance, Map<string, Binding>>()
  private readonly subscriptions = new Map<HostSession, Map<string, Subscription>>()
  private readonly leases = new Map<string, { target: DevInstance; check: () => void }>()
  private readonly requests = new Map<string, Entry>()
  private readonly rates = new WeakMap<DevInstance, { start: number; count: number }>()
  constructor(private readonly server: DevServer) {}

  close(session: HostSession) { this.subscriptions.delete(session) }

  checkLease(target: DevInstance, info: BackendExecutionInfo) {
    const lease = this.leases.get(info.lease || '')
    if (!lease || lease.target !== target) fail('SESSION_EXPIRED')
    lease.check()
  }

  private resolve(session: HostSession, ref: ChannelAppInteropTargetRef = {}) {
    const { instance: source, client } = session
    const { world } = client
    let { appId, instanceId, binding, channelId } = ref
    if (ref.scope && !['world', 'channel'].includes(ref.scope)) fail('INVALID_PARAMS')
    let resolvedBy = instanceId ? 'instance' : 'unique'
    if (binding && !instanceId) {
      const map = this.bindings.get(source)
      const saved = map?.get(JSON.stringify([client.user.id, binding])) ?? map?.get(JSON.stringify(['', binding]))
      if (saved) {
        if (!valid(saved.target)) fail('APP_BINDING_STALE')
        if (appId && appId !== saved.target.app.appId) fail('INSTANCE_MISMATCH')
        instanceId = saved.target.id
        resolvedBy = saved.user ? 'binding:personal' : 'binding:instance'
      } else if (!appId) fail('APP_NOT_FOUND')
    }
    const explicit = instanceId ? world.instances.get(instanceId) : undefined
    if (instanceId && (!explicit || !world.canRead(client.user.id, explicit.channelId || session.channelId))) fail('INSTANCE_NOT_FOUND')
    if (explicit && appId && explicit.app.appId !== appId) fail('INSTANCE_MISMATCH')
    appId = appId || explicit?.app.appId
    if (!appId) fail('INVALID_PARAMS')
    if (source.app.appId === appId) fail('CALL_CYCLE_DETECTED')
    const spec = imported(source, appId)
    if (!spec) fail('CAPABILITY_DENIED')
    const app = [...world.apps.values()].find(a => a.appId === appId)
    if (!app) fail('APP_DEPENDENCY_MISSING', { appId, required: !!spec.required })
    if (!app.enabled) fail('APP_DISABLED')
    const candidates = app.instances().filter(i => (!explicit || i === explicit)
      && (!ref.scope || i.scope === ref.scope)
      && (!channelId || !i.channelId || i.channelId === channelId)
      && world.canRead(client.user.id, i.channelId || session.channelId)).sort((a, b) => a.id.localeCompare(b.id))
    if (!candidates.length) fail(explicit ? 'INSTANCE_MISMATCH' : 'APP_NOT_FOUND')
    if (candidates.length > 1) fail('APP_AMBIGUOUS', { appId, candidates: candidates.slice(0, 20).map(candidate), total: candidates.length })
    const target = candidates[0]
    const apiVersion = app.manifest.interop?.apiVersion ?? null
    if (!interopVersionSatisfies(spec.apiVersion, apiVersion)) fail('APP_VERSION_INCOMPATIBLE')
    const channel = target.channelId || channelId || session.channelId
    if (!world.canRead(client.user.id, channel)) fail('PERMISSION_DENIED')
    return { target, channel, info: { ...candidate(target), apiVersion, version: app.manifest.version, resolvedBy } }
  }

  private bindingView(session: HostSession, b: Binding) {
    const accessible = session.client.world.canRead(session.client.user.id, b.target.channelId || session.channelId)
    return { alias: b.alias, level: b.user ? 'personal' : 'instance', updatedAt: b.updatedAt,
      sourceInstanceId: session.instance.id, targetAppId: b.target.app.appId, targetInstanceId: accessible ? b.target.id : '',
      status: !valid(b.target) ? 'stale' : accessible ? 'ok' : 'inaccessible',
      target: valid(b.target) && accessible ? candidate(b.target) : undefined }
  }

  private binding(session: HostSession, op: string, args: Args) {
    const { instance, client } = session
    let map = this.bindings.get(instance)
    if (!map) this.bindings.set(instance, map = new Map())
    if (op === 'apps.binding.list') return [...map.values()].filter(b => !b.user || b.user === client.user.id).map(b => this.bindingView(session, b))
    const { alias, level = 'personal' } = args
    if (!alias || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(alias) || !['personal', 'instance'].includes(level)) fail('INVALID_PARAMS')
    const user = level === 'personal' ? client.user.id : ''
    const p = client.world.permissions(client.user.id, session.channelId)
    if (!user && !p.canManageWorld && !(instance.channelId && p.canManageChannel)) fail('PERMISSION_DENIED')
    const key = JSON.stringify([user, alias])
    if (op === 'apps.binding.delete') return { deleted: map.delete(key) }
    if (op !== 'apps.binding.set') fail('NOT_SUPPORTED')
    const { target } = this.resolve(session, { ...args.target, binding: undefined })
    if (!map.has(key) && [...map.values()].filter(b => b.user === user).length >= 64) fail('QUOTA_EXCEEDED')
    const saved = { user, target, alias, updatedAt: this.server.scheduler.now() }
    map.set(key, saved)
    return this.bindingView(session, saved)
  }

  private once(key: string, input: unknown, run: () => Promise<unknown>) {
    const now = this.server.scheduler.now()
    for (const [k, entry] of this.requests) if (entry.expires <= now) this.requests.delete(k)
    const old = this.requests.get(key)
    if (old) {
      if (!isDeepStrictEqual(old.input, input)) fail('IDEMPOTENCY_CONFLICT')
      return old.result
    }
    if (this.requests.size >= 4096) fail('RUNTIME_BUSY')
    const entry: Entry = { input: structuredClone(input), result: run(), expires: Infinity }
    this.requests.set(key, entry)
    const finish = () => { entry.expires = this.server.scheduler.now() + 600_000 }
    entry.result.then(finish, finish)
    return entry.result
  }

  async execute(session: HostSession, op: string, raw: unknown, signal: AbortSignal) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('INVALID_PARAMS')
    const args = raw as Args
    const { client, instance: source, channelId } = session
    const { world, user } = client
    const sourceGeneration = source.app.generation
    const checkSession = () => {
      if (signal.aborted || session.closed || !client.connected || client.channelId !== channelId) fail('SESSION_EXPIRED')
      if (!valid(source) || source.app.generation !== sourceGeneration) fail('CONTEXT_CHANGED')
      if (!world.canRead(user.id, channelId)) fail('PERMISSION_DENIED')
    }
    checkSession()
    if (op === 'apps.pick') fail('NOT_SUPPORTED')
    if (op === 'apps.list') {
      return Object.entries(source.app.manifest.interop?.imports || {}).filter(([id]) => !args.appId || id === args.appId).map(([appId, spec]) => {
        const app = [...world.apps.values()].find(a => a.appId === appId)
        const instances = app?.instances().filter(i => world.canRead(user.id, i.channelId || channelId)).map(candidate) || []
        const apiVersion = app?.manifest.interop?.apiVersion ?? null
        const status = !app ? 'not_installed' : !app.enabled ? 'disabled' : !instances.length ? 'no_instance'
          : !interopVersionSatisfies(spec.apiVersion, apiVersion) ? 'version_incompatible'
          : !source.app.approved.some(c => c.startsWith(`import:${appId}/`)) ? 'unauthorized'
          : instances.length > 1 ? 'ambiguous' : 'ready'
        return { appId, apiVersion, name: app?.manifest.name, version: app?.manifest.version, required: !!spec.required, requiredApiVersion: spec.apiVersion, status, instances }
      })
    }
    if (op.startsWith('apps.binding.')) return this.binding(session, op, args)
    if (op === 'interop.publish') {
      if (!client.canSend()) fail('PERMISSION_DENIED')
      return this.publish(source, args.topic, args.payload)
    }
    if (op === 'interop.unsubscribe') return { deleted: this.subscriptions.get(session)?.delete(JSON.stringify([args.target?.instanceId, args.topic])) ?? false }
    const { target, channel, info } = this.resolve(session, args.target)
    const app = target.app
    const generation = app.generation
    const exports = app.manifest.interop?.exports
    const canWrite = () => world.canSend(user.id, channel)
    const rpcApproved = (name: string, access: string) => app.approved.includes(`export:rpc.${access}/${name}`)
    const rpcImported = (name: string) => source.app.approved.includes(`import:${app.appId}/rpc/${name}`)
    if (op === 'apps.resolve') return info
    if (op === 'apps.describe') return { ...info, caller: { type: 'app', canWrite: canWrite() }, exports: {
      rpc: Object.entries(exports?.rpc || {}).map(([name, method]) => {
        const approved = rpcApproved(name, method.access)
        return { name, ...method, approved, allowed: approved && rpcImported(name) && (method.access === 'read' || canWrite()) }
      }),
      storage: (exports?.storage || []).map(rule => ({ ...rule, approved: app.approved.includes(`export:storage.read/${rule.prefix}`),
        canRead: storageAllowed(source, target, rule.prefix, false), canWrite: canWrite() && storageAllowed(source, target, rule.prefix, true) })),
      events: (exports?.events || []).map(topic => ({ topic, approved: app.approved.includes(`export:events/${topic}`), allowed: eventAllowed(source, target, topic) })),
    } }
    if (op === 'interop.subscribe') {
      const topic = args.topic
      if (!topic || !eventAllowed(source, target, topic)) fail('APP_EVENT_DENIED')
      let subs = this.subscriptions.get(session)
      if (!subs) this.subscriptions.set(session, subs = new Map())
      const key = JSON.stringify([target.id, topic])
      if (!subs.has(key) && subs.size >= 32) fail('QUOTA_EXCEEDED')
      subs.set(key, { target, channel, generation, sourceGeneration })
      return { appId: app.appId, instanceId: target.id, topic }
    }
    const { requestId, method, params } = args
    if (requestId && !/^[A-Za-z0-9._:-]{1,128}$/.test(requestId)) fail('INVALID_PARAMS')
    const scope = [world.id, user.id, source.app.id, source.id, sourceGeneration, channelId, app.id, target.id, generation, channel, op]
    if (op === 'apps.call') {
      if (!method || !exports?.rpc || !Object.hasOwn(exports.rpc, method)) fail('APP_METHOD_NOT_EXPORTED')
      const spec = exports.rpc[method]
      const write = spec.access === 'write'
      const check = () => {
        checkSession()
        if (!valid(target) || app.generation !== generation) fail('CONTEXT_CHANGED')
        if (!rpcApproved(method, spec.access) || !rpcImported(method)) fail('CAPABILITY_DENIED')
        if (!world.canRead(user.id, channel) || (write && !canWrite())) fail('PERMISSION_DENIED')
      }
      check()
      if (app.backendStatus !== 'enabled' || !app.backendSource) fail('APP_NOT_READY')
      if (!target.backend().registrations.rpc.includes(method)) fail('APP_METHOD_NOT_FOUND')
      if (!compileCheck(spec.inputSchema)(params ?? null)) fail('INVALID_PARAMS')
      const outputMatches = compileCheck(spec.outputSchema)
      const run = async () => {
        const lease = randomEmbedId('dlg')
        this.leases.set(lease, { target, check })
        try {
          const result = await target.invokeBackend({ kind: 'delegated', userId: user.id, channelId: channel, lease,
            caller: { type: 'app', appId: source.app.appId, instanceId: source.id, channelId },
            readOnly: !write, requestId, target: { type: 'rpc', name: method }, input: params ?? null }, signal)
          check()
          if (!outputMatches(result ?? null)) fail('APP_ERROR')
          return result
        } catch (error) {
          if (write && error instanceof BackendError && ['TIMEOUT', 'SESSION_EXPIRED'].includes(error.code)) fail('RESULT_UNKNOWN')
          throw error
        } finally { this.leases.delete(lease) }
      }
      return write && requestId ? this.once(JSON.stringify([...scope, method, requestId]), params ?? null, run) : run()
    }
    const listing = op === 'apps.storage.list'
    const key = listing ? args.prefix : args.key?.trim()
    const write = op === 'apps.storage.set' || op === 'apps.storage.delete'
    if (!listing && !write && op !== 'apps.storage.get') fail('NOT_SUPPORTED')
    if (!key || !storageAllowed(source, target, key, write)) fail('APP_STORAGE_DENIED')
    const owner = target.owner()
    const { storage } = this.server
    if (listing) {
      const limit = Math.min(100, (args.limit ?? 0) > 0 ? args.limit! : 50)
      const tag = createHash('sha256').update(JSON.stringify([...scope, key])).digest('hex')
      if (args.cursor && !args.cursor.startsWith(`${tag}:`)) fail('INVALID_PARAMS')
      const after = args.cursor?.slice(tag.length + 1)
      const { seq, items } = storage.list(owner, key, after, limit + 1)
      return { seq, items: items.slice(0, limit), cursor: items.length > limit ? `${tag}:${items[limit - 1].key}` : '' }
    }
    if (!write) return storage.get(owner, key)
    if (!canWrite()) fail('PERMISSION_DENIED')
    if (!Number.isSafeInteger(args.ifRevision) || args.ifRevision! < 0) fail('INVALID_PARAMS')
    const run = async () => {
      const remove = op === 'apps.storage.delete'
      const mutation = remove ? storage.delete(owner, key, args.ifRevision, user.id) : storage.set(owner, key, args.value, args.ifRevision, user.id)
      if (mutation.changed) this.server.broadcastStorage(target, mutation)
      return remove ? { key, deleted: mutation.changed, seq: mutation.seq } : mutation.item
    }
    return requestId ? this.once(JSON.stringify([...scope, key, requestId]), [args.value, args.ifRevision], run) : run()
  }

  publish(target: DevInstance, topic: string | undefined, payload: unknown) {
    if (!topic || !target.app.manifest.interop?.exports?.events?.includes(topic)) fail('APP_EVENT_DENIED')
    if (!target.app.approved.includes(`export:events/${topic}`)) fail('CAPABILITY_DENIED')
    if (Buffer.byteLength(JSON.stringify(payload ?? null)) > 16384) fail('PAYLOAD_TOO_LARGE')
    const at = this.server.scheduler.now()
    let rate = this.rates.get(target)
    if (!rate || at - rate.start >= 1000) this.rates.set(target, rate = { start: at, count: 0 })
    if (++rate.count > 20) fail('RATE_LIMITED')
    const event = { eventId: randomEmbedId('iev'), appId: target.app.appId, instanceId: target.id, topic, at, payload: payload ?? null }
    const name = interopEventTopic(event.appId, topic)
    for (const [session, subs] of this.subscriptions) {
      const key = JSON.stringify([target.id, topic])
      const sub = subs.get(key)
      if (!sub || sub.target !== target || !session.client.connected) continue
      const { world, user } = session.client
      if (sub.generation !== target.app.generation || sub.sourceGeneration !== session.instance.app.generation
        || !eventAllowed(session.instance, target, topic) || !world.canRead(user.id, session.channelId)
        || !world.canRead(user.id, sub.channel)) { subs.delete(key); continue }
      session.emit(name, event)
    }
    for (const source of target.app.world.instances.values()) {
      if (!source.app.backendSource || !eventAllowed(source, target, topic)) continue
      try {
        if (!source.backend().registrations.events.includes(name)) continue
        source.invokeBackend({ kind: 'background', target: { type: 'event', name }, input: event })
          .catch(error => this.server.record({ dir: 'backend', instanceId: source.id, topic, error: error.code }))
      } catch { this.server.record({ dir: 'backend', instanceId: source.id, topic, error: 'APP_NOT_READY' }) }
    }
    return { eventId: event.eventId }
  }
}
