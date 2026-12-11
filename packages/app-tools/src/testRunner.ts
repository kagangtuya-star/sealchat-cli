import fs from 'node:fs'
import path from 'node:path'
import { createDevServer } from '../../dev-runtime/src/index'
import { loadScenario, readScenario } from '../../dev-runtime/src/scenario'
import type { BackendLimits } from '../../dev-runtime/src/backend'
import { buildApp, bundleWorker, findWorkerSource } from './build'
import { defaultScenario } from './dev'
import { packApp } from './pack'
import { getCacheDir } from './paths'
import { readProjectManifest } from './vitePlugin'

export interface TestCheckResult {
  name: string
  ok: boolean
  detail?: string
  data?: unknown
}

export interface AppTestReport {
  ok: boolean
  appId: string
  version: string
  checks: TestCheckResult[]
  summary: {
    total: number
    passed: number
    failed: number
  }
}

export interface DeclarativeTestCase {
  name: string
  client: string
  instance?: string
  action: 'backend.call' | 'storage.set' | 'storage.get' | 'storage.delete' | 'events.publish' | 'context.get'
  method?: string
  params?: unknown
  key?: string
  value?: unknown
  topic?: string
  payload?: unknown
  expectOk?: boolean
  expectErrorCode?: string
  expectEquals?: unknown
}

export async function runAppTests(
  projectDir: string,
  options: {
    limits?: Partial<BackendLimits>
    scenario?: string
    casesFile?: string
    skipPack?: boolean
  } = {},
): Promise<AppTestReport> {
  projectDir = path.resolve(projectDir)
  const checks: TestCheckResult[] = []
  let appId = 'unknown'
  let version = '0.0.0'

  const record = (name: string, ok: boolean, detail?: string, data?: unknown) => {
    checks.push({ name, ok, ...(detail ? { detail } : {}), ...(data !== undefined ? { data } : {}) })
  }

  let manifest: ReturnType<typeof readProjectManifest>
  try {
    manifest = readProjectManifest(projectDir)
    appId = manifest.id
    version = manifest.version || '0.0.0'
    record('manifest.validate', true, `${manifest.id}@${version}`)
  } catch (err: any) {
    record('manifest.validate', false, err instanceof Error ? err.message : String(err))
    return finalizeReport(appId, version, checks)
  }

  const tempDist = getCacheDir(projectDir, `test-dist-${manifest.id.replace(/[^A-Za-z0-9._-]/g, '_')}`)
  let builtWorkerCode: string | null = null
  try {
    const built = await buildApp(projectDir, { outDir: tempDist, logLevel: 'silent', limits: options.limits })
    record('app.build', true, `${built.files.length} files${built.hasBackend ? ' (with backend/worker.js)' : ''}`)
    if (built.hasBackend) {
      builtWorkerCode = fs.readFileSync(path.join(tempDist, 'backend/worker.js'), 'utf8')
    }
  } catch (err: any) {
    record('app.build', false, err instanceof Error ? err.message : String(err))
    return finalizeReport(appId, version, checks)
  }

  if (!options.skipPack) {
    try {
      const packed = await packApp(tempDist, {
        out: path.join(tempDist, 'pack', `${manifest.id}.test.zip`),
        limits: options.limits,
      })
      record('app.pack', true, `${packed.entries.length} entries, ${packed.bytes} bytes, sha256=${packed.sha256.slice(0, 12)}`)
    } catch (err: any) {
      record('app.pack', false, err instanceof Error ? err.message : String(err))
    }
  }

  // Boot real in-memory DevServer and verify multi-client handshake + protocol + optional backend
  const runtime = createDevServer({ clock: 'real', seed: 1, backendLimits: options.limits })
  try {
    const scenarioPath = options.scenario || path.join(projectDir, 'dev/scenario.json')
    const scenario = fs.existsSync(scenarioPath) ? readScenario(scenarioPath) : defaultScenario('manifest.json')
    loadScenario(runtime, scenario, projectDir)

    const apps = [...runtime.worlds.values()]
      .flatMap((w) => [...w.apps.values()])
      .filter((a) => a.appId === manifest.id)

    if (builtWorkerCode) {
      for (const app of apps) {
        if (app.manifest.backend) app.setBackend(builtWorkerCode)
      }
      record('backend.load', true, 'backend/worker.js initialized in DevRuntime')
    } else if (findWorkerSource(projectDir)) {
      const tmpWorker = path.join(tempDist, 'backend/worker.js')
      const code = await bundleWorker(findWorkerSource(projectDir)!, tmpWorker, options.limits)
      for (const app of apps) {
        if (app.manifest.backend) app.setBackend(code)
      }
      record('backend.load', true, 'backend/worker.js initialized in DevRuntime')
    }

    const clients = [...runtime.clients]
    const opened = new Map<string, { client: ReturnType<(typeof clients)[number]['openApp']>['client']; instanceId: string }>()

    for (const vc of clients) {
      const visibleInstances = [...vc.world.instances.values()].filter(
        (inst) => inst.app.appId === manifest.id && inst.visibleIn(vc.channel),
      )
      if (!visibleInstances.length) continue
      const inst = visibleInstances[0]
      const { client } = vc.openApp(inst)
      opened.set(vc.id, { client, instanceId: inst.id })
      if (client.capabilities.includes('context.read')) {
        const ctx = (await client.context.get()) as any
        if (!ctx || !ctx.world?.id || !ctx.channel?.id) {
          throw new Error(`client ${vc.id} received invalid context`)
        }
      }
    }
    record('runtime.handshake', opened.size > 0, `${opened.size} client session(s) verified`)

    // Run optional declarative test cases from dev/test-cases.json
    const casesPath = options.casesFile || path.join(projectDir, 'dev/test-cases.json')
    if (fs.existsSync(casesPath)) {
      const parsed = JSON.parse(fs.readFileSync(casesPath, 'utf8'))
      const testCases: DeclarativeTestCase[] = Array.isArray(parsed) ? parsed : parsed.cases || []
      for (const tc of testCases) {
        const entry = opened.get(tc.client)
        if (!entry) {
          record(`case:${tc.name}`, false, `client "${tc.client}" not found in scenario`)
          continue
        }
        try {
          let result: unknown
          switch (tc.action) {
            case 'context.get':
              result = await entry.client.context.get()
              break
            case 'storage.set':
              result = await entry.client.storage.set(String(tc.key), tc.value)
              break
            case 'storage.get':
              result = await entry.client.storage.get(String(tc.key))
              break
            case 'storage.delete':
              result = await entry.client.storage.delete(String(tc.key))
              break
            case 'events.publish':
              result = await entry.client.events.publish(String(tc.topic), tc.payload)
              break
            case 'backend.call':
              result = await entry.client.backend.call(String(tc.method), tc.params)
              break
            default:
              throw new Error(`Unsupported test action: ${(tc as any).action}`)
          }
          if (tc.expectOk === false || tc.expectErrorCode) {
            record(`case:${tc.name}`, false, `expected error (${tc.expectErrorCode || 'any'}), got success`)
          } else if (tc.expectEquals !== undefined && JSON.stringify(result) !== JSON.stringify(tc.expectEquals)) {
            record(`case:${tc.name}`, false, `expected ${JSON.stringify(tc.expectEquals)}, got ${JSON.stringify(result)}`)
          } else {
            record(`case:${tc.name}`, true, 'passed', result)
          }
        } catch (err: any) {
          const code = err?.code || 'ERROR'
          if (tc.expectOk === false || tc.expectErrorCode) {
            const matched = !tc.expectErrorCode || code === tc.expectErrorCode
            record(
              `case:${tc.name}`,
              matched,
              matched ? `expected error ${code}` : `expected error ${tc.expectErrorCode}, got ${code}: ${err?.message || err}`,
            )
          } else {
            record(`case:${tc.name}`, false, `${code}: ${err?.message || err}`)
          }
        }
      }
    }

    for (const { client } of opened.values()) {
      client.close()
    }
  } catch (err: any) {
    record('runtime.scenario', false, err instanceof Error ? err.message : String(err))
  } finally {
    runtime.close()
    fs.rmSync(tempDist, { recursive: true, force: true })
  }

  return finalizeReport(appId, version, checks)
}

function finalizeReport(appId: string, version: string, checks: TestCheckResult[]): AppTestReport {
  const passed = checks.filter((c) => c.ok).length
  const failed = checks.length - passed
  return {
    ok: failed === 0,
    appId,
    version,
    checks,
    summary: {
      total: checks.length,
      passed,
      failed,
    },
  }
}
