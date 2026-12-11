async function counter(operation, input) {
  const response = await sealchat.net.fetch('sealchat:platform-backend', {
    method: 'POST',
    json: { ...input, operation },
  })
  if (!response.ok) throw new Error('platform counter request failed')
  return response.json
}

sealchat.rpc.handle('counter.get', (_ctx, input) => counter('get', input))
sealchat.rpc.handle('counter.increment', (_ctx, input) => counter('increment', input))
