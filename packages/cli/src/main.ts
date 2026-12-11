import fs from 'node:fs'
import path from 'node:path'
import { packageRoot } from '../../app-tools/src/paths'
import { getBoolFlag, parseArgs } from './args'
import { runAppCommand } from './commands/app'
import { runAuthCommand } from './commands/auth'
import { runDocsCommand } from './commands/docs'
import { runInitCommand } from './commands/init'
import { runChannelsCommand, runMcpCommand, runWorldsCommand } from './commands/mcp'
import { runWorkbenchCommand } from './commands/workbench'
import { printError } from './output'

function readVersion(): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).version || '0.1.0'
  } catch {
    return '0.1.0'
  }
}

const ROOT_USAGE = `sealchat (@sealchat/cli v${readVersion()})

AI-friendly SealChat developer CLI: Channel App toolkit, progressive-disclosure docs, and MCP CLI wrapper.

Usage:
  sealchat <command> [subcommand] [options]

Commands:
  init [dir]            Initialize an AI-friendly workspace (AGENTS.md, CLAUDE.md, skills, docs index)
  auth <subcommand>     Manage SealChat MCP Personal API Key profiles (login|status|list|logout)
  app <subcommand>      Channel App lifecycle (create|validate|dev|test|build|pack|sync-limits|deploy|publish-template)
  mcp <subcommand>      Call any of SealChat's 47+ MCP tools & multipart upload without MCP context bloat
  workbench <subcmd>    Read, patch, export, apply, and present Channel Workbench layouts
  docs <subcommand>     Progressive-disclosure docs & Agent Skills browser (index|search|read|skills|skill)
  worlds                Shortcut for \`mcp call world_list\`
  channels --world <W>  Shortcut for \`mcp call channel_list\`

Global options:
  --json                Emit machine-readable JSON output
  --profile <name>      Use a named auth profile from ~/.sealchat/credentials.json
  --url <url>           Override SealChat server URL
  -h, --help            Show help for a command
  -v, --version         Show CLI version`

export async function runCli(argv: string[]): Promise<void> {
  const [command, ...rest] = argv
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(ROOT_USAGE)
    return
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    console.log(readVersion())
    return
  }

  const parsed = parseArgs(rest)
  const json = getBoolFlag(parsed.flags, 'json')

  try {
    switch (command) {
      case 'init':
        await runInitCommand(parsed)
        return
      case 'auth':
        await runAuthCommand(parsed)
        return
      case 'app':
        await runAppCommand(parsed)
        return
      case 'mcp':
        await runMcpCommand(parsed)
        return
      case 'workbench':
      case 'wb':
        await runWorkbenchCommand(parsed)
        return
      case 'docs':
        await runDocsCommand(parsed)
        return
      case 'worlds':
        await runWorldsCommand(parsed)
        return
      case 'channels':
        await runChannelsCommand(parsed)
        return
      default:
        throw new Error(`Unknown command "${command}". Run \`sealchat --help\`.`)
    }
  } catch (error) {
    printError(error, json)
    process.exitCode = 1
  }
}
