sealchat.rpc.handle('echo', async (_ctx, input) => {
  const response = await sealchat.net.fetch('sealchat:platform-backend', { method: 'POST', json: input })
  return response.json
})
