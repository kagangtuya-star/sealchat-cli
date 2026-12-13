import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { buildDevHost, startDev } from '../packages/app-tools/src/dev'
import { packageRoot as toolRoot } from '../packages/app-tools/src/paths'
import { Browser, findChrome, waitFor } from './cdp'

const chrome = findChrome()
for (const staticMode of [true, false]) test(`sandbox image upload and inspector replace/delete (${staticMode ? 'static' : 'HMR'})`, { skip: !chrome }, async t => {
  // Vite's production build sets NODE_ENV for the process. Real CLI runs are separate.
  const previous = process.env.NODE_ENV
  process.env.NODE_ENV = staticMode ? 'production' : 'development'
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previous
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-attachment-browser-'))
  let host: Awaited<ReturnType<typeof startDev>> | undefined
  let chromeSession: Browser | undefined
  t.after(async () => {
    await chromeSession?.close()
    await host?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  fs.cpSync(path.join(toolRoot, 'templates/channel-app/basic'), dir, { recursive: true,
    filter: file => !['.sealchat-dev', 'dist', 'node_modules'].includes(path.basename(file)) })
  const dev = await startDev(dir, { static: staticMode, liveHost: !staticMode,
    hostDir: staticMode ? await buildDevHost(path.join(dir, 'host')) : undefined })
  host = dev
  const browser = await Browser.launch(chrome!)
  chromeSession = browser
  await browser.openPage(dev.http.url)
  const frame = await waitFor(async () => {
    for (const ctx of browser.contexts.values()) {
      if (await browser.evaluate(ctx, `document.querySelector('#user')?.textContent === 'alice' && document.querySelector('#status')?.textContent === 'connected'`)) return ctx
    }
  }, 'Alice iframe').catch(async error => {
    const page = await browser.evaluateInPage('document.body.innerText.slice(0, 450)')
    throw new Error(`${error}; page: ${page}; errors: ${JSON.stringify(browser.errors.slice(-4))}; records: ${JSON.stringify(dev.runtime.inspector.slice(-3))}`)
  })
  const choose = (selector: string, color: string) => `(async () => {
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '${color}'
    ctx.fillRect(0,0,300,150)
    const data = new DataTransfer()
    data.items.add(new File([await new Promise(r => canvas.toBlob(r))], '${color}.png', {type:'image/png'}))
    const input = document.querySelector('${selector}')
    input.files = data.files
    input.dispatchEvent(new Event('change'))
  })()`
  await browser.evaluate(frame, choose('#image-upload', 'red'))
  const url = await waitFor(() => browser.evaluate(frame, `document.querySelector('#preview')?.naturalWidth && document.querySelector('#preview').src`), 'decoded preview')
  const before = await (await fetch(url)).arrayBuffer()
  if (!staticMode) {
    assert.ok(await browser.evaluateInPage(`!!document.querySelector('script[src$="/@vite/client"]')`))
    const component = path.join(dir, 'src/App.vue')
    fs.writeFileSync(component, fs.readFileSync(component, 'utf8').replace('<main>', '<main data-live="updated">'))
    await waitFor(() => browser.evaluate(frame, `document.querySelector('main')?.dataset.live === 'updated'`), 'Vue template HMR')
    assert.equal(await browser.evaluate(frame, `document.querySelector('#preview')?.src`), url)
    const index = new URL('/.sealchat-dev/attachments/metadata.json', dev.http.appEntryUrl)
    const response = await fetch(index)
    assert.ok([403, 404].includes(response.status), `private metadata status ${response.status}`)
  }
  const click = (label: string) => browser.evaluateInPage(`Array.from(document.querySelectorAll('button')).find(b => b.textContent==='${label}' && !b.disabled)?.click() || true`)
  await waitFor(() => browser.evaluateInPage(`document.body.innerText.includes("red.png")`), 'inspector metadata')
  await browser.evaluateInPage(`document.querySelector('input[type=file]').click = () => {}; window.confirm = () => true`)
  await click('替换')
  await browser.evaluateInPage(choose('input[type=file]', 'blue'))
  await waitFor(async () => dev.runtime.attachments?.inspect()[0]?.revision === 2, 'replacement')
  assert.notDeepEqual(await (await fetch(url)).arrayBuffer(), before)
  await waitFor(() => browser.evaluateInPage(`document.body.innerText.includes("blue.png")`), 'updated inspector')
  await click('删除')
  await waitFor(async () => (await fetch(url)).status === 404, 'deleted attachment')
  assert.deepEqual(fs.readdirSync(path.join(dir, '.sealchat-dev/attachments/objects')), [])
})
