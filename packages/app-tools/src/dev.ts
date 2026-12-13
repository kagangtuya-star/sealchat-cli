import fs from 'node:fs'
import path from 'node:path'
import { build as viteBuild, createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createDevServer, type DevServer } from '../../dev-runtime/src/index'
import { DevAttachments } from '../../dev-runtime/src/attachments'
import { startDevHttpServer, type DevHttpServer } from '../../dev-runtime/src/http'
import { loadScenario, readScenario, type ScenarioFile } from '../../dev-runtime/src/scenario'
import type { BackendLimits } from '../../dev-runtime/src/backend'
import { buildApp, bundleWorker, findWorkerSource } from './build'
import { dependencyPackageDir, getCacheDir, packageRoot } from './paths'
import { readProjectManifest, sealchatChannelApp } from './vitePlugin'
import { readWorkspace } from './workspace'

export async function ensureDevHostDir(customOutDir?: string): Promise<string> {
  if (customOutDir) return customOutDir
  const prebuilt = path.join(packageRoot, 'dist/dev-host')
  if (fs.existsSync(path.join(prebuilt, 'index.html'))) {
    return prebuilt
  }
  const fallback = getCacheDir(process.cwd(), 'dev-host')
  await buildDevHost(fallback)
  return fallback
}

export async function buildDevHost(outDir: string): Promise<string> {
  const root = path.join(packageRoot, 'packages/dev-host')
  await viteBuild({
    root,
    base: '/__host/',
    configFile: false,
    logLevel: 'warn',
    plugins: [vue()],
    resolve: {
      alias: [{ find: /^vue$/, replacement: path.join(dependencyPackageDir('vue'), 'dist/vue.runtime.esm-bundler.js') }],
    },
    define: {
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    },
    build: { outDir, emptyOutDir: true },
  })
  return outDir
}

export const defaultScenario = (manifestPath: string): ScenarioFile => ({
  users: { alice: 'Alice', bob: 'Bob', carol: 'Carol' },
  worlds: [
    {
      id: 'W',
      name: 'Dev World',
      channels: [
        { id: 'C1', name: 'C1' },
        { id: 'C2', name: 'C2' },
      ],
      roles: { alice: 'owner', bob: 'member', carol: 'spectator' },
      apps: [{ manifest: manifestPath, approve: 'all', instances: [{ id: 'app', scope: 'world' }] }],
    },
  ],
  clients: [
    { id: 'alice', userId: 'alice', worldId: 'W', channelId: 'C1' },
    { id: 'bob', userId: 'bob', worldId: 'W', channelId: 'C1' },
    { id: 'carol', userId: 'carol', worldId: 'W', channelId: 'C2' },
  ],
})

export interface DevSession {
  runtime: DevServer
  http: DevHttpServer
  close(): Promise<void>
}

export async function startDev(
  projectDir: string,
  options: {
    port?: number
    workspace?: boolean
    static?: boolean
    appDir?: string
    scenario?: string
    hostDir?: string
    liveHost?: boolean
    seed?: number
    limits?: Partial<BackendLimits>
  } = {},
): Promise<DevSession> {
  projectDir = path.resolve(projectDir)
  const workspace = options.workspace ? readWorkspace(projectDir, options.scenario) : undefined
  const manifest = readProjectManifest(workspace ? [...workspace.projects.values()][0] : projectDir)
  const runtime = createDevServer({ clock: 'real', seed: options.seed ?? 1, backendLimits: options.limits })
  runtime.attachments = new DevAttachments(projectDir)
  const scenarioFile = options.scenario || path.join(projectDir, 'dev/scenario.json')
  loadScenario(
    runtime,
    workspace?.scenario ?? (fs.existsSync(scenarioFile) ? readScenario(scenarioFile) : defaultScenario('manifest.json')),
    projectDir,
  )

  const projects = workspace?.projects ?? new Map([[manifest.id, projectDir]])
  const backends: Array<{ close(): void }> = []
  const servers: Awaited<ReturnType<typeof createServer>>[] = []
  const closeProjects = async () => {
    backends.forEach(b => b.close())
    await Promise.all(servers.map(s => s.close()))
    runtime.close()
  }
  try {
    for (const [id, dir] of projects) {
      const backend = await watchBackend(dir, id, runtime)
      if (backend) backends.push(backend)
    }
    return await serve()
  } catch (error) {
    await closeProjects()
    throw error
  }

  async function serve() {
    const hostRoot = path.join(packageRoot, 'packages/dev-host')
    const live = options.liveHost && !options.hostDir && !options.static
    const hostDir = live ? hostRoot : await ensureDevHostDir(options.hostDir)
    // Vite scans upward from 5173 even for port 0. Keep the public Dev Host
    // port out of that scan while leaving room for both internal servers.
    const vitePort = options.port && options.port >= 5173 && options.port < 65000 ? options.port + 1 : 0
    const host = live ? await createServer({
      root: hostRoot, configFile: false, logLevel: 'warn', plugins: [vue()],
      cacheDir: getCacheDir(projectDir, 'vite-host'),
      server: { host: '127.0.0.1', port: vitePort, cors: { origin: /^http:\/\/127\.0\.0\.1:\d+$/ },
        fs: { allow: [hostRoot, path.join(packageRoot, 'packages/sdk'), path.join(packageRoot, 'node_modules')] } },
    }) : undefined
    if (host) servers.push(host)
    await host?.listen()
    const entries = new Map<string, { dir?: string; url?: string; manifest: typeof manifest }>()
    for (const [id, dir] of projects) {
      const appManifest = readProjectManifest(dir)
      if (options.appDir && !workspace) entries.set(id, { dir: options.appDir, manifest: appManifest })
      else if (options.static) {
        const outDir = workspace ? getCacheDir(dir, 'workspace-dist') : undefined
        const built = await buildApp(dir, { outDir, limits: runtime.backendLimits })
        entries.set(id, { dir: path.join(built.outDir, 'frontend'), manifest: appManifest })
      } else {
        const vite = await createServer({
          root: dir,
          configFile: false,
          logLevel: 'warn',
          cacheDir: getCacheDir(dir, `vite-dev-${id}`),
          plugins: [sealchatChannelApp({ projectDir: dir }), vue()],
          optimizeDeps: { exclude: ['@sealchat/channel-app-sdk'] },
          server: { host: '127.0.0.1', port: vitePort, cors: { origin: '*' },
            fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.sealchat-dev/**', '**/.sealchat.local.json'] },
            watch: { ignored: ['**/.sealchat-dev/**', '**/.sealchat-cache/**'] } },
        })
        servers.push(vite)
        await vite.listen()
        entries.set(id, { url: vite.resolvedUrls?.local?.[0], manifest: appManifest })
      }
    }

    const http = await startDevHttpServer({
      server: runtime,
      hostDir,
      hostUrl: host?.resolvedUrls?.local[0],
      appDir: entries.get(manifest.id)?.dir,
      appUrl: entries.get(manifest.id)?.url,
      workspace: workspace ? entries : undefined,
      manifest,
      threeDir: path.join(dependencyPackageDir('three'), 'build'),
      port: options.port,
      reverseToken: process.env.SEALCHAT_DEV_BACKEND_TOKEN,
    })

    return {
      runtime,
      http,
      async close() {
        await http.close()
        await closeProjects()
      },
    }
  }
}

async function watchBackend(projectDir: string, appId: string, runtime: DevServer) {
  const source = findWorkerSource(projectDir)
  if (!source) return null
  const target = path.join(getCacheDir(projectDir, 'backend'), `${appId.replace(/[^A-Za-z0-9._-]/g, '_')}-worker.js`)
  const apps = () =>
    [...runtime.worlds.values()]
      .flatMap((world) => [...world.apps.values()])
      .filter((app) => app.appId === appId && app.manifest.backend)

  const load = async () => {
    try {
      const code = await bundleWorker(source, target, runtime.backendLimits)
      apps().forEach((app) => app.setBackend(code))
      runtime.record({ dir: 'backend', message: 'backend/worker.js loaded' })
    } catch (error: any) {
      console.error(`backend reload failed: ${error.message || error}`)
      runtime.record({ dir: 'backend', error: 'INVALID_PARAMS', message: String(error.message || error).slice(0, 500) })
    }
  }
  await load()
  let timer: ReturnType<typeof setTimeout> | null = null
  const watcher = fs.watch(path.join(projectDir, 'backend'), { recursive: true }, () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void load()
    }, 150)
  })
  return {
    close() {
      if (timer) clearTimeout(timer)
      watcher.close()
    },
  }
}
