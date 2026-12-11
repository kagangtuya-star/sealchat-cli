import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  createChannelApp,
  extractByPath,
  interpolateVars,
  matchesSubset,
  runAppTests,
} from '../packages/app-tools/src/index'

test('testRunner helpers: extractByPath, interpolateVars, matchesSubset', () => {
  const sample = { snapshot: { id: 'snap-42', count: 7, tags: ['a', 'b'] }, active: true }
  assert.deepEqual(extractByPath(sample, 'snapshot.id'), { found: true, value: 'snap-42' })
  assert.deepEqual(extractByPath(sample, 'snapshot.tags.1'), { found: true, value: 'b' })
  assert.deepEqual(extractByPath(sample, 'snapshot.missing'), { found: false, value: undefined })

  const vars = { id: 'snap-42', delta: 3, flag: true }
  assert.equal(interpolateVars('${vars.delta}', vars), 3)
  assert.equal(interpolateVars('${vars.flag}', vars), true)
  assert.equal(interpolateVars('prefix-${vars.id}-${vars.delta}', vars), 'prefix-snap-42-3')
  assert.deepEqual(interpolateVars({ d: '${vars.delta}', nested: ['k:${vars.id}'] }, vars), {
    d: 3,
    nested: ['k:snap-42'],
  })
  assert.throws(() => interpolateVars('${vars.nope}', vars), /Unknown template variable/)

  assert.equal(matchesSubset({ count: 2, updatedBy: 'alice', extra: { a: 1, b: 2 } }, { count: 2, extra: { a: 1 } }), true)
  assert.equal(matchesSubset({ count: 2, updatedBy: 'alice' }, { count: 3 }), false)
  assert.equal(matchesSubset({ count: 2 }, { missing: 1 }), false)
})

test('runAppTests supports capture + ${vars.*} interpolation and cross-client expectEvent assertions', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sealchat-runner-test-'))
  const appDir = path.join(tmpRoot, 'counter-app')
  try {
    createChannelApp({ targetDir: appDir, template: 'backend', appId: 'test.runner.counter', appName: 'Runner Counter' })

    const casesPath = path.join(appDir, 'dev/test-cases.json')
    fs.writeFileSync(
      casesPath,
      JSON.stringify(
        {
          cases: [
            {
              name: 'alice increments and bob receives realtime event',
              client: 'alice',
              action: 'backend.call',
              method: 'counter.add',
              params: { delta: 4 },
              capture: { nextCount: 'count', actor: 'updatedBy' },
              expectEquals: { count: 4, updatedBy: 'alice' },
              expectEvent: {
                client: 'bob',
                topic: 'counter.updated',
                timeoutMs: 2000,
                expectSubset: { count: '${vars.nextCount}', updatedBy: '${vars.actor}' },
              },
            },
            {
              name: 'bob increments using captured numeric var and alice receives event',
              client: 'bob',
              action: 'backend.call',
              method: 'counter.add',
              params: { delta: '${vars.nextCount}' },
              expectEquals: { count: 8, updatedBy: 'bob' },
              expectEvent: {
                client: 'alice',
                topic: 'counter.updated',
                expectSubset: { count: 8, updatedBy: 'bob' },
              },
            },
            {
              name: 'storage.get with interpolated key from captured string',
              client: 'alice',
              action: 'storage.get',
              key: 'counter',
              capture: { storedVal: 'value.count' },
            },
            {
              name: 'verify captured nested storage value via backend.call',
              client: 'bob',
              action: 'backend.call',
              method: 'counter.add',
              params: { delta: '${vars.storedVal}' },
              expectEquals: { count: 16, updatedBy: 'bob' },
            },
          ],
        },
        null,
        2,
      ),
    )

    const passReport = await runAppTests(appDir, { skipPack: true })
    assert.equal(passReport.ok, true, JSON.stringify(passReport, null, 2))
    assert.equal(passReport.checks.filter((c) => c.name.startsWith('case:') && c.ok).length, 4)

    // Negative cases: expectSubset mismatch & missing event timeout
    fs.writeFileSync(
      casesPath,
      JSON.stringify(
        {
          cases: [
            {
              name: 'event subset mismatch fails',
              client: 'alice',
              action: 'backend.call',
              method: 'counter.add',
              params: { delta: 1 },
              expectEvent: {
                client: 'bob',
                topic: 'counter.updated',
                timeoutMs: 1000,
                expectSubset: { count: 999 },
              },
            },
            {
              name: 'missing event times out',
              client: 'alice',
              action: 'backend.call',
              method: 'counter.get',
              params: {},
              expectEvent: {
                client: 'bob',
                topic: 'never.fired',
                timeoutMs: 120,
              },
            },
          ],
        },
        null,
        2,
      ),
    )

    const failReport = await runAppTests(appDir, { skipPack: true })
    assert.equal(failReport.ok, false)
    const mismatchCheck = failReport.checks.find((c) => c.name === 'case:event subset mismatch fails')
    assert.equal(mismatchCheck?.ok, false)
    assert.match(mismatchCheck?.detail || '', /mismatch/)
    const timeoutCheck = failReport.checks.find((c) => c.name === 'case:missing event times out')
    assert.equal(timeoutCheck?.ok, false)
    assert.match(timeoutCheck?.detail || '', /timed out/)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})
