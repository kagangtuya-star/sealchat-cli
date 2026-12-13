// Channel App Interop commands. Every operation goes through the SealChat
// MCP tools channel_app_interop_read / channel_app_interop_write and runs as
// the user who owns the credential; there is no External Token fallback.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { SealChatMCPError, type SealChatMCPClient } from '../../../mcp-client/src/index'
import { getBoolFlag, getStringFlag, type ParsedArgs } from '../args'
import { printOutput } from '../output'
import { createClientFromFlags } from './mcp'

export const INTEROP_READ_TOOL = 'channel_app_interop_read'
export const INTEROP_WRITE_TOOL = 'channel_app_interop_write'
export const INTEROP_SUBCOMMANDS = new Set(['instances', 'resolve', 'call', 'storage', 'binding'])

export const INTEROP_USAGE = `Channel App Interop commands (run as the credential's user, same world only):
  list --world <W> --interop      Apps addressable through interop, with instances and apiVersion
  instances <appId> --world <W>   Instances of appId you can access
  resolve <appId> --world <W> [--instance <I>] [--channel <C>] [--scope world|channel]
          [--binding <alias> --source-instance <I>]
                                  Resolve one instance (APP_AMBIGUOUS lists candidates)
  inspect <appId> --world <W> [--instance <I>]
                                  Exported methods (schemas), storage prefixes, events, caller access
  call <appId> <method> --world <W> [--instance <I>] [--channel <C>]
       [--params <json> | --params-file <f> | --params-file -] [--request-id <id>]
       [--timeout <ms>] [--yes]
                                  Call an exported method; write methods need --yes when non-interactive
  storage list <appId> --world <W> --prefix p/ [--cursor c] [--limit n]
  storage get <appId> <key> --world <W>
  storage set <appId> <key> --world <W> (--value <json> | --value-file <f>) --if-revision <n> [--request-id <id>] [--yes]
  storage delete <appId> <key> --world <W> --if-revision <n> [--request-id <id>] [--yes]
                                  Only exported prefixes; --if-revision 0 creates only if absent.
                                  The storage key is positional: --key is the global API key flag.
  binding list --world <W> --source-instance <I>
  binding set <alias> <appId> --world <W> --source-instance <I> --instance <targetI> [--level personal|instance] [--yes]
  binding delete <alias> --world <W> --source-instance <I> [--level personal|instance] [--yes]

An older SealChat server without interop tools fails with APP_INTEROP_NOT_SUPPORTED.`

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/

function worldOf(parsed: ParsedArgs, conn: { projectConfig?: { worldId?: string } }) {
  const worldId = getStringFlag(parsed.flags, 'world', 'world-id') || conn.projectConfig?.worldId
  if (!worldId) throw new Error('Missing --world <worldId>')
  return worldId
}

function targetFlags(parsed: ParsedArgs) {
  const out: Record<string, string> = {}
  const instanceId = getStringFlag(parsed.flags, 'instance', 'instance-id')
  const channelId = getStringFlag(parsed.flags, 'channel', 'channel-id')
  const scope = getStringFlag(parsed.flags, 'scope')
  const binding = getStringFlag(parsed.flags, 'binding')
  const sourceInstanceId = getStringFlag(parsed.flags, 'source-instance')
  if (scope && scope !== 'world' && scope !== 'channel') throw new Error('Invalid --scope (expected world or channel)')
  if (binding && !sourceInstanceId) throw new Error('--binding requires --source-instance <instanceId>')
  if (instanceId) out.instanceId = instanceId
  if (channelId) out.channelId = channelId
  if (scope) out.scope = scope
  if (binding) out.binding = binding
  if (sourceInstanceId) out.sourceInstanceId = sourceInstanceId
  return out
}

function requireArg(value: string | undefined, usage: string) {
  if (!value) throw new Error(`Usage: ${usage}`)
  return value
}

function readJsonValue(parsed: ParsedArgs, inline: string, file: string, label: string, required: boolean): unknown {
  const raw = getStringFlag(parsed.flags, inline)
  const filePath = getStringFlag(parsed.flags, file)
  if (raw !== undefined && filePath !== undefined) throw new Error(`Use only one of --${inline} or --${file}`)
  let text: string | undefined
  let source = `--${inline}`
  if (filePath !== undefined) {
    source = filePath === '-' ? 'stdin' : filePath
    text = fs.readFileSync(filePath === '-' ? 0 : path.resolve(filePath), 'utf8')
  } else if (raw !== undefined) {
    text = raw
  }
  if (text === undefined) {
    if (required) throw new Error(`Missing ${label}: pass --${inline} <json> or --${file} <path|->`)
    return undefined
  }
  try {
    return JSON.parse(text)
  } catch (error: any) {
    throw new Error(`Invalid JSON in ${source}: ${error?.message || error}`)
  }
}

function parseNonNegativeInt(parsed: ParsedArgs, name: string, required: boolean): number | undefined {
  const raw = getStringFlag(parsed.flags, name)
  if (raw === undefined) {
    if (required) throw new Error(`Missing --${name} <n> (0 = create only if absent)`)
    return undefined
  }
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error(`Invalid --${name} value "${raw}" (expected a non-negative integer)`)
  return Number(raw)
}

function requestIdOf(parsed: ParsedArgs) {
  const requestId = getStringFlag(parsed.flags, 'request-id', 'idempotency-key')
  if (requestId !== undefined && !REQUEST_ID.test(requestId)) throw new Error('Invalid --request-id (1-128 chars of [A-Za-z0-9._:-])')
  return requestId
}

// Writes are confirmed explicitly: --yes, or an interactive y/N prompt on a
// TTY outside --json. Never implied.
async function confirmWrite(parsed: ParsedArgs, json: boolean, summary: string) {
  if (getBoolFlag(parsed.flags, 'yes', 'y')) return
  if (json || !process.stdin.isTTY || !process.stdout.isTTY) {
    throw new SealChatMCPError('CONFIRMATION_REQUIRED', `${summary} is a write; rerun with --yes to confirm`)
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise<string>((resolve) => rl.question(`${summary}. Continue? [y/N] `, resolve))
  rl.close()
  if (!/^y(es)?$/i.test(answer.trim())) throw new SealChatMCPError('CANCELLED', 'Cancelled by user')
}

function isRpcLevelError(error: unknown) {
  if (!(error instanceof SealChatMCPError)) return false
  return /^-?\d+$/.test(error.code) || error.code === 'rpc_error' || error.code === 'tool_error' || /tool/i.test(error.message) && /not found|unknown/i.test(error.message)
}

/** Calls an interop tool; maps a server without the tool to APP_INTEROP_NOT_SUPPORTED. */
export async function callInteropTool(client: SealChatMCPClient, tool: string, args: Record<string, any>, timeoutMs?: number) {
  try {
    const res = await client.callTool<any>(tool, args, { timeoutMs })
    return res.data
  } catch (error) {
    if (tool === INTEROP_WRITE_TOOL && error instanceof SealChatMCPError && ['timeout', 'network_error'].includes(error.code)) {
      throw new SealChatMCPError('RESULT_UNKNOWN', 'The write may have completed. Check its result before retrying; reuse the original request ID if provided.', { details: { tool, timeoutMs } })
    }
    if (isRpcLevelError(error)) {
      let tools: string[] = []
      try {
        tools = (await client.listTools()).map((item) => item.name)
      } catch { /* keep the original error */ }
      if (tools.length && !tools.includes(tool)) {
        throw new SealChatMCPError('APP_INTEROP_NOT_SUPPORTED', `This SealChat server or credential does not offer ${tool}. Upgrade SealChat, or grant the key channel_app:invoke:* / channel_app:storage:* scopes.`, { details: { tool } })
      }
    }
    throw error
  }
}

export async function runAppInteropCommand(sub: string, rest: string[], parsed: ParsedArgs): Promise<void> {
  const json = getBoolFlag(parsed.flags, 'json')
  const { client, conn } = createClientFromFlags(parsed.flags)
  const worldId = worldOf(parsed, conn)
  const read = (operation: string, args: Record<string, any> = {}) => callInteropTool(client, INTEROP_READ_TOOL, { operation, worldId, ...args })
  const write = (operation: string, args: Record<string, any> = {}, timeoutMs?: number) => callInteropTool(client, INTEROP_WRITE_TOOL, { operation, worldId, ...args }, timeoutMs)

  switch (sub) {
    case 'list': {
      const data = await read('list')
      printOutput(data, { json })
      return
    }
    case 'instances': {
      const appId = requireArg(rest[0], 'sealchat app instances <appId> --world <W>')
      const data = await read('list', { appId })
      const entry = (data?.items || []).find((item: any) => item?.appId === appId)
      if (!entry) throw new SealChatMCPError('APP_NOT_FOUND', `App ${appId} is not installed in this world or not visible to you`, { details: { appId } })
      printOutput({ appId, status: entry.status, apiVersion: entry.apiVersion ?? null, items: entry.instances || [] }, { json })
      return
    }
    case 'resolve': {
      const appId = requireArg(rest[0], 'sealchat app resolve <appId> --world <W> [--instance <I>]')
      printOutput(await read('resolve', { appId, ...targetFlags(parsed) }), { json })
      return
    }
    case 'inspect': {
      const appId = requireArg(rest[0], 'sealchat app inspect <appId> --world <W> [--instance <I>]')
      printOutput(await read('describe', { appId, ...targetFlags(parsed) }), { json })
      return
    }
    case 'call': {
      const usage = 'sealchat app call <appId> <method> --world <W> [--instance <I>] [--params <json>]'
      const appId = requireArg(rest[0], usage)
      const method = requireArg(rest[1], usage)
      const target = targetFlags(parsed)
      const params = readJsonValue(parsed, 'params', 'params-file', 'params', false)
      const timeout = getStringFlag(parsed.flags, 'timeout')
      if (timeout !== undefined && (!/^\d+$/.test(timeout) || Number(timeout) <= 0)) throw new Error('Invalid --timeout (positive milliseconds)')
      const timeoutMs = timeout ? Number(timeout) : undefined
      const requestId = requestIdOf(parsed)
      // The method's access level decides the tool; read methods never need
      // write scopes or confirmation.
      const description = await read('describe', { appId, ...target })
      const exported = (description?.exports?.rpc || []).find((item: any) => item?.name === method)
      if (!exported) throw new SealChatMCPError('APP_METHOD_NOT_EXPORTED', `${appId} does not export ${method}`, { details: { appId, method, instanceId: description?.instanceId } })
      const pinned = { ...target, instanceId: description.instanceId }
      const args: Record<string, any> = { appId, method, ...pinned }
      if (params !== undefined) args.params = params
      let data: any
      if (exported.access === 'write') {
        await confirmWrite(parsed, json, `Call ${appId}.${method} (write) on instance ${description.instanceId}`)
        data = await write('call', { ...args, ...(requestId ? { requestId } : {}) }, timeoutMs)
      } else {
        data = await callInteropTool(client, INTEROP_READ_TOOL, { operation: 'call', worldId, ...args }, timeoutMs)
      }
      printOutput(data, { json })
      return
    }
    case 'storage': {
      const [action, appId, storageKey] = rest
      const usage = 'sealchat app storage <list|get|set|delete> <appId> --world <W> ...'
      requireArg(appId, usage)
      const target = { appId, ...targetFlags(parsed) }
      switch (action) {
        case 'list': {
          const limit = parseNonNegativeInt(parsed, 'limit', false)
          printOutput(await read('storage_list', {
            ...target,
            prefix: getStringFlag(parsed.flags, 'prefix') || '',
            ...(getStringFlag(parsed.flags, 'cursor') ? { cursor: getStringFlag(parsed.flags, 'cursor') } : {}),
            ...(limit ? { limit } : {}),
          }), { json })
          return
        }
        case 'get': {
          const key = requireArg(storageKey, 'sealchat app storage get <appId> <key> --world <W>')
          printOutput(await read('storage_get', { ...target, key }), { json })
          return
        }
        case 'set': {
          const key = requireArg(storageKey, 'sealchat app storage set <appId> <key> --world <W> --value <json> --if-revision <n>')
          const value = readJsonValue(parsed, 'value', 'value-file', 'value', true)
          if (value === null) throw new Error('--value null is not allowed; use storage delete')
          const ifRevision = parseNonNegativeInt(parsed, 'if-revision', true)
          await confirmWrite(parsed, json, `Write ${appId} storage key ${key} (ifRevision ${ifRevision})`)
          printOutput(await write('storage_set', { ...target, key, value, ifRevision, requestId: requestIdOf(parsed) }), { json })
          return
        }
        case 'delete': {
          const key = requireArg(storageKey, 'sealchat app storage delete <appId> <key> --world <W> --if-revision <n>')
          const ifRevision = parseNonNegativeInt(parsed, 'if-revision', true)
          await confirmWrite(parsed, json, `Delete ${appId} storage key ${key} (ifRevision ${ifRevision})`)
          printOutput(await write('storage_delete', { ...target, key, ifRevision, requestId: requestIdOf(parsed) }), { json })
          return
        }
        default:
          throw new Error(`Usage: ${usage}`)
      }
    }
    case 'binding': {
      const [action, alias, appId] = rest
      const sourceInstanceId = requireArg(getStringFlag(parsed.flags, 'source-instance'), 'sealchat app binding <list|set|delete> --world <W> --source-instance <I> ...')
      const level = getStringFlag(parsed.flags, 'level')
      if (level && level !== 'personal' && level !== 'instance') throw new Error('Invalid --level (expected personal or instance)')
      switch (action) {
        case 'list':
          printOutput(await read('binding_list', { sourceInstanceId }), { json })
          return
        case 'set': {
          const usage = 'sealchat app binding set <alias> <appId> --world <W> --source-instance <I> --instance <targetI> [--level personal|instance]'
          requireArg(alias, usage)
          requireArg(appId, usage)
          const instanceId = requireArg(getStringFlag(parsed.flags, 'instance', 'instance-id'), usage)
          await confirmWrite(parsed, json, `Bind ${sourceInstanceId}/${alias} to ${instanceId} (${level || 'personal'})`)
          printOutput(await write('binding_set', { sourceInstanceId, alias, appId, instanceId, ...(level ? { level } : {}) }), { json })
          return
        }
        case 'delete': {
          requireArg(alias, 'sealchat app binding delete <alias> --world <W> --source-instance <I> [--level personal|instance]')
          await confirmWrite(parsed, json, `Delete binding ${sourceInstanceId}/${alias} (${level || 'personal'})`)
          printOutput(await write('binding_delete', { sourceInstanceId, alias, ...(level ? { level } : {}) }), { json })
          return
        }
        default:
          throw new Error('Usage: sealchat app binding <list|set|delete> ...')
      }
    }
    default:
      throw new Error(`Unknown app interop command: ${sub}`)
  }
}
