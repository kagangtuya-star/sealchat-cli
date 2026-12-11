import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { zipSync } from 'fflate'
import { CHANNEL_APP_BACKEND_ENTRY, validateManifest } from '../../sdk/src/manifest'
import { normalizeBackendLimits, type BackendLimits } from '../../dev-runtime/src/backend'
import { listFiles } from './build'

export const PACK_LIMITS = {
  zipBytes: 32 << 20,
  totalBytes: 256 << 20,
  fileBytes: 128 << 20,
  entries: 4096,
}

const FIXED_MTIME = new Date('2020-01-01T00:00:00Z')

export interface PackResult {
  zipPath: string
  sha256: string
  entries: string[]
  skipped: string[]
  bytes: number
}

function allowed(file: string): boolean {
  if (file === 'manifest.json' || file === CHANNEL_APP_BACKEND_ENTRY) return true
  if (!file.startsWith('frontend/')) return false
  const parts = file.split('/')
  if (parts.some((part) => part.startsWith('.') || part === 'node_modules')) return false
  return !/\.map$/i.test(file)
}

export async function packApp(
  distDir: string,
  options: { out?: string; limits?: Partial<BackendLimits> } = {},
): Promise<PackResult> {
  const limits = normalizeBackendLimits(options.limits)
  distDir = path.resolve(distDir)
  const manifest = validateManifest(JSON.parse(fs.readFileSync(path.join(distDir, 'manifest.json'), 'utf8')))
  const files = listFiles(distDir).filter((file) => !file.startsWith('pack/'))
  const entries = files.filter(allowed)
  const skipped = files.filter((file) => !allowed(file))

  if (!entries.includes(manifest.frontend.entry)) {
    throw new Error(`frontend.entry ${manifest.frontend.entry} missing from ${distDir}`)
  }
  if (Boolean(manifest.backend) !== entries.includes(CHANNEL_APP_BACKEND_ENTRY)) {
    throw new Error('backend/worker.js and manifest.backend must be present together')
  }
  if (entries.length > PACK_LIMITS.entries) {
    throw new Error(`package has ${entries.length} files (limit ${PACK_LIMITS.entries})`)
  }

  const zipInput: Record<string, [Uint8Array, { mtime: Date; level: 0 | 9 }]> = {}
  let total = 0
  for (const file of entries) {
    const data = fs.readFileSync(path.join(distDir, file))
    if (file !== CHANNEL_APP_BACKEND_ENTRY && data.length > PACK_LIMITS.fileBytes) {
      throw new Error(`${file} exceeds 128 MiB`)
    }
    if (file === CHANNEL_APP_BACKEND_ENTRY && data.length > limits.maxSourceBytes) {
      throw new Error(`backend/worker.js exceeds ${limits.maxSourceBytes} bytes`)
    }
    total += data.length
    const noCompress = /\.(png|jpe?g|webp|gif|woff2?|glb|mp3|ogg|mp4|webm|zip)$/i.test(file)
    zipInput[file] = [new Uint8Array(data), { mtime: FIXED_MTIME, level: noCompress ? 0 : 9 }]
  }

  if (total > PACK_LIMITS.totalBytes) {
    throw new Error('package exceeds 256 MiB uncompressed')
  }

  const zip = zipSync(zipInput)
  if (zip.length > PACK_LIMITS.zipBytes) {
    throw new Error('package ZIP exceeds 32 MiB')
  }

  const zipPath = path.resolve(
    options.out || path.join(distDir, 'pack', `${manifest.id}-${manifest.version || '0.0.0'}.zip`),
  )
  fs.mkdirSync(path.dirname(zipPath), { recursive: true })
  fs.writeFileSync(zipPath, zip)

  return {
    zipPath,
    sha256: createHash('sha256').update(zip).digest('hex'),
    entries,
    skipped,
    bytes: zip.length,
  }
}
