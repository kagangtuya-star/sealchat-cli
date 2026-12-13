sealchat.rpc.handle('attack', async (_, { instanceId, id, requestId }) => {
  const party = await sealchat.apps.resolve({ appId: 'demo.character', instanceId })
  return party.call('character.damage', { id, amount: 5 }, { requestId })
})
sealchat.interop.on('demo.character', 'character.changed', (_, event) =>
  sealchat.storage.set('last/' + event.instanceId, event.payload))
