import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

interface SessionEntry { key: string; node: string; sessionId?: string; alias?: string; label: string; lastText?: string; lastAt?: number; clientSession?: string }
const DEFAULT: SessionEntry = { key: 'node-a/kaya', node: 'node-a', alias: 'kaya', label: 'kaya' }

function active(): SessionEntry {
  try { return { ...DEFAULT, ...JSON.parse(localStorage.getItem('kaya-pet-active') || '{}') } } catch { return DEFAULT }
}
function labelOf(s: SessionEntry) { return s.sessionId ? s.sessionId.slice(0, 18) : (s.alias || s.label || s.key) }
function setLabel() { document.getElementById('session-label')!.textContent = labelOf(active()) }

function appendHistory(s: SessionEntry, role: 'me' | 'them', text: string) {
  const key = s.key
  let all: Record<string, any[]> = {}
  try { all = JSON.parse(localStorage.getItem('kaya-pet-history') || '{}') } catch {}
  const list = all[key] || []
  list.push({ role, text, ts: Date.now() })
  all[key] = list.slice(-500)
  localStorage.setItem('kaya-pet-history', JSON.stringify(all))
  // 同步最后一条摘要到会话列表
  let sessions: SessionEntry[] = []
  try { sessions = JSON.parse(localStorage.getItem('kaya-pet-sessions') || '[]') } catch {}
  const found = sessions.find((x) => x.key === key)
  if (found) { found.lastText = text.slice(0, 80); found.lastAt = Date.now(); localStorage.setItem('kaya-pet-sessions', JSON.stringify(sessions)) }
}

const toast = (msg: string) => {
  const el = document.getElementById('toast')!
  el.textContent = msg
  setTimeout(() => { if (el.textContent === msg) el.textContent = '' }, 2500)
}

async function send() {
  const input = document.getElementById('quick-input') as HTMLInputElement
  const text = input.value.trim()
  if (!text) return
  const s = active()
  input.value = ''
  try {
    await invoke('send_message', { text, node: s.node, sessionId: s.sessionId || null, alias: s.alias || null, clientSession: s.clientSession || null })
    appendHistory(s, 'me', text)
    toast('已发送')
  } catch (e) { toast('发送失败：' + String(e)) }
}

document.getElementById('chip')!.addEventListener('click', () => void invoke('show_sessions'))
document.getElementById('quick-send')!.addEventListener('click', () => void send())
document.getElementById('quick-input')!.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') void send()
  if (e.key === 'Escape') void invoke('hide_window', { label: 'quick' })
})
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') void invoke('hide_window', { label: 'quick' }) })

void listen('active-session-changed', () => setLabel())
void listen('mqtt-message', (e: any) => {
  const m = e.payload as { text: string; session?: string }
  if (!m?.text) return
  const s = active()
  if (!m.session || !s.sessionId || m.session === s.sessionId) appendHistory(s, 'them', m.text)
  toast('Kaya：' + m.text.slice(0, 40))
})
setLabel()
window.addEventListener('focus', setLabel)
