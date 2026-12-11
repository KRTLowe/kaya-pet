import { invoke } from '@tauri-apps/api/core'
import { listen, emit } from '@tauri-apps/api/event'
import { renderMarkdown, installLinkHandler } from './lib/markdown'

interface SessionEntry { key: string; node: string; sessionId?: string; alias?: string; label: string; lastText?: string; lastAt?: number; clientSession?: string }
interface Msg { role: 'me' | 'them'; text: string; ts: number }

const DEFAULT: SessionEntry = { key: 'node-a/kaya', node: 'node-a', alias: 'kaya', label: 'kaya' }
let sessions: SessionEntry[] = []
let selected = ''
let activeKey = ''

const $ = (id: string) => document.getElementById(id) as HTMLElement
const spawnBtn = () => $('spawn-btn') as HTMLButtonElement
const spawnNoteEl = () => $('spawn-note')
let spawnTimer: number | undefined

function setSpawnNote(text: string, kind: 'info' | 'good' | 'bad' = 'info') {
  const el = spawnNoteEl()
  if (!el) return
  el.textContent = text
  el.className = 'spawn-note' + (kind === 'good' ? ' good' : kind === 'bad' ? ' bad' : '')
}

function load() {
  try { sessions = JSON.parse(localStorage.getItem('kaya-pet-sessions') || '[]') } catch { sessions = [] }
  if (!sessions.length) sessions = [DEFAULT]
  if (!sessions.find((s) => s.key === DEFAULT.key)) sessions.unshift(DEFAULT)
  try { activeKey = (JSON.parse(localStorage.getItem('kaya-pet-active') || '{}') as SessionEntry).key || DEFAULT.key } catch { activeKey = DEFAULT.key }
  if (!selected) selected = activeKey
}
function save() { localStorage.setItem('kaya-pet-sessions', JSON.stringify(sessions)) }
function labelOf(s: SessionEntry) { return s.sessionId ? s.sessionId : (s.alias || s.label || s.key) }
function ensureClientSession(entry: SessionEntry | undefined): string {
  if (!entry) return ''
  if (!entry.clientSession) {
    entry.clientSession = crypto.randomUUID()
    save()
  }
  return entry.clientSession
}

function activeEntry(): SessionEntry | undefined {
  return sessions.find((s) => s.key === activeKey)
}

function keyOf(node: string, sessionId?: string, alias?: string) {
  return `${node}/${sessionId ? 'session:' + sessionId : alias}`
}
function historyOf(key: string): Msg[] {
  try { return (JSON.parse(localStorage.getItem('kaya-pet-history') || '{}')[key] || []) } catch { return [] }
}

function renderList() {
  const box = $('session-list')
  box.innerHTML = ''
  for (const s of sessions) {
    const div = document.createElement('div')
    div.className = 'session-item' + (s.key === selected ? ' active' : '')
    const sid = document.createElement('div'); sid.className = 'sid'; sid.textContent = labelOf(s)
    const preview = document.createElement('div'); preview.className = 'preview'; preview.textContent = s.lastText || '（暂无消息）'
    const meta = document.createElement('div'); meta.className = 'meta'
    meta.textContent = `${s.node}${s.key === activeKey ? ' · 当前' : ''}${s.lastAt ? ' · ' + new Date(s.lastAt).toLocaleString() : ''}`
    div.append(sid, preview, meta)
    div.addEventListener('click', () => { selected = s.key; renderList(); renderDetail() })
    box.appendChild(div)
  }
}

function renderDetail() {
  const s = sessions.find((x) => x.key === selected)
  $('detail-title').textContent = s ? `${labelOf(s)}  ·  ${s.node}` : '未选择会话'
  const hist = $('history')
  hist.innerHTML = ''
  if (!s) return
  const list = historyOf(s.key)
  if (!list.length) {
    const empty = document.createElement('div')
    empty.className = 'msg them'
    empty.textContent = '还没有本地缓存记录。发送一条消息后会出现在这里。'
    hist.appendChild(empty)
    return
  }
  for (const m of list) {
    const div = document.createElement('div')
    div.className = 'msg ' + (m.role === 'me' ? 'me' : 'them')
    if (m.role === 'them') div.innerHTML = `<div class="markdown-body">${renderMarkdown(m.text)}</div>`
    else div.textContent = m.text
    const ts = document.createElement('div'); ts.className = 'ts'; ts.textContent = new Date(m.ts).toLocaleString()
    div.appendChild(ts)
    hist.appendChild(div)
  }
  hist.scrollTop = hist.scrollHeight
}

function activate() {
  const s = sessions.find((x) => x.key === selected)
  if (!s) return
  activeKey = s.key
  localStorage.setItem('kaya-pet-active', JSON.stringify(s))
  void emit('active-session-changed', s)
  renderList()
}

function addSession() {
  const node = ($('add-node') as HTMLInputElement).value.trim()
  const sid = ($('add-session') as HTMLInputElement).value.trim()
  const alias = ($('add-alias') as HTMLInputElement).value.trim()
  if (!node) return
  const key = keyOf(node, sid, alias || 'kaya')
  if (sessions.find((s) => s.key === key)) return
  const entry: SessionEntry = { key, node, ...(sid ? { sessionId: sid } : {}), ...(alias ? { alias } : {}), label: sid || alias || key, clientSession: crypto.randomUUID() }
  sessions.push(entry); save(); selected = key; renderList(); renderDetail()
  ;($('add-session') as HTMLInputElement).value = ''
}

function applySpawnResult(p: { session_id?: string; alias?: string; address?: string }) {
  const sessionId = p?.session_id || ''
  const alias = p?.alias || ''
  if (!alias && !sessionId) return false
  const entry: SessionEntry = {
    key: sessionId ? keyOf('node-a', sessionId, alias) : keyOf('node-a', undefined, alias),
    node: 'node-a',
    ...(alias ? { alias } : {}),
    ...(sessionId ? { sessionId } : {}),
    label: alias || sessionId,
    clientSession: crypto.randomUUID(),
  }
  if (!sessions.find((s) => s.key === entry.key)) sessions.push(entry)
  save()
  selected = entry.key
  activeKey = entry.key
  localStorage.setItem('kaya-pet-active', JSON.stringify(entry))
  void emit('active-session-changed', entry)
  window.clearTimeout(spawnTimer)
  spawnBtn().disabled = false
  setSpawnNote(`已创建并激活：${entry.label}`, 'good')
  ;($('spawn-task') as HTMLInputElement).value = ''
  renderList(); renderDetail()
  return true
}

async function spawnChat() {
  const input = $('spawn-task') as HTMLInputElement
  const task = input.value.trim() || '你好，我们来聊聊。'
  spawnBtn().disabled = true
  setSpawnNote('正在请求 Kaya 开新会话…')
  try {
    await invoke('spawn_session', { node: 'node-a', task, alias: null, clientSession: ensureClientSession(activeEntry()) })
  } catch (e) {
    spawnBtn().disabled = false
    setSpawnNote('发送失败：' + String(e) + '（先在「设置」里连接 MQTT）', 'bad')
    return
  }
  // 事件可能被隐藏窗口节流错过：同时轮询后端缓存的 spawn 结果
  setSpawnNote('已发送，等待 Kaya 返回新会话…')
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 700))
    try {
      const res = await invoke('take_spawn_result')
      if (res && applySpawnResult(res as any)) return
    } catch { /* 忽略 */ }
  }
  if (spawnBtn().disabled) {
    spawnBtn().disabled = false
    setSpawnNote('未收到响应：Kaya 可能离线，或没放行 windows-client', 'bad')
  }
}

async function loadConfig() {
  const cfg: any = await invoke('get_config')
  ;($('cfg-broker') as HTMLInputElement).value = cfg.brokerUrl || ''
  ;($('cfg-user') as HTMLInputElement).value = cfg.username || ''
  ;($('cfg-pass') as HTMLInputElement).value = cfg.password || ''
  ;($('cfg-node') as HTMLInputElement).value = cfg.nodeId || ''
  ;($('cfg-alias') as HTMLInputElement).value = cfg.alias || ''
  ;($('cfg-target-node') as HTMLInputElement).value = cfg.targetNode || ''
  ;($('cfg-target-alias') as HTMLInputElement).value = cfg.targetAlias || ''
}

async function saveConfig() {
  const config = {
    brokerUrl: ($('cfg-broker') as HTMLInputElement).value.trim(),
    username: ($('cfg-user') as HTMLInputElement).value.trim(),
    password: ($('cfg-pass') as HTMLInputElement).value,
    nodeId: ($('cfg-node') as HTMLInputElement).value.trim(),
    alias: ($('cfg-alias') as HTMLInputElement).value.trim(),
    targetNode: ($('cfg-target-node') as HTMLInputElement).value.trim(),
    targetAlias: ($('cfg-target-alias') as HTMLInputElement).value.trim(),
  }
  try {
    await invoke('save_config', { config })
    $('cfg-note').textContent = '已保存，正在重连…'
  } catch (e) {
    $('cfg-note').textContent = '保存失败：' + String(e)
  }
}

function showTab(which: 'sessions' | 'settings') {
  $('tab-sessions').classList.toggle('hidden', which !== 'sessions')
  $('tab-settings').classList.toggle('hidden', which !== 'settings')
  $('tab-sessions-btn').classList.toggle('active', which === 'sessions')
  $('tab-settings-btn').classList.toggle('active', which === 'settings')
}

// ---------- 事件绑定 ----------
$('tab-sessions-btn').addEventListener('click', () => showTab('sessions'))
$('tab-settings-btn').addEventListener('click', () => showTab('settings'))
$('activate-btn').addEventListener('click', activate)
$('add-btn').addEventListener('click', addSession)
$('spawn-btn').addEventListener('click', () => void spawnChat())
$('cfg-save').addEventListener('click', () => void saveConfig())
void listen('open-settings', () => showTab('settings'))

// Kaya 回传的新会话信息（事件路径）
void listen('mqtt-spawn', (e: any) => {
  const p = e.payload as { session_id?: string; alias?: string; address?: string }
  if (!applySpawnResult(p || {})) {
    spawnBtn().disabled = false
    setSpawnNote('新会话创建失败（Kaya 未返回 sessionId / alias）', 'bad')
  }
})

// 连接状态显示：事件 + 打开时补查（事件只在连上那一刻发一次，窗口后开就收不到）
function applyStatus(st: { state?: string; detail?: string }) {
  const el = $('conn-note')
  if (!el) return
  const state = st?.state || 'unknown'
  if (state === 'connected') { el.textContent = 'MQTT 已连接'; el.className = 'conn-note on' }
  else if (state === 'receipt') { el.textContent = 'MQTT 已连接 · 回执 ' + (st.detail || ''); el.className = 'conn-note on' }
  else if (state === 'error') { el.textContent = 'MQTT 异常：' + (st.detail || ''); el.className = 'conn-note err' }
  else if (state === 'connecting') { el.textContent = '正在连接 MQTT…'; el.className = 'conn-note' }
  else if (state === 'idle') { el.textContent = 'MQTT 尚未启动连接'; el.className = 'conn-note err' }
  else { el.textContent = 'MQTT ' + state; el.className = 'conn-note' }
}

void listen('mqtt-status', (e: any) => applyStatus(e.payload))

async function refreshStatus() {
  try {
    const st: any = await invoke('mqtt_state')
    applyStatus(st)
    // 没连过就主动拉起一次（主窗口可能还没走到 connect）
    if (st?.state === 'idle') await invoke('connect').catch(() => {})
  } catch { /* 忽略 */ }
}

void refreshStatus()
window.addEventListener('focus', () => void refreshStatus())
setInterval(() => { void refreshStatus() }, 2500)

// Kaya 发来的消息
void listen('mqtt-message', (e: any) => {
  const m = e.payload as { text: string; session?: string }
  if (!m?.text) return
  const s = sessions.find((x) => x.key === activeKey)
  if (!s) return
  let all: Record<string, Msg[]> = {}
  try { all = JSON.parse(localStorage.getItem('kaya-pet-history') || '{}') } catch {}
  all[s.key] = [...(all[s.key] || []), { role: 'them', text: m.text, ts: Date.now() }].slice(-500)
  localStorage.setItem('kaya-pet-history', JSON.stringify(all))
  s.lastText = m.text.slice(0, 80); s.lastAt = Date.now(); save()
  renderList(); renderDetail()
})

installLinkHandler((url) => { void invoke('open_url', { url }) })

load(); renderList(); renderDetail(); void loadConfig()
