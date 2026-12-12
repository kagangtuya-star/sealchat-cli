import type { ChannelAppBackendContext, SealChatBackendApi } from '@sealchat/channel-app-sdk'

declare const sealchat: SealChatBackendApi

function validate(ctx: ChannelAppBackendContext, input: any) {
  const user = ctx.executionUser
  if (!user?.canSendMessage && !user?.canManageChannel && !user?.canManageWorld)
    throw Object.assign(new Error('Read only'), { code: 'PERMISSION_DENIED' })
  if (!Number.isInteger(input?.percent) || input.percent < 0 || input.percent > 100 || !Number.isSafeInteger(input.revision))
    throw Object.assign(new Error('Invalid progress'), { code: 'INVALID_PARAMS' })
}

sealchat.realtime.handle('preview', (ctx, input) => {
  validate(ctx, input)
  return sealchat.realtime.broadcast('preview', { percent: input.percent, revision: input.revision })
})

sealchat.rpc.handle('commit', async (ctx, input) => {
  validate(ctx, input)
  await sealchat.state.patch('progress', { percent: input.percent }, { ifRevision: input.revision })
  return sealchat.state.flush('progress')
})
