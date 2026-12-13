import fs from 'node:fs'
import path from 'node:path'
import { createChannelApp, packageRoot } from '../../../app-tools/src/index'
import { getBoolFlag, getStringFlag, type ParsedArgs } from '../args'
import { printOutput } from '../output'

const USAGE = `sealchat init [dir]

Initialize an AI-friendly SealChat developer workspace with progressive-disclosure docs,
AGENTS.md + CLAUDE.md routing guides, bundled Agent Skills, and project config.

Options:
  --with-app <name>           Also scaffold a starter Channel App in apps/<name>
  --template <tpl>            Template for --with-app (default: basic)
  --url <https://...>         Pre-fill SealChat server URL in .sealchat.json
  --profile <name>            Pin a specific auth profile in .sealchat.json
  --world <worldId>           Pre-fill default worldId in .sealchat.json
  --channel <channelId>       Pre-fill default channelId in .sealchat.json
  --copy-docs                 Also copy full docs/upstream/*.md locally (by default CLI reads them on demand)
  --force                     Overwrite existing files
  --json                      Output JSON`

function copyDir(src: string, dst: string) {
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name)
    const d = path.join(dst, entry.name)
    if (entry.isDirectory()) copyDir(s, d)
    else if (entry.isFile()) fs.copyFileSync(s, d)
  }
}

export async function runInitCommand(parsed: ParsedArgs): Promise<void> {
  if (getBoolFlag(parsed.flags, 'help', 'h')) {
    console.log(USAGE)
    return
  }

  const json = getBoolFlag(parsed.flags, 'json')
  const targetDir = path.resolve(parsed.positionals[0] || '.')
  const force = getBoolFlag(parsed.flags, 'force')

  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0 && !force) {
    // Allow initializing in an empty or git-only directory; reject only if AGENTS.md already exists without --force
    if (fs.existsSync(path.join(targetDir, 'AGENTS.md'))) {
      throw new Error(`Workspace already initialized at ${targetDir} (pass --force to overwrite)`)
    }
  }

  fs.mkdirSync(targetDir, { recursive: true })
  fs.mkdirSync(path.join(targetDir, 'apps'), { recursive: true })
  fs.mkdirSync(path.join(targetDir, 'docs'), { recursive: true })

  // 1. Copy progressive-disclosure Agent Skills into .agents/skills/
  const skillsSrc = path.join(packageRoot, 'skills')
  const skillsDst = path.join(targetDir, '.agents/skills')
  if (fs.existsSync(skillsSrc)) {
    copyDir(skillsSrc, skillsDst)
  }

  // 2. Copy lightweight docs index + catalog (and full upstream docs if --copy-docs)
  const indexSrc = path.join(packageRoot, 'docs/INDEX.md')
  if (fs.existsSync(indexSrc)) {
    fs.copyFileSync(indexSrc, path.join(targetDir, 'docs/INDEX.md'))
  }
  const catalogSrc = path.join(packageRoot, 'docs/catalog.json')
  if (fs.existsSync(catalogSrc)) {
    fs.copyFileSync(catalogSrc, path.join(targetDir, 'docs/catalog.json'))
  }
  if (getBoolFlag(parsed.flags, 'copy-docs')) {
    const upstreamSrc = path.join(packageRoot, 'docs/upstream')
    if (fs.existsSync(upstreamSrc)) {
      copyDir(upstreamSrc, path.join(targetDir, 'docs/upstream'))
    }
  }

  // 3. Write AGENTS.md & CLAUDE.md from workspace template
  const tplRoot = path.join(packageRoot, 'templates/workspace')
  for (const filename of ['AGENTS.md', 'CLAUDE.md', 'CAPABILITIES.md', '.gitignore', '.env.local.example', 'sealchat.mjs']) {
    const src = path.join(tplRoot, filename)
    const dst = path.join(targetDir, filename)
    if (fs.existsSync(src) && (force || !fs.existsSync(dst))) {
      fs.copyFileSync(src, dst)
    }
  }

  // 4. Write non-secret .sealchat.json
  const sealchatCfgPath = path.join(targetDir, '.sealchat.json')
  if (force || !fs.existsSync(sealchatCfgPath)) {
    const cfg: Record<string, any> = {
      schemaVersion: 1,
      ...(getStringFlag(parsed.flags, 'profile') ? { profile: getStringFlag(parsed.flags, 'profile') } : {}),
      ...(getStringFlag(parsed.flags, 'url') ? { url: getStringFlag(parsed.flags, 'url') } : {}),
      ...(getStringFlag(parsed.flags, 'world') ? { worldId: getStringFlag(parsed.flags, 'world') } : {}),
      ...(getStringFlag(parsed.flags, 'channel') ? { channelId: getStringFlag(parsed.flags, 'channel') } : {}),
      installScope: getStringFlag(parsed.flags, 'channel') ? 'channel' : 'world',
    }
    fs.writeFileSync(sealchatCfgPath, `${JSON.stringify(cfg, null, 2)}\n`)
  }

  // 5. Write workspace package.json if missing
  const pkgPath = path.join(targetDir, 'package.json')
  if (force || !fs.existsSync(pkgPath)) {
    const wsName = path
      .basename(targetDir)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'sealchat-workspace'
    fs.writeFileSync(
      pkgPath,
      `${JSON.stringify(
        {
          name: wsName,
          private: true,
          version: '0.1.0',
          type: 'module',
          scripts: {
            sealchat: 'node sealchat.mjs',
            'docs:index': 'node sealchat.mjs docs index',
            'mcp:status': 'node sealchat.mjs auth status',
            'mcp:tools': 'node sealchat.mjs mcp tools',
          },
        },
        null,
        2,
      )}\n`,
    )
  }

  // 6. Optional starter app inside apps/<name>
  let createdApp: ReturnType<typeof createChannelApp> | null = null
  const withApp = getStringFlag(parsed.flags, 'with-app')
  if (withApp) {
    createdApp = createChannelApp({
      targetDir: path.join(targetDir, 'apps', withApp),
      template: getStringFlag(parsed.flags, 'template', 't') || 'basic',
      includeAgentGuides: false,
      force,
    })
  }

  const result = {
    ok: true,
    dir: targetDir,
    files: ['AGENTS.md', 'CLAUDE.md', 'CAPABILITIES.md', '.sealchat.json', 'sealchat.mjs', '.gitignore', '.env.local.example', 'docs/INDEX.md', 'docs/catalog.json', '.agents/skills/'],
    ...(createdApp ? { app: createdApp } : {}),
  }

  printOutput(result, {
    json,
    text: [
      `Initialized AI-friendly SealChat workspace -> ${targetDir}`,
      `Included: AGENTS.md, CLAUDE.md, CAPABILITIES.md, .agents/skills/, docs/INDEX.md, .sealchat.json`,
      ...(createdApp ? [`Starter app created -> ${path.relative(targetDir, createdApp.dir)} (${createdApp.appId})`] : []),
      ``,
      createdApp
        ? `From the starter app directory, run: npm test -- --json`
        : `Planning a Channel App? Read CAPABILITIES.md, then ask about the user's goal. Look up details only as needed.`,
    ].join('\n'),
  })
}
