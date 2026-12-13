import fs from 'node:fs'
import path from 'node:path'
import { createDevServer } from '../../dev-runtime/src/index'
import { loadScenario, readScenario } from '../../dev-runtime/src/scenario'
import type { BackendLimits } from '../../dev-runtime/src/backend'
import { buildApp } from './build'
import { readWorkspace } from './workspace'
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

export interface DeclarativeEventExpectation {
  client: string
  instance?: string
  topic: string
  timeoutMs?: number
  expectSubset?: Record<string, unknown>
}

export interface DeclarativeTestCase {
  name: string
  client: string
  instance?: string
  action: 'backend.call' | 'realtime.send' | 'state.get' | 'storage.set' | 'storage.get' | 'storage.delete' | 'events.publish' | 'context.get'
  method?: string
  params?: unknown
  key?: string
  value?: unknown
  topic?: string
  payload?: unknown
  expectOk?: boolean
  expectErrorCode?: string
  expectEquals?: unknown
  capture?: Record<string, string>
  expectEvent?: DeclarativeEventExpectation
}

const EXACT_VAR_PATTERN = /^\$\{vars\.([A-Za-z0-9_.-]+)\}$/
const EMBEDDED_VAR_PATTERN = /\$\{vars\.([A-Za-z0-9_.-]+)\}/g

export function extractByPath(source: unknown, dotPath: string): { found: boolean; value: unknown } {
  if (!dotPath) return { found: true, value: source }
  const segments = dotPath.split('.')
  let cursor: unknown = source
  for (const seg of segments) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') {
      return { found: false, value: undefined }
    }
    if (Array.isArray(cursor)) {
      if (!/^\d+$/.test(seg)) return { found: false, value: undefined }
      const idx = Number(seg)
      if (idx < 0 || idx >= cursor.length) return { found: false, value: undefined }
      cursor = cursor[idx]
    } else {
      if (!Object.prototype.hasOwnProperty.call(cursor, seg)) return { found: false, value: undefined }
      cursor = (cursor as Record<string, unknown>)[seg]
    }
  }
  return { found: true, value: cursor }
}

export function interpolateVars(input: unknown, vars: Record<string, unknown>): unknown {
  if (typeof input === 'string') {
    const exact = EXACT_VAR_PATTERN.exec(input)
    if (exact) {
      const name = exact[1]
      if (!Object.prototype.hasOwnProperty.call(vars, name)) {
        throw new Error(`Unknown template variable "\${vars.${name}}"`)
      }
      return structuredClone(vars[name])
    }
    return input.replace(EMBEDDED_VAR_PATTERN, (_, name: string) => {
      if (!Object.prototype.hasOwnProperty.call(vars, name)) {
        throw new Error(`Unknown template variable "\${vars.${name}}"`)
      }
      return String(vars[name])
    })
  }
  if (Array.isArray(input)) {
    return input.map((item) => interpolateVars(item, vars))
  }
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(input)) {
      out[k] = interpolateVars(v, vars)
    }
    return out
  }
  return input
}

export function matchesSubset(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') {
    return Object.is(actual, expected)
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, idx) => matchesSubset(actual[idx], item))
    )
  }
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) {
    return false
  }
  const actualObj = actual as Record<string, unknown>
  for (const [k, v] of Object.entries(expected as Record<string, unknown>)) {
    if (!Object.prototype.hasOwnProperty.call(actualObj, k)) return false
    if (!matchesSubset(actualObj[k], v)) return false
  }
  return true
}

export async function runAppTests(
  projectDir: string,
  options: {
    limits?: Partial<BackendLimits>
    scenario?: string
    casesFile?: string
    skipPack?: boolean
    workspace?: boolean
  } = {},
): Promise<AppTestReport> {
  projectDir = path.resolve(projectDir)
  const checks: TestCheckResult[] = []
  let appId = 'unknown'
  let version = '0.0.0'

  const record = (name: string, ok: boolean, detail?: string, data?: unknown) => {
    checks.push({ name, ok, ...(detail ? { detail } : {}), ...(data !== undefined ? { data } : {}) })
  }

  const runtime = createDevServer({ clock: 'real', seed: 1, backendLimits: options.limits })
  const tempDirs: string[] = []
  let stage = 'manifest.validate'
  try {
    const workspace = options.workspace ? readWorkspace(projectDir, options.scenario) : undefined
    const projects = workspace?.projects ?? new Map([[readProjectManifest(projectDir).id, projectDir]])
    appId = workspace ? 'workspace' : [...projects.keys()][0]
    const scenarioPath = options.scenario || path.join(projectDir, 'dev/scenario.json')
    const scenario = workspace?.scenario ?? (fs.existsSync(scenarioPath) ? readScenario(scenarioPath) : defaultScenario('manifest.json'))
    loadScenario(runtime, scenario, projectDir)
    for (const [id, dir] of projects) {
      const manifest = readProjectManifest(dir)
      if (!workspace) version = manifest.version || '0.0.0'
      const check = (name: string) => workspace ? `${id}:${name}` : name
      record(check('manifest.validate'), true, `${id}@${manifest.version || '0.0.0'}`)
      stage = check('app.build')
      const tempDist = fs.mkdtempSync(path.join(getCacheDir(projectDir, 'tests'), 'build-'))
      tempDirs.push(tempDist)
      const built = await buildApp(dir, { outDir: tempDist, logLevel: 'silent', limits: options.limits })
      record(stage, true, `${built.files.length} files${built.hasBackend ? ' (with backend/worker.js)' : ''}`)
      if (!options.skipPack) {
        stage = check('app.pack')
        const packed = await packApp(tempDist, { out: path.join(tempDist, 'pack', `${id}.test.zip`), limits: options.limits })
        record(stage, true, `${packed.entries.length} entries, ${packed.bytes} bytes, sha256=${packed.sha256.slice(0, 12)}`)
      }
      if (built.hasBackend) {
        stage = check('backend.load')
        const code = fs.readFileSync(path.join(tempDist, 'backend/worker.js'), 'utf8')
        for (const world of runtime.worlds.values()) for (const app of world.apps.values()) {
          if (app.appId === id && app.manifest.backend) app.setBackend(code)
        }
        record(stage, true, 'backend/worker.js initialized in DevRuntime')
      }
    }
    stage = 'runtime.scenario'
    const clients = [...runtime.clients]
    const opened = new Map<string, { client: ReturnType<(typeof clients)[number]['openApp']>['client']; instanceId: string }>()

    for (const vc of clients) {
      const visibleInstances = [...vc.world.instances.values()].filter(
        (inst) => inst.app.enabled && (workspace || inst.app.appId === appId) && inst.visibleIn(vc.channel),
      )
      if (!visibleInstances.length) continue
      for (const inst of visibleInstances) {
        const { client } = vc.openApp(inst)
        opened.set(JSON.stringify([vc.id, inst.id]), { client, instanceId: inst.id })
        if (!workspace || visibleInstances.length === 1) {
          const defaultKey = JSON.stringify([vc.id])
          if (!opened.has(defaultKey)) opened.set(defaultKey, { client, instanceId: inst.id })
        }
        if (client.capabilities.includes('context.read')) {
          const ctx = (await client.context.get()) as any
          if (!ctx || !ctx.world?.id || !ctx.channel?.id) throw new Error(`client ${vc.id} received invalid context`)
        }
      }
    }
    const sessions = new Set([...opened.values()].map(entry => entry.client))
    record('runtime.handshake', sessions.size > 0, `${sessions.size} client session(s) verified`)
    const find = (id: string, instance?: string) => opened.get(JSON.stringify(instance ? [id, instance] : [id]))

    // Run optional declarative test cases from dev/test-cases.json
    const casesPath = options.casesFile || path.join(projectDir, 'dev/test-cases.json')
    if (fs.existsSync(casesPath)) {
      const parsed = JSON.parse(fs.readFileSync(casesPath, 'utf8'))
      const testCases: DeclarativeTestCase[] = Array.isArray(parsed) ? parsed : parsed.cases || []
      const vars: Record<string, unknown> = {}
      for (const tc of testCases) {
        const entry = find(tc.client, tc.instance)
        if (!entry) {
          record(`case:${tc.name}`, false, `client "${tc.client}" or instance not found or ambiguous; specify instance`)
          continue
        }

        let eventUnsubscribe: (() => void) | null = null
        let waitForEvent: (() => Promise<unknown>) | null = null
        let expectedEventTopic = ''

        try {
          const method = tc.method !== undefined ? String(interpolateVars(tc.method, vars)) : undefined
          const params = tc.params !== undefined ? interpolateVars(tc.params, vars) : undefined
          const key = tc.key !== undefined ? String(interpolateVars(tc.key, vars)) : undefined
          const value = tc.value !== undefined ? interpolateVars(tc.value, vars) : undefined
          const topic = tc.topic !== undefined ? String(interpolateVars(tc.topic, vars)) : undefined
          const payload = tc.payload !== undefined ? interpolateVars(tc.payload, vars) : undefined
          const expectEquals = tc.expectEquals !== undefined ? interpolateVars(tc.expectEquals, vars) : undefined

          if (tc.expectEvent) {
            const targetEntry = find(tc.expectEvent.client, tc.expectEvent.instance)
            if (!targetEntry) {
              record(`case:${tc.name}`, false, `expectEvent client "${tc.expectEvent.client}" not found in scenario`)
              continue
            }
            expectedEventTopic = String(interpolateVars(tc.expectEvent.topic, vars))
            const timeoutMs = tc.expectEvent.timeoutMs ?? 2000
            const buffered: unknown[] = []
            let resolvePending: ((val: unknown) => void) | null = null

            eventUnsubscribe = targetEntry.client.on(`event:${expectedEventTopic}`, (evPayload: unknown) => {
              if (resolvePending) {
                const resolve = resolvePending
                resolvePending = null
                resolve(evPayload)
              } else {
                buffered.push(evPayload)
              }
            })
            await targetEntry.client.request('events.subscribe', { topic: expectedEventTopic })

            waitForEvent = () => {
              if (buffered.length > 0) {
                return Promise.resolve(buffered.shift())
              }
              return new Promise<unknown>((resolve, reject) => {
                const timer = setTimeout(() => {
                  resolvePending = null
                  reject(
                    new Error(
                      `timed out waiting for event "${expectedEventTopic}" on client "${tc.expectEvent!.client}" (${timeoutMs}ms)`,
                    ),
                  )
                }, timeoutMs)
                resolvePending = (val: unknown) => {
                  clearTimeout(timer)
                  resolve(val)
                }
              })
            }
          }

          let result: unknown
          switch (tc.action) {
            case 'context.get':
              result = await entry.client.context.get()
              break
            case 'storage.set':
              result = await entry.client.storage.set(String(key), value)
              break
            case 'storage.get':
              result = await entry.client.storage.get(String(key))
              break
            case 'storage.delete':
              result = await entry.client.storage.delete(String(key))
              break
            case 'events.publish':
              result = await entry.client.events.publish(String(topic), payload)
              break
            case 'backend.call':
              result = await entry.client.backend.call(String(method), params)
              break
            case 'realtime.send':
              result = await entry.client.realtime.send(String(topic), payload, key === undefined ? '' : String(key))
              break
            case 'state.get':
              result = await entry.client.state.get(String(key))
              break
            default:
              throw new Error(`Unsupported test action: ${(tc as any).action}`)
          }

          if (tc.expectOk === false || tc.expectErrorCode) {
            record(`case:${tc.name}`, false, `expected error (${tc.expectErrorCode || 'any'}), got success`)
            continue
          }
          if (expectEquals !== undefined && JSON.stringify(result) !== JSON.stringify(expectEquals)) {
            record(`case:${tc.name}`, false, `expected ${JSON.stringify(expectEquals)}, got ${JSON.stringify(result)}`)
            continue
          }

          if (tc.capture) {
            let captureFailed = false
            for (const [varName, dotPath] of Object.entries(tc.capture)) {
              const extracted = extractByPath(result, dotPath)
              if (!extracted.found) {
                record(`case:${tc.name}`, false, `capture "${varName}" path "${dotPath}" not found in result`)
                captureFailed = true
                break
              }
              vars[varName] = structuredClone(extracted.value)
            }
            if (captureFailed) continue
          }

          if (waitForEvent) {
            const eventPayload = await waitForEvent()
            const expectedEventSubset =
              tc.expectEvent?.expectSubset !== undefined
                ? (interpolateVars(tc.expectEvent.expectSubset, vars) as Record<string, unknown>)
                : undefined
            if (expectedEventSubset !== undefined && !matchesSubset(eventPayload, expectedEventSubset)) {
              record(
                `case:${tc.name}`,
                false,
                `event "${expectedEventTopic}" on client "${tc.expectEvent!.client}" mismatch: expected subset ${JSON.stringify(expectedEventSubset)}, got ${JSON.stringify(eventPayload)}`,
              )
              continue
            }
          }

          record(`case:${tc.name}`, true, 'passed', result)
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
        } finally {
          eventUnsubscribe?.()
        }
      }
    }

    for (const client of sessions) {
      client.close()
    }
  } catch (err: any) {
    record(stage, false, err instanceof Error ? err.message : String(err))
  } finally {
    runtime.close()
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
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
