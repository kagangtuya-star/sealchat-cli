import { hostDomain, hostMethods, type HostTopic, type HostNote, type HostClue } from '../../sdk/src/hostEvents'
import { randomEmbedId } from '../../sdk/src/protocol'
import type { HostSession } from './session'
import type { DevWorld } from './server'
import { DevRuntimeError } from './storage'

type Resource<T> = { item: T; viewers: Set<string> }
type State = { notes: Map<string, Resource<HostNote>>; clues: Map<string, Resource<HostClue>> }
const states = new WeakMap<DevWorld, State>()
const admin = (session: HostSession) => ['owner', 'admin'].includes(session.client.role() || '')
const denied = (): never => { throw new DevRuntimeError('PERMISSION_DENIED') }
const invalid = (): never => { throw new DevRuntimeError('INVALID_PARAMS') }
const conflict = (): never => { throw new DevRuntimeError('REVISION_CONFLICT') }

function emit(s: HostSession, type: HostTopic, resourceId?: string, revision?: number, data: unknown = {}) {
  const domain = hostDomain(type)
  if (!s.hostDomains.has(domain) || !s.client.connected || s.closed || !s.client.world.canRead(s.client.user.id, s.channelId)) return
  if (domain !== 'system' && !s.has(`${domain}.read`)) return
  s.emit(`host:${domain}`, { id: randomEmbedId('host'), type, timestamp: s.server.scheduler.now(), resourceId, revision, data,
    scope: domain === 'notes' ? { type: 'channel', id: s.channelId } : { type: 'world', id: s.client.world.id } })
}
export function resyncHost(s: HostSession) { emit(s, 'system.resync') }

export function devHostRequest(s: HostSession, method: string, p: Record<string, any>) {
  const { world, user } = s.client
  if (!world.canRead(user.id, s.channelId)) return denied()
  if (method.startsWith('hostEvents.')) {
    const domain = hostDomain(p.pattern)
    if (method === 'hostEvents.unsubscribe') return void s.hostDomains.delete(domain)
    if (domain !== 'system' && !s.has(`${domain}.read`)) throw new DevRuntimeError('CAPABILITY_DENIED')
    s.hostDomains.add(domain)
    return
  }
  const capability = hostMethods.get(method)!
  const domain = method.split('.')[0]
  if (!s.has(capability) || (domain !== 'notifications' && !s.has(`${domain}.read`))) throw new DevRuntimeError('CAPABILITY_DENIED')
  if (s.client.role() === 'spectator' && !capability.endsWith('.read')) return denied()
  const state: State = states.get(world) ?? { notes: new Map(), clues: new Map() }
  states.set(world, state)
  const each = (fn: (target: HostSession) => void) => {
    for (const client of s.server.clients) if (client.world === world && client.connected) client.sessions.forEach(fn)
  }
  const targets = (ids: unknown, channel: boolean): string[] => {
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(id => typeof id !== 'string' || !world.role(id) || (channel && !world.canRead(id, s.channelId)))) return invalid()
    return [...new Set<string>(ids)]
  }
  if (domain === 'notifications') {
    if (![p.title, p.content].every(v => typeof v === 'string' && v.trim()) || [...p.title].length > 64 || [...p.content].length > 120) return invalid()
    const kind = method === 'notifications.show' ? 'local' : p.target?.type
    if (method === 'notifications.push' && !['channel', 'world', 'users'].includes(kind)) return invalid()
    if (kind !== 'local' && (!s.client.canSend() || (kind === 'world' && !admin(s)))) return denied()
    const ids = kind === 'users' ? targets(p.target.userIds, true) : []
    each(t => {
      if (kind === 'local' ? t.client === s.client : kind === 'world' || (kind === 'users' ? ids.includes(t.client.user.id) : world.canRead(t.client.user.id, s.channelId))) {
        emit(t, 'notifications.received', undefined, undefined, { title: p.title, content: p.content, source: s.instance.app.manifest.name })
      }
    })
    return
  }
  const now = s.server.scheduler.now()
  if (domain === 'notes') {
    const visible = (r: Resource<HostNote>, t: HostSession) => r.item.channelId === t.channelId && (r.item.visibility === 'all' || r.viewers.has(t.client.user.id))
    if (method === 'notes.list') return [...state.notes.values()].filter(r => visible(r, s)).map(r => ({ ...r.item }))
    const create = method === 'notes.create'
    const r: Resource<HostNote> | undefined = create ? { item: { id: randomEmbedId('note'), creatorId: user.id, channelId: s.channelId,
      title: '', content: '', color: 'yellow', isPinned: false, updatedAt: now, visibility: p.visibility ?? 'owner' }, viewers: new Set([user.id]) } : state.notes.get(p.noteId)
    if (!r || !visible(r, s)) throw new DevRuntimeError('NOT_FOUND')
    const n = r.item
    if (method === 'notes.get') return { ...n }
    const manage = n.creatorId === user.id || world.permissions(user.id, s.channelId).canManageChannel
    if (method === 'notes.push') {
      const ids = targets(p.targetUserIds, true)
      if (!manage && n.visibility !== 'all' && ids.some(id => !r.viewers.has(id))) return denied()
      if (n.visibility !== 'all') { n.visibility = 'viewers'; ids.forEach(id => r.viewers.add(id)) }
      each(t => { if (visible(r, t) && ids.includes(t.client.user.id)) emit(t, 'notes.pushed', n.id, now) })
      return
    }
    if (method === 'notes.delete') {
      if (!manage) return denied()
      state.notes.delete(n.id)
      each(t => { if (visible(r, t)) emit(t, 'notes.deleted', n.id) })
      return
    }
    if (create && !['owner', 'all'].includes(n.visibility)) return invalid()
    for (const key of ['title', 'content', 'color', 'isPinned'] as const) if (p[key] !== undefined) Object.assign(n, { [key]: p[key] })
    n.updatedAt = now
    state.notes.set(n.id, r)
    each(t => { if (visible(r, t)) emit(t, create ? 'notes.created' : 'notes.updated', n.id, now) })
    return { ...n }
  }
  const visible = (r: Resource<HostClue>, t: HostSession) => admin(t) || (r.item.status === 'published' && r.viewers.has(t.client.user.id))
  const detail = (r: Resource<HostClue>) => ({ ...r.item, effectiveAccess: admin(s) ? 'edit' : 'view' })
  if (method === 'clues.list') return [...state.clues.values()].filter(r => visible(r, s)).map(r => {
    const { content, contentFormat, ...summary } = detail(r)
    return summary
  })
  const create = method === 'clues.create'
  const r: Resource<HostClue> | undefined = create ? { item: { id: randomEmbedId('clue'), worldId: world.id, title: '', kind: 'text', revision: 1,
    publishSeq: 0, status: 'draft', effectiveAccess: 'edit', content: '', contentFormat: 'plain' }, viewers: new Set() } : state.clues.get(p.clueId)
  if (!r || !visible(r, s)) throw new DevRuntimeError('NOT_FOUND')
  if (method === 'clues.get') return detail(r)
  if (!admin(s)) return denied()
  const c = r.item
  const before = new Set<HostSession>()
  each(t => { if (!create && visible(r, t)) before.add(t) })
  let topic: HostTopic
  if (create || method === 'clues.update' || method === 'clues.delete') {
    if (!create && p.expectedRevision !== c.revision) return conflict()
    if (method === 'clues.delete') {
      state.clues.delete(c.id)
      before.forEach(t => emit(t, 'clues.deleted', c.id))
      return
    }
    if (!(p.title ?? c.title).trim()) return invalid()
    for (const key of ['title', 'content', 'contentFormat', 'kind', 'imageAttachmentId', 'imageUrl', 'embedUrl']) if (p[key] !== undefined) Object.assign(c, { [key]: p[key] })
    if (!create) c.revision++
    topic = create ? 'clues.created' : 'clues.updated'
  } else {
    if (p.expectedPublishSeq !== c.publishSeq) return conflict()
    if (method === 'clues.reveal') targets(p.targetUserIds, false).forEach(id => r.viewers.add(id))
    c.status = method === 'clues.unpublish' ? 'draft' : 'published'
    if (method !== 'clues.unpublish') c.publishSeq++
    topic = method === 'clues.unpublish' ? 'clues.unpublished' : method === 'clues.reveal' ? 'clues.revealed' : 'clues.published'
  }
  state.clues.set(c.id, r)
  each(t => {
    if (visible(r, t)) emit(t, topic, c.id, c.revision, { publishSeq: c.publishSeq })
    else if (before.has(t)) emit(t, 'clues.deleted', c.id)
  })
  return detail(r)
}
