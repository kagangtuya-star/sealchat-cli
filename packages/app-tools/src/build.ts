import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import esbuild from 'esbuild'
import { build as viteBuild } from 'vite'
import vue from '@vitejs/plugin-vue'
import { CHANNEL_APP_BACKEND_ENTRY } from '../../sdk/src/manifest'
import { defaultBackendLimits, normalizeBackendLimits, validateBackend, type BackendLimits } from '../../dev-runtime/src/backend'
import { getCacheDir } from './paths'
import { readProjectManifest, sealchatChannelApp } from './vitePlugin'

export const WORKER_MAX_BYTES = defaultBackendLimits().maxSourceBytes

export function readBackendLimits(file?: string): BackendLimits {
  if (!file) return defaultBackendLimits()
  const value = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'))
  return normalizeBackendLimits(value?.runtimeLimits || value?.channelApp || value || {})
}

export interface BuildResult {
  outDir: string
  manifest: ReturnType<typeof readProjectManifest>
  files: string[]
  hasBackend: boolean
}

export function listFiles(root: string, base = root): string[] {
  if (!fs.existsSync(root)) return []
  return fs
    .readdirSync(root, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(root, entry.name)
      if (entry.isSymbolicLink()) throw new Error(`symlink in build output: ${path.relative(base, full)}`)
      return entry.isDirectory() ? listFiles(full, base) : [path.relative(base, full).split(path.sep).join('/')]
    })
    .sort()
}

const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'crypto', 'dgram', 'dns', 'events', 'fs', 'http', 'http2', 'https',
  'module', 'net', 'os', 'path', 'perf_hooks', 'process', 'querystring', 'readline', 'stream', 'string_decoder',
  'timers', 'tls', 'tty', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib',
])

export function checkStaticReferences(frontendDir: string, files: string[]): string[] {
  const problems: string[] = []
  for (const file of files.filter((name) => /\.(html?|css)$/i.test(name))) {
    const text = fs.readFileSync(path.join(frontendDir, file), 'utf8')
    const pattern = /\b(?:src|href)\s*=\s*["'](\/(?!\/)[^"']*)["']|url\(\s*["']?(\/(?!\/)[^"')]*)["']?\s*\)/gi
    for (const match of text.matchAll(pattern)) {
      problems.push(`${file}: absolute reference ${match[1] || match[2]} (use relative paths or assets.url())`)
    }
  }
  return problems
}

export function findWorkerSource(projectDir: string): string | undefined {
  return ['backend/worker.ts', 'backend/worker.js']
    .map((file) => path.join(projectDir, file))
    .find((file) => fs.existsSync(file))
}

export async function bundleWorker(workerSource: string, target: string, overrides?: Partial<BackendLimits>): Promise<string> {
  const limits = normalizeBackendLimits(overrides)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  await esbuild.build({
    entryPoints: [workerSource],
    outfile: target,
    bundle: true,
    format: 'iife',
    platform: 'neutral',
    target: 'es2020',
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'silent',
    plugins: [
      {
        name: 'no-node',
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            const bare = args.path.replace(/^node:/, '').split('/')[0]
            if (args.path.startsWith('node:') || NODE_BUILTINS.has(bare)) {
              return { errors: [{ text: `backend cannot import ${args.path}` }] }
            }
            return null
          })
        },
      },
    ],
  })
  if (fs.statSync(target).size > limits.maxSourceBytes) {
    throw new Error(`backend/worker.js exceeds ${limits.maxSourceBytes} bytes`)
  }
  const source = fs.readFileSync(target, 'utf8')
  try {
    validateBackend(source, limits)
  } catch (error: any) {
    throw new Error(`backend/worker.js failed to initialize: ${error.code || ''} ${error.message || error}`.trim())
  }
  return source
}

export async function buildApp(
  projectDir: string,
  options: { outDir?: string; logLevel?: 'info' | 'warn' | 'silent'; limits?: Partial<BackendLimits> } = {},
): Promise<BuildResult> {
  projectDir = path.resolve(projectDir)
  const manifest = readProjectManifest(projectDir)
  const outDir = path.resolve(options.outDir || path.join(projectDir, 'dist'))
  const frontendDir = path.join(outDir, 'frontend')
  fs.rmSync(outDir, { recursive: true, force: true })

  await viteBuild({
    root: projectDir,
    configFile: false,
    cacheDir: getCacheDir(projectDir, `vite-${manifest.id.replace(/[^A-Za-z0-9._-]/g, '_')}`),
    logLevel: options.logLevel || 'warn',
    plugins: [sealchatChannelApp({ projectDir }), vue()],
    build: { outDir: frontendDir, emptyOutDir: true, assetsDir: 'static', sourcemap: false },
  })

  const entry = manifest.frontend.entry.replace(/^frontend\//, '')
  if (!fs.existsSync(path.join(frontendDir, entry))) {
    throw new Error(`frontend.entry ${manifest.frontend.entry} was not produced by the build`)
  }
  const frontendFiles = listFiles(frontendDir)
  const problems = checkStaticReferences(frontendDir, frontendFiles)
  if (problems.length) throw new Error(problems.join('\n'))

  const workerSource = findWorkerSource(projectDir)
  if (manifest.backend && !workerSource) {
    throw new Error('manifest.backend is set but backend/worker.ts|js is missing')
  }
  if (!manifest.backend && workerSource) {
    throw new Error('backend/worker exists but manifest.backend is not declared')
  }
  if (workerSource) {
    await bundleWorker(workerSource, path.join(outDir, CHANNEL_APP_BACKEND_ENTRY), options.limits)
  }

  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return {
    outDir,
    manifest,
    files: listFiles(outDir),
    hasBackend: Boolean(workerSource),
  }
}

export interface GojaCheckResult {
  ran: boolean
  ok: boolean
  engine: 'goja-bin' | 'goja-repo' | 'node-adapter-only'
  output: string
}

export function checkBackendWithGoja(
  workerFile: string,
  options: { limitsFile?: string; checkerBin?: string; sealchatRepo?: string } = {},
): GojaCheckResult {
  const absWorker = path.resolve(workerFile)
  const limitsArgs = options.limitsFile ? ['-limits', path.resolve(options.limitsFile)] : []

  const bin = options.checkerBin || process.env.SEALCHAT_GOJA_CHECKER
  if (bin && fs.existsSync(bin)) {
    const res = spawnSync(bin, [...limitsArgs, absWorker], { encoding: 'utf8' })
    return {
      ran: true,
      ok: res.status === 0,
      engine: 'goja-bin',
      output: ((res.stdout || '') + (res.stderr || '')).trim(),
    }
  }

  const repoCandidate = options.sealchatRepo || process.env.SEALCHAT_REPO_DIR
  if (repoCandidate && fs.existsSync(path.join(repoCandidate, 'tools/channel-app/checker/main.go'))) {
    const res = spawnSync(
      'go',
      ['run', './tools/channel-app/checker', ...limitsArgs, absWorker],
      { cwd: repoCandidate, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=readonly' } },
    )
    if ((res.error as any)?.code !== 'ENOENT') {
      return {
        ran: true,
        ok: res.status === 0,
        engine: 'goja-repo',
        output: ((res.stdout || '') + (res.stderr || '')).trim(),
      }
    }
  }

  const limits = readBackendLimits(options.limitsFile)
  const source = fs.readFileSync(absWorker, 'utf8')
  try {
    const regs = validateBackend(source, limits)
    return {
      ran: false,
      ok: true,
      engine: 'node-adapter-only',
      output: JSON.stringify(
        {
          ok: true,
          engine: 'node-adapter-only',
          note: 'Goja checker binary not configured; validated with Node adapter. Production Goja compatibility is also enforced on SealChat deploy.',
          registrations: regs,
        },
        null,
        2,
      ),
    }
  } catch (err: any) {
    return {
      ran: false,
      ok: false,
      engine: 'node-adapter-only',
      output: err instanceof Error ? err.message : String(err),
    }
  }
}
