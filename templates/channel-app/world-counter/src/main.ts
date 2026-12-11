import { SealChatEmbed } from '@sealchat/channel-app-sdk'

const count = document.querySelector<HTMLOutputElement>('#count')!
const button = document.querySelector('button')!
const status = document.querySelector('#status')!

async function start() {
  const client = await SealChatEmbed.connect()
  const read = await client.backend.call<{ count: number }>('counter.get')
  count.value = String(read.count)
  button.onclick = async () => {
    button.disabled = true
    status.textContent = ''
    try {
      const result = await client.backend.call<{ count: number }>('counter.increment')
      count.value = String(result.count)
    } catch {
      status.textContent = '未能确认加一结果。'
    } finally {
      button.disabled = false
    }
  }
  button.disabled = false
}

start().catch(() => {
  count.value = '不可用'
  status.textContent = '无法读取当前计数，请刷新后重试。'
})
