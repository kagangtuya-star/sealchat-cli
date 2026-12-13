import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { EmbedAttachment } from '../../sdk/src/types'
import { DevRuntimeError } from './storage'

export const MAX_ATTACHMENT = 16 * 1024 * 1024
const id = () => randomBytes(16).toString('hex')
const key = /^[0-9a-f]{32}$/
type Row = Omit<EmbedAttachment, 'url'> & { object: string; owner: string; creator: string; instanceId: string }
type Actor = { owner: string; user: string; instanceId: string; manage: boolean }

function checkFile(file: Blob, bytes: Buffer, imageOnly: boolean) {
  const type = file.type.toLowerCase()
  const signature = bytes.toString('hex', 0, 12)
  const image = signature.startsWith('89504e470d0a1a0a') ? 'image/png'
    : signature.startsWith('ffd8ff') ? 'image/jpeg'
    : /^47494638(37|39)61/.test(signature) ? 'image/gif'
    : /^52494646.{8}57454250/.test(signature) ? 'image/webp' : ''
  if (image && image === type) return type
  if (!imageOnly && !image && (type === 'text/plain' || type === 'application/json')) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (type === 'application/json') JSON.parse(text)
      if (!text.includes('\0')) return type
    } catch { /* invalid UTF-8 or JSON */ }
  }
  throw new DevRuntimeError('INVALID_PARAMS', 'unsupported or invalid file')
}

// Rename commits the index only after writing the new object. The CLI takes
// the same short-lived lock for destructive GC, never for ordinary inspection.
export class DevAttachments {
  base = ''
  private readonly dir: string
  constructor(project: string) {
    this.dir = path.join(project, '.sealchat-dev', 'attachments')
  }
  private file(name: string) { return path.join(this.dir, name) }
  private dirs(create: boolean) {
    for (const dir of [path.dirname(this.dir), this.dir, this.file('objects')]) {
      if (create) fs.mkdirSync(dir, { recursive: true })
      if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) throw new DevRuntimeError('PERMISSION_DENIED')
    }
  }
  private locked<T>(fn: () => T) {
    this.dirs(true)
    const ignore = path.join(path.dirname(this.dir), '.gitignore')
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n', { flag: 'wx' })
    const lock = this.file('write.lock')
    try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }) }
    catch { throw new DevRuntimeError('RUNTIME_BUSY', 'attachments locked') }
    try { return fn() } finally { fs.unlinkSync(lock) }
  }
  private rows(): Row[] {
    this.dirs(false)
    const index = this.file('metadata.json')
    if (!fs.existsSync(index)) return []
    if (!fs.lstatSync(index).isFile()) throw new DevRuntimeError('INVALID_PARAMS')
    const rows: Row[] = JSON.parse(fs.readFileSync(index, 'utf8'))
    if (!Array.isArray(rows) || rows.some(r => typeof r.object !== 'string' || !key.test(r.object) || !key.test(r.attachmentId))) throw new DevRuntimeError('INVALID_PARAMS')
    return rows
  }
  private view({ object, owner, creator, instanceId, ...row }: Row): EmbedAttachment {
    const version = row.revision > 1 ? `?v=${row.revision}` : ''
    return { ...row, url: `${this.base}/api/v1/attachment/${row.attachmentId}${version}` }
  }
  inspect() {
    return this.rows().map(r => ({ ...this.view(r), creator: r.creator, instanceId: r.instanceId, owner: r.owner }))
  }
  verify(apply = false) {
    const scan = () => {
      const rows = this.rows()
      const refs = new Set(rows.map(r => r.object))
      const objects = this.file('objects')
      const orphans = fs.existsSync(objects) ? fs.readdirSync(objects).filter(n => key.test(n) && !refs.has(n)) : []
      if (apply && orphans.length && !fs.existsSync(this.file('metadata.json'))) {
        throw new DevRuntimeError('INVALID_PARAMS', 'metadata.json missing; refusing to delete objects')
      }
      const missing = rows.filter(r => !fs.existsSync(path.join(objects, r.object))).map(r => r.attachmentId)
      if (apply) for (const name of orphans) fs.unlinkSync(path.join(objects, name))
      return { missing, orphans, removed: apply ? orphans.length : 0 }
    }
    return apply ? this.locked(scan) : scan()
  }
  read(id: string) {
    const row = this.rows().find(r => r.attachmentId === id)
    if (!row) return
    const file = this.file(`objects/${row.object}`)
    if (!fs.lstatSync(file).isFile()) return
    return { type: row.mimeType, data: fs.readFileSync(file) }
  }
  execute(actor: Actor, method: string, p: Record<string, any>, bytes?: Buffer) {
    const find = (rows: Row[]) => {
      const row = rows.find(r => r.attachmentId === p.attachmentId && r.owner === actor.owner)
      if (!row) throw new DevRuntimeError('NOT_FOUND')
      return row
    }
    if (method === 'attachments.list') {
      const limit = p.limit ?? 50
      const rows = this.rows().filter(r => r.owner === actor.owner && r.attachmentId > (p.cursor || ''))
      return { items: rows.slice(0, limit).map(r => this.view(r)), nextCursor: rows.length > limit ? rows[limit - 1].attachmentId : undefined }
    }
    if (method === 'attachments.get') return this.view(find(this.rows()))
    return this.locked(() => {
      const rows = this.rows()
      const old = p.attachmentId ? find(rows) : undefined
      if (old && old.creator !== actor.user && !actor.manage) throw new DevRuntimeError('PERMISSION_DENIED')
      if (old && p.ifRevision !== undefined && old.revision !== p.ifRevision) throw new DevRuntimeError('REVISION_CONFLICT')
      const attachmentId = old?.attachmentId || id()
      const next = rows.filter(r => r !== old)
      let row: Row | undefined
      if (method !== 'attachments.delete') {
        if (!bytes?.length) throw new DevRuntimeError('INVALID_PARAMS')
        const mimeType = checkFile(p.file, bytes, method === 'attachments.uploadImage')
        const filename = p.filename || p.file.name || `file.${mimeType.split('/')[1]}`
        if (filename.length > 255 || /[\\/\x00-\x1f]/.test(filename)) throw new DevRuntimeError('INVALID_PARAMS')
        const now = Date.now()
        row = { attachmentId, filename, mimeType, size: bytes.length, revision: (old?.revision || 0) + 1,
          createdAt: old?.createdAt || now, updatedAt: now, instanceId: actor.instanceId,
          owner: actor.owner, creator: old?.creator || actor.user, object: id() }
        next.push(row)
        next.sort((a, b) => a.attachmentId < b.attachmentId ? -1 : 1)
        fs.writeFileSync(this.file(`objects/${row.object}`), bytes, { flag: 'wx' })
      }
      const tmp = this.file(`${id()}.tmp`)
      try {
        fs.writeFileSync(tmp, JSON.stringify(next), { flag: 'wx' })
        fs.renameSync(tmp, this.file('metadata.json'))
      } catch (error) {
        if (row) fs.unlinkSync(this.file(`objects/${row.object}`))
        fs.rmSync(tmp, { force: true })
        throw error
      }
      let cleanupPending = false
      if (old && !next.some(r => r.object === old.object)) {
        try { fs.unlinkSync(this.file(`objects/${old.object}`)) }
        catch (e: any) { cleanupPending = e.code !== 'ENOENT' }
      }
      return { ...(row ? this.view(row) : { attachmentId }), cleanupPending }
    })
  }
}
