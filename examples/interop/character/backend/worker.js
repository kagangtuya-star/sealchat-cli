const ids = ['alice', 'bob']
const fail = code => { throw Object.assign(new Error(code), { code }) }
async function read(id) {
  if (!ids.includes(id)) fail('NOT_FOUND')
  return (await sealchat.storage.get('private/' + id)) || { value: 20, revision: 0 }
}
sealchat.rpc.handle('character.list', () => ids)
sealchat.rpc.handle('character.get', async (_, { id }) => (await read(id)).value)
for (const [name, sign] of [['damage', -1], ['heal', 1]]) {
  sealchat.rpc.handle('character.' + name, async (ctx, { id, amount }) => {
    const user = ctx.executionUser
    if (!user || !user.canSendMessage || (user.id !== id && !user.canManageWorld)) fail('PERMISSION_DENIED')
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > 20) fail('INVALID_PARAMS')
    const current = await read(id)
    const hp = Math.max(0, Math.min(20, current.value + sign * amount))
    await sealchat.storage.set('private/' + id, hp, { ifRevision: current.revision })
    // The write has committed. A missed notification must not trigger another hit.
    try { await sealchat.interop.publish('character.changed', { id, hp }) } catch { console.warn('notification missed') }
    return hp
  })
}
