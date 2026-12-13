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
  const scenarioFile = path.resolve(custom || path.join(project, 'dev/scenario.json'))
  const workspace = args.includes('--workspace') || args.includes('--workspace=true')
  const inputs = new Set()
  function watchInputs(files) {
    for (const file of inputs) if (!files.has(file)) {
      fs.unwatchFile(file, changed)
      inputs.delete(file)
    }
    for (const file of files) if (!inputs.has(file)) {
      fs.watchFile(file, { interval: 400 }, changed)
      inputs.add(file)
    }
  }
  function validateInputs() {
    const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!workspace) {
      read(path.join(project, 'manifest.json'))
      if (fs.existsSync(scenarioFile)) read(scenarioFile)
      return
    }
    const files = new Set([scenarioFile])
    const base = fs.realpathSync(project)
    for (const world of read(scenarioFile).worlds) {
      for (const app of world.apps || []) {
        const file = path.resolve(project, app.manifest)
        const relative = path.relative(base, fs.realpathSync(path.dirname(file)))
        if (path.basename(file) !== 'manifest.json' || relative.split(path.sep)[0] === '..' || path.isAbsolute(relative))
          throw new Error('Invalid workspace app path')
        files.add(file)
      }
    }
    watchInputs(files)
    if (files.size === 1) throw new Error('Workspace has no apps')
    for (const file of files) if (file !== scenarioFile) read(file)
  }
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
    if (closing) return
    validateInputs()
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
  watchInputs(new Set(workspace ? [scenarioFile] : [scenarioFile, path.join(project, 'manifest.json')]))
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
