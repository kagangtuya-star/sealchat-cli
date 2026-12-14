import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  CHANNEL_APP_DEFAULT_RELEASE_ASSET_NAME,
  CHANNEL_APP_RELEASE_MANIFEST_KIND,
  validateReleaseManifest,
  type ChannelAppReleaseAuthor,
  type ChannelAppReleaseManifestV1,
  type ChannelAppReleaseMarketplace,
  type ChannelAppReleaseRuntime,
} from '../../sdk/src/releaseManifest'
import type { ChannelAppManifestV1 } from '../../sdk/src/types'
import { packageRoot } from './paths'
import { readProjectManifest } from './vitePlugin'

export interface GenerateReleaseManifestOptions {
  zipPath: string
  outPath?: string
  repo?: string
  tag?: string
  downloadUrl?: string
  manifestUrl?: string
  releaseUrl?: string
  pinnedManifestUrl?: boolean
  assetName?: string
  changelog?: string
  changelogFile?: string
  publishedAt?: string
  prerelease?: boolean
  minSealChatVersion?: string
  maxSealChatVersion?: string
  summary?: string
  description?: string
}

export interface GenerateReleaseManifestResult {
  outPath: string
  zipPath: string
  manifest: ChannelAppReleaseManifestV1
}

export interface InitReleaseWorkflowOptions {
  projectDir: string
  appDir?: string
  workflowPath?: string
  force?: boolean
}

export interface InitReleaseWorkflowResult {
  workflowPath: string
  appDir: string
  overwritten: boolean
}

function normalizeGitHubRepo(raw?: string): string {
  const value = String(raw || '').trim()
  if (!value) return ''
  // Already owner/repo
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
    return value.replace(/\.git$/i, '')
  }
  // Extract from https://github.com/owner/repo(.git) or git+https://... or git@github.com:owner/repo.git
  const match = value.match(/github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#].*)?$/i)
  return match ? match[1] : ''
}

function parseAuthorEntry(raw: unknown): ChannelAppReleaseAuthor | null {
  if (!raw) return null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    const match = trimmed.match(/^([^<(]+?)(?:\s*<([^>]+)>)?(?:\s*\(([^)]+)\))?$/)
    if (!match) return { name: trimmed }
    const out: ChannelAppReleaseAuthor = { name: match[1].trim() }
    if (match[2]?.trim()) out.email = match[2].trim()
    if (match[3]?.trim()) out.url = match[3].trim()
    return out.name ? out : null
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    const name = typeof obj.name === 'string' ? obj.name.trim() : ''
    if (!name) return null
    const out: ChannelAppReleaseAuthor = { name }
    if (typeof obj.url === 'string' && obj.url.trim()) out.url = obj.url.trim()
    if (typeof obj.email === 'string' && obj.email.trim()) out.email = obj.email.trim()
    return out
  }
  return null
}

function extractUrl(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim()) {
    const cleaned = raw.trim().replace(/^git\+/, '').replace(/\.git$/i, '')
    if (/^https:\/\//i.test(cleaned)) return cleaned
    return undefined
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return extractUrl((raw as Record<string, unknown>).url)
  }
  return undefined
}

function readGitHubEventChangelog(repo: string, tag: string): { body?: string; publishedAt?: string; prerelease?: boolean; htmlUrl?: string } {
  const eventPath = process.env.GITHUB_EVENT_PATH
  if (!eventPath || !fs.existsSync(eventPath)) return {}
  try {
    const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'))
    const release = event?.release
    if (!release || typeof release !== 'object') return {}
    if (release.tag_name !== tag || normalizeGitHubRepo(event.repository?.full_name).toLowerCase() !== repo.toLowerCase()) return {}
    return {
      body: typeof release.body === 'string' ? release.body.trim() : undefined,
      publishedAt: typeof release.published_at === 'string' ? release.published_at : undefined,
      prerelease: typeof release.prerelease === 'boolean' ? release.prerelease : undefined,
      htmlUrl: typeof release.html_url === 'string' ? release.html_url : undefined,
    }
  } catch {
    return {}
  }
}

function buildRuntimeSummary(manifest: ChannelAppManifestV1): ChannelAppReleaseRuntime {
  const runtime: ChannelAppReleaseRuntime = {
    hasBackend: Boolean(manifest.backend),
  }
  if (manifest.backend?.defaultScope) {
    runtime.defaultScope = manifest.backend.defaultScope
  }
  if (manifest.frontend?.capabilities?.length) {
    runtime.frontendCapabilities = [...manifest.frontend.capabilities]
  }
  if (manifest.backend?.capabilities?.length) {
    runtime.backendCapabilities = [...manifest.backend.capabilities]
  }
  if (manifest.interop) {
    const deps = Object.entries(manifest.interop.imports || {}).map(([appId, imp]) => ({
      appId,
      ...(imp.required !== undefined ? { required: imp.required } : {}),
      ...(imp.apiVersion ? { apiVersion: imp.apiVersion } : {}),
    }))
    if (manifest.interop.apiVersion || deps.length) {
      runtime.interop = {
        ...(manifest.interop.apiVersion ? { apiVersion: manifest.interop.apiVersion } : {}),
        ...(deps.length ? { dependencies: deps } : {}),
      }
    }
  }
  return runtime
}

export function generateReleaseManifest(
  projectDir: string,
  options: GenerateReleaseManifestOptions,
): GenerateReleaseManifestResult {
  const resolvedProjectDir = path.resolve(projectDir)
  const manifest = readProjectManifest(resolvedProjectDir)
  const zipPath = path.resolve(options.zipPath)
  if (!fs.existsSync(zipPath)) {
    throw new Error(`ZIP archive not found: ${zipPath}`)
  }
  const zipBytes = fs.readFileSync(zipPath)
  const zipSha256 = createHash('sha256').update(zipBytes).digest('hex')
  const zipAssetName = path.basename(zipPath)
  const assetName = (options.assetName || CHANNEL_APP_DEFAULT_RELEASE_ASSET_NAME).trim() || CHANNEL_APP_DEFAULT_RELEASE_ASSET_NAME

  const pkgPath = path.join(resolvedProjectDir, 'package.json')
  const pkg: Record<string, any> = fs.existsSync(pkgPath)
    ? JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    : {}
  const releaseMeta: Record<string, any> =
    pkg.sealchat && typeof pkg.sealchat === 'object' && pkg.sealchat.release && typeof pkg.sealchat.release === 'object'
      ? pkg.sealchat.release
      : {}

  const version = (manifest.version || pkg.version || '').trim()
  if (!version) {
    throw new Error('manifest.json (or package.json) must declare a non-empty "version" before generating a release manifest')
  }

  const repo = normalizeGitHubRepo(
    options.repo || process.env.GITHUB_REPOSITORY || extractUrl(releaseMeta.repository) || extractUrl(pkg.repository),
  )
  const tag = (
    options.tag ||
    (process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : '') ||
    `v${version.replace(/^v/i, '')}`
  ).trim()

  const eventInfo = readGitHubEventChangelog(repo, tag)
  const downloadUrl = (
    options.downloadUrl ||
    (repo ? `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(zipAssetName)}` : '')
  ).trim()
  if (!downloadUrl) {
    throw new Error('Missing --download-url (or provide --repo <owner/repo> --tag <tag> to derive GitHub Release URLs)')
  }

  const manifestUrl = (
    options.manifestUrl ||
    (repo
      ? options.pinnedManifestUrl
        ? `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`
        : `https://github.com/${repo}/releases/latest/download/${encodeURIComponent(assetName)}`
      : '')
  ).trim()

  const releaseUrl = (
    options.releaseUrl ||
    eventInfo.htmlUrl ||
    (repo ? `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}` : '')
  ).trim()

  let changelog = options.changelog?.trim() || ''
  if (!changelog && options.changelogFile) {
    changelog = fs.readFileSync(path.resolve(options.changelogFile), 'utf8').trim()
  }
  if (!changelog && eventInfo.body) {
    changelog = eventInfo.body
  }

  const prerelease = options.prerelease ?? eventInfo.prerelease ?? version.includes('-')
  const publishedAt = options.publishedAt || eventInfo.publishedAt || new Date().toISOString()

  // Marketplace metadata (reserved fields populated from package.json & sealchat.release)
  const authors: ChannelAppReleaseAuthor[] = []
  const rawAuthors = Array.isArray(releaseMeta.authors)
    ? releaseMeta.authors
    : Array.isArray(pkg.authors)
      ? pkg.authors
      : pkg.author
        ? [pkg.author]
        : []
  for (const entry of rawAuthors) {
    const parsed = parseAuthorEntry(entry)
    if (parsed) authors.push(parsed)
  }

  const marketplace: ChannelAppReleaseMarketplace = {}
  if (authors.length) marketplace.authors = authors
  const homepage = extractUrl(releaseMeta.homepage) || extractUrl(pkg.homepage)
  if (homepage) marketplace.homepage = homepage
  const repository = extractUrl(releaseMeta.repository) || extractUrl(pkg.repository) || (repo ? `https://github.com/${repo}` : undefined)
  if (repository) marketplace.repository = repository
  const bugs = extractUrl(releaseMeta.bugs) || extractUrl(pkg.bugs)
  if (bugs) marketplace.bugs = bugs
  const license = typeof releaseMeta.license === 'string' ? releaseMeta.license.trim() : typeof pkg.license === 'string' ? pkg.license.trim() : ''
  if (license) marketplace.license = license
  if (typeof releaseMeta.icon === 'string' && /^https:\/\//i.test(releaseMeta.icon.trim())) {
    marketplace.icon = releaseMeta.icon.trim()
  }
  if (Array.isArray(releaseMeta.screenshots)) {
    const shots = releaseMeta.screenshots.filter((s: unknown) => typeof s === 'string' && /^https:\/\//i.test(s.trim())).map((s: string) => s.trim())
    if (shots.length) marketplace.screenshots = shots
  }
  if (typeof releaseMeta.category === 'string' && releaseMeta.category.trim()) {
    marketplace.category = releaseMeta.category.trim()
  }
  const rawTags = Array.isArray(releaseMeta.tags) ? releaseMeta.tags : Array.isArray(pkg.keywords) ? pkg.keywords : []
  const tags = rawTags.filter((t: unknown) => typeof t === 'string' && t.trim()).map((t: string) => t.trim())
  if (tags.length) marketplace.tags = [...new Set(tags)]

  const minSealChatVersion = (options.minSealChatVersion || releaseMeta.minSealChatVersion || '').trim()
  const maxSealChatVersion = (options.maxSealChatVersion || releaseMeta.maxSealChatVersion || '').trim()

  const summary = (options.summary || releaseMeta.summary || pkg.description || '').trim()
  const description = (options.description || releaseMeta.description || '').trim()

  const doc: ChannelAppReleaseManifestV1 = {
    schemaVersion: 1,
    kind: CHANNEL_APP_RELEASE_MANIFEST_KIND,
    id: manifest.id,
    name: manifest.name,
    version,
    ...(summary ? { summary } : {}),
    ...(description ? { description } : {}),
    ...(manifestUrl ? { manifestUrl } : {}),
    downloadUrl,
    sha256: zipSha256,
    size: zipBytes.length,
    ...(releaseUrl ? { releaseUrl } : {}),
    ...(changelog ? { changelog } : {}),
    publishedAt,
    ...(prerelease ? { prerelease: true } : {}),
    compatibility: {
      manifestSchemaVersion: 1,
      ...(minSealChatVersion ? { minSealChatVersion } : {}),
      ...(maxSealChatVersion ? { maxSealChatVersion } : {}),
    },
    runtime: buildRuntimeSummary(manifest),
    ...(Object.keys(marketplace).length ? { marketplace } : {}),
  }

  const validated = validateReleaseManifest(doc)
  const outPath = path.resolve(options.outPath || path.join(path.dirname(zipPath), assetName))
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, `${JSON.stringify(validated, null, 2)}\n`, 'utf8')

  return { outPath, zipPath, manifest: validated }
}

function findGitRoot(startDir: string): string | null {
  let dir = path.resolve(startDir)
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

export function initGitHubReleaseWorkflow(options: InitReleaseWorkflowOptions): InitReleaseWorkflowResult {
  const projectDir = path.resolve(options.projectDir)
  const gitRoot = findGitRoot(projectDir) || projectDir
  const relAppDir = options.appDir
    ? options.appDir.replace(/\\/g, '/')
    : path.relative(gitRoot, projectDir).replace(/\\/g, '/') || '.'
  const workflowPath = path.resolve(
    options.workflowPath || path.join(gitRoot, '.github/workflows/sealchat-app-release.yml'),
  )
  const existed = fs.existsSync(workflowPath)
  if (existed && !options.force) {
    throw new Error(`Workflow file already exists: ${workflowPath} (pass --force to overwrite)`)
  }
  const tplPath = path.join(packageRoot, 'templates/github/release-channel-app.yml')
  const template = fs.readFileSync(tplPath, 'utf8')
  const rendered = template.replace(/\{\{APP_DIR\}\}/g, relAppDir)
  fs.mkdirSync(path.dirname(workflowPath), { recursive: true })
  fs.writeFileSync(workflowPath, rendered, 'utf8')
  return { workflowPath, appDir: relAppDir, overwritten: existed }
}
