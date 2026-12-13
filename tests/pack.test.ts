// build/pack contract: relative-base frontend, single-file backend, Node
// imports rejected, only allowed outputs packed, deterministic archives.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { buildApp, checkStaticReferences } from '../packages/app-tools/src/build'
import { packApp } from '../packages/app-tools/src/pack'
import { validateBackend } from '../packages/dev-runtime/src/backend'
import { packageRoot as toolRoot } from '../packages/app-tools/src/paths'

const template = path.join(toolRoot, 'templates/channel-app/basic')
const temps: string[] = []
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-app-pack-'))
  temps.push(dir)
  return dir
}
after(() => temps.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })))

const copyProject = (mutateManifest?: (manifest: any) => void) => {
  const dir = tmp()
  for (const entry of ['index.html', 'manifest.json', 'src']) fs.cpSync(path.join(template, entry), path.join(dir, entry), { recursive: true })
  if (mutateManifest) {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    mutateManifest(manifest)
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest))
  }
  return dir
}

const unzipNames = async (zipPath: string) => {
  const fflate = await import('fflate')
  return Object.keys(fflate.unzipSync(new Uint8Array(fs.readFileSync(zipPath)))).sort()
}

test('template builds to a relative tree and packs only allowed files deterministically', async () => {
  const out = path.join(tmp(), 'dist')
  const built = await buildApp(template, { outDir: out, logLevel: 'silent' })
  assert.ok(built.files.includes('frontend/index.html') && built.files.includes('manifest.json'))
  const html = fs.readFileSync(path.join(out, 'frontend/index.html'), 'utf8')
  assert.match(html, /src="\.\/static\//, 'relative base')
  const js = built.files.filter((file) => file.endsWith('.js')).map((file) => fs.readFileSync(path.join(out, file), 'utf8')).join('\n')
  assert.match(js, /import\("three"\)/, 'builtin three stays a bare import for the host import map')
  assert.doesNotMatch(js, /REVISION\s*=\s*"185"/, 'three itself is not bundled')
  // Junk that must never ship.
  fs.writeFileSync(path.join(out, 'frontend/.env'), 'TOKEN=x')
  fs.writeFileSync(path.join(out, 'frontend/static/app.js.map'), '{}')
  fs.mkdirSync(path.join(out, 'src'))
  fs.writeFileSync(path.join(out, 'src/secret.ts'), 'x')
  const first = await packApp(out, { out: path.join(out, 'pack/a.zip') })
  const second = await packApp(out, { out: path.join(out, 'pack/b.zip') })
  assert.equal(first.sha256, second.sha256, 'deterministic archive')
  const names = await unzipNames(first.zipPath)
  assert.deepEqual(names, built.files.filter((file) => file !== 'frontend/.env').sort())
  assert.ok(names.every((name) => name === 'manifest.json' || name.startsWith('frontend/')))
})

test('backend worker is bundled to one file and Node imports are rejected', async () => {
  const dir = copyProject((manifest) => { manifest.backend = { entry: 'backend/worker.js', capabilities: ['storage.read'] } })
  fs.mkdirSync(path.join(dir, 'backend'))
  fs.writeFileSync(path.join(dir, 'backend/helper.ts'), 'export const twice = (n: number) => n * 2\n')
  fs.writeFileSync(path.join(dir, 'backend/worker.ts'), "import { twice } from './helper'\ndeclare const sealchat: any\nsealchat.rpc.handle('twice', (_ctx: unknown, n: number) => twice(n))\n")
  const built = await buildApp(dir, { logLevel: 'silent' })
  assert.ok(built.files.includes('backend/worker.js'))
  const worker = fs.readFileSync(path.join(built.outDir, 'backend/worker.js'), 'utf8')
  assert.doesNotMatch(worker, /from\s+["']\.\/helper/, 'single-file worker')
  // A classic script (no import/export) that the backend executors accept.
  assert.deepEqual(validateBackend(worker).rpc, ['twice'])
  const packed = await packApp(built.outDir)
  assert.ok((await unzipNames(packed.zipPath)).includes('backend/worker.js'))

  fs.writeFileSync(path.join(dir, 'backend/worker.ts'), "import fs from 'node:fs'\ndeclare const sealchat: any\nsealchat.rpc.handle('read', () => fs.readFileSync('/etc/passwd', 'utf8'))\n")
  await assert.rejects(buildApp(dir, { logLevel: 'silent' }), /backend cannot import node:fs/)
  fs.rmSync(path.join(dir, 'backend'), { recursive: true })
  await assert.rejects(buildApp(dir, { logLevel: 'silent' }), /backend\/worker\.ts\|js is missing/)
})

test('manifest and static reference problems fail the build', async () => {
  const bad = copyProject((manifest) => { manifest.frontend.capabilities = ['root.shell'] })
  await assert.rejects(buildApp(bad, { logLevel: 'silent' }), /unknown capability/)
  const frontend = tmp()
  fs.writeFileSync(path.join(frontend, 'index.html'), '<img src="/logo.png"><a href="//cdn.example/x">x</a>')
  fs.writeFileSync(path.join(frontend, 'a.css'), 'body{background:url(/bg.png)}')
  const problems = checkStaticReferences(frontend, ['index.html', 'a.css'])
  assert.equal(problems.length, 2)
})
