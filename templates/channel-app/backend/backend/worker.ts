declare const sealchat: {
  rpc: { handle(name: string, handler: (ctx: { executionUser: { id: string } | null }, input: any) => any): void }
  storage: {
    get<T = unknown>(key: string): Promise<{ key: string; value: T; revision: number } | null>
    set<T = unknown>(key: string, value: T, options?: { ifRevision?: number; expiresAt?: number }): Promise<{ key: string; value: T; revision: number }>
  }
  events: { publish(topic: string, payload?: unknown): Promise<{ eventId: string }> }
}

interface CounterDoc {
  count: number
  updatedBy: string
}

const KEY = 'counter'

async function readCounter(): Promise<CounterDoc> {
  const doc = await sealchat.storage.get<CounterDoc>(KEY)
  if (!doc || !doc.value) return { count: 0, updatedBy: '' }
  return {
    count: typeof doc.value.count === 'number' ? doc.value.count : 0,
    updatedBy: typeof doc.value.updatedBy === 'string' ? doc.value.updatedBy : '',
  }
}

sealchat.rpc.handle('counter.get', async () => {
  return await readCounter()
})

sealchat.rpc.handle('counter.add', async (ctx, input: { delta?: number }) => {
  const delta = Number(input?.delta)
  if (!Number.isFinite(delta) || Math.abs(delta) > 100) {
    const err: any = new Error('delta must be a finite number between -100 and 100')
    err.code = 'INVALID_PARAMS'
    throw err
  }
  const current = await readCounter()
  const next: CounterDoc = {
    count: current.count + delta,
    updatedBy: ctx.executionUser?.id || 'system',
  }
  await sealchat.storage.set(KEY, next)
  await sealchat.events.publish('counter.updated', next)
  return next
})
