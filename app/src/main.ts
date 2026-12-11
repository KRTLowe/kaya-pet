import { Live2DWebGLRenderer } from './engine/live2dRenderer'
import { DEFAULT_RIG_PARAMS } from './engine/presets'
import { createInitialPhysicsState, stepPhysics, triggerBounceImpulse } from './engine/physics'
import { createIdleDirector, stepIdleDirector } from './engine/idleChoreographer'
import type { AvatarModel, RigParams } from './types/rig'
import { renderMarkdown, installLinkHandler } from './lib/markdown'

// ---------- Tauri 桥 ----------
const isTauri = typeof (window as any).__TAURI_INTERNALS__ !== 'undefined'
let invoke: (cmd: string, args?: any) => Promise<any> = async () => { throw new Error('not in tauri') }
let listen: (event: string, cb: (e: any) => void) => Promise<() => void> = async () => () => {}
let startDragging: () => Promise<void> = async () => {}
if (isTauri) {
  const core = await import('@tauri-apps/api/core')
  const ev = await import('@tauri-apps/api/event')
  const win = await import('@tauri-apps/api/window')
  invoke = core.invoke
  listen = ev.listen
  startDragging = () => win.getCurrentWindow().startDragging()
}

const $ = (id: string) => document.getElementById(id) as HTMLElement
const bubble = $('bubble')

let bubbleUntil = 0
const BASE_WINDOW_HEIGHT = 360
/** 气泡底边距窗口底部的距离（正好贴在角色头顶上方）。 */
const BUBBLE_BOTTOM = 262

/** 气泡出现时把窗口向上加高，角色位置不变。 */
async function fitBubbleWindow() {
  if (!isTauri) return
  const inner = bubble.querySelector('.bubble-inner') as HTMLElement | null
  const contentH = inner ? inner.scrollHeight : bubble.scrollHeight
  const h = Math.min(232, Math.max(48, contentH + 16))
  const height = Math.max(BASE_WINDOW_HEIGHT, BUBBLE_BOTTOM + h + 10)
  try { await invoke('set_window_height', { height }) } catch { /* 忽略 */ }
}

function showBubble(text: string) {
  bubble.innerHTML = `<div class="bubble-inner"><div class="markdown-body">${renderMarkdown(text)}</div></div>`
  const inner = bubble.querySelector('.bubble-inner') as HTMLElement | null
  if (inner) inner.scrollTop = 0
  bubble.classList.remove('hidden')
  void fitBubbleWindow()
  bubbleUntil = performance.now() + 10000
  clearTimeout((showBubble as any)._t)
  ;(showBubble as any)._t = setTimeout(() => {
    bubble.classList.add('hidden')
    bubbleUntil = 0
    if (isTauri) void invoke('set_window_height', { height: BASE_WINDOW_HEIGHT }).catch(() => {})
  }, 10000)
}

function activeSession(): any {
  try { return JSON.parse(localStorage.getItem('kaya-pet-active') || '{}') } catch { return {} }
}
function appendHistory(role: 'me' | 'them', text: string) {
  const s = activeSession()
  const key = s.key || 'node-a/kaya'
  let all: Record<string, any[]> = {}
  try { all = JSON.parse(localStorage.getItem('kaya-pet-history') || '{}') } catch {}
  all[key] = [...(all[key] || []), { role, text, ts: Date.now() }].slice(-500)
  localStorage.setItem('kaya-pet-history', JSON.stringify(all))
}

if (isTauri) installLinkHandler((url) => { void invoke('open_url', { url }) })

// ---------- 交互：单击发消息、拖动移动、右键设置 ----------
const stage = $('stage')
stage.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  if (isTauri) void invoke('show_settings')
})

let downX = 0, downY = 0, moved = false
stage.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return
  downX = e.clientX; downY = e.clientY; moved = false
  const onMove = (ev: PointerEvent) => {
    if (moved) return
    if (Math.hypot(ev.clientX - downX, ev.clientY - downY) > 4) {
      moved = true
      void startDragging().catch(() => {})
      window.removeEventListener('pointermove', onMove)
    }
  }
  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    if (!moved && isTauri) void invoke('show_quick')
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
})

// ---------- 渲染 ----------
async function bootPet() {
  const canvas = stage as HTMLCanvasElement
  // 画布缓冲区跟随窗口实际尺寸，避免 CSS 拉伸导致比例失真
  const fitCanvas = () => {
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr))
    const h = Math.max(1, Math.round(canvas.clientHeight * dpr))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
  }
  fitCanvas()
  const renderer = new Live2DWebGLRenderer(canvas)
  const gl = canvas.getContext('webgl')!
  const raw = await fetch('/kaya/rig.model.json').then((r) => r.json())
  const parts = raw.parts.map((p: any) => ({
    ...p,
    imageUrl: '/kaya/' + p.file,
    visible: p.role === 'eye_closed' ? false : p.visible,
  }))
  const model: AvatarModel = {
    id: raw.id, name: raw.name, sourceImageUrl: '/kaya/source.webp',
    width: raw.width, height: raw.height, parts,
    landmarks: raw.landmarks, createdWith: 'nano-banana-3',
    createdAt: Date.parse(raw.createdAt), modelNote: raw.modelNote,
  }
  renderer.syncParts(model.parts)

  const params: RigParams = { ...DEFAULT_RIG_PARAMS }
  const physics = createInitialPhysicsState()
  const camera = { panX: 0, panY: 0.14, zoom: 1.12 }
  const director = createIdleDirector(performance.now())

  // 系统全局光标（桌面宠物光标通常在窗口外）
  let cursorNX = 0, cursorNY = 0, cursorValid = false
  if (isTauri) {
    const poll = async () => {
      try {
        const rel = (await invoke('cursor_relative')) as [number, number]
        cursorNX = rel[0]; cursorNY = rel[1]; cursorValid = true
      } catch { /* 忽略 */ }
      setTimeout(poll, 60)
    }
    void poll()
  } else {
    window.addEventListener('pointermove', (e) => {
      cursorNX = Math.max(-1.5, Math.min(1.5, (e.clientX / window.innerWidth) * 2 - 1))
      cursorNY = Math.max(-1.5, Math.min(1.5, (e.clientY / window.innerHeight) * 2 - 1))
      cursorValid = true
    })
  }

  // ---------- 透明区域穿透 ----------
  const pixel = new Uint8Array(4)
  let clickThrough: boolean | null = null
  let lastHitTest = 0
  const alphaAt = (nx: number, ny: number): number => {
    const px = Math.floor((nx * 0.5 + 0.5) * canvas.width)
    const py = Math.floor((ny * 0.5 + 0.5) * canvas.height)
    if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) return 0
    gl.readPixels(px, canvas.height - py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    return pixel[3]
  }
  const updateClickThrough = (now: number) => {
    if (!isTauri || now - lastHitTest < 90) return
    lastHitTest = now
    // 气泡显示时保持可交互（否则文字看不清也没法点）
    if (bubbleUntil > now) {
      if (clickThrough !== false) { clickThrough = false; void invoke('set_click_through', { ignore: false }) }
      return
    }
    if (!cursorValid) return
    const inside = cursorNX > -1.02 && cursorNX < 1.02 && cursorNY > -1.02 && cursorNY < 1.02
    const alpha = inside ? alphaAt(cursorNX, cursorNY) : 0
    const want = alpha < 16
    if (want !== clickThrough) {
      clickThrough = want
      void invoke('set_click_through', { ignore: want })
    }
  }

  // ---------- 眨眼（频率降低：8–16 秒一次） ----------
  let blinkAt = performance.now() + 6000
  let blinkUntil = 0

  let last = performance.now()
  let gazeX = 0, gazeY = 0, headX = 0, headY = 0

  function frame(now: number) {
    const dt = Math.min((now - last) / 1000, 0.05)
    last = now

    const k = 1 - Math.exp(-6 * dt)
    gazeX += (cursorNX - gazeX) * k
    gazeY += (cursorNY - gazeY) * k
    headX += (cursorNX - headX) * k * 0.55
    headY += (cursorNY - headY) * k * 0.55

    for (const key of Object.keys(params) as (keyof RigParams)[]) {
      ;(params as any)[key] = (DEFAULT_RIG_PARAMS as any)[key]
    }
    if (cursorValid) {
      params.eyeBallX = gazeX * 0.5
      params.eyeBallY = gazeY * 0.35
      params.angleX = headX * 12
      params.angleY = headY * 7
    }

    const step = stepIdleDirector(director, params, now, dt, {
      enabled: true, pointerActive: false, manualMotionActive: false,
      manualExpressionActive: false, manualSliderCooldownUntil: 0,
    })
    if (step.triggerBounceStrength) triggerBounceImpulse(physics, step.triggerBounceStrength)
    ;(window as any).__petLabel = step.activeLabel

    params.breath = (Math.sin(now / 1000 * 1.6) + 1) / 2

    if (now > blinkAt && blinkUntil === 0) blinkUntil = now + 130
    if (blinkUntil > 0 && now > blinkUntil) {
      blinkUntil = 0
      blinkAt = now + 8000 + Math.random() * 8000
    }
    const blinking = blinkUntil > 0 || params.eyeLOpen < 0.25
    for (const p of model.parts) {
      if (p.role === 'eye_closed') p.visible = blinking
      else if (p.role === 'eye_l' || p.role === 'eye_r') p.visible = !blinking
    }

    stepPhysics(physics, params, dt, true)
    renderer.render(model, params, physics, camera, { showMesh: false, highlightedPartId: null })
    updateClickThrough(now)

    requestAnimationFrame(frame)
  }
  window.addEventListener('resize', fitCanvas)
  requestAnimationFrame(frame)
  ;(window as any).__pet = { bounce: () => triggerBounceImpulse(physics, 1.4) }
}

// ---------- MQTT 事件 ----------
async function wireMqtt() {
  if (!isTauri) return
  await listen('mqtt-message', (e: any) => {
    const m = e.payload as { text: string; session?: string }
    if (!m?.text) return
    appendHistory('them', m.text)
    showBubble(m.text)
    ;(window as any).__pet?.bounce()
  })
  try { await invoke('connect') } catch { /* 托盘里可改配置 */ }
}

void bootPet()
void wireMqtt()
