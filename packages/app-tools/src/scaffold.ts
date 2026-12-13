import fs from 'node:fs'
import path from 'node:path'
import { packageRoot } from './paths'
import { initGitHubReleaseWorkflow } from './release'

export interface TemplateInfo {
  id: string
  description: string
  dir: string
}

const TEMPLATE_DESCRIPTIONS: Record<string, string> = {
  basic: 'Minimal Vue 3 frontend-only Channel App (shared storage + events + Three.js builtin ready)',
  backend: 'Full-stack Vue 3 + TypeScript Goja backend worker Channel App with declarative test cases',
  realtime: 'Channel-local slider with ephemeral previews, revision checks and durable state',
  'external-sync': 'Full-stack Channel App with External REST/WS gateway and sample external clients',
  'reverse-backend': 'Platform shared reverse-connected backend Channel App',
  'world-counter': 'Multi-world shared counter Channel App with reverse backend',
}

export function listAppTemplates(): TemplateInfo[] {
  const base = path.join(packageRoot, 'templates/channel-app')
  if (!fs.existsSync(base)) return []
  return fs
    .readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(base, entry.name, 'manifest.json')))
    .map((entry) => ({
      id: entry.name,
      description: TEMPLATE_DESCRIPTIONS[entry.name] || entry.name,
      dir: path.join(base, entry.name),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

function copyDir(src: string, dst: string) {
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.sealchat.local.json', '.sealchat-cache', '.sealchat-dev'].includes(entry.name)) continue
    const s = path.join(src, entry.name)
    const d = path.join(dst, entry.name)
    if (entry.isDirectory()) {
      copyDir(s, d)
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d)
    }
  }
}

export interface CreateAppOptions {
  targetDir: string
  template?: string
  appId?: string
  appName?: string
  includeAgentGuides?: boolean
  withGithubRelease?: boolean
  force?: boolean
}

export interface CreateAppResult {
  dir: string
  template: string
  appId: string
  appName: string
  files: string[]
}

export function createChannelApp(options: CreateAppOptions): CreateAppResult {
  const templateId = options.template || 'basic'
  const templates = listAppTemplates()
  const tpl = templates.find((t) => t.id === templateId)
  if (!tpl) {
    throw new Error(`Unknown template "${templateId}". Available: ${templates.map((t) => t.id).join(', ')}`)
  }

  const targetDir = path.resolve(options.targetDir)
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0 && !options.force) {
    throw new Error(`Target directory is not empty: ${targetDir} (pass --force to overwrite)`)
  }

  copyDir(tpl.dir, targetDir)

  const slug = path
    .basename(targetDir)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'my-app'
  const appId = options.appId || `sealchat.app.${slug}`
  const appName = options.appName || path.basename(targetDir)

  const manifestPath = path.join(targetDir, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.id = appId
  manifest.name = appName
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  const pkgPath = path.join(targetDir, 'package.json')
  const pkg = fs.existsSync(pkgPath)
    ? JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    : { name: slug, private: true, version: '0.1.0', type: 'module' }
  pkg.name = slug
  fs.copyFileSync(path.join(packageRoot, 'templates/workspace/sealchat.mjs'), path.join(targetDir, 'sealchat.mjs'))
  pkg.scripts = {
    sealchat: 'node sealchat.mjs',
    ...Object.fromEntries(['dev', 'validate', 'test', 'build', 'pack', 'deploy'].map(cmd => [cmd, `node sealchat.mjs app ${cmd} .`])),
  }
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)

  const gitignorePath = path.join(targetDir, '.gitignore')
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(gitignorePath, 'node_modules/\ndist/\n.sealchat-cache/\n.sealchat-dev/\n.sealchat.local.json\n.env\n.env.local\n.env.secrets\n')
  }

  const insideWorkspace = hasParentAgentGuide(path.dirname(targetDir))
  if (options.includeAgentGuides ?? !insideWorkspace) {
    writeStandaloneAppAgentGuides(targetDir, appId, appName)
  }

  if (options.withGithubRelease) {
    initGitHubReleaseWorkflow({
      projectDir: targetDir,
      workflowPath: path.join(targetDir, '.github/workflows/sealchat-app-release.yml'),
      appDir: '.',
      force: options.force,
    })
  }

  return {
    dir: targetDir,
    template: templateId,
    appId,
    appName,
    files: walkRelative(targetDir),
  }
}

function hasParentAgentGuide(startDir: string): boolean {
  let dir = path.resolve(startDir)
  for (;;) {
    if (fs.existsSync(path.join(dir, 'AGENTS.md')) || fs.existsSync(path.join(dir, '.sealchat.json'))) {
      return true
    }
    const parent = path.dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

function writeStandaloneAppAgentGuides(dir: string, appId: string, appName: string) {
  const agentsMd = `# ${appName} — AI Agent Guide

This is a SealChat Channel App (\`${appId}\`) built with \`@sealchat/cli\`.

## Check CLI Updates Before Use

- Before the first SealChat CLI command in each task, check the latest published version: \`npm view @sealchat/cli@latest version --prefer-online --registry=https://registry.npmjs.org/\`. This reads metadata without installing packages.
- Compare it with the version of the CLI you intend to run (\`--version\`), and report an available update. Unless the project pins a version, prefer \`npx --yes --prefer-online @sealchat/cli@latest <command>\` when package downloads are permitted, including in place of the unversioned examples below.
- Respect explicit version pins and dependency-installation restrictions. If the registry is unreachable, report that the update check failed and continue with the available CLI; do not claim it is current.
- CLI updates do not refresh generated source, Agent Skills, or copied docs. Do not use \`init --force\` as an update check.

## Progressive Discovery (Do NOT Read All Docs Upfront)

Use the CLI to query only what you need on demand:

- Discover docs: \`npx @sealchat/cli docs index\` / \`npx @sealchat/cli docs search <keyword>\`
- Read one doc section: \`npx @sealchat/cli docs read <docId> --section "<heading>"\`
- Read Channel App skill guide: \`npx @sealchat/cli docs skill sealchat-channel-app\`
- Discover live SealChat MCP tools: \`npx @sealchat/cli mcp tools\`
- Inspect one MCP tool schema: \`npx @sealchat/cli mcp schema <toolName>\`

## Standard Dev → Test → Deploy Loop

1. Validate manifest & static rules: \`npx @sealchat/cli app validate .\`
2. Run automated local tests (JSON output, no hanging dev server): \`npx @sealchat/cli app test . --json\`
3. Sync remote runtime limits before packing (when connected): \`npx @sealchat/cli app sync-limits .\`
4. Build & pack deterministic ZIP: \`npx @sealchat/cli app pack .\`
5. Deploy to a SealChat world/channel via MCP:
   \`npx @sealchat/cli app deploy . --world <WORLD_ID> --channel <CHANNEL_ID> --scope channel --update --approve-requested\`

## Hard Constraints

- Frontend runs in an opaque-origin sandbox iframe (\`allow-scripts\`, no \`allow-same-origin\`). Never use absolute \`/...\` asset paths or \`node:\` imports; use relative paths or \`sdk.assets.url(...)\`.
- Optional \`backend/worker.ts\` compiles to a single classic ES2020 script running in SealChat's Goja VM (no Node builtins, no secrets in frontend).
- Never print, log, or commit \`sc_mcp_*\`, \`scapp_*\`, \`scrb_*\` tokens or \`.env.local\` / \`.env.secrets\`.
`

  const claudeMd = `# CLAUDE.md

Read and follow [AGENTS.md](./AGENTS.md) as the canonical engineering guide for this SealChat Channel App.

Quick rules for Claude Code:
- Use \`npx @sealchat/cli docs ...\` and \`npx @sealchat/cli mcp ...\` on demand instead of loading full reference docs into context.
- Always run \`npx @sealchat/cli app test . --json\` after editing code.
- Never commit or echo SealChat MCP keys (\`sc_mcp_*\`) or app secrets.
`

  fs.writeFileSync(path.join(dir, 'AGENTS.md'), agentsMd)
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), claudeMd)
}

function walkRelative(root: string, base = root): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkRelative(full, base))
    } else if (entry.isFile()) {
      out.push(path.relative(base, full).split(path.sep).join('/'))
    }
  }
  return out.sort()
}
