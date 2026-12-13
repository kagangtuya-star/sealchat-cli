<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { debugAttachment, link, localSession, send } from './devLink'
import type { EmbedAttachment } from '../../sdk/src/types'

const sessions = computed(() => link.state?.clients.flatMap(c => c.sessions.filter(s => localSession(s.id))
  .map(s => ({ id: s.id, label: `${c.displayName} / ${s.instanceId}` }))) ?? [])
const selected = ref('')
const busy = ref(false)
const status = ref('')
const picker = ref<HTMLInputElement>()
let target: EmbedAttachment | undefined
watch(sessions, list => {
  if (!list.some(s => s.id === selected.value)) selected.value = list[0]?.id || ''
}, { immediate: true })
function pick(row?: EmbedAttachment) {
  target = row
  picker.value?.click()
}
async function run(row?: EmbedAttachment, file?: File) {
  if (!file && (!row || !confirm(`永久删除 ${row.filename}？`))) return
  busy.value = true
  status.value = ''
  try {
    const params = row ? { attachmentId: row.attachmentId, ifRevision: row.revision } : {}
    const pending = await debugAttachment(selected.value, !file ? 'attachments.delete' : row ? 'attachments.replace' : 'attachments.uploadFile',
      file ? { ...params, file } : params)
    status.value = pending ? '已提交，原文件待清理' : '操作成功'
  } catch (e) { status.value = (e as Error).message }
  finally { busy.value = false }
}
function picked() {
  const file = picker.value?.files?.[0]
  if (file) void run(target, file)
  if (picker.value) picker.value.value = ''
}
async function copy(url: string) {
  try { await navigator.clipboard.writeText(url); status.value = '已复制' }
  catch { status.value = '复制失败' }
}
</script>

<template>
  <section class="card">
    <div class="row">
      <strong>本地资源 ({{ link.state?.attachments.length || 0 }})</strong>
      <select v-model="selected" aria-label="操作会话" :disabled="busy">
        <option v-for="s in sessions" :key="s.id" :value="s.id">{{ s.label }}</option>
      </select>
      <input ref="picker" type="file" hidden accept="image/png,image/jpeg,image/webp,image/gif,text/plain,application/json" @change="picked">
      <button :disabled="!selected || busy" @click="pick()">上传文件</button>
      <select aria-label="模拟附件故障" :value="link.state?.attachmentFault" @change="send({op:'attachmentFault', code: ($event.target as HTMLSelectElement).value})">
        <option value="">正常存储</option><option value="INTERNAL_ERROR">存储失败</option>
        <option value="PAYLOAD_TOO_LARGE">文件超限</option><option value="REVISION_CONFLICT">版本冲突</option>
      </select>
      <output>{{ link.state?.attachmentError || status }}</output>
    </div>
    <div v-if="link.state?.attachments.length" class="inspector">
      <table>
        <thead><tr><th>预览</th><th>文件 / ID</th><th>上传者 / 实例</th><th>大小 / 类型</th><th>版本 / 更新时间</th><th>操作</th></tr></thead>
        <tbody><tr v-for="row in link.state.attachments" :key="row.attachmentId">
          <td><a :href="row.url" target="_blank" rel="noopener"><img v-if="row.mimeType.startsWith('image/')" :src="row.url" alt="预览" width="48" height="40" loading="lazy"><template v-else>查看</template></a></td>
          <td>{{ row.filename }}<br><small>{{ row.attachmentId }}</small></td>
          <td>{{ row.creator }} / {{ row.instanceId }}</td><td>{{ row.size }} B<br>{{ row.mimeType }}</td>
          <td>v{{ row.revision }}<br>{{ new Date(row.updatedAt).toLocaleString() }}</td>
          <td><div class="row"><button @click="copy(row.url)">复制 URL</button>
            <button :disabled="busy || !selected" @click="pick(row)">替换</button>
            <button class="bad" :disabled="busy || !selected" @click="run(row)">删除</button></div></td>
        </tr></tbody>
      </table>
    </div>
  </section>
</template>

<style scoped>
img { object-fit: contain; transition: transform .15s; }
img:hover { transform: scale(1.12); }
td { overflow-wrap: anywhere; min-width: 80px; }
</style>
