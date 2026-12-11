<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { SealChatEmbed, type ChannelEmbedClient } from '@sealchat/channel-app-sdk'

const count = ref(0)
const updatedBy = ref('-')
const status = ref('connecting...')
const errorText = ref('')
let client: ChannelEmbedClient | null = null

async function refresh() {
  if (!client) return
  const res = (await client.backend.call('counter.get', {})) as { count: number; updatedBy?: string }
  count.value = res?.count ?? 0
  updatedBy.value = res?.updatedBy || '-'
}

async function increment(delta: number) {
  if (!client) return
  errorText.value = ''
  try {
    const res = (await client.backend.call('counter.add', { delta })) as { count: number; updatedBy?: string }
    count.value = res.count
    updatedBy.value = res.updatedBy || '-'
  } catch (err: any) {
    errorText.value = `${err?.code || 'ERROR'}: ${err?.message || err}`
  }
}

onMounted(async () => {
  try {
    client = await SealChatEmbed.connect()
    status.value = 'connected'
    await refresh()
    client.events.on('counter.updated', (event: any) => {
      const payload = event?.payload || {}
      if (typeof payload.count === 'number') {
        count.value = payload.count
        updatedBy.value = payload.updatedBy || '-'
      }
    })
  } catch (err: any) {
    status.value = 'error'
    errorText.value = err?.message || String(err)
  }
})

onBeforeUnmount(() => {
  client?.close()
})
</script>

<template>
  <main class="panel">
    <h1>Full-stack Counter</h1>
    <p class="meta">Status: {{ status }} | Last updated by: {{ updatedBy }}</p>
    <div class="count">{{ count }}</div>
    <div class="actions">
      <button @click="increment(-1)">-1</button>
      <button @click="increment(1)">+1</button>
      <button @click="refresh()">Refresh</button>
    </div>
    <p v-if="errorText" class="error">{{ errorText }}</p>
  </main>
</template>
