<script lang="ts">
import { computed, ref, watch } from 'vue'
import { aspect, breakpoints, devices, fits, initial, maxSize, minSize, modes, ratios, readPreference,
  resize, restore, savePreference, scaleFor, validSize, zooms, type Device, type Mode, type Size } from './viewport'

function loadFavorites(): Device[] {
  try {
    const list = JSON.parse(readPreference('favorites') || '[]')
    return Array.isArray(list) ? list.filter(item => Array.isArray(item) && item.length === 3 &&
      typeof item[0] === 'string' && item[0].length <= 40 && validSize(item[1]) && validSize(item[2])) : []
  } catch { return [] }
}
const favorites = ref(loadFavorites())
</script>

<script setup lang="ts">
const props = defineProps<{ clientId: string; name: string; popup: string; maximized: boolean }>()
defineEmits<{ maximize: [] }>()
const key = `viewport:${props.clientId}`
const standalone = !props.popup
const snapshot = new URLSearchParams(location.hash.slice(1)).get('viewport')
const state = ref(restore(standalone && snapshot ? snapshot : readPreference(key)))
const serialized = computed(() => `#viewport=${encodeURIComponent(JSON.stringify(state.value))}`)
const view = computed(() => state.value[state.value.mode])
const fixed = computed(() => state.value.mode !== 'responsive')
const stage = ref<HTMLElement>()
const available = ref({ width: 1, height: 1 })
const drag = ref<{ id: number; x: number; y: number; edge: string; size: Size; scale: number }>()
const scale = computed(() => drag.value?.scale ?? scaleFor(view.value, available.value))
const size = computed(() => fixed.value ? view.value : {
  width: Math.round(available.value.width / scale.value), height: Math.round(available.value.height / scale.value),
})
const style = computed(() => ({
  '--scale': scale.value, '--vw': `${size.value.width}px`, '--vh': `${size.value.height}px`,
  '--preview-w': `${size.value.width * scale.value}px`, '--preview-h': `${size.value.height * scale.value}px`,
}))
watch(stage, (el, _, cleanup) => {
  if (!el) return
  const observer = new ResizeObserver(([{ contentRect }]) => {
    if (contentRect.width && contentRect.height) available.value = { width: contentRect.width, height: contentRect.height }
  })
  observer.observe(el)
  cleanup(() => observer.disconnect())
})
watch([serialized, drag], () => {
  if (drag.value) return
  if (standalone) history.replaceState(null, '', serialized.value)
  else savePreference(key, JSON.stringify(state.value))
})

const options = computed(() => state.value.mode === 'responsive' ? [] : devices[state.value.mode])
const matches = ([, w, h]: Device) => w === size.value.width && h === size.value.height
const favorite = computed(() => favorites.value.findIndex(matches))
const preset = computed(() => favorite.value >= 0 ? `f${favorite.value}` : String(options.value.findIndex(matches)))
function toggleFavorite() {
  if (favorite.value >= 0) favorites.value.splice(favorite.value, 1)
  else {
    const name = window.prompt('收藏设备名称', `${size.value.width} × ${size.value.height}`)?.trim()
    if (!name) return
    favorites.value.push([name.slice(0, 40), size.value.width, size.value.height])
  }
  savePreference('favorites', JSON.stringify(favorites.value))
}
function choose(id: string) {
  const device = id.startsWith('f') ? favorites.value[Number(id.slice(1))] : options.value[Number(id)]
  if (!device) return
  const [, width, height] = device
  Object.assign(view.value, { width, height, ratio: '', fit: 'auto' })
}
function reset() {
  state.value[state.value.mode] = initial(state.value.mode)
  stage.value?.style.removeProperty('width')
  stage.value?.style.removeProperty('height')
}
function changeSize(axis: keyof Size, value: number) {
  if (!Number.isFinite(value) || value <= 0) return
  const next = { ...size.value, [axis]: value }
  if (!fixed.value) {
    state.value.mode = value < 600 ? 'phone' : value < 1024 ? 'tablet' : 'desktop'
    Object.assign(view.value, { ratio: '', fit: 'auto' })
  }
  Object.assign(view.value, resize(next.width, next.height, view.value.ratio, axis === 'height'))
}
function editSize(event: Event, axis: keyof Size) {
  const input = event.target as HTMLInputElement
  changeSize(axis, input.valueAsNumber)
  input.value = String(size.value[axis])
}
function setRatio(select: HTMLSelectElement) {
  const v = view.value
  const ratio = select.value === 'custom' ? window.prompt('自定义比例（宽:高）', `${v.width}:${v.height}`)?.trim() : select.value
  if (ratio === '' || (ratio && ratio.length <= 32 && aspect(ratio))) {
    v.ratio = ratio
    Object.assign(v, resize(v.width, v.height, ratio))
  }
  select.value = v.ratio
}
function rotate() {
  const v = view.value
  Object.assign(v, { width: v.height, height: v.width, ratio: v.ratio.split(':').reverse().join(':') })
}
function zoom(value: number) {
  if (Number.isFinite(value)) view.value.zoom = Math.min(300, Math.max(10, Math.round(value)))
  view.value.fit = 'manual'
}
function startDrag(event: PointerEvent, edge: string) {
  if (event.button !== 0 || drag.value) return
  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture(event.pointerId)
  drag.value = { id: event.pointerId, edge, x: event.clientX, y: event.clientY, size: { ...size.value }, scale: scale.value }
}
function move(event: PointerEvent) {
  const d = drag.value
  if (!d || d.id !== event.pointerId) return
  const dx = d.edge === 'bottom' ? 0 : (event.clientX - d.x) / d.scale
  const dy = d.edge === 'right' ? 0 : (event.clientY - d.y) / d.scale
  Object.assign(view.value, resize(d.size.width + dx, d.size.height + dy, view.value.ratio,
    Math.abs(dy / d.size.height) > Math.abs(dx / d.size.width)))
}
</script>

<template>
  <div class="viewport-tools">
    <div class="segments" role="group" aria-label="设备类型">
      <button v-for="(label, mode) in modes" :key="mode" :aria-pressed="state.mode === mode"
        @click="state.mode = mode as Mode">{{ label }}</button>
    </div>
    <template v-if="fixed">
      <div class="tool-group">
        <select :value="preset" aria-label="设备预设" class="device-list" @change="choose(($event.target as HTMLSelectElement).value)">
          <option disabled value="-1">自定义</option>
          <optgroup v-if="favorites.length" label="收藏">
            <option v-for="([name, w, h], i) in favorites" :key="i" :value="`f${i}`">{{ name }} · {{ w }} × {{ h }}</option>
          </optgroup>
          <option v-for="([name, w, h], i) in options" :key="name" :value="String(i)">{{ name }} · {{ w }} × {{ h }}</option>
        </select>
        <button :title="favorite >= 0 ? '取消收藏' : '收藏设备'" :aria-pressed="favorite >= 0" @click="toggleFavorite">{{ favorite >= 0 ? '★' : '☆' }}</button>
      </div>
      <div class="tool-group">
        <input type="number" aria-label="视口宽度" :min="minSize" :max="maxSize" :value="size.width" @change="editSize($event, 'width')"> ×
        <input type="number" aria-label="视口高度" :min="minSize" :max="maxSize" :value="size.height" @change="editSize($event, 'height')">
        <button title="旋转视口" aria-label="旋转视口" @click="rotate">↻</button>
      </div>
      <select :value="view.ratio" aria-label="锁定比例" @change="setRatio($event.target as HTMLSelectElement)">
        <option value="">自由比例</option>
        <option v-if="view.ratio && !ratios.includes(view.ratio)" :value="view.ratio">{{ view.ratio }}</option>
        <option v-for="ratio in ratios" :key="ratio">{{ ratio }}</option>
        <option value="custom">自定义比例</option>
      </select>
    </template>
    <output v-else>{{ size.width }} × {{ size.height }}</output>
    <select aria-label="快捷断点" value="" @change="changeSize('width', Number(($event.target as HTMLSelectElement).value)); ($event.target as HTMLSelectElement).value = ''">
      <option disabled value="">断点</option>
      <option v-for="w in breakpoints" :key="w" :value="w">{{ w }} px</option>
    </select>
    <div class="tool-group">
      <select v-if="fixed" v-model="view.fit" aria-label="适应方式">
        <option v-for="(label, fit) in fits" :key="fit" :value="fit">{{ label }}</option>
      </select>
      <input v-else v-model.number="view.zoom" type="range" min="50" max="200" step="5" aria-label="应用缩放">
      <input v-if="fixed" type="number" aria-label="预览缩放" min="10" max="300" list="zoom-steps"
        :value="Number((scale * 100).toFixed(1))" @change="zoom(($event.target as HTMLInputElement).valueAsNumber); ($event.target as HTMLInputElement).value = String(view.zoom)">
      <output v-else>{{ view.zoom }}</output>%
      <button title="恢复 100%" aria-label="重置缩放" @click="zoom(100)">1:1</button>
    </div>
    <div class="tool-group actions">
      <button title="重置当前模式" @click="reset">重置</button>
      <button :title="maximized ? '还原窗口' : '最大化'" :aria-label="maximized ? '还原窗口' : '最大化'" @click="$emit('maximize')">{{ maximized ? '⤡' : '⤢' }}</button>
      <a v-if="popup" :href="popup + serialized" target="_blank" rel="noopener" :aria-label="`弹出 ${name}`" title="弹出窗口">↗</a>
    </div>
  </div>
  <div ref="stage" class="frame-viewport" :class="{ fixed, dragging: drag }" :style="style">
    <div class="preview">
      <div class="screen"><slot /></div>
      <template v-if="fixed">
        <div v-for="edge in ['right', 'bottom', 'corner']" :key="edge" class="handle" :class="edge"
          @pointerdown.prevent="startDrag($event, edge)" @pointermove="move" @lostpointercapture="drag = undefined" />
      </template>
    </div>
  </div>
</template>
