import fs from 'node:fs'
import path from 'node:path'
import { resolveConnection, SealChatMCPClient } from '../../../mcp-client/src/index'
import { getBoolFlag, getStringFlag, getStringListFlag, parseSetFlags, type ParsedArgs } from '../args'
import { printOutput } from '../output'

const USAGE = `sealchat mcp <command>

Direct CLI wrapper for SealChat Streamable HTTP MCP (all 47+ tools + multipart upload).

Commands:
  me                              Call sealchat_me (verify identity & keyId)
  capabilities                    Call sealchat_capabilities (scopes & limits)
  tools [--module <prefix>]       List authorized MCP tools (1-line discovery summary)
  schema <toolName> [--op <op>]   Inspect input JSON Schema for one tool (or one operation branch)
  call <toolName>                 Invoke any MCP tool
  upload <file> [--upload-profile <p>]
                                  Upload a file via multipart HTTP (attachment|audio|theater_media|text|channel_app)
  discard <uploadId>              Discard an unbound temporary MCP upload

Call input options:
  --input '<json|@file.json>'     Inline JSON arguments object or @path/to/file.json
  --input-file <path.json>        Load JSON arguments from a file (or "-" for stdin)
  --set key=value                 Set/override argument fields (repeatable, dot-path supported)
  --allow-error                   Do not exit non-zero when tool returns isError=true

Connection options:
  --url <url>  --profile <name> (--auth-profile <name>)  --json`

const UPLOAD_PROFILES = new Set(['attachment', 'audio', 'theater_media', 'text', 'channel_app'])

export function createClientFromFlags(
  flags: ParsedArgs['flags'],
  options?: { ignoreProfileFlag?: boolean },
): { client: SealChatMCPClient; conn: ReturnType<typeof resolveConnection> } {
  const authProfileList = getStringListFlag(flags, 'auth-profile')
  if (authProfileList.length > 1) {
    throw new Error(`Flag --auth-profile cannot be specified multiple times (${authProfileList.join(', ')}).`)
  }
  const profileList = options?.ignoreProfileFlag ? [] : getStringListFlag(flags, 'profile')
  if (profileList.length > 1) {
    throw new Error(`Flag --profile cannot be specified multiple times (${profileList.join(', ')}).`)
  }
  const authProfile =
    getStringFlag(flags, 'auth-profile') || (options?.ignoreProfileFlag ? undefined : getStringFlag(flags, 'profile'))
  const conn = resolveConnection({
    url: getStringFlag(flags, 'url'),
    apiKey: getStringFlag(flags, 'key', 'token'),
    profile: authProfile,
  })
  return {
    conn,
    client: new SealChatMCPClient({ url: conn.url, apiKey: conn.apiKey }),
  }
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseJsonObjectInput(raw: string, sourceLabel: string): Record<string, any> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err: any) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(
      `Invalid JSON in ${sourceLabel}: ${detail}. Verify JSON syntax (quote keys/strings properly) or load from a file via --input-file <path.json> / --input @<path.json>.`,
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object in ${sourceLabel}.`)
  }
  return parsed as Record<string, any>
}

export async function runMcpCommand(parsed: ParsedArgs): Promise<void> {
  const [sub, ...rest] = parsed.positionals
  const json = getBoolFlag(parsed.flags, 'json')

  if (!sub || sub === 'help' || getBoolFlag(parsed.flags, 'help', 'h')) {
    console.log(USAGE)
    return
  }

  // For `mcp upload`, `--profile` may be passed as legacy shorthand for `--upload-profile` when its value is an upload profile name.
  const explicitUploadProfileList = getStringListFlag(parsed.flags, 'upload-profile')
  if (sub === 'upload' && explicitUploadProfileList.length > 1) {
    throw new Error(`Flag --upload-profile cannot be specified multiple times (${explicitUploadProfileList.join(', ')}).`)
  }
  const rawProfileList = getStringListFlag(parsed.flags, 'profile')
  if (sub === 'upload' && rawProfileList.length > 1) {
    throw new Error(
      `Flag --profile was specified multiple times (${rawProfileList.join(', ')}). Use --upload-profile <attachment|audio|theater_media|text|channel_app> for the upload type and --profile <name> for the auth profile.`,
    )
  }
  const explicitUploadProfile = explicitUploadProfileList[0]
  const rawProfileFlag = rawProfileList[0]
  const profileFlagIsUploadShorthand =
    sub === 'upload' && !explicitUploadProfile && Boolean(rawProfileFlag && UPLOAD_PROFILES.has(rawProfileFlag))

  const { client } = createClientFromFlags(parsed.flags, { ignoreProfileFlag: profileFlagIsUploadShorthand })

  switch (sub) {
    case 'me': {
      const res = await client.callTool('sealchat_me', {})
      printOutput(res.data, { json })
      return
    }

    case 'capabilities':
    case 'caps': {
      const res = await client.callTool('sealchat_capabilities', {})
      printOutput(res.data, { json })
      return
    }

    case 'tools':
    case 'list': {
      const all = await client.listTools()
      const mod = getStringFlag(parsed.flags, 'module')?.toLowerCase()
      const filtered = mod
        ? all.filter((t) => t.name.toLowerCase().includes(mod) || (t.description || '').toLowerCase().includes(mod))
        : all
      const compact = filtered.map((t) => ({
        name: t.name,
        readOnly: Boolean(t.annotations?.readOnlyHint),
        destructive: Boolean(t.annotations?.destructiveHint),
        scopes: t._meta?.securitySchemes?.[0]?.scopes || [],
        description: (t.description || '').split(/\r?\n/)[0].slice(0, 140),
      }))
      printOutput({ count: compact.length, tools: compact }, {
        json,
        text: compact
          .map((t) => `${t.readOnly ? '[R]' : '[W]'} ${t.name} — ${t.description}`)
          .join('\n'),
      })
      return
    }

    case 'schema':
    case 'describe': {
      const toolName = rest[0]
      if (!toolName) throw new Error('Usage: sealchat mcp schema <toolName> [--op <operation>]')
      const all = await client.listTools()
      const tool = all.find((t) => t.name === toolName)
      if (!tool) {
        throw new Error(`Tool "${toolName}" is not available for this key/server. Run \`sealchat mcp tools\`.`)
      }
      const op = getStringFlag(parsed.flags, 'op', 'operation')
      if (op && Array.isArray(tool.inputSchema?.oneOf)) {
        const branch = tool.inputSchema.oneOf.find(
          (b: any) =>
            b?.properties?.operation?.const === op ||
            (Array.isArray(b?.properties?.operation?.enum) && b.properties.operation.enum.includes(op)),
        )
        if (!branch) {
          const ops = tool.inputSchema.oneOf
            .flatMap((b: any) => (b?.properties?.operation?.const ? [b.properties.operation.const] : b?.properties?.operation?.enum || []))
            .filter(Boolean)
          throw new Error(`Operation "${op}" not found on ${toolName}. Available operations: ${ops.join(', ')}`)
        }
        printOutput({ name: tool.name, operation: op, schema: branch }, { json })
        return
      }
      printOutput(tool, { json })
      return
    }

    case 'call': {
      const toolName = rest[0]
      if (!toolName) throw new Error('Usage: sealchat mcp call <toolName> [--input \'{"..."}\'|@f.json | --input-file f.json | --set k=v]')
      let args: Record<string, any> = {}
      const inputFile = getStringFlag(parsed.flags, 'input-file')
      const inputInline = getStringFlag(parsed.flags, 'input')
      if (inputFile) {
        const raw = inputFile === '-' ? await readStdinText() : fs.readFileSync(path.resolve(inputFile), 'utf8')
        args = parseJsonObjectInput(raw, inputFile === '-' ? 'stdin (--input-file -)' : `--input-file ${inputFile}`)
      } else if (inputInline) {
        if (inputInline.startsWith('@')) {
          const target = inputInline.slice(1)
          if (!target) throw new Error('Invalid --input "@": expected @<path.json>')
          const raw = target === '-' ? await readStdinText() : fs.readFileSync(path.resolve(target), 'utf8')
          args = parseJsonObjectInput(raw, target === '-' ? 'stdin (--input @-)' : `--input ${inputInline}`)
        } else {
          args = parseJsonObjectInput(inputInline, '--input')
        }
      }
      const setPairs = getStringListFlag(parsed.flags, 'set')
      if (setPairs.length) {
        args = { ...args, ...parseSetFlags(setPairs) }
      }
      const allowError = getBoolFlag(parsed.flags, 'allow-error')
      const res = await client.callTool(toolName, args, { allowError })
      printOutput(json ? { ok: !res.isError, tool: res.tool, data: res.data } : res.data, { json })
      if (res.isError) process.exitCode = 1
      return
    }

    case 'upload': {
      const filePath = rest[0]
      if (!filePath) {
        throw new Error(
          'Usage: sealchat mcp upload <filePath> --upload-profile <attachment|audio|theater_media|text|channel_app>',
        )
      }
      const uploadProfile = explicitUploadProfile || (profileFlagIsUploadShorthand ? rawProfileFlag! : 'attachment')
      if (!UPLOAD_PROFILES.has(uploadProfile)) {
        throw new Error(
          `Invalid --upload-profile "${uploadProfile}". Allowed: ${Array.from(UPLOAD_PROFILES).join(', ')}`,
        )
      }
      const filename = getStringFlag(parsed.flags, 'filename')
      const uploaded = await client.uploadFile(filePath, uploadProfile as any, filename)
      printOutput(uploaded, {
        json,
        text: `Uploaded ${uploaded.filename} (${uploaded.size} bytes, ${uploaded.mimeType}) -> uploadId: ${uploaded.id}`,
      })
      return
    }

    case 'discard': {
      const uploadId = rest[0]
      if (!uploadId) throw new Error('Usage: sealchat mcp discard <uploadId>')
      const res = await client.callTool('file_discard', { uploadId })
      printOutput(res.data, { json })
      return
    }

    default:
      throw new Error(`Unknown mcp command: ${sub}. Run \`sealchat mcp --help\`.`)
  }
}

export async function runWorldsCommand(parsed: ParsedArgs): Promise<void> {
  const json = getBoolFlag(parsed.flags, 'json')
  const { client } = createClientFromFlags(parsed.flags)
  const includePublic = getBoolFlag(parsed.flags, 'include-public')
  const res = await client.callTool<any>('world_list', includePublic ? { includePublic: true } : {})
  const items = Array.isArray(res.data?.items) ? res.data.items : Array.isArray(res.data) ? res.data : []
  printOutput(res.data, {
    json,
    text: items.length
      ? items.map((w: any) => `${w.id}\t${w.name || '-'}${w.role ? `\t(${w.role})` : ''}`).join('\n')
      : JSON.stringify(res.data, null, 2),
  })
}

export async function runChannelsCommand(parsed: ParsedArgs): Promise<void> {
  const json = getBoolFlag(parsed.flags, 'json')
  const { client, conn } = createClientFromFlags(parsed.flags)
  const worldId = getStringFlag(parsed.flags, 'world', 'world-id') || parsed.positionals[0] || conn.projectConfig?.worldId
  if (!worldId) throw new Error('Missing --world <worldId> (or set worldId in .sealchat.json)')
  const res = await client.callTool<any>('channel_list', { worldId })
  const items = Array.isArray(res.data?.items) ? res.data.items : Array.isArray(res.data) ? res.data : []
  printOutput(res.data, {
    json,
    text: items.length
      ? items.map((c: any) => `${c.id}\t${c.name || '-'}${c.displayMode ? `\t[${c.displayMode}]` : ''}`).join('\n')
      : JSON.stringify(res.data, null, 2),
  })
}
