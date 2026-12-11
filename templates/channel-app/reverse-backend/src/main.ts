import { SealChatEmbed } from '@sealchat/channel-app-sdk'

const button = document.querySelector('button')!
const output = document.querySelector('pre')!
SealChatEmbed.connect().then(client => {
  button.disabled = false
  document.querySelector('form')!.onsubmit = async event => {
    event.preventDefault()
    button.disabled = true
    try { output.textContent = JSON.stringify(await client.backend.call('echo', { text: document.querySelector('input')!.value }), null, 2) }
    catch (error) { output.textContent = String(error) }
    finally { button.disabled = false }
  }
}).catch(error => { output.textContent = String(error) })
