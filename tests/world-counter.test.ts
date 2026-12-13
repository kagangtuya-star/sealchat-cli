import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startDevHttpServer } from '../packages/dev-runtime/src/http'
import { DEV_BACKEND_PATH } from '../packages/dev-runtime/src/reverse'
import { loadScenario, readScenario } from '../packages/dev-runtime/src/scenario'
import { createDevServer } from '../packages/dev-runtime/src/server'
import { packageRoot as toolRoot } from '../packages/app-tools/src/paths'

test('world counter persists across app sessions and isolates worlds over one reverse connection', { timeout: 20000 }, async t => {
  const project = path.join(toolRoot, 'templates/channel-app/world-counter')
  const manifest = JSON.parse(fs.readFileSync(path.join(project, 'manifest.json'), 'utf8'))
  assert.equal(manifest.id, 'sealchat.example.world-counter')
  const worker = fs.readFileSync(path.join(project, manifest.backend.entry), 'utf8')
  const server = createDevServer({ clock: 'real' })
  t.after(() => server.close())
  loadScenario(server, readScenario(path.join(project, 'dev/scenario.json')), project)
  for (const world of server.worlds.values()) {
    for (const app of world.apps.values()) app.setBackend(worker)
  }

  const token = randomBytes(32).toString('hex')
  const http = await startDevHttpServer({ server, manifest, hostDir: project, reverseToken: token })
  t.after(() => http.close())
  const child = spawn(process.execPath, [path.join(project, 'dev/counter-backend.mjs')], {
    env: {
      ...process.env,
      SEALCHAT_DEV_BACKEND_TOKEN: token,
      SEALCHAT_BACKEND_URL: http.url.replace(/^http/, 'ws') + DEV_BACKEND_PATH,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exited = once(child, 'close')
  const stdout = createInterface({ input: child.stdout })
  t.after(async () => {
    stdout.close()
    child.kill()
    await exited
  })
  const ready = await Promise.race([once(stdout, 'line').then(([line]) => line), exited.then(() => 'backend exited')])
  assert.equal(ready, 'backend ready')

  const open = (worldId: string) => {
    const tab = [...server.clients].find(client => client.world.id === worldId)
    assert.ok(tab)
    const [instance] = tab.world.instances.values()
    assert.ok(instance)
    assert.equal(instance.app.appId, manifest.id)
    return tab.openApp(instance)
  }
  let a = open('A')
  let b = open('B')
  const get = ({ client }: typeof a) => client.backend.call('counter.get')
  const increment = ({ client }: typeof a, payload?: { worldId: string }) =>
    client.backend.call<{ count: number }>('counter.increment', payload)
  const counts = () => Promise.all([get(a), get(b)])

  assert.deepEqual(await counts(), [{ count: 0 }, { count: 0 }])
  const [a1, a2, b1] = await Promise.all([increment(a), increment(a), increment(b)])
  assert.deepEqual([a1.count, a2.count].sort(), [1, 2])
  assert.deepEqual(b1, { count: 1 })
  assert.deepEqual(await counts(), [{ count: 2 }, { count: 1 }])

  a.session.close(false)
  b.session.close(false)
  a = open('A')
  b = open('B')
  assert.deepEqual(await counts(), [{ count: 2 }, { count: 1 }])

  assert.deepEqual(await increment(a, { worldId: 'B' }), { count: 3 })
  assert.deepEqual(await counts(), [{ count: 3 }, { count: 1 }])

  assert.ok(child.kill())
  await exited
  // Child exit and the host observing the socket close are separate events.
  for (let i = 0; i < 200 && server.reverseBackend?.connected; i++) await delay(10)
  assert.equal(server.reverseBackend?.connected, false)
  await assert.rejects(increment(a), { code: 'APP_ERROR' })
  await assert.rejects(get(b), { code: 'APP_ERROR' })
})
