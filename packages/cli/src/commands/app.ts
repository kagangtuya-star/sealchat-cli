import fs from 'node:fs'
import path from 'node:path'
import {
  buildApp,
  checkBackendWithGoja,
  createChannelApp,
  generateReleaseManifest,
  initGitHubReleaseWorkflow,
  listAppTemplates,
  packApp,
  readBackendLimits,
  readProjectManifest,
  runAppTests,
  startDev,
} from '../../../app-tools/src/index'
import { getBoolFlag, getStringFlag, type ParsedArgs } from '../args'
import { printOutput } from '../output'
import { createClientFromFlags } from './mcp'
import { DevAttachments } from '../../../dev-runtime/src/attachments'
import { INTEROP_SUBCOMMANDS, INTEROP_USAGE, runAppInteropCommand } from './app-interop'

const USAGE = `sealchat app <command> [dir]

Full Channel App development, local testing, packaging, and MCP deployment workflow.

Local commands:
  templates                       List available starter templates
  create <dir> [--template ...] [--with-github-release]
                                  Scaffold a new Channel App project
  validate [dir]                  Validate manifest.json against schema v1
  dev [dir] [--workspace] [--port 5180] [--static] [--limits <file>]
  assets <list|stats|verify|gc> [dir] [--dry-run|--apply]
                                  Start local 3-client Dev Host + Dev Runtime
  test [dir] [--workspace] [--scenario <f>] [--cases <f>] [--limits <f>] [--skip-pack]
                                  Run automated headless local tests (ideal for AI Agents)
  build [dir] [--out <dir>] [--limits <file>]
                                  Build frontend + bundle backend/worker.js
  check-backend [dir] [--dist <dir>] [--no-build] [--checker-bin <bin>]
                                  Verify backend/worker.js (Node adapter + optional Goja binary)
  pack [dir] [--dist <dir>] [--out <zip>] [--no-build] [--limits <file>]
                                  Build and package deterministic ZIP with SHA-256
  init-release [dir] [--app-dir <rel>] [--workflow <path>] [--force]
                                  Generate FVTT-style GitHub Actions release workflow (.github/workflows/sealchat-app-release.yml)
  release-manifest [dir] [--zip <zip>] [--out <sealchat-app.json>]
                         [--repo <owner/repo>] [--tag <vX.Y.Z>]
                         [--download-url <https://...>] [--manifest-url <https://...>]
                         [--release-url <https://...>] [--pinned-manifest-url]
                         [--changelog <text> | --changelog-file <path>]
                         [--min-sealchat-version <v>] [--prerelease] [--pack]
                                  Generate sealchat-app.json external release manifest for URL install & auto-update

Remote MCP deployment commands:
  sync-limits [dir] [--out .sealchat/limits.json]
                                  Fetch remote SealChat runtimeLimits via channel_app_read(catalog)
  deploy [dir] --world <W> [--channel <C>] [--scope channel|world|none]
               [--update] [--approve-requested | --approve c1,c2]
               [--config <@file.json|json>] [--secrets-file <.env.secrets>]
               [--default-width <n>] [--default-height <n>]
               [--default-floating <true|false>] [--allow-popout <true|false>]
               [--mount-workbench] [--zip <existing.zip>]
                                  End-to-end: sync-limits -> build -> pack -> upload -> world_install
  publish-template [dir] [--template-id <id> | --update-by-app-id]
                         [--name <n>] [--description <d>] [--zip <zip>]
                                  Publish or update a platform-level template (requires channel_app:admin)
  list --world <W>                List installed world channel apps
  inspect --world <W> (--world-app-id <id> | --app-id <id>) [--instances]
                                  World app record (inspect <appId> describes interop exports)
  uninstall --world <W> --world-app-id <id>
  token-reset --world <W> --world-app-id <id> [--save-token-file <path>]

${INTEROP_USAGE}`

function parseConfigOption(raw?: string): Record<string, any> | undefined {
  if (!raw) return undefined
  if (raw.startsWith('@')) {
    return JSON.parse(fs.readFileSync(path.resolve(raw.slice(1)), 'utf8'))
  }
  return JSON.parse(raw)
}

function parseOptionalPositiveIntFlag(flags: ParsedArgs['flags'], name: string): number | undefined {
  const raw = flags[name]
  if (raw === undefined) return undefined
  if (typeof raw === 'boolean') {
    throw new Error(`Invalid --${name}: expected a positive integer`)
  }
  const value = Array.isArray(raw) ? raw[raw.length - 1] : raw
  if (!/^\d+$/.test(value)) {
    throw new Error(`Invalid --${name} value "${value}" (expected a positive integer)`)
  }
  const num = Number(value)
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid --${name} value "${value}" (expected a positive integer)`)
  }
  return num
}

function parseOptionalBoolFlag(flags: ParsedArgs['flags'], name: string): boolean | undefined {
  const raw = flags[name]
  if (raw === undefined) return undefined
  if (typeof raw === 'boolean') return raw
  const value = (Array.isArray(raw) ? raw[raw.length - 1] : raw).trim().toLowerCase()
  if (value === 'true' || value === '1') return true
  if (value === 'false' || value === '0') return false
  throw new Error(`Invalid --${name} value "${value}" (expected true or false)`)
}

function parseSecretsEnvFile(filePath?: string): Record<string, string | null> | undefined {
  if (!filePath) return undefined
  const text = fs.readFileSync(path.resolve(filePath), 'utf8')
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed)
  }
  const out: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let val = line.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    out[key] = val
  }
  return out
}

function detectLimitsFile(projectDir: string, explicit?: string): string | undefined {
  if (explicit) return path.resolve(explicit)
  const local = path.join(projectDir, '.sealchat/limits.json')
  if (fs.existsSync(local)) return local
  return undefined
}

export async function runAppCommand(parsed: ParsedArgs): Promise<void> {
  const [sub, ...rest] = parsed.positionals
  const json = getBoolFlag(parsed.flags, 'json')

  if (!sub || sub === 'help' || getBoolFlag(parsed.flags, 'help', 'h')) {
    console.log(USAGE)
    return
  }

  // Interop: new subcommands, `list --interop`, and `inspect <appId>` (the
  // positional form; the --world-app-id/--app-id form keeps its old meaning).
  const interopInspect = sub === 'inspect' && !!rest[0] && !getStringFlag(parsed.flags, 'world-app-id') && !getStringFlag(parsed.flags, 'app-id')
  if (INTEROP_SUBCOMMANDS.has(sub) || (sub === 'list' && getBoolFlag(parsed.flags, 'interop')) || interopInspect) {
    await runAppInteropCommand(sub, rest, parsed)
    return
  }

  switch (sub) {
    case 'assets': {
      const [action, dir = '.'] = rest
      const apply = parsed.flags.apply === true
      if (rest.length > 2 || !['list', 'stats', 'verify', 'gc'].includes(action)
        || Object.keys(parsed.flags).some(key => key !== 'json' && (action !== 'gc' || !['dry-run', 'apply'].includes(key)))
        || ('apply' in parsed.flags && (!apply || 'dry-run' in parsed.flags))) throw Error(USAGE)
      readProjectManifest(path.resolve(dir))
      const assets = new DevAttachments(path.resolve(dir))
      if (action === 'verify' || action === 'gc') {
        const report = assets.verify(action === 'gc' && apply)
        console.log(JSON.stringify(report, null, 2))
        if (report.missing.length || (action === 'verify' && report.orphans.length)) process.exitCode = 1
      } else {
        const rows = assets.inspect()
        console.log(JSON.stringify(action === 'list' ? rows : { count: rows.length, bytes: rows.reduce((n, r) => n + r.size, 0) }, null, 2))
      }
      return
    }
    case 'templates': {
      const list = listAppTemplates().map((t) => ({ id: t.id, description: t.description }))
      printOutput({ templates: list }, {
        json,
        text: list.map((t) => `${t.id}\t${t.description}`).join('\n'),
      })
      return
    }

    case 'create': {
      const target = rest[0]
      if (!target) throw new Error('Usage: sealchat app create <dir> [--template basic|backend|realtime|external-sync|reverse-backend|world-counter]')
      const res = createChannelApp({
        targetDir: target,
        template: getStringFlag(parsed.flags, 'template', 't'),
        appId: getStringFlag(parsed.flags, 'id', 'app-id'),
        appName: getStringFlag(parsed.flags, 'name'),
        withGithubRelease: getBoolFlag(parsed.flags, 'with-github-release'),
        force: getBoolFlag(parsed.flags, 'force'),
      })
      printOutput(res, {
        json,
        text: [
          `Created Channel App "${res.appName}" (${res.appId}) from template "${res.template}"`,
          `Directory: ${res.dir}`,
          `Next steps:`,
          `  cd ${path.relative(process.cwd(), res.dir) || '.'}`,
          `  npm test`,
          `  npm run dev`,
        ].join('\n'),
      })
      return
    }

    case 'validate': {
      const projectDir = path.resolve(rest[0] || '.')
      const manifest = readProjectManifest(projectDir)
      printOutput({ ok: true, id: manifest.id, version: manifest.version || '-', manifest }, {
        json,
        text: `manifest ok: ${manifest.id}@${manifest.version || '-'}`,
      })
      return
    }

    case 'build': {
      const projectDir = path.resolve(rest[0] || '.')
      const limitsFile = detectLimitsFile(projectDir, getStringFlag(parsed.flags, 'limits'))
      const limits = readBackendLimits(limitsFile)
      const result = await buildApp(projectDir, {
        outDir: getStringFlag(parsed.flags, 'out'),
        logLevel: json ? 'silent' : 'info',
        limits,
      })
      printOutput(
        {
          ok: true,
          id: result.manifest.id,
          version: result.manifest.version || '0.0.0',
          outDir: result.outDir,
          hasBackend: result.hasBackend,
          fileCount: result.files.length,
          files: result.files,
        },
        {
          json,
          text: `built ${result.manifest.id} -> ${path.relative(process.cwd(), result.outDir) || '.'} (${result.files.length} files)`,
        },
      )
      return
    }

    case 'pack': {
      const projectDir = path.resolve(rest[0] || '.')
      const limitsFile = detectLimitsFile(projectDir, getStringFlag(parsed.flags, 'limits'))
      const limits = readBackendLimits(limitsFile)
      const distDir = path.resolve(getStringFlag(parsed.flags, 'dist') || path.join(projectDir, 'dist'))
      if (!getBoolFlag(parsed.flags, 'no-build') || !fs.existsSync(path.join(distDir, 'manifest.json'))) {
        await buildApp(projectDir, { outDir: distDir, logLevel: json ? 'silent' : 'warn', limits })
      }
      const result = await packApp(distDir, { out: getStringFlag(parsed.flags, 'out'), limits })
      printOutput({ ok: true, ...result }, {
        json,
        text: `packed ${result.entries.length} files -> ${path.relative(process.cwd(), result.zipPath)} (${result.bytes} bytes, sha256 ${result.sha256})`,
      })
      return
    }

    case 'init-release': {
      const projectDir = path.resolve(rest[0] || '.')
      readProjectManifest(projectDir)
      const res = initGitHubReleaseWorkflow({
        projectDir,
        appDir: getStringFlag(parsed.flags, 'app-dir'),
        workflowPath: getStringFlag(parsed.flags, 'workflow'),
        force: getBoolFlag(parsed.flags, 'force'),
      })
      printOutput({ ok: true, ...res }, {
        json,
        text: [
          `Generated GitHub Actions release workflow: ${path.relative(process.cwd(), res.workflowPath)}`,
          `APP_DIR: ${res.appDir}`,
          `Next: push to GitHub and publish a Release (e.g. tag v1.0.0) to attach the ZIP + sealchat-app.json automatically.`,
        ].join('\n'),
      })
      return
    }

    case 'release-manifest': {
      const projectDir = path.resolve(rest[0] || '.')
      let zipPath = getStringFlag(parsed.flags, 'zip')
      if (!zipPath) {
        const manifest = readProjectManifest(projectDir)
        const distDir = path.resolve(getStringFlag(parsed.flags, 'dist') || path.join(projectDir, 'dist'))
        const defaultZip = path.join(distDir, 'pack', `${manifest.id}-${manifest.version || '0.0.0'}.zip`)
        if (getBoolFlag(parsed.flags, 'pack') || !fs.existsSync(defaultZip)) {
          const limitsFile = detectLimitsFile(projectDir, getStringFlag(parsed.flags, 'limits'))
          const limits = readBackendLimits(limitsFile)
          if (!getBoolFlag(parsed.flags, 'no-build') || !fs.existsSync(path.join(distDir, 'manifest.json'))) {
            await buildApp(projectDir, { outDir: distDir, logLevel: json ? 'silent' : 'warn', limits })
          }
          const packed = await packApp(distDir, { limits })
          zipPath = packed.zipPath
        } else {
          zipPath = defaultZip
        }
      }
      const res = generateReleaseManifest(projectDir, {
        zipPath,
        outPath: getStringFlag(parsed.flags, 'out'),
        repo: getStringFlag(parsed.flags, 'repo'),
        tag: getStringFlag(parsed.flags, 'tag'),
        downloadUrl: getStringFlag(parsed.flags, 'download-url'),
        manifestUrl: getStringFlag(parsed.flags, 'manifest-url'),
        releaseUrl: getStringFlag(parsed.flags, 'release-url'),
        pinnedManifestUrl: getBoolFlag(parsed.flags, 'pinned-manifest-url'),
        assetName: getStringFlag(parsed.flags, 'asset-name'),
        changelog: getStringFlag(parsed.flags, 'changelog'),
        changelogFile: getStringFlag(parsed.flags, 'changelog-file'),
        publishedAt: getStringFlag(parsed.flags, 'published-at'),
        prerelease: parseOptionalBoolFlag(parsed.flags, 'prerelease'),
        minSealChatVersion: getStringFlag(parsed.flags, 'min-sealchat-version'),
        maxSealChatVersion: getStringFlag(parsed.flags, 'max-sealchat-version'),
        summary: getStringFlag(parsed.flags, 'summary'),
        description: getStringFlag(parsed.flags, 'description'),
      })
      printOutput({ ok: true, ...res }, {
        json,
        text: [
          `Generated release manifest -> ${path.relative(process.cwd(), res.outPath)}`,
          `  id: ${res.manifest.id}@${res.manifest.version}`,
          `  downloadUrl: ${res.manifest.downloadUrl}`,
          res.manifest.manifestUrl ? `  manifestUrl: ${res.manifest.manifestUrl}` : '',
          `  sha256: ${res.manifest.sha256}`,
        ].filter(Boolean).join('\n'),
      })
      return
    }

    case 'check-backend': {
      const projectDir = path.resolve(rest[0] || '.')
      const limitsFile = detectLimitsFile(projectDir, getStringFlag(parsed.flags, 'limits'))
      const limits = readBackendLimits(limitsFile)
      const distDir = path.resolve(getStringFlag(parsed.flags, 'dist') || path.join(projectDir, 'dist'))
      if (!getBoolFlag(parsed.flags, 'no-build') || !fs.existsSync(path.join(distDir, 'manifest.json'))) {
        await buildApp(projectDir, { outDir: distDir, logLevel: json ? 'silent' : 'warn', limits })
      }
      const worker = path.join(distDir, 'backend/worker.js')
      if (!fs.existsSync(worker)) throw new Error('this app has no backend/worker.js')
      const result = checkBackendWithGoja(worker, {
        limitsFile,
        checkerBin: getStringFlag(parsed.flags, 'checker-bin'),
        sealchatRepo: getStringFlag(parsed.flags, 'sealchat-repo'),
      })
      printOutput(result, { json, text: result.output })
      if (!result.ok) process.exitCode = 1
      return
    }

    case 'dev': {
      const projectDir = path.resolve(rest[0] || '.')
      const limitsFile = detectLimitsFile(projectDir, getStringFlag(parsed.flags, 'limits'))
      const limits = readBackendLimits(limitsFile)
      const port = Number(getStringFlag(parsed.flags, 'port') || 5180)
      const session = await startDev(projectDir, {
        workspace: getBoolFlag(parsed.flags, 'workspace'),
        port,
        liveHost: process.env.SEALCHAT_SOURCE_DEV === '1',
        static: getBoolFlag(parsed.flags, 'static'),
        scenario: getStringFlag(parsed.flags, 'scenario'),
        limits,
      })
      console.log(`Dev Host: ${session.http.url}/  (loopback only; Ctrl+C to stop)`)
      const stop = () => {
        setTimeout(() => process.exit(0), 2000).unref()
        void session.close().finally(() => process.exit(0))
      }
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
      if (process.connected) process.once('disconnect', stop)
      return
    }

    case 'test': {
      const projectDir = path.resolve(rest[0] || '.')
      const limitsFile = detectLimitsFile(projectDir, getStringFlag(parsed.flags, 'limits'))
      const limits = readBackendLimits(limitsFile)
      const report = await runAppTests(projectDir, {
        workspace: getBoolFlag(parsed.flags, 'workspace'),
        limits,
        scenario: getStringFlag(parsed.flags, 'scenario'),
        casesFile: getStringFlag(parsed.flags, 'cases'),
        skipPack: getBoolFlag(parsed.flags, 'skip-pack'),
      })
      printOutput(report, {
        json,
        text: [
          `Channel App Test: ${report.appId}@${report.version} — ${report.ok ? 'PASS' : 'FAIL'} (${report.summary.passed}/${report.summary.total})`,
          ...report.checks.map((c) => `  ${c.ok ? '[PASS]' : '[FAIL]'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`),
        ].join('\n'),
      })
      if (!report.ok) process.exitCode = 1
      return
    }

    case 'sync-limits': {
      const projectDir = path.resolve(rest[0] || '.')
      const { client } = createClientFromFlags(parsed.flags)
      const res = await client.callTool<any>('channel_app_read', { operation: 'catalog', appPackageOnly: true })
      const runtimeLimits = res.data?.runtimeLimits
      if (!runtimeLimits) {
        throw new Error('Remote server did not return runtimeLimits from channel_app_read(catalog)')
      }
      const outFile = path.resolve(getStringFlag(parsed.flags, 'out') || path.join(projectDir, '.sealchat/limits.json'))
      fs.mkdirSync(path.dirname(outFile), { recursive: true })
      const payload = {
        syncedAt: new Date().toISOString(),
        channelApp: runtimeLimits,
        packageLimits: res.data?.packageLimits || null,
      }
      fs.writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`)
      printOutput({ ok: true, file: outFile, ...payload }, {
        json,
        text: `Synced remote runtimeLimits -> ${path.relative(process.cwd(), outFile)}`,
      })
      return
    }

    case 'deploy': {
      const projectDir = path.resolve(rest[0] || '.')
      const { client, conn } = createClientFromFlags(parsed.flags)
      const worldId = getStringFlag(parsed.flags, 'world', 'world-id') || conn.projectConfig?.worldId
      const channelId = getStringFlag(parsed.flags, 'channel', 'channel-id') || conn.projectConfig?.channelId
      if (!worldId) throw new Error('Missing --world <worldId> (or set worldId in .sealchat.json)')

      let installScope = getStringFlag(parsed.flags, 'scope') || conn.projectConfig?.installScope
      if (!installScope) {
        installScope = channelId ? 'channel' : 'world'
      }
      if (installScope === 'channel' && !channelId) {
        throw new Error('--scope channel requires --channel <channelId>')
      }

      // 1. Optionally sync remote runtime limits
      let limitsFile = detectLimitsFile(projectDir, getStringFlag(parsed.flags, 'limits'))
      if (!getBoolFlag(parsed.flags, 'skip-sync-limits') && !getStringFlag(parsed.flags, 'zip')) {
        try {
          const cat = await client.callTool<any>('channel_app_read', { operation: 'catalog', appPackageOnly: true })
          if (cat.data?.runtimeLimits) {
            const targetLimits = path.join(projectDir, '.sealchat/limits.json')
            fs.mkdirSync(path.dirname(targetLimits), { recursive: true })
            fs.writeFileSync(targetLimits, `${JSON.stringify({ channelApp: cat.data.runtimeLimits }, null, 2)}\n`)
            limitsFile = targetLimits
          }
        } catch {
          // Proceed with local/default limits if key lacks channel_app:read
        }
      }

      // 2. Build & pack unless --zip is supplied
      let zipPath = getStringFlag(parsed.flags, 'zip')
      let packMeta: { zipPath: string; sha256: string; bytes: number; entries: string[] } | null = null
      if (!zipPath) {
        const limits = readBackendLimits(limitsFile)
        const distDir = path.join(projectDir, 'dist')
        await buildApp(projectDir, { outDir: distDir, logLevel: json ? 'silent' : 'warn', limits })
        packMeta = await packApp(distDir, { limits })
        zipPath = packMeta.zipPath
      }

      // 3. Upload ZIP via multipart HTTP (profile=channel_app)
      const upload = await client.uploadFile(zipPath, 'channel_app')

      // 4. Call channel_app_manage(world_install)
      const approveList = getStringFlag(parsed.flags, 'approve')
      const approveRequested = getBoolFlag(parsed.flags, 'approve-requested')
      if (approveList && approveRequested) {
        throw new Error('Cannot use both --approve and --approve-requested')
      }

      const config = parseConfigOption(getStringFlag(parsed.flags, 'config'))
      const secrets = parseSecretsEnvFile(getStringFlag(parsed.flags, 'secrets-file'))
      const instanceStrategy = getStringFlag(parsed.flags, 'instance-strategy') || (installScope === 'none' ? 'none' : 'ensure')

      const installArgs: Record<string, any> = {
        operation: 'world_install',
        worldId,
        packageUploadId: upload.id,
        updateExisting: getBoolFlag(parsed.flags, 'update'),
      }
      if (approveRequested) installArgs.approveRequested = true
      if (approveList) {
        installArgs.approvedCapabilities = approveList.split(',').map((s) => s.trim()).filter(Boolean)
        const capMode = getStringFlag(parsed.flags, 'capability-mode')
        if (capMode) installArgs.capabilityMode = capMode
      }
      if (config) installArgs.config = config
      if (secrets) installArgs.secrets = secrets
      if (installScope !== 'none') {
        installArgs.installScope = installScope
        if (installScope === 'channel') installArgs.channelId = channelId
        installArgs.instanceStrategy = instanceStrategy
      }
      const instanceIdArg = getStringFlag(parsed.flags, 'instance-id')
      if (instanceIdArg) installArgs.instanceId = instanceIdArg
      const displayName = getStringFlag(parsed.flags, 'name')
      if (displayName) installArgs.name = displayName
      const defaultWidth = parseOptionalPositiveIntFlag(parsed.flags, 'default-width')
      if (defaultWidth !== undefined) installArgs.defaultWidth = defaultWidth
      const defaultHeight = parseOptionalPositiveIntFlag(parsed.flags, 'default-height')
      if (defaultHeight !== undefined) installArgs.defaultHeight = defaultHeight
      const defaultFloating = parseOptionalBoolFlag(parsed.flags, 'default-floating')
      if (defaultFloating !== undefined) installArgs.defaultFloating = defaultFloating
      const allowPopout = parseOptionalBoolFlag(parsed.flags, 'allow-popout')

      const installRes = await client.callTool<any>('channel_app_manage', installArgs)
      const worldAppId = installRes.data?.worldAppId || installRes.data?.worldApp?.id || installRes.data?.item?.id
      const instanceId = installRes.data?.instanceId || installRes.data?.instance?.id

      let instanceUpdateResult: any = null
      if (allowPopout !== undefined && instanceId) {
        const updateRes = await client.callTool<any>('channel_app_manage', {
          operation: 'instance_update',
          worldId,
          instanceId,
          allowPopout,
        })
        instanceUpdateResult = updateRes.data
      }

      // Persist non-secret deploy state
      const stateFile = path.join(projectDir, '.sealchat/deploy-state.json')
      fs.mkdirSync(path.dirname(stateFile), { recursive: true })
      fs.writeFileSync(
        stateFile,
        `${JSON.stringify(
          {
            deployedAt: new Date().toISOString(),
            url: conn.url,
            worldId,
            channelId: channelId || null,
            installScope,
            worldAppId: worldAppId || null,
            instanceId: instanceId || null,
            zipSha256: packMeta?.sha256 || null,
          },
          null,
          2,
        )}\n`,
      )

      // 5. Optional workbench mounting
      let workbenchResult: any = null
      if (getBoolFlag(parsed.flags, 'mount-workbench')) {
        if (!channelId) throw new Error('--mount-workbench requires --channel <channelId>')
        if (!instanceId) throw new Error('world_install did not return an instanceId to mount on workbench')
        const wbRead = await client.callTool<any>('workbench_read', { operation: 'get', worldId, channelId })
        const currentRev = Number(wbRead.data?.item?.layoutRevision ?? wbRead.data?.layoutRevision ?? 0)
        const panels: any[] = wbRead.data?.item?.layout?.panels || wbRead.data?.layout?.panels || []
        const alreadyMounted = panels.some(
          (p) => p?.source?.type === 'surface' && p?.source?.surface === 'iform' && p?.source?.resourceId === instanceId,
        )
        if (!alreadyMounted) {
          const steps = [
            {
              op: 'panel.add',
              title: displayName || installRes.data?.instance?.name || 'Channel App',
              rect: { w: 12, h: 8 },
              source: { type: 'surface', surface: 'iform', resourceId: instanceId },
            },
          ]
          await client.callTool('workbench_edit', {
            operation: 'patch_layout',
            worldId,
            channelId,
            expectedRevision: currentRev,
            steps,
            dryRun: true,
          })
          const patched = await client.callTool<any>('workbench_edit', {
            operation: 'patch_layout',
            worldId,
            channelId,
            expectedRevision: currentRev,
            steps,
          })
          const modeRes = await client.callTool<any>('workbench_edit', {
            operation: 'set_mode',
            worldId,
            channelId,
            displayMode: 'workbench',
          })
          workbenchResult = { mounted: true, layout: patched.data, mode: modeRes.data }
        } else {
          workbenchResult = { mounted: false, reason: 'already_present' }
        }
      }

      const output = {
        ok: true,
        uploadId: upload.id,
        zip: packMeta || { zipPath: path.resolve(zipPath) },
        worldAppId: worldAppId || null,
        instanceId: instanceId || null,
        deploy: installRes.data,
        ...(instanceUpdateResult ? { instanceUpdate: instanceUpdateResult } : {}),
        ...(workbenchResult ? { workbench: workbenchResult } : {}),
      }
      printOutput(output, {
        json,
        text: [
          `Deployed successfully to ${conn.url} (world=${worldId})`,
          `  worldAppId: ${worldAppId || '-'}`,
          `  instanceId: ${instanceId || '-'}`,
          ...(instanceUpdateResult ? [`  allowPopout: ${String(allowPopout)}`] : []),
          ...(installRes.data?.warnings?.length ? [`  warnings: ${JSON.stringify(installRes.data.warnings)}`] : []),
          ...(workbenchResult ? [`  workbench: ${workbenchResult.mounted ? 'mounted & enabled' : workbenchResult.reason}`] : []),
        ].join('\n'),
      })
      return
    }

    case 'publish-template': {
      const projectDir = path.resolve(rest[0] || '.')
      const { client } = createClientFromFlags(parsed.flags)
      let zipPath = getStringFlag(parsed.flags, 'zip')
      if (!zipPath) {
        const limits = readBackendLimits(detectLimitsFile(projectDir, getStringFlag(parsed.flags, 'limits')))
        const distDir = path.join(projectDir, 'dist')
        await buildApp(projectDir, { outDir: distDir, logLevel: json ? 'silent' : 'warn', limits })
        const packed = await packApp(distDir, { limits })
        zipPath = packed.zipPath
      }
      const upload = await client.uploadFile(zipPath, 'channel_app')
      const templateId = getStringFlag(parsed.flags, 'template-id')
      const name = getStringFlag(parsed.flags, 'name')
      const description = getStringFlag(parsed.flags, 'description')
      const enabledStr = getStringFlag(parsed.flags, 'enabled')
      const enabled = enabledStr === undefined ? undefined : enabledStr === 'true'

      const args: Record<string, any> = templateId
        ? {
            operation: 'platform_template_update',
            templateId,
            packageUploadId: upload.id,
            ...(name ? { name } : {}),
            ...(description ? { description } : {}),
            ...(enabled !== undefined ? { enabled } : {}),
          }
        : {
            operation: 'platform_template_create',
            packageUploadId: upload.id,
            updateExistingByAppId: getBoolFlag(parsed.flags, 'update-by-app-id'),
            ...(name ? { name } : {}),
            ...(description ? { description } : {}),
            ...(enabled !== undefined ? { enabled } : {}),
          }

      const res = await client.callTool<any>('channel_app_manage', args)
      printOutput({ ok: true, uploadId: upload.id, template: res.data }, {
        json,
        text: `Published platform template: ${res.data?.templateRef || res.data?.templateId || 'ok'} (action=${res.data?.action || 'updated'})`,
      })
      return
    }

    case 'list': {
      const { client, conn } = createClientFromFlags(parsed.flags)
      const worldId = getStringFlag(parsed.flags, 'world', 'world-id') || conn.projectConfig?.worldId
      if (!worldId) throw new Error('Missing --world <worldId>')
      const res = await client.callTool<any>('channel_app_read', { operation: 'world_list', worldId })
      printOutput(res.data, { json })
      return
    }

    case 'inspect': {
      const { client, conn } = createClientFromFlags(parsed.flags)
      const worldId = getStringFlag(parsed.flags, 'world', 'world-id') || conn.projectConfig?.worldId
      const worldAppId = getStringFlag(parsed.flags, 'world-app-id')
      const appId = getStringFlag(parsed.flags, 'app-id')
      if (!worldId) throw new Error('Missing --world <worldId>')
      if (!worldAppId && !appId) throw new Error('Provide --world-app-id <id> or --app-id <manifestId>')
      const res = await client.callTool<any>('channel_app_read', {
        operation: 'world_get',
        worldId,
        ...(worldAppId ? { worldAppId } : { appId }),
        includeInstances: getBoolFlag(parsed.flags, 'instances'),
      })
      printOutput(res.data, { json })
      return
    }

    case 'uninstall': {
      const { client, conn } = createClientFromFlags(parsed.flags)
      const worldId = getStringFlag(parsed.flags, 'world', 'world-id') || conn.projectConfig?.worldId
      const worldAppId = getStringFlag(parsed.flags, 'world-app-id')
      if (!worldId || !worldAppId) throw new Error('Usage: sealchat app uninstall --world <W> --world-app-id <ID>')
      const res = await client.callTool('channel_app_manage', {
        operation: 'world_uninstall',
        worldId,
        worldAppId,
      })
      printOutput(res.data, { json })
      return
    }

    case 'token-reset': {
      const { client, conn } = createClientFromFlags(parsed.flags)
      const worldId = getStringFlag(parsed.flags, 'world', 'world-id') || conn.projectConfig?.worldId
      const worldAppId = getStringFlag(parsed.flags, 'world-app-id')
      if (!worldId || !worldAppId) throw new Error('Usage: sealchat app token-reset --world <W> --world-app-id <ID>')
      const res = await client.callTool<any>('channel_app_manage', {
        operation: 'world_token_reset',
        worldId,
        worldAppId,
      })
      const saveFile = getStringFlag(parsed.flags, 'save-token-file')
      if (saveFile && res.data?.token) {
        const target = path.resolve(saveFile)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, `${res.data.token}\n`, { mode: 0o600 })
        const sanitized = { ...res.data, token: `<saved to ${target}>` }
        printOutput(sanitized, { json, text: `Reset external token and saved to ${target} (revision=${res.data.tokenRevision})` })
        return
      }
      printOutput(res.data, { json })
      return
    }

    default:
      throw new Error(`Unknown app command: ${sub}. Run \`sealchat app --help\`.`)
  }
}
