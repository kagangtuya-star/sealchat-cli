// Release manifest schema/generator and GitHub Actions workflow scaffolding tests.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { buildApp } from '../packages/app-tools/src/build'
import { packApp } from '../packages/app-tools/src/pack'
import { generateReleaseManifest, initGitHubReleaseWorkflow } from '../packages/app-tools/src/release'
import { createChannelApp } from '../packages/app-tools/src/scaffold'
import {
  CHANNEL_APP_DEFAULT_RELEASE_ASSET_NAME,
  CHANNEL_APP_RELEASE_MANIFEST_KIND,
  ReleaseManifestError,
  validateReleaseManifest,
} from '../packages/sdk/src/releaseManifest'

const temps: string[] = []
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealchat-release-test-'))
  temps.push(dir)
  return dir
}
after(() => temps.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })))

test('validateReleaseManifest accepts valid FVTT-style sealchat-app.json and rejects invalid inputs', () => {
  const valid = validateReleaseManifest({
    schemaVersion: 1,
    kind: CHANNEL_APP_RELEASE_MANIFEST_KIND,
    id: 'sealchat.app.dice',
    name: 'Dice Board',
    version: '1.2.3',
    manifestUrl: 'https://github.com/org/dice/releases/latest/download/sealchat-app.json',
    downloadUrl: 'https://github.com/org/dice/releases/download/v1.2.3/dice-1.2.3.zip',
    sha256: 'a'.repeat(64),
    size: 1024,
  })
  assert.equal(valid.id, 'sealchat.app.dice')

  assert.throws(
    () => validateReleaseManifest({ ...valid, downloadUrl: 'http://insecure.example/a.zip' }),
    ReleaseManifestError,
  )
  assert.throws(
    () => validateReleaseManifest({ ...valid, sha256: 'not-a-sha256' }),
    ReleaseManifestError,
  )
  assert.throws(
    () => validateReleaseManifest({ ...valid, schemaVersion: 2 }),
    ReleaseManifestError,
  )
})

test('generateReleaseManifest builds validated sealchat-app.json from packed app and package.json metadata', async t => {
  const dir = path.join(tmp(), 'dice-app')
  createChannelApp({
    targetDir: dir,
    template: 'backend',
    appId: 'sealchat.app.dice-board',
    appName: 'Dice Board',
    withGithubRelease: true,
  })

  // Workflow should have been created by --with-github-release
  const wfPath = path.join(dir, '.github/workflows/sealchat-app-release.yml')
  assert.ok(fs.existsSync(wfPath), 'expected GitHub release workflow file')
  const wfText = fs.readFileSync(wfPath, 'utf8')
  assert.match(wfText, /APP_DIR: "\."/)
  assert.match(wfText, /gh release upload/)
  assert.ok(wfText.includes('ref: refs/tags/${{ github.event.release.tag_name || inputs.tag }}'))

  // Enrich package.json with marketplace & compatibility metadata
  const pkgPath = path.join(dir, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  pkg.description = 'Shared dice board for TRPG sessions'
  pkg.license = 'MIT'
  pkg.author = 'Alice <alice@example.com> (https://alice.example)'
  pkg.keywords = ['trpg', 'dice']
  pkg.sealchat = {
    release: {
      minSealChatVersion: '20260401',
      category: 'tabletop',
      icon: 'https://example.com/icon.png',
    },
  }
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))

  // Ensure manifest has an explicit version
  const manifestPath = path.join(dir, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.version = '1.2.0'
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))

  const built = await buildApp(dir, { logLevel: 'silent' })
  const packed = await packApp(built.outDir)

  const previousEvent = process.env.GITHUB_EVENT_PATH
  t.after(() => {
    if (previousEvent === undefined) delete process.env.GITHUB_EVENT_PATH
    else process.env.GITHUB_EVENT_PATH = previousEvent
  })
  const eventPath = path.join(dir, 'event.json')
  process.env.GITHUB_EVENT_PATH = eventPath
  const writeEvent = (repo: string, tag: string) => fs.writeFileSync(eventPath, JSON.stringify({
    repository: { full_name: repo },
    release: { tag_name: tag, html_url: `https://github.com/${repo}/releases/tag/${tag}`, body: 'Event notes' },
  }))
  const target = { zipPath: packed.zipPath, repo: 'acme/sealchat-dice-board', tag: 'v1.2.0' }
  writeEvent(target.repo, target.tag)
  assert.equal(generateReleaseManifest(dir, target).manifest.changelog, 'Event notes')
  writeEvent(target.repo, 'v1.1.0')
  assert.notEqual(generateReleaseManifest(dir, target).manifest.changelog, 'Event notes')
  writeEvent('acme/cli', target.tag)
  const rel = generateReleaseManifest(dir, {
    ...target,
    changelog: 'Added initiative tracker.',
  })

  assert.equal(path.basename(rel.outPath), CHANNEL_APP_DEFAULT_RELEASE_ASSET_NAME)
  assert.ok(fs.existsSync(rel.outPath))
  assert.equal(rel.manifest.id, 'sealchat.app.dice-board')
  assert.equal(rel.manifest.version, '1.2.0')
  assert.equal(rel.manifest.sha256, packed.sha256)
  assert.equal(rel.manifest.size, packed.bytes)
  assert.equal(
    rel.manifest.manifestUrl,
    'https://github.com/acme/sealchat-dice-board/releases/latest/download/sealchat-app.json',
  )
  assert.equal(
    rel.manifest.downloadUrl,
    `https://github.com/acme/sealchat-dice-board/releases/download/v1.2.0/${path.basename(packed.zipPath)}`,
  )
  assert.equal(rel.manifest.releaseUrl, 'https://github.com/acme/sealchat-dice-board/releases/tag/v1.2.0')
  assert.equal(rel.manifest.changelog, 'Added initiative tracker.')
  assert.equal(rel.manifest.compatibility?.minSealChatVersion, '20260401')
  assert.equal(rel.manifest.runtime?.hasBackend, true)
  assert.equal(rel.manifest.marketplace?.license, 'MIT')
  assert.equal(rel.manifest.marketplace?.category, 'tabletop')
  assert.equal(rel.manifest.marketplace?.authors?.[0]?.name, 'Alice')
  assert.deepEqual(rel.manifest.marketplace?.tags, ['trpg', 'dice'])
})

test('initGitHubReleaseWorkflow detects monorepo APP_DIR relative to git root', () => {
  const repoRoot = tmp()
  fs.mkdirSync(path.join(repoRoot, '.git'))
  const appDir = path.join(repoRoot, 'apps/counter')
  createChannelApp({ targetDir: appDir, template: 'basic' })

  const res = initGitHubReleaseWorkflow({ projectDir: appDir })
  assert.equal(res.appDir, 'apps/counter')
  assert.equal(res.workflowPath, path.join(repoRoot, '.github/workflows/sealchat-app-release.yml'))
  const content = fs.readFileSync(res.workflowPath, 'utf8')
  assert.match(content, /APP_DIR: "apps\/counter"/)

  // Calling again without --force throws
  assert.throws(() => initGitHubReleaseWorkflow({ projectDir: appDir }), /already exists/)

  // Calling with force succeeds
  const res2 = initGitHubReleaseWorkflow({ projectDir: appDir, force: true })
  assert.equal(res2.overwritten, true)
})
