import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createChannelApp } from '../packages/app-tools/src/scaffold'
import { packageRoot } from '../packages/app-tools/src/paths'

for (const workspace of [false, true])
test(`generated launcher selects a checkout, fails closed and restarts on the same port (workspace=${workspace})`, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sealchat local-'))
  const cwd = path.join(root, 'apps', 'sample')
  const env = { ...process.env }
  delete env.SEALCHAT_CLI_PATH
  let shutdown: (() => Promise<void>) | undefined
  t.after(async () => {
    await shutdown?.()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  createChannelApp({ targetDir: cwd })
  const entry = path.join(cwd, 'sealchat.mjs')
  const config = (dir: string) => fs.writeFileSync(path.join(root, '.sealchat.local.json'),
    JSON.stringify({ cli: { source: 'local', path: path.relative(root, dir), watch: true } }))
  config(path.join(root, 'missing'))
  const run = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], { cwd, env, encoding: 'utf8' })
  assert.match(run('--version').stderr, /Invalid local/)
  env.SEALCHAT_CLI_PATH = packageRoot
  assert.equal(run('app', 'validate', '.', '--json').status, 0)
  assert.match(run('--cli-path', 'missing', '--version').stderr, /Invalid local/)
  delete env.SEALCHAT_CLI_PATH
  config(packageRoot)
  const stats = run('app', 'assets', 'stats', '.', '--json')
  assert.deepEqual(JSON.parse(stats.stdout), { count: 0, bytes: 0 })
  // Request the first port Vite would otherwise take for an internal server.
  let port = 5173
  for (;;) {
    const reserve = net.createServer().listen(port, '127.0.0.1')
    try {
      await once(reserve, 'listening')
      reserve.close()
      await once(reserve, 'close')
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port >= 5300) throw error
      port++
    }
  }
  const args = workspace ? ['..', '--workspace'] : ['.']
  if (workspace) {
    const dir = path.join(cwd, '..', 'dev')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify({
      worlds: [{ id: 'W', channels: [{ id: 'C' }], roles: { alice: 'owner' },
        apps: [{ manifest: 'sample/manifest.json', approve: 'all', instances: [{ id: 'sample', scope: 'world' }] }] }],
      clients: [{ id: 'alice', userId: 'alice', worldId: 'W', channelId: 'C' }],
    }))
  }
  const child = fork(entry, ['app', 'dev', ...args, '--port', String(port)], { cwd, env, silent: true })
  const exited = once(child, 'exit')
  shutdown = async () => {
    if (child.connected) child.disconnect()
    await exited
  }
  let output = ''
  child.stdout!.on('data', chunk => { output += chunk })
  child.stderr!.on('data', chunk => { output += chunk })
  const wait = async (ready: () => boolean) => {
    for (let i = 0; i < 150; i++) {
      if (ready()) return
      if (child.exitCode !== null) break
      await delay(100)
    }
    assert.fail(output)
  }
  const page = async () => (await fetch(`http://127.0.0.1:${port}/`)).text()
  await wait(() => output.includes('Dev Host:'))
  const before = await page()
  assert.match(before, /@vite\/client/)
  const file = path.join(cwd, 'manifest.json')
  const original = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, '{')
  await wait(() => output.includes('JSON'))
  assert.equal(await page(), before)
  fs.writeFileSync(file, original)
  await wait(() => output.split('Dev Host:').length === 3)
  assert.notEqual(await page(), before)
})
