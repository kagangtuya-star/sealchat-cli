import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { DevAttachments } from '../packages/dev-runtime/src/attachments'
import { createDevServer } from '../packages/dev-runtime/src/server'
import { startDevHttpServer } from '../packages/dev-runtime/src/http'

const manifest = { schemaVersion: 1 as const, kind: 'sealchat-channel-app' as const, id: 'assets', name: 'Assets',
  frontend: { entry: 'frontend/index.html', capabilities: ['attachments.upload', 'attachments.read', 'attachments.replace', 'attachments.delete'] } }

test('SDK disk lifecycle, ownership, stale writes, restart, public read and GC', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-assets-'))
  const server = createDevServer({ clock: 'real' })
  server.attachments = new DevAttachments(dir)
  const http = await startDevHttpServer({ server, hostDir: dir, manifest })
  t.after(async () => { await http.close(); server.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const world = server.createWorld({ id: 'W' })
  const channel = world.createChannel({ id: 'C' })
  const app = world.installApp(manifest, { approve: 'all' })
  const instance = channel.installInstance(app, { scope: 'world', id: 'A' })
  const connect = (userId: string) => channel.connect({ userId }).openApp(instance).client.attachments
  world.setRole('alice', 'owner')
  world.setRole('bob', 'member')
  world.setRole('carol', 'spectator')
  const alice = connect('alice'), bob = connect('bob'), carol = connect('carol')
  const file = new File(['one'], 'test.txt', { type: 'text/plain' })
  await assert.rejects(carol.uploadFile(file), { code: 'PERMISSION_DENIED' })
  await assert.rejects(alice.uploadImage(file), { code: 'INVALID_PARAMS' })
  await assert.rejects(alice.uploadFile(file, { filename: '../escape' }), { code: 'INVALID_PARAMS' })
  const first = await alice.uploadFile(file)
  const second = await alice.uploadFile(file)
  assert.equal(first.url, `${http.url}/api/v1/attachment/${first.attachmentId}`)
  assert.equal(await (await fetch(first.url)).text(), 'one')
  assert.equal((await fetch(`${http.url}/__devhost/upload`, { method: 'POST', body: file })).status, 403)
  assert.equal((await bob.get(first.attachmentId)).revision, 1)
  await assert.rejects(bob.delete(first.attachmentId), { code: 'PERMISSION_DENIED' })
  const other = channel.installInstance(app, { scope: 'world', id: 'B' })
  await assert.rejects(channel.connect({ userId: 'alice' }).openApp(other).client.attachments.get(first.attachmentId), { code: 'NOT_FOUND' })
  const page = await alice.list({ limit: 1 })
  assert.ok(page.nextCursor)
  assert.notEqual((await alice.list({ cursor: page.nextCursor })).items[0].attachmentId, page.items[0].attachmentId)
  const replaced = await alice.replace(first.attachmentId, new Blob(['two'], { type: 'text/plain' }), { ifRevision: 1 })
  assert.equal(replaced.revision, 2)
  assert.equal(replaced.url, `${first.url}?v=2`)
  for (const url of [first.url, `${first.url}?v=1`, `${http.url}/__attachments/${first.attachmentId}?v=1`]) {
    const response = await fetch(url)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(await response.text(), 'two')
  }
  assert.equal(replaced.attachmentId, first.attachmentId)
  assert.equal(await (await fetch(replaced.url)).text(), 'two')
  await assert.rejects(alice.delete(first.attachmentId, { ifRevision: 1 }), { code: 'REVISION_CONFLICT' })
  const reopened = new DevAttachments(dir)
  assert.equal(reopened.read(first.attachmentId)?.data.toString(), 'two')
  assert.equal(reopened.read(second.attachmentId)?.data.toString(), 'one')
  assert.deepEqual(reopened.verify().orphans, [])
  await alice.delete(first.attachmentId, { ifRevision: 2 })
  assert.equal((await fetch(first.url)).status, 404)
  await alice.delete(second.attachmentId)
  const objects = path.join(dir, '.sealchat-dev/attachments/objects')
  assert.deepEqual(fs.readdirSync(objects), [])
  fs.writeFileSync(path.join(objects, 'a'.repeat(32)), 'orphan')
  assert.equal(reopened.verify().orphans.length, 1)
  assert.equal(reopened.verify(true).removed, 1)
  fs.writeFileSync(path.join(objects, 'b'.repeat(32)), 'unindexed')
  fs.renameSync(path.join(dir, '.sealchat-dev/attachments/metadata.json'), path.join(dir, 'backup.json'))
  assert.throws(() => reopened.verify(true), /metadata.json missing/)
  assert.equal(fs.readdirSync(objects).length, 1)
  app.approve([])
  await assert.rejects(alice.uploadFile(file), { code: 'CAPABILITY_DENIED' })
})
