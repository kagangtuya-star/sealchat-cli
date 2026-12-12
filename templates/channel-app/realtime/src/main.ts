import { SealChatEmbed } from '@sealchat/channel-app-sdk'

const slider = document.querySelector('input')!
const output = document.querySelector('output')!
const status = document.querySelector('p')!
const report = (error: any) => { status.textContent = error?.message || String(error) }

async function start() {
  const client = await SealChatEmbed.connect()
  let revision = 0, saved = 0, editing: number | undefined, timer = 0
  function show(value: number) {
    slider.valueAsNumber = value
    output.value = `${value}%`
  }
  client.state.watch('progress', doc => {
    saved = Number(doc.value.percent || 0)
    revision = doc.revision
    if (editing === undefined) {
      slider.disabled = false
      show(saved)
    }
  }, report)
  client.realtime.on('preview', frame => {
    if (editing !== undefined || frame.revision !== revision) return
    show(frame.percent)
    clearTimeout(timer)
    timer = window.setTimeout(() => show(saved), 800)
  })
  slider.oninput = () => {
    clearTimeout(timer)
    editing ??= revision
    const percent = slider.valueAsNumber
    show(percent)
    void client.realtime.send('preview', { percent, revision: editing }).catch(report)
  }
  slider.onchange = async () => {
    client.realtime.cancel('preview')
    slider.disabled = true
    status.textContent = ''
    try {
      await client.backend.call('commit', { percent: slider.valueAsNumber, revision: editing ?? revision })
    } catch (error) {
      report(error)
    } finally {
      editing = undefined
      slider.disabled = false
      show(saved)
    }
  }
}
void start().catch(report)
