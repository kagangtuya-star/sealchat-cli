export const modes = { responsive: '响应式', phone: '手机', tablet: '平板', desktop: '桌面' }
export type Mode = keyof typeof modes
export type Device = [name: string, width: number, height: number]
export const devices: Record<Exclude<Mode, 'responsive'>, Device[]> = {
  phone: [
    ['iPhone 12 / 13 / 14', 390, 844], ['超小屏', 320, 568], ['小屏 Android', 360, 640],
    ['Android', 360, 800], ['iPhone SE', 375, 667], ['iPhone 14 Pro / 15', 393, 852],
    ['Pixel', 412, 915], ['iPhone Plus', 414, 896], ['iPhone Pro Max', 430, 932],
  ],
  tablet: [
    ['iPad Air', 820, 1180], ['小型平板', 600, 960], ['iPad mini', 744, 1133],
    ['iPad', 768, 1024], ['iPad Pro 11"', 834, 1194], ['iPad Pro 12.9"', 1024, 1366],
    ['Android 平板', 800, 1280],
  ],
  desktop: [
    ['宽屏笔记本', 1440, 900], ['HD', 1280, 720], ['笔记本', 1366, 768], ['HD+', 1600, 900],
    ['Full HD', 1920, 1080], ['WUXGA', 1920, 1200], ['QHD', 2560, 1440],
    ['超宽屏', 3440, 1440], ['4K UHD', 3840, 2160],
  ],
}
export const ratios = ['9:16', '9:18', '9:19.5', '9:20', '9:21', '3:4', '2:3', '10:16',
  '4:3', '3:2', '16:10', '16:9', '21:9', '32:9', '1:1']
export const breakpoints = [320, 375, 390, 425, 600, 768, 1024, 1280, 1440, 1920]
export const zooms = [25, 33, 50, 67, 75, 90, 100, 125, 150, 200]
export const fits = { auto: '自动适应', width: '适应宽度', height: '适应高度', manual: '手动' }
export type Size = { width: number; height: number }
export type View = Size & { ratio: string; fit: keyof typeof fits; zoom: number }
export const minSize = 64
export const maxSize = 8192
export const validSize = (n: number) => Number.isInteger(n) && n >= minSize && n <= maxSize
export function aspect(text: string) {
  if (!/^\d+(\.\d+)?:\d+(\.\d+)?$/.test(text)) return 0
  const [x, y] = text.split(':').map(Number)
  return x / y >= minSize / maxSize && x / y <= maxSize / minSize ? x / y : 0
}

export function resize(width: number, height: number, ratio: string, byHeight = false): Size {
  const r = aspect(ratio)
  const clamp = (n: number) => Math.round(Math.min(maxSize, Math.max(minSize, n)))
  if (!r) return { width: clamp(width), height: clamp(height) }
  // Constrain the driving dimension first so clipping never breaks the lock.
  const w = Math.max(minSize, minSize * r, Math.min(maxSize, maxSize * r, byHeight ? height * r : width))
  return { width: clamp(w), height: clamp(w / r) }
}

export function scaleFor(view: View, available: Size) {
  const x = available.width / view.width
  const y = available.height / view.height
  return { auto: Math.min(1, x, y), width: x, height: y, manual: view.zoom / 100 }[view.fit]
}

export function initial(mode: Mode): View {
  const [, width, height] = mode === 'responsive' ? ['', 0, 0] : devices[mode][0]
  return { width, height, ratio: '', fit: mode === 'responsive' ? 'manual' : 'auto', zoom: 100 }
}

export function restore(raw: string | null) {
  const state = {
    mode: 'responsive' as Mode, responsive: initial('responsive'), phone: initial('phone'),
    tablet: initial('tablet'), desktop: initial('desktop'),
  }
  try {
    const data = JSON.parse(raw || '{}')
    if (typeof data?.mode === 'string' && Object.hasOwn(modes, data.mode)) state.mode = data.mode
    for (const mode of Object.keys(modes) as Mode[]) {
      const v = data?.[mode]
      if (!v || !Number.isInteger(v.zoom) || v.zoom < 10 || v.zoom > 300) continue
      if (mode === 'responsive') state.responsive.zoom = v.zoom
      else if (validSize(v.width) && validSize(v.height) && typeof v.fit === 'string' && Object.hasOwn(fits, v.fit)) {
        const ratio = typeof v.ratio === 'string' && v.ratio.length <= 32 && aspect(v.ratio) ? v.ratio : ''
        state[mode] = { width: v.width, height: v.height, ratio, zoom: v.zoom, fit: v.fit }
      }
    }
  } catch { /* Ignore malformed local preferences and popup fragments. */ }
  return state
}

export function readPreference(key: string) {
  try { return localStorage.getItem(`devhost:v1:${key}`) } catch { return null }
}
export function savePreference(key: string, value: string) {
  try { localStorage.setItem(`devhost:v1:${key}`, value) } catch { /* Storage may be disabled. */ }
}
