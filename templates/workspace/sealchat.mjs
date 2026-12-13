// Standalone bootstrap copied by sealchat init / app create. No dependencies.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const args = process.argv.slice(2)
const root = path.dirname(fileURLToPath(import.meta.url))
const index = args.indexOf('--cli-path')
let local = process.env.SEALCHAT_CLI_PATH
let watch = true
if (index !== -1) {
  local = args.splice(index, 2)[1]
  if (!local || local.startsWith('-')) throw Error('Expected --cli-path <directory>')
}

// Never take executable paths from an app manifest or a shared .sealchat.json.
if (local === undefined) {
  for (let dir = root; ; dir = path.dirname(dir)) {
    const config = path.join(dir, '.sealchat.local.json')
    if (fs.existsSync(config)) {
      const cli = JSON.parse(fs.readFileSync(config, 'utf8')).cli
      if (cli?.source !== 'local' || typeof cli.path !== 'string' || !cli.path.trim()) {
        throw Error(`Expected cli.source=local and cli.path in ${config}`)
      }
      local = path.resolve(dir, cli.path)
      watch = cli.watch !== false
      break
    }
    if (fs.existsSync(path.join(dir, '.sealchat.json')) || dir === path.dirname(dir)) break
  }
}

if (local !== undefined) {
  const dir = path.resolve(local)
  const entry = path.join(dir, 'scripts/local.mjs')
  if (!local.trim() || !fs.existsSync(entry) || JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name !== '@sealchat/cli') {
    throw Error(`Invalid local @sealchat/cli checkout: ${dir}`)
  }
  const { runLocal } = await import(pathToFileURL(entry).href)
  await runLocal(args, watch)
} else {
  let bin
  for (let dir = root; ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'node_modules/@sealchat/cli/dist/cli/bin.mjs')
    if (fs.existsSync(file)) { bin = file; break }
    if (dir === path.dirname(dir)) break
  }
  const npm = process.env.npm_execpath
  if (!bin && !npm) throw Error('Run via npm run sealchat -- <command> or set SEALCHAT_CLI_PATH')
  const command = bin ? [bin] : [npm, 'exec', '--', '@sealchat/cli']
  console.error(`[sealchat] ${bin || 'npm exec @sealchat/cli'}`)
  const result = spawnSync(process.execPath, [...command, ...args], { stdio: 'inherit' })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}
