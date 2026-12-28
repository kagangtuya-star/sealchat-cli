// Real-browser acceptance: the Dev Host page opens three sandboxed app
// iframes (template build, canonical SDK) that share one Dev Runtime.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { buildApp } from '../packages/app-tools/src/build'
import { buildDevHost } from '../packages/app-tools/src/dev'
import { createDevServer, type DevServer } from '../packages/dev-runtime/src/index'
import { startDevHttpServer, type DevHttpServer } from '../packages/dev-runtime/src/http'
import { loadScenario, readScenario } from '../packages/dev-runtime/src/scenario'
import { dependencyPackageDir, packageRoot as toolRoot } from '../packages/app-tools/src/paths'
import { Browser, findChrome, waitFor } from './cdp'

const chrome = findChrome()
const template = path.join(toolRoot, 'templates/channel-app/basic')
let runtime: DevServer
let http: DevHttpServer
let browser: Browser
let workDir = ''

const FRAME_STATE = `(() => { const t = (id) => document.getElementById(id)?.textContent || ''; return document.getElementById('status') ? { status: t('status'), user: t('user'), channel: t('channel'), counter: t('counter'), conflicts: t('conflicts'), ping: t('last-ping'), three: t('three'), origin: t('origin'), error: t('error') } : null })()`

async function frames(owner = browser) {
  const result: Array<{ context: any; state: any }> = []
  for (const context of owner.contexts.values()) {
    if (!context.sessionId && context.frameId === undefined) continue
    try {
      const state = await owner.evaluate(context, FRAME_STATE)
      if (state) result.push({ context, state })
    } catch { /* context went away */ }
  }
  return result
}

const frameOf = async (user: string, predicate: (state: any) => boolean = () => true) => (await frames()).find((frame) => frame.state.user === user && predicate(frame.state))
const waitFrame = async (user: string, predicate: (state: any) => boolean, what: string) => {
  try {
    return await waitFor(() => frameOf(user, predicate), `${user}: ${what}`)
  } catch (error) {
    throw new Error(`${(error as Error).message}; frames: ${JSON.stringify((await frames()).map((frame) => frame.state))}; page errors: ${JSON.stringify(browser.errors.slice(-5))}`)
  }
}
const click = async (user: string, id: string) => {
  const frame = await waitFrame(user, (state) => state.status === 'connected', 'connected')
  await browser.evaluate(frame.context, `document.getElementById(${JSON.stringify(id)}).click()`)
}
const client = (id: string) => [...runtime.clients].find((item) => item.id === id)!
const counterValue = () => {
  const ns = runtime.storage.dump().find((item) => item.id.includes('app_board'))
  return ns?.documents.find((doc) => doc.key === 'counter')?.value
}

before(async () => {
  if (!chrome) return
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-app-browser-'))
  const built = await buildApp(template, { outDir: path.join(workDir, 'app'), logLevel: 'silent' })
  const publicDir = path.join(built.outDir, 'frontend')
  const font = [process.env.CHANNEL_APP_TEST_FONT, path.join(process.env.WINDIR || 'C:/Windows', 'Fonts/arial.ttf'),
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/System/Library/Fonts/Supplemental/Arial.ttf'].find((p) => p && fs.existsSync(p))
  assert.ok(font, 'set CHANNEL_APP_TEST_FONT to an installed TrueType font')
  fs.copyFileSync(font, path.join(publicDir, 'probe.ttf'))
  fs.copyFileSync(path.join(toolRoot, 'tests/resource-probe.mjs'), path.join(publicDir, 'resource-probe.mjs'))
  fs.writeFileSync(path.join(publicDir, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64'))
  const hostDir = await buildDevHost(path.join(workDir, 'host'))
  runtime = createDevServer({ clock: 'real', seed: 3 })
  loadScenario(runtime, readScenario(path.join(template, 'dev/scenario.json')), template)
  http = await startDevHttpServer({ server: runtime, hostDir, appDir: path.join(built.outDir, 'frontend'), manifest: built.manifest, threeDir: path.join(dependencyPackageDir('three'), 'build') })
  browser = await Browser.launch(chrome)
  await browser.openPage(`${http.url}/`)
})

after(async () => {
  await browser?.close()
  await http?.close()
  runtime?.close()
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true })
})

test('three real iframes share Dev Runtime state through the SDK protocol', { skip: !chrome && 'Chrome/Chromium not found (set CHROME_PATH)' }, async (t) => {
  await t.test('three opaque-origin app frames connect with their own identities', async () => {
    for (const user of ['alice', 'bob', 'carol']) await waitFrame(user, (state) => state.status === 'connected', 'connected')
    const all = await frames()
    assert.equal(all.length, 3)
    const carol = all.find((frame) => frame.state.user === 'carol')!
    assert.equal(carol.state.channel, 'C2')
    for (const frame of all) {
      assert.equal(frame.state.origin, 'null/blocked', 'sandboxed document has an opaque origin and no storage')
      assert.equal(frame.state.three, '185', 'three resolved through the managed import map')
      const parentAccess = await browser.evaluate(frame.context, `(() => { try { return parent.document.title } catch { return 'blocked' } })()`)
      assert.equal(parentAccess, 'blocked')
      const cookie = await browser.evaluate(frame.context, `(() => { try { return 'readable:' + document.cookie } catch { return 'blocked' } })()`)
      assert.equal(cookie, 'blocked')
    }
  })

  await t.test('opaque frame decodes a font and uploads fetched image bytes to WebGL', async () => {
    const frame = await waitFrame('alice', (state) => state.status === 'connected', 'connected')
    const result = await browser.evaluate(frame.context, `(async () => {
      const base = window.__SEALCHAT_APP__.resourceBase
      return (await import(base + 'resource-probe.mjs')).probeAssets(base)
    })()`)
    assert.deepEqual(result, ['loaded', 0, 255, 0, 0, 255])
  })

  await t.test('writes converge across channels and spectators stay read-only', async () => {
    await click('alice', 'inc')
    for (const user of ['alice', 'bob', 'carol']) await waitFrame(user, (state) => state.counter === '1', 'counter 1')
    await click('carol', 'inc')
    await waitFrame('carol', (state) => state.error === 'PERMISSION_DENIED', 'spectator write denied')
    assert.equal(counterValue(), 1)
    await click('bob', 'ping')
    await waitFrame('alice', (state) => state.ping === 'bob', 'event delivered')
  })

  await t.test('barrier CAS: concurrent increments yield one conflict', async () => {
    client('alice').setFaults({ latencyMs: 150 })
    client('bob').setFaults({ latencyMs: 150 })
    const alice = await frameOf('alice')
    const bob = await frameOf('bob')
    await Promise.all([alice, bob].map((frame) => browser.evaluate(frame!.context, `document.getElementById('inc').click()`)))
    await waitFor(async () => {
      const a = await frameOf('alice')
      const b = await frameOf('bob')
      return Number(a?.state.conflicts) + Number(b?.state.conflicts) === 1 && a?.state.counter === '2' && b?.state.counter === '2'
    }, 'exactly one REVISION_CONFLICT and convergence')
    assert.equal(counterValue(), 2)
    client('alice').setFaults({ latencyMs: 0 })
    client('bob').setFaults({ latencyMs: 0 })
  })

  await t.test('a dropped notification is repaired by snapshot resync', async () => {
    client('carol').setFaults({ dropNotifications: 1 })
    await click('alice', 'inc')
    await waitFrame('alice', (state) => state.counter === '3', 'counter 3')
    await click('alice', 'inc')
    await waitFrame('carol', (state) => state.counter === '4', 'carol resynced to 4')
    assert.ok(runtime.inspector.some((record) => record.dir === 'dropped' && record.clientId === 'carol'))
    assert.ok(runtime.inspector.some((record) => record.dir === 'resync' && record.clientId === 'carol'))
  })

  await t.test('disconnect, reconnect and channel switch from the Dev Host UI', async () => {
    client('bob').disconnect()
    await waitFrame('bob', (state) => state.status === 'disconnected', 'bob offline')
    await click('alice', 'inc')
    await waitFrame('alice', (state) => state.counter === '5', 'counter 5')
    client('bob').reconnect()
    await waitFrame('bob', (state) => state.status === 'connected' && state.counter === '5', 'bob resynced after reconnect')

    await browser.evaluateInPage(`(() => { const select = document.querySelector('[data-client="carol"] select'); select.value = 'C1'; select.dispatchEvent(new Event('change')) })()`)
    await waitFrame('carol', (state) => state.channel === 'C1' && state.status === 'connected' && state.counter === '5', 'carol reopened in C1')
    assert.equal(client('carol').channelId, 'C1')
    assert.equal(client('carol').sessions.size, 1, 'old session closed, one new session')
  })

  await t.test('app frames cannot open the Dev Host control socket', async () => {
    const frame = await frameOf('alice')
    const url = `${http.url.replace('http', 'ws')}/__devhost/ws?token=${http.token}`
    const outcome = await browser.evaluate(frame!.context, `new Promise((resolve) => { const ws = new WebSocket(${JSON.stringify(url)}); ws.onopen = () => resolve('open'); ws.onerror = () => resolve('rejected'); setTimeout(() => resolve('timeout'), 3000) })`)
    assert.equal(outcome, 'rejected')
  })

  await t.test('stacked resizable clients zoom in place and pop out into the shared runtime', async () => {
    const before = [...client('alice').sessions.keys()]
    const geometry = await browser.evaluateInPage(`(() => {
      const panes = [...document.querySelectorAll('.pane')]
      const view = panes[0].querySelector('.frame-viewport'), frame = view.querySelector('iframe')
      const slider = panes[0].querySelector('[aria-label="应用缩放"]')
      slider.value = '150'; slider.dispatchEvent(new Event('input'))
      return Promise.resolve().then(() => [
        panes[1].offsetTop >= panes[0].offsetTop + panes[0].offsetHeight,
        view.offsetHeight >= 440, getComputedStyle(view).resize,
        Math.abs(frame.clientWidth * 1.5 - view.clientWidth) < 2
      ])
    })()`)
    assert.deepEqual(geometry, [true, true, 'both', true])
    assert.deepEqual([...client('alice').sessions.keys()], before)
    await browser.send('Runtime.evaluate', { expression: `document.querySelector('[aria-label="弹出 Alice"]').click()`, userGesture: true }, browser.pageSession)
    const popup = await waitFor(async () => (await browser.send('Target.getTargets')).targetInfos.find((target: any) =>
      target.type === 'page' && target.url.startsWith(http.url + '/?client=alice')), 'Alice popup')
    try {
      await waitFor(async () => client('alice').sessions.size === before.length + 1, 'popup SDK handshake')
      const { sessionId } = await browser.send('Target.attachToTarget', { targetId: popup.targetId, flatten: true })
      const { result } = await browser.send('Runtime.evaluate', { expression: `Array.from(document.querySelectorAll('[data-client]'), e => e.dataset.client)`, returnByValue: true }, sessionId)
      assert.deepEqual(result.value, ['alice'])
      const inherited = await browser.send('Runtime.evaluate', {
        expression: `document.querySelector('[aria-label="应用缩放"]').value`, returnByValue: true,
      }, sessionId)
      assert.equal(inherited.result.value, '150')
    } finally {
      await browser.send('Target.closeTarget', { targetId: popup.targetId })
    }
    await waitFor(async () => client('alice').sessions.size === before.length, 'popup session released')
  })

  await t.test('device previews resize independently without replacing SDK sessions', async () => {
    const before = [...client('alice').sessions.keys()]
    const alice = (await frameOf('alice'))!.context
    const dimensions = () => browser.evaluate(alice, '[innerWidth, innerHeight]')
    const act = (code: string) => browser.evaluateInPage(`(async () => {
      const pane = document.querySelector('[data-client="alice"]')
      const get = label => pane.querySelector('[aria-label="' + label + '"]')
      const change = (label, value) => {
        const input = get(label)
        input.value = value
        input.dispatchEvent(new Event('change'))
      }
      const button = text => [...document.querySelectorAll('button')].find(b => b.textContent === text)
      ${code}
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })()`)
    await act(`button('手机').click()`)
    assert.deepEqual(await dimensions(), [390, 844])
    await act(`change('预览缩放', '50')`)
    assert.deepEqual(await dimensions(), [390, 844])
    assert.equal(await browser.evaluateInPage(`document.querySelector('.pane iframe').getBoundingClientRect().width`), 195)
    const point = await browser.evaluateInPage(`(() => {
      const handle = document.querySelector('.handle.right')
      handle.scrollIntoView({ block: 'center' })
      const rect = handle.getBoundingClientRect()
      return { x: rect.x + 6, y: rect.y + rect.height / 2 }
    })()`)
    for (const [type, dx] of [['mousePressed', 0], ['mouseMoved', 20], ['mouseReleased', 20]] as const) {
      await browser.send('Input.dispatchMouseEvent', {
        type, x: point.x + dx, y: point.y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
      }, browser.pageSession)
    }
    assert.deepEqual(await dimensions(), [430, 844])
    await act(`change('锁定比例', '9:16'); change('快捷断点', '375')`)
    assert.deepEqual(await dimensions(), [375, 667])
    await act(`get('旋转视口').click(); button('三列').click()`)
    assert.deepEqual(await dimensions(), [667, 375])
    await act(`get('最大化').click()`)
    assert.deepEqual(await dimensions(), [667, 375])
    await act(`get('还原窗口').click(); button('桌面').click()`)
    assert.deepEqual(await dimensions(), [1440, 900])
    await act(`button('手机').click()`)
    assert.deepEqual(await dimensions(), [667, 375])
    for (const width of [1440, 360]) {
      await browser.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false }, browser.pageSession)
      await act('')
      const columns = await browser.evaluateInPage(`getComputedStyle(document.querySelector('.panes')).gridTemplateColumns.split(' ').length`)
      assert.equal(columns, width === 1440 ? 3 : 1)
      assert.equal(await browser.evaluateInPage(`document.querySelector('.pane').scrollWidth <= document.querySelector('.pane').clientWidth`), true)
      assert.deepEqual(await dimensions(), [667, 375])
    }
    await browser.send('Emulation.clearDeviceMetricsOverride', {}, browser.pageSession)
    assert.equal(await browser.evaluateInPage(`document.querySelectorAll('.frame-viewport.fixed').length`), 1)
    assert.deepEqual([...client('alice').sessions.keys()], before)
    await act(`button('纵向').click(); button('响应式').click()`)
  })

  await t.test('three independent Chrome profiles observe the same write after a client reload', async () => {
    const peers: Browser[] = []
    const users = ['alice', 'bob', 'carol']
    const page = (user: string) => `${http.url}/?client=${user}`
    const ready = (peer: Browser, user: string, value?: string) => waitFor(async () =>
      (await frames(peer)).find(({ state }) => state.user === user && state.status === 'connected' && (value === undefined || value === state.counter)), user)
    try {
      for (const user of users) {
        const peer = await Browser.launch(chrome!)
        peers.push(peer)
        await peer.openPage(page(user))
      }
      const [alice] = await Promise.all(peers.map((peer, i) => ready(peer, users[i])))
      const next = String(Number(alice.state.counter) + 1)
      await peers[0].evaluate(alice.context, `document.getElementById('inc').click()`)
      await Promise.all(peers.map((peer, i) => ready(peer, users[i], next)))
      const previous = await peers[1].evaluateInPage('performance.timeOrigin')
      await peers[1].send('Page.reload', {}, peers[1].pageSession)
      await waitFor(async () => {
        try { return await peers[1].evaluateInPage('performance.timeOrigin') !== previous } catch { return false }
      }, 'Bob reloaded')
      await ready(peers[1], 'bob', next)
      assert.equal(counterValue(), Number(next))
    } finally {
      await Promise.all(peers.map(peer => peer.close()))
    }
  })
})
