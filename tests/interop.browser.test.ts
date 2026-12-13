import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { startDev } from '../packages/app-tools/src/dev'
import { packageRoot } from '../packages/app-tools/src/paths'
import { Browser, findChrome, waitFor } from './cdp'

const chrome = findChrome()
test('workspace loads the selected frontend and delegates across channels', { skip: !chrome }, async t => {
  const dev = await startDev(path.join(packageRoot, 'examples/interop'), { workspace: true })
  t.after(() => dev.close())
  const browser = await Browser.launch(chrome!)
  t.after(() => browser.close())
  await browser.openPage(`${dev.http.url}/?client=bob&instance=battle`)
  const battle = await waitFor(async () => {
    for (const ctx of browser.contexts.values()) {
      if (await browser.evaluate(ctx, `document.title === 'Battle' && document.querySelector('select')?.options.length === 3`)) return ctx
    }
  }, 'Battle iframe with two parties')
  await browser.evaluate(battle, `(() => {
    const party = document.querySelector('select')
    party.value = 'party-b'
    party.dispatchEvent(new Event('change'))
    document.querySelector('button').click()
  })()`)
  const status = await waitFor(() => browser.evaluate(battle, `document.querySelector('p').textContent`), 'damage result')
  assert.equal(status, 'HP: 15 / 20')
})
