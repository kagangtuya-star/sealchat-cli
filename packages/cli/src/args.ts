export interface ParsedArgs {
  positionals: string[]
  flags: Record<string, string | boolean | string[]>
}

const BOOLEAN_FLAGS = new Set([
  'help', 'h', 'version', 'v', 'json', 'static', 'no-build', 'force', 'update', 'approve-requested',
  'dry-run', 'apply', 'reveal', 'instances', 'mount-workbench', 'skip-sync-limits', 'skip-pack', 'copy-docs',
  'key-stdin', 'token-stdin', 'update-by-app-id', 'include-public', 'allow-error', 'no-default',
  'interop', 'workspace', 'yes', 'y',
])

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags: Record<string, string | boolean | string[]> = {}

  const addFlag = (key: string, value: string | boolean) => {
    const existing = flags[key]
    if (existing === undefined) {
      flags[key] = value
    } else if (Array.isArray(existing)) {
      existing.push(String(value))
    } else {
      flags[key] = [String(existing), String(value)]
    }
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      const body = arg.slice(2)
      const eq = body.indexOf('=')
      if (eq >= 0) {
        addFlag(body.slice(0, eq), body.slice(eq + 1))
      } else if (BOOLEAN_FLAGS.has(body)) {
        flags[body] = true
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        addFlag(body, argv[++i])
      } else {
        flags[body] = true
      }
    } else if (arg.startsWith('-') && arg.length === 2) {
      const key = arg.slice(1)
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        addFlag(key, argv[++i])
      } else {
        flags[key] = true
      }
    } else {
      positionals.push(arg)
    }
  }
  return { positionals, flags }
}

export function getStringFlag(flags: ParsedArgs['flags'], ...names: string[]): string | undefined {
  for (const name of names) {
    const v = flags[name]
    if (typeof v === 'string') return v
    if (Array.isArray(v) && v.length) return v[v.length - 1]
  }
  return undefined
}

export function getStringListFlag(flags: ParsedArgs['flags'], ...names: string[]): string[] {
  const out: string[] = []
  for (const name of names) {
    const v = flags[name]
    if (typeof v === 'string') out.push(v)
    else if (Array.isArray(v)) out.push(...v)
  }
  return out
}

export function getBoolFlag(flags: ParsedArgs['flags'], ...names: string[]): boolean {
  for (const name of names) {
    const v = flags[name]
    if (v === true || v === 'true' || v === '1') return true
  }
  return false
}

export function parseScalarValue(raw: string): unknown {
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (raw === 'null') return null
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw)
  if ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']'))) {
    try {
      return JSON.parse(raw)
    } catch {
      return raw
    }
  }
  return raw
}

export function parseSetFlags(pairs: string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const pair of pairs) {
    const eq = pair.indexOf('=')
    if (eq <= 0) throw new Error(`Invalid --set value "${pair}" (expected key=value)`)
    const keyPath = pair.slice(0, eq).trim().split('.')
    const val = parseScalarValue(pair.slice(eq + 1))
    let cursor: Record<string, any> = result
    for (let i = 0; i < keyPath.length - 1; i++) {
      const k = keyPath[i]
      if (!cursor[k] || typeof cursor[k] !== 'object' || Array.isArray(cursor[k])) {
        cursor[k] = {}
      }
      cursor = cursor[k]
    }
    cursor[keyPath[keyPath.length - 1]] = val
  }
  return result
}
