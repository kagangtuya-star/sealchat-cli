import fs from 'node:fs'
import path from 'node:path'
import { getBoolFlag, getStringFlag, getStringListFlag, type ParsedArgs } from '../args'
import { printOutput } from '../output'
import { createClientFromFlags } from './mcp'

const USAGE = `sealchat workbench <command>

Manage SealChat Channel Workbench layouts via MCP (workbench_read / workbench_edit).

Commands:
  catalog                                         Fetch static protocol limits, enums, and presets
  get --world <W> --channel <C>                   Read current channel workbench layout & revision
  export --world <W> --channel <C> [--type template|design] [--out file.json]
  mode --world <W> --channel <C> --display-mode <chat|workbench>
  save --world <W> --channel <C> (--layout <json|@file.json> | --layout-file <layout.json>) [--expected-revision N] [--dry-run]
  patch --world <W> --channel <C> --steps-file <steps.json> [--expected-revision N] [--dry-run]
  apply --world <W> --channel <C> (--document-file <doc.json> | --preset <id>) [--bindings-file <b.json> | --bind panelId=resourceId] [--expected-revision N] [--dry-run]
  present --world <W> --channel <C> --action <visibility|spotlight|clear-spotlight|reset> [--panel-id id] [--visibility shown|hidden|default] [--reveal]

Options:
  --world <id>       Target world ID (falls back to .sealchat.json)
  --channel <id>     Target channel ID (falls back to .sealchat.json)
  --profile <name>   Auth profile
  --json             Output JSON`

function resolveTarget(flags: ParsedArgs['flags'], projectConfig?: { worldId?: string; channelId?: string }) {
  const worldId = getStringFlag(flags, 'world', 'world-id') || projectConfig?.worldId
  const channelId = getStringFlag(flags, 'channel', 'channel-id') || projectConfig?.channelId
  if (!worldId) throw new Error('Missing --world <worldId>')
  if (!channelId) throw new Error('Missing --channel <channelId>')
  return { worldId, channelId }
}

async function resolveRevision(
  client: ReturnType<typeof createClientFromFlags>['client'],
  worldId: string,
  channelId: string,
  explicit?: string,
): Promise<number> {
  if (explicit !== undefined) return Number(explicit)
  const current = await client.callTool<any>('workbench_read', { operation: 'get', worldId, channelId })
  const rev = current.data?.item?.layoutRevision ?? current.data?.layoutRevision ?? 0
  return Number(rev)
}

function parseJsonArg(inline: string | undefined, filePath: string | undefined, inlineFlag: string, fileFlag: string): any {
  if (!inline && !filePath) {
    throw new Error(`Provide --${fileFlag} <file.json> or --${inlineFlag} '<json|@file.json>'`)
  }
  if (inline && filePath) {
    throw new Error(`Cannot pass both --${inlineFlag} and --${fileFlag}`)
  }
  let raw: string
  let label: string
  if (filePath) {
    raw = fs.readFileSync(path.resolve(filePath), 'utf8')
    label = `--${fileFlag} ${filePath}`
  } else if (inline!.startsWith('@')) {
    const target = inline!.slice(1)
    if (!target) throw new Error(`Invalid --${inlineFlag} "@": expected @<path.json>`)
    raw = fs.readFileSync(path.resolve(target), 'utf8')
    label = `--${inlineFlag} ${inline}`
  } else {
    raw = inline!
    label = `--${inlineFlag}`
  }
  try {
    return JSON.parse(raw)
  } catch (err: any) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`Invalid JSON in ${label}: ${detail}. Verify JSON syntax or pass a file with --${fileFlag} <file.json>.`)
  }
}

export async function runWorkbenchCommand(parsed: ParsedArgs): Promise<void> {
  const [sub] = parsed.positionals
  const json = getBoolFlag(parsed.flags, 'json')

  if (!sub || sub === 'help' || getBoolFlag(parsed.flags, 'help', 'h')) {
    console.log(USAGE)
    return
  }

  const { client, conn } = createClientFromFlags(parsed.flags)

  switch (sub) {
    case 'catalog': {
      const res = await client.callTool('workbench_read', { operation: 'catalog' })
      printOutput(res.data, { json })
      return
    }

    case 'get': {
      const { worldId, channelId } = resolveTarget(parsed.flags, conn.projectConfig)
      const res = await client.callTool('workbench_read', { operation: 'get', worldId, channelId })
      printOutput(res.data, { json })
      return
    }

    case 'export': {
      const { worldId, channelId } = resolveTarget(parsed.flags, conn.projectConfig)
      const exportType = getStringFlag(parsed.flags, 'type') || 'template'
      const name = getStringFlag(parsed.flags, 'name')
      const res = await client.callTool<any>('workbench_read', {
        operation: 'export',
        worldId,
        channelId,
        exportType,
        ...(name ? { name } : {}),
      })
      const out = getStringFlag(parsed.flags, 'out')
      if (out) {
        const doc = res.data?.document || res.data
        fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true })
        fs.writeFileSync(path.resolve(out), `${JSON.stringify(doc, null, 2)}\n`)
        printOutput({ ok: true, out: path.resolve(out), exportType }, { json, text: `Exported workbench document -> ${out}` })
        return
      }
      printOutput(res.data, { json })
      return
    }

    case 'mode': {
      const { worldId, channelId } = resolveTarget(parsed.flags, conn.projectConfig)
      const displayMode = getStringFlag(parsed.flags, 'display-mode') ?? parsed.positionals[1]
      if (displayMode === undefined) throw new Error('Missing --display-mode <chat|workbench>')
      const res = await client.callTool('workbench_edit', {
        operation: 'set_mode',
        worldId,
        channelId,
        displayMode,
      })
      printOutput(res.data, { json })
      return
    }

    case 'save': {
      const { worldId, channelId } = resolveTarget(parsed.flags, conn.projectConfig)
      const layout = parseJsonArg(
        getStringFlag(parsed.flags, 'layout'),
        getStringFlag(parsed.flags, 'layout-file'),
        'layout',
        'layout-file',
      )
      if (!layout || typeof layout !== 'object' || Array.isArray(layout)) {
        throw new Error('Expected a JSON object for workbench layout')
      }
      const expectedRevision = await resolveRevision(
        client,
        worldId,
        channelId,
        getStringFlag(parsed.flags, 'expected-revision'),
      )
      const dryRun = getBoolFlag(parsed.flags, 'dry-run')
      const res = await client.callTool('workbench_edit', {
        operation: 'save_layout',
        worldId,
        channelId,
        expectedRevision,
        layout,
        ...(dryRun ? { dryRun: true } : {}),
      })
      printOutput(res.data, { json })
      return
    }

    case 'patch': {
      const { worldId, channelId } = resolveTarget(parsed.flags, conn.projectConfig)
      const parsedSteps = parseJsonArg(
        getStringFlag(parsed.flags, 'steps'),
        getStringFlag(parsed.flags, 'steps-file'),
        'steps',
        'steps-file',
      )
      const steps = Array.isArray(parsedSteps) ? parsedSteps : parsedSteps.steps
      const expectedRevision = await resolveRevision(
        client,
        worldId,
        channelId,
        getStringFlag(parsed.flags, 'expected-revision'),
      )
      const dryRun = getBoolFlag(parsed.flags, 'dry-run')
      const res = await client.callTool('workbench_edit', {
        operation: 'patch_layout',
        worldId,
        channelId,
        expectedRevision,
        steps,
        ...(dryRun ? { dryRun: true } : {}),
      })
      printOutput(res.data, { json })
      return
    }

    case 'apply': {
      const { worldId, channelId } = resolveTarget(parsed.flags, conn.projectConfig)
      const docFile = getStringFlag(parsed.flags, 'document-file')
      const presetId = getStringFlag(parsed.flags, 'preset')
      if (!docFile && !presetId) throw new Error('Provide either --document-file <doc.json> or --preset <id>')
      if (docFile && presetId) throw new Error('Cannot pass both --document-file and --preset')

      let bindings: Record<string, any> | undefined
      const bindingsFile = getStringFlag(parsed.flags, 'bindings-file')
      if (bindingsFile) {
        bindings = JSON.parse(fs.readFileSync(path.resolve(bindingsFile), 'utf8'))
      }
      const bindPairs = getStringListFlag(parsed.flags, 'bind')
      if (bindPairs.length) {
        bindings = bindings || {}
        for (const pair of bindPairs) {
          const eq = pair.indexOf('=')
          if (eq <= 0) throw new Error(`Invalid --bind "${pair}" (expected panelId=resourceId)`)
          const panelId = pair.slice(0, eq).trim()
          const resourceId = pair.slice(eq + 1).trim()
          bindings[panelId] = { ...(bindings[panelId] || {}), resourceId }
        }
      }

      const expectedRevision = await resolveRevision(
        client,
        worldId,
        channelId,
        getStringFlag(parsed.flags, 'expected-revision'),
      )
      const dryRun = getBoolFlag(parsed.flags, 'dry-run')
      const payload: Record<string, any> = {
        operation: 'apply_document',
        worldId,
        channelId,
        expectedRevision,
        ...(dryRun ? { dryRun: true } : {}),
        ...(bindings ? { bindings } : {}),
      }
      if (docFile) payload.document = JSON.parse(fs.readFileSync(path.resolve(docFile), 'utf8'))
      else payload.presetId = presetId

      const res = await client.callTool('workbench_edit', payload)
      printOutput(res.data, { json })
      return
    }

    case 'present': {
      const { worldId, channelId } = resolveTarget(parsed.flags, conn.projectConfig)
      const action = getStringFlag(parsed.flags, 'action') || parsed.positionals[1]
      if (!action) throw new Error('Missing --action <visibility|spotlight|clear-spotlight|reset>')
      const panelId = getStringFlag(parsed.flags, 'panel-id')
      const visibility = getStringFlag(parsed.flags, 'visibility')
      const reveal = getBoolFlag(parsed.flags, 'reveal')
      const res = await client.callTool('workbench_edit', {
        operation: 'presentation',
        worldId,
        channelId,
        action,
        ...(panelId ? { panelId } : {}),
        ...(visibility ? { visibility } : {}),
        ...(reveal ? { reveal: true } : {}),
      })
      printOutput(res.data, { json })
      return
    }

    default:
      throw new Error(`Unknown workbench command: ${sub}. Run \`sealchat workbench --help\`.`)
  }
}
