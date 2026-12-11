import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface AuthProfile {
  url: string
  apiKey: string
  updatedAt: string
}

export interface CredentialsStore {
  schemaVersion: 1
  defaultProfile: string
  profiles: Record<string, AuthProfile>
}

export interface ProjectConfig {
  schemaVersion?: 1
  profile?: string
  url?: string
  worldId?: string
  channelId?: string
  installScope?: 'channel' | 'world' | 'none'
  app?: {
    id?: string
    worldAppId?: string
    instanceId?: string
    templateId?: string
  }
  limitsFile?: string
}

export interface ResolvedConnection {
  url: string
  apiKey: string
  profile?: string
  source: string
  projectConfig?: ProjectConfig
  projectConfigPath?: string
}

export function getConfigDir(): string {
  if (process.env.SEALCHAT_CONFIG_DIR) {
    return path.resolve(process.env.SEALCHAT_CONFIG_DIR)
  }
  return path.join(os.homedir(), '.sealchat')
}

export function getCredentialsPath(): string {
  return path.join(getConfigDir(), 'credentials.json')
}

export function loadCredentialsStore(): CredentialsStore {
  const file = getCredentialsPath()
  if (!fs.existsSync(file)) {
    return { schemaVersion: 1, defaultProfile: 'default', profiles: {} }
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  return {
    schemaVersion: 1,
    defaultProfile: typeof raw.defaultProfile === 'string' && raw.defaultProfile ? raw.defaultProfile : 'default',
    profiles: raw.profiles && typeof raw.profiles === 'object' ? raw.profiles : {},
  }
}

export function saveCredentialsStore(store: CredentialsStore): string {
  const file = getCredentialsPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const content = `${JSON.stringify(store, null, 2)}\n`
  fs.writeFileSync(file, content, { mode: 0o600 })
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // Windows NTFS ignores POSIX mode bits.
  }
  return file
}

export function saveAuthProfile(profileName: string, url: string, apiKey: string, setDefault = true): string {
  const store = loadCredentialsStore()
  store.profiles[profileName] = {
    url: normalizeServerUrl(url),
    apiKey: apiKey.trim(),
    updatedAt: new Date().toISOString(),
  }
  if (setDefault || !store.defaultProfile) {
    store.defaultProfile = profileName
  }
  return saveCredentialsStore(store)
}

export function removeAuthProfile(profileName: string): boolean {
  const store = loadCredentialsStore()
  if (!store.profiles[profileName]) return false
  delete store.profiles[profileName]
  if (store.defaultProfile === profileName) {
    store.defaultProfile = Object.keys(store.profiles)[0] || 'default'
  }
  saveCredentialsStore(store)
  return true
}

export function findProjectConfig(startDir = process.cwd()): { path: string; config: ProjectConfig } | null {
  let dir = path.resolve(startDir)
  for (;;) {
    const candidate = path.join(dir, '.sealchat.json')
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'))
      return { path: candidate, config: parsed }
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

export function writeProjectConfig(filePath: string, config: ProjectConfig): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify({ schemaVersion: 1, ...config }, null, 2)}\n`)
}

export function readDotEnvLocal(startDir = process.cwd()): Record<string, string> {
  const result: Record<string, string> = {}
  let dir = path.resolve(startDir)
  let found: string | null = null
  for (;;) {
    const candidate = path.join(dir, '.env.local')
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      found = candidate
      break
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  if (!found) return result
  const lines = fs.readFileSync(found, 'utf8').split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let val = line.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    result[key] = val
  }
  return result
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) throw new Error('SealChat URL is empty')
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`)
  }
  if (parsed.pathname.endsWith('/mcp')) {
    parsed.pathname = parsed.pathname.slice(0, -'/mcp'.length) || '/'
  }
  return parsed.toString().replace(/\/+$/, '')
}

export interface ResolveConnectionOptions {
  url?: string
  apiKey?: string
  profile?: string
  cwd?: string
}

export function resolveConnection(options: ResolveConnectionOptions = {}): ResolvedConnection {
  const cwd = options.cwd || process.cwd()
  const project = findProjectConfig(cwd)
  const dotenv = readDotEnvLocal(cwd)
  const store = loadCredentialsStore()

  const explicitProfileName =
    options.profile ||
    process.env.SEALCHAT_PROFILE ||
    dotenv.SEALCHAT_PROFILE ||
    project?.config.profile

  const profileName = explicitProfileName || store.defaultProfile || 'default'

  const profileEntry = store.profiles[profileName]
  const flagKey = options.apiKey?.trim()
  const envKey = process.env.SEALCHAT_MCP_KEY?.trim() || process.env.SEALCHAT_TOKEN?.trim()
  const dotenvKey = dotenv.SEALCHAT_MCP_KEY?.trim() || dotenv.SEALCHAT_TOKEN?.trim()
  const hasExplicitKey = Boolean(flagKey || envKey || dotenvKey)
  if (explicitProfileName && !profileEntry && !hasExplicitKey) {
    const available = Object.keys(store.profiles)
    const hint = available.length ? ` Available profiles: ${available.join(', ')}.` : ''
    throw new Error(
      `Auth profile "${explicitProfileName}" not found.${hint} Run \`sealchat auth login --profile ${explicitProfileName} --url <url>\` or pass --profile <name>.`,
    )
  }

  const rawUrl =
    options.url ||
    process.env.SEALCHAT_URL ||
    dotenv.SEALCHAT_URL ||
    project?.config.url ||
    profileEntry?.url

  const rawKey = flagKey || envKey || dotenvKey || profileEntry?.apiKey

  const source = flagKey
    ? 'flag'
    : envKey
      ? 'env'
      : dotenvKey
        ? '.env.local'
        : profileEntry
          ? `profile:${profileName}`
          : 'none'

  if (!rawUrl) {
    throw new Error('SealChat server URL is not configured. Run `sealchat auth login --url <url>` or set SEALCHAT_URL.')
  }
  if (!rawKey) {
    throw new Error(
      'SealChat MCP token / API key is not configured. Run `sealchat auth login --url <url> --token <token>` or set SEALCHAT_MCP_KEY / SEALCHAT_TOKEN.',
    )
  }

  return {
    url: normalizeServerUrl(rawUrl),
    apiKey: rawKey.trim(),
    profile: profileEntry ? profileName : undefined,
    source,
    projectConfig: project?.config,
    projectConfigPath: project?.path,
  }
}
