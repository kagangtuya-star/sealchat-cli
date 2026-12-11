// Read-only view of the status document. Writes come from outside SealChat
// through the external gateway (see clients/); this page only follows the
// shared storage of its instance.
import { SealChatEmbed, SealChatEmbedError } from '@sealchat/channel-app-sdk'
import './style.css'

type StatusValue = { text: string; source: string }
const byId = (id: string) => document.getElementById(id)!

const render = (value: StatusValue | null, revision: number) => {
  byId('text').textContent = value?.text || '—'
  byId('source').textContent = value?.source || '—'
  byId('revision').textContent = String(revision)
}

const start = async () => {
  const client = await SealChatEmbed.connect()
  const item = await client.storage.get('status') as { value: StatusValue; revision: number } | null
  render(item?.value || null, item?.revision || 0)
  client.storage.onChanged((change: any) => {
    if (change.kind === 'resynced') {
      const doc = change.snapshot.documents.find((entry: any) => entry.key === 'status')
      render(doc?.value || null, doc?.revision || 0)
    } else if (change.key === 'status') {
      render(change.kind === 'delete' ? null : change.value, change.revision || 0)
    }
  })
  client.connection.onChanged((state: any) => { byId('status').textContent = state.state })
  byId('status').textContent = 'ready'
}

start().catch((error) => {
  byId('status').textContent = error instanceof SealChatEmbedError ? error.code : String(error)
})
