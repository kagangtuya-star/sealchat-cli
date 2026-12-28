import assert from 'node:assert/strict'
import { test } from 'node:test'
import { aspect, initial, resize, restore, scaleFor } from '../packages/dev-host/src/viewport'

test('viewport scaling is independent of the device size', () => {
  const view = initial('desktop')
  const available = { width: 720, height: 675 }
  assert.equal(scaleFor(view, available), 0.5)
  assert.equal(scaleFor({ ...view, fit: 'height' }, available), 0.75)
  assert.equal(scaleFor({ ...view, fit: 'width' }, available), 0.5)
  assert.equal(scaleFor({ ...view, fit: 'manual', zoom: 125 }, available), 1.25)
  assert.equal(scaleFor(initial('phone'), { width: 1200, height: 1000 }), 1)
})

test('aspect locks work in either direction including size limits', () => {
  assert.deepEqual(resize(360, 400, '9:19.5'), { width: 360, height: 780 })
  assert.deepEqual(resize(360, 720, '16:9', true), { width: 1280, height: 720 })
  assert.deepEqual(resize(9000, 10, '1:2'), { width: 4096, height: 8192 })
  assert.deepEqual(resize(-10, 10, '2:1'), { width: 128, height: 64 })
  assert.equal(aspect('9:0'), 0)
  assert.equal(aspect('9:16:9'), 0)
})

test('popup preferences round-trip and reject invalid modes and dimensions', () => {
  const state = restore(null)
  state.mode = 'phone'
  state.phone.ratio = '9:19.5'
  state.desktop.zoom = 135
  assert.deepEqual(restore(JSON.stringify(state)), state)
  assert.deepEqual(restore('{'), restore(null))
  assert.deepEqual(restore(JSON.stringify({ mode: '__proto__', phone: { ...state.phone, width: -1 } })), restore(null))
})
