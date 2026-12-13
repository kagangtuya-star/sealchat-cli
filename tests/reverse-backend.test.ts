import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createDevServer } from '../packages/dev-runtime/src/server'
import { loadScenario, readScenario } from '../packages/dev-runtime/src/scenario'
import { startDevHttpServer } from '../packages/dev-runtime/src/http'
import { DEV_BACKEND_PATH } from '../packages/dev-runtime/src/reverse'
import { packageRoot as toolRoot } from '../packages/app-tools/src/paths'

test('two worlds use one external process; permission, upload and offline isolation', { timeout: 20000 }, async t => {
  const project = path.join(toolRoot, 'templates/channel-app/reverse-backend')
  const server = createDevServer({ clock: 'real' })
  const manifest = JSON.parse(fs.readFileSync(path.join(project, 'manifest.json'), 'utf8'))
  loadScenario(server, readScenario(path.join(project, 'dev/scenario.json')), project)
  for (const world of server.worlds.values()) for (const app of world.apps.values()) app.setBackend(fs.readFileSync(path.join(project, 'backend/worker.js'), 'utf8'))
  const token = randomBytes(32).toString('hex')
  const http = await startDevHttpServer({ server, manifest, hostDir: project, reverseToken: token })
  t.after(async () => { await http.close(); server.close() })
  const url = http.url.replace(/^http/, 'ws') + DEV_BACKEND_PATH
  const child = spawn(process.execPath, [path.join(project, 'dev/echo-backend.mjs')], { env: { ...process.env, SEALCHAT_DEV_BACKEND_TOKEN: token, SEALCHAT_BACKEND_URL: url }, stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = once(child, 'exit')
  t.after(() => { child.kill() })
  const ready = await Promise.race([once(child.stdout, 'data').then(([data]) => String(data)), exited.then(() => 'exited')])
  assert.match(ready, /backend ready/)
  const clients = [...server.clients]
  const echo = (n: number) => {
    const c = clients[n]
    return c.openApp([...c.world.instances.values()][0]).client.backend.call('echo', { text: 'hello', worldId: 'spoof' })
  }
  assert.deepEqual(await Promise.all([echo(0),echo(1)]), [
    { worldId: 'A', instanceId: 'IA', text: 'hello' }, { worldId: 'B', instanceId: 'IB', text: 'hello' },
  ])
  const app = [...server.worlds.get('A')!.apps.values()][0]
  app.approve(['backend.call', 'net.fetch'])
  await assert.rejects(echo(0), { code: 'CAPABILITY_DENIED' })
  app.approve(['backend.call', 'net.fetch', 'platform.reverse'])
  app.templateRef = ''
  await assert.rejects(echo(0), { code: 'PERMISSION_DENIED' })
  child.kill()
  await exited
  await assert.rejects(echo(1), { code: 'APP_ERROR' })
})
