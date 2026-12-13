import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fork, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import esbuild from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))

export async function runLocal(args, watch) {
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
  const rev = spawnSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' })
  console.error(`[sealchat] local ${version} ${rev.stdout?.trim() || 'no-git'} ${root}`)
  const dev = args[0] === 'app' && args[1] === 'dev'
  const repo = path.resolve(root, '../..')
  if (!process.env.SEALCHAT_REPO_DIR && fs.existsSync(path.join(repo, 'tools/channel-app-checker/main.go'))) {
    process.env.SEALCHAT_REPO_DIR = repo
  }
  const outfile = path.join(root, 'dist', `local-${process.pid}.mjs`)
  const build = () => esbuild.build({
    entryPoints: [path.join(root, 'packages/cli/src/bin.ts')], outfile,
    bundle: true, platform: 'node', format: 'esm', target: 'node20', packages: 'external',
  })
  process.once('exit', () => fs.rmSync(outfile, { force: true }))
  if (!dev || !watch) {
    await build()
    process.argv = [process.execPath, outfile, ...args]
    await import(pathToFileURL(outfile).href)
    return
  }

  const project = path.resolve(args[2]?.startsWith('-') ? '.' : args[2] || '.')
  const scenario = args.indexOf('--scenario')
  const custom = scenario < 0 ? args.find(a => a.startsWith('--scenario='))?.slice(11) : args[scenario + 1]
  const inputs = [path.join(project, 'manifest.json'),
    path.resolve(custom || path.join(project, 'dev/scenario.json'))]
  let child, timer, closing = false
  let queue = Promise.resolve()
  async function stop() {
    const old = child
    child = undefined
    if (!old || old.exitCode !== null || old.signalCode !== null) return
    const exited = once(old, 'exit')
    if (old.connected) old.disconnect()
    const force = setTimeout(() => old.kill('SIGKILL'), 3000)
    await exited
    clearTimeout(force)
  }
  async function restart() {
    // Compile and parse first so an incomplete save leaves the previous server running.
    for (const file of inputs) {
      if (file === inputs[0] || fs.existsSync(file)) JSON.parse(fs.readFileSync(file, 'utf8'))
    }
    await build()
    await stop()
    if (closing) return
    const env = { ...process.env, SEALCHAT_SOURCE_DEV: '1' }
    if (!args.includes('--static')) env.NODE_ENV = 'development'
    const current = child = fork(outfile, args, { env })
    current.once('exit', code => {
      if (current === child) {
        child = undefined
        console.error(`[sealchat] dev exited (${code}); waiting for changes`)
      }
    })
  }
  function changed() {
    clearTimeout(timer)
    timer = setTimeout(() => {
      queue = queue.then(restart).catch(error => console.error('[sealchat]', error.message))
    }, 200)
  }
  const watcher = fs.watch(path.join(root, 'packages'), { recursive: true }, (_, file) => {
    const name = file?.replaceAll('\\', '/')
    if (name && /^(cli|app-tools|dev-runtime|mcp-client)\/src\/.*\.[jt]s$|^sdk\/src\/(manifest|backend)\.ts$/.test(name)) changed()
  })
  for (const file of inputs) fs.watchFile(file, { interval: 400 }, changed)
  async function close() {
    if (closing) return
    closing = true
    watcher.close()
    for (const file of inputs) fs.unwatchFile(file, changed)
    clearTimeout(timer)
    await queue
    await stop()
  }
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
  if (process.connected) process.once('disconnect', close)
  queue = restart().catch(error => console.error('[sealchat]', error.message))
  await queue
}
