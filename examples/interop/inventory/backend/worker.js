const fail = code => { throw Object.assign(new Error(code), { code }) }
sealchat.rpc.handle('use', async (ctx, { instanceId, id, requestId }) => {
  const user = ctx.executionUser
  if (!user || !user.canSendMessage || user.id !== id) fail('PERMISSION_DENIED')
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9._:-]{1,64}$/.test(requestId)) fail('INVALID_PARAMS')
  const party = await sealchat.apps.resolve({ appId: 'demo.character', instanceId })
  const key = 'potions/' + id
  const current = await sealchat.storage.get(key)
  const stock = current ? current.value : { remaining: 3, uses: [] }
  const prior = stock.uses.find(use => use.requestId === requestId)
  if (prior) {
    if (prior.party !== party.instanceId) fail('IDEMPOTENCY_CONFLICT')
    if (prior.hp === undefined) fail('RESULT_UNKNOWN')
    return prior.hp
  }
  if (stock.uses.some(use => use.hp === undefined)) fail('RESULT_UNKNOWN')
  if (!stock.remaining) fail('QUOTA_EXCEEDED')
  if (await party.call('character.get', { id }) >= 20) fail('INVALID_PARAMS')
  const use = { party: party.instanceId, requestId }
  const reserved = { remaining: stock.remaining - 1, uses: [...stock.uses, use] }
  const saved = await sealchat.storage.set(key, reserved, { ifRevision: current?.revision ?? 0 })
  try {
    use.hp = await party.call('character.heal', { id, amount: 3 }, { requestId })
  } catch (error) {
    // Keep uncertain reservations for reconciliation; never replay a possible heal.
    if (['PERMISSION_DENIED', 'CAPABILITY_DENIED', 'APP_METHOD_NOT_EXPORTED'].includes(error.code)) {
      await sealchat.storage.set(key, stock, { ifRevision: saved.revision })
      throw error
    }
    fail('RESULT_UNKNOWN')
  }
  await sealchat.storage.set(key, reserved, { ifRevision: saved.revision })
  return use.hp
})
