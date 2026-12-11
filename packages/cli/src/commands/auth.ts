import readline from 'node:readline'
import {
  getCredentialsPath,
  loadCredentialsStore,
  maskSecret,
  removeAuthProfile,
  resolveConnection,
  saveAuthProfile,
  SealChatMCPClient,
} from '../../../mcp-client/src/index'
import { getBoolFlag, getStringFlag, type ParsedArgs } from '../args'
import { printOutput } from '../output'

const USAGE = `sealchat auth <command>

Commands:
  login    Save and verify a SealChat MCP token / Personal API Key in ~/.sealchat/credentials.json
  status   Show active resolved connection and verify it against the server
  list     List saved auth profiles (keys masked)
  logout   Remove a saved auth profile

Options:
  --url <https://chat.example>   SealChat base URL (or /mcp URL)
  --profile <name>               Profile name (default: "default")
  --token <token>                MCP token / API key directly (alias: --key; prefer stdin/env in scripts)
  --token-stdin                  Read MCP token / API key from stdin (alias: --key-stdin; recommended for scripts/CI)
  --token-env <VAR>              Read MCP token / API key from an environment variable (alias: --key-env)
  --no-default                   Do not set this profile as default
  --json                         Output JSON`

async function readSecretFromStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

async function promptLine(prompt: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr })
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close()
      resolve(answer.trim())
    })
  })
}

export async function runAuthCommand(parsed: ParsedArgs): Promise<void> {
  const [sub] = parsed.positionals
  const json = getBoolFlag(parsed.flags, 'json')

  if (!sub || sub === 'help' || getBoolFlag(parsed.flags, 'help', 'h')) {
    console.log(USAGE)
    return
  }

  switch (sub) {
    case 'login': {
      const profile = getStringFlag(parsed.flags, 'profile') || 'default'
      let url = getStringFlag(parsed.flags, 'url') || process.env.SEALCHAT_URL
      if (!url && process.stdin.isTTY) {
        url = await promptLine('SealChat Server URL (e.g. https://chat.example): ')
      }
      if (!url) throw new Error('Missing --url (e.g. --url https://chat.example)')

      let apiKey = getStringFlag(parsed.flags, 'key', 'token')?.trim()
      const keyEnv = getStringFlag(parsed.flags, 'key-env', 'token-env')
      if (!apiKey && keyEnv) apiKey = process.env[keyEnv]?.trim()
      if (!apiKey && getBoolFlag(parsed.flags, 'key-stdin', 'token-stdin')) {
        apiKey = await readSecretFromStdin()
      }
      if (!apiKey) {
        apiKey = process.env.SEALCHAT_MCP_KEY?.trim() || process.env.SEALCHAT_TOKEN?.trim()
      }
      if (!apiKey && process.stdin.isTTY) {
        apiKey = await promptLine('SealChat MCP Token / API Key (sc_mcp_...): ')
      }
      if (!apiKey) {
        throw new Error(
          'Missing MCP token / API key. Pass --token <token>, --token-stdin, --token-env SEALCHAT_MCP_KEY (or --key/--key-stdin/--key-env), or run interactively.',
        )
      }

      const client = new SealChatMCPClient({ url, apiKey })
      const me = await client.callTool<any>('sealchat_me', {})
      const caps = await client.callTool<any>('sealchat_capabilities', {})
      const savedPath = saveAuthProfile(profile, client.baseUrl, apiKey, !getBoolFlag(parsed.flags, 'no-default'))

      const result = {
        ok: true,
        profile,
        url: client.baseUrl,
        credentialsFile: savedPath,
        user: me.data,
        capabilities: caps.data,
      }
      printOutput(result, {
        json,
        text: [
          `Authenticated and saved profile "${profile}" -> ${client.baseUrl}`,
          `Credentials file: ${savedPath}`,
          `User: ${me.data?.username || me.data?.nick || me.data?.userId || 'ok'} (keyId: ${me.data?.keyId || '-'})`,
          `Active scopes: ${Array.isArray(caps.data?.scopes) ? caps.data.scopes.length : '-'}`,
        ].join('\n'),
      })
      return
    }

    case 'list': {
      const store = loadCredentialsStore()
      const items = Object.entries(store.profiles).map(([name, entry]) => ({
        profile: name,
        default: name === store.defaultProfile,
        url: entry.url,
        key: maskSecret(entry.apiKey),
        updatedAt: entry.updatedAt,
      }))
      printOutput({ credentialsFile: getCredentialsPath(), defaultProfile: store.defaultProfile, profiles: items }, {
        json,
        text: items.length
          ? items.map((p) => `${p.default ? '*' : ' '} ${p.profile}\t${p.url}\t${p.key}`).join('\n')
          : 'No saved auth profiles. Run `sealchat auth login --url <url>`.',
      })
      return
    }

    case 'logout': {
      const profile = getStringFlag(parsed.flags, 'profile') || parsed.positionals[1] || 'default'
      const removed = removeAuthProfile(profile)
      printOutput({ ok: removed, profile }, {
        json,
        text: removed ? `Removed profile "${profile}".` : `Profile "${profile}" not found.`,
      })
      if (!removed) process.exitCode = 1
      return
    }

    case 'status':
    case 'test': {
      const conn = resolveConnection({
        url: getStringFlag(parsed.flags, 'url'),
        apiKey: getStringFlag(parsed.flags, 'key', 'token'),
        profile: getStringFlag(parsed.flags, 'profile'),
      })
      const client = new SealChatMCPClient({ url: conn.url, apiKey: conn.apiKey })
      const me = await client.callTool<any>('sealchat_me', {})
      const caps = await client.callTool<any>('sealchat_capabilities', {})
      const result = {
        ok: true,
        url: conn.url,
        profile: conn.profile || null,
        source: conn.source,
        projectConfigPath: conn.projectConfigPath || null,
        user: me.data,
        capabilities: caps.data,
      }
      printOutput(result, {
        json,
        text: [
          `Connected: ${conn.url} (source: ${conn.source})`,
          `User: ${me.data?.username || me.data?.nick || me.data?.userId || 'ok'} (keyId: ${me.data?.keyId || '-'})`,
          `Scopes: ${Array.isArray(caps.data?.scopes) ? caps.data.scopes.join(', ') : JSON.stringify(caps.data?.scopes || [])}`,
        ].join('\n'),
      })
      return
    }

    default:
      throw new Error(`Unknown auth command: ${sub}. Run \`sealchat auth --help\`.`)
  }
}
