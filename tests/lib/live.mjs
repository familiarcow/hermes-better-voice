// Runs the REAL desktop/plugin.js under jsdom (Hermes's own copy) with a fake SDK, mic, backend and composer, so
// tests can press keys, speak and read the composer. Not a test itself: used by tests/gestures.mjs and
// tests/landing.mjs. PLUGIN_JS=<file> runs another plugin.js (to prove a test fails without its fix).
import { readFileSync, writeFileSync, mkdtempSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const file = process.env.PLUGIN_JS || join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'desktop', 'plugin.js')
const swap = (s, a, b) => {
  if (!s.includes(a)) throw new Error('harness: not in plugin.js: ' + a)
  return s.replace(a, b)
}
export const WARM = 900
let src = readFileSync(file, 'utf8')
src = swap(src, 'const WARM_MS = 30_000', `const WARM_MS = ${WARM}`)
src = swap(src, 'await sleep(left < 900 ? 200 : 700)', 'await sleep(20)') // poll faster than a real backend needs

const findJsdom = () => {
  const store = join(homedir(), '.hermes', 'hermes-agent', 'node_modules', '.pnpm')
  if (!existsSync(store)) return null
  const d = readdirSync(store).find(n => /^jsdom@/.test(n))
  return d ? join(store, d, 'node_modules', 'jsdom', 'package.json') : null
}
const pkg = process.env.JSDOM_PKG || findJsdom()
if (!pkg || !existsSync(pkg)) {
  console.log('SKIP: jsdom not found (set JSDOM_PKG to a jsdom package.json)')
  process.exit(0)
}
const { JSDOM } = createRequire(pkg)('jsdom')
export const sleep = ms => new Promise(r => setTimeout(r, ms))
let ok = true
export const eq = (name, got, want) => {
  const pass = JSON.stringify(got) === JSON.stringify(want)
  ok &&= pass
  console.log(pass ? 'PASS' : 'FAIL', name, pass ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
}
export const done = () => {
  console.log(ok ? 'ALL PASS' : 'SOME FAILED')
  process.exit(ok ? 0 : 1)
}

const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://hermes.local/', pretendToBeVisual: true })
const G = globalThis
for (const k of ['window', 'document', 'navigator', 'location', 'HTMLElement', 'HTMLButtonElement', 'Element', 'Node', 'NodeFilter', 'MutationObserver', 'CustomEvent', 'Event', 'KeyboardEvent', 'MouseEvent', 'StorageEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'URLSearchParams'])
  Object.defineProperty(G, k, { value: k === 'window' ? window : window[k], configurable: true, writable: true })
G.CSS = window.CSS || { escape: v => String(v).replace(/["\\]/g, '\\$&') }
G.PointerEvent = window.PointerEvent || class extends window.MouseEvent {}
G.matchMedia = window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })

// ── fake mic ──
const node = () => ({ connect() {}, disconnect() {}, gain: { value: 1 }, fftSize: 512, frequencyBinCount: 256, getByteFrequencyData() {}, getFloatTimeDomainData() {}, getByteTimeDomainData() {} })
class FakeAC {
  state = 'running'
  sampleRate = 16000
  destination = node()
  currentTime = 0
  constructor() {
    if (env.acFails) throw new Error('too many contexts')
  }
  resume() { return Promise.resolve() }
  close() { return Promise.resolve() }
  createMediaStreamSource() { return node() }
  createAnalyser() { return node() }
  createGain() { return node() }
  createScriptProcessor() { return (env.proc = { ...node(), onaudioprocess: null }) }
  createOscillator() { return { ...node(), frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, start() {}, stop() {} } }
  createBiquadFilter() { return { ...node(), frequency: { value: 0 }, Q: { value: 0 } } }
}
G.AudioContext = window.AudioContext = FakeAC
// the world a scenario can change: texts = what the backend hears, take by take
export const env = {}
const reset = () =>
  Object.assign(env, { proc: null, acFails: false, gumDelay: 0, mics: new Set(), texts: [], takes: new Map(), rest: null, owner: { connectionId: 'local', profile: 'default' }, bar: null, chat: { a: 'rA', s: 'sA' }, busy: {}, drafts: {}, sent: [], calls: [], posts: [], toasts: [] })
reset()
let gum = 0
Object.defineProperty(window.navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => {
  const id = ++gum
  const { mics } = env
  if (env.gumDelay) await sleep(env.gumDelay)
  mics.add(id)
  const tr = { stop: () => mics.delete(id), onended: null }
  return { getTracks: () => [tr], getAudioTracks: () => [tr] }
} } })

// ── fake composer: Hermes's plain-text rules (rich-editor.ts composerPlainText), <br> = newline ──
Object.defineProperty(window.HTMLElement.prototype, 'isContentEditable', { configurable: true, get() { return !!this.closest('[contenteditable="true"]') } })
Object.defineProperty(window.HTMLElement.prototype, 'getClientRects', { configurable: true, value: () => [{}] })
const composer = target => `<div data-composer-target="${target}"><form onsubmit="return false"><div data-lw-bar></div><div contenteditable="true" tabindex="0"></div>
  <button type="button" class="portal-composer-mic" aria-label="Voice dictation" data-dictation="off" data-state="closed"><svg></svg></button><button type="submit" aria-label="Send"></button></form></div>`
window.document.body.innerHTML = `<main id="page" tabindex="-1"></main>${composer('main')}`
export const box = document.querySelector('[contenteditable]')
export const micB = document.querySelector('.portal-composer-mic')
export const sendB = document.querySelector('button[type="submit"]')
export const page = document.querySelector('#page')
const plain = n => (n.nodeType === 3 ? n.nodeValue : n.dataset?.refText || (n.tagName === 'BR' ? '\n' : [...n.childNodes].map(plain).join('')))
export const text = () => plain(box)
export const setText = (s, caret = null) => {
  box.textContent = ''
  s.split('\n').forEach((l, i) => {
    if (i) box.append(document.createElement('br'))
    if (l) box.append(document.createTextNode(l))
  })
  if (caret !== null) setCaret(caret)
}
const point = off => {
  let i = 0
  for (const c of box.childNodes) {
    const len = plain(c).length
    if (c.nodeType === 3 && off <= len) return [c, off]
    if (off <= 0) return [box, i]
    off -= len
    i++
  }
  return [box, i]
}
export const setCaret = (start, end = start) => {
  box.focus()
  const r = document.createRange()
  r.setStart(...point(start))
  r.setEnd(...point(end))
  const s = window.getSelection()
  s.removeAllRanges()
  s.addRange(r)
}
export const input = () => box.dispatchEvent(new window.Event('input', { bubbles: true }))
document.execCommand = (cmd, _, arg) => {
  const s = window.getSelection()
  if (!s.rangeCount) return false
  const r = s.getRangeAt(0)
  if (cmd === 'delete' && r.collapsed) {
    if (r.startContainer.nodeType !== 3 || !r.startOffset) return false
    r.setStart(r.startContainer, r.startOffset - 1)
  }
  r.deleteContents()
  if (cmd === 'insertText') {
    const t = document.createTextNode(arg)
    r.insertNode(t)
    r.setStart(t, arg.length)
    r.collapse(true)
  }
  input()
  return true
}
const here = id => id === (env.chat.a ?? 'new') || (!!env.chat.s && id === env.chat.s)
const draftId = id => (/^s/.test(id) ? 'r' + id.slice(1) : id)
G.__host = {
  notify: o => env.toasts.push(o?.message || o),
  navigate() {},
  composer: {
    getDraft: async id => (here(id) ? text() : (env.drafts[draftId(id)] ?? null)),
    setDraft: async (id, s) => (here(id) ? (setText(s, s.length), true) : false),
    insertText: async (id, t) => {
      if (!here(id ?? 'new')) return false
      const base = text().trimEnd()
      const now = base + (base ? ' ' : '') + t
      setText(now, now.length) // Hermes leaves the caret after it
      return true
    },
    submit: (id, t) => here(id) && (env.sent.push([env.chat.a, t]), true)
  },
  profileRoutes: async () => [{ connectionId: 'local', profile: 'default' }],
  requestProfile: async (_, method, p) => (method === 'prompt.submit' && env.sent.push([p.session_id, p.text]), { ok: true, status: 'queued' }),
  state: {}
}
const subs = new Set()
const atom = get => ({ get, listen: f => (subs.add(f), () => subs.delete(f)) })
G.__host.state = {
  focusedSessionOwner: atom(() => env.owner),
  focusedSessionId: atom(() => env.chat.a),
  activeSessionId: atom(() => env.chat.a),
  focusedStoredSessionId: atom(() => env.chat.s),
  profile: atom(() => env.owner.profile),
  connectionId: atom(() => 'local'),
  busy: atom(() => !!env.busy[env.chat.a]),
  busyBySession: atom(() => env.busy)
}
// open another chat, as Hermes does: its composer shows that chat's draft. become: the fresh draft got its id
export const goChat = async (a, s, { become = false } = {}) => {
  if (!become) env.drafts[env.chat.a] = text()
  env.chat = { a, s }
  if (!become) setText(env.drafts[a] || '')
  for (const f of [...subs]) f()
  await sleep(340)
}

const strip = s =>
  s
    .replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, `
const atom = v => { let x = v; const l = new Set(); return { get: () => x, set: n => { x = n; l.forEach(f => f(n)) }, listen: f => (l.add(f), () => l.delete(f)), subscribe: f => (l.add(f), f(x), () => l.delete(f)) } }
const Button = 'Button', ListRow = 'ListRow', SegmentedControl = 'SegmentedControl', ToggleRow = 'ToggleRow'
const PALETTE_AREA = 'palette', SETTINGS_PLUGINS_AREA = 'settings.plugins'
const host = globalThis.__host
const pluginSettingsHref = id => '/settings/plugins/' + id
const useValue = a => a?.get?.()
`)
    .replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect = () => {}, useRef = v => ({ current: v }), useState = v => [v === null ? "main" : v, () => {}]\n') // null: the composer VoiceBar sits in
    .replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx = (type, props) => ({ type, props: props || {} }), jsxs = jsx\n')
const out = join(mkdtempSync(join(tmpdir(), 'bv-live-')), 'plugin.mjs')
writeFileSync(out, strip(src))
const plugin = await import(pathToFileURL(out).href)

const backend = async (path, opts = {}) => {
  const method = opts.method || 'GET'
  env.calls.push(`${method} ${path}`)
  const r = env.rest && (await env.rest(path, opts))
  if (r) return r
  if (path === '/health') return { ok: true, worker: 'warm' }
  if (path === '/takes' && method === 'POST') {
    if (!env.takes.has(opts.body.take_id)) env.takes.set(opts.body.take_id, { text: null, ended: false })
    return { state: 'recording' }
  }
  const [, id, what] = /^\/takes\/([\w-]+)(?:\/(\w+))?/.exec(path) || []
  const t = env.takes.get(id)
  if (what === 'audio') env.posts.push(opts.upload.bytes.byteLength)
  if (what === 'end') t.ended = true
  if (t?.ended && !what && method === 'GET') {
    if (t.text === null) {
      if (env.hold) return { state: 'processing' }
      t.text = env.texts.length ? env.texts.shift() : 'hello there my friend again'
    }
    return { state: 'done', text: t.text }
  }
  return { ok: true, state: 'processing' }
}
const BASE = { beeps: false, handsFree: false, hfMicTap: true, livePreview: false, holdDelayMs: 250, autoSend: false, sendAttachments: false, removeFillers: false }
// one scenario: a fresh plugin instance
export const run = async (name, settings, fn) => {
  reset()
  env.hold = false
  setText('')
  window.getSelection().removeAllRanges()
  const store = { settings: { ...BASE, ...settings } }
  const offs = []
  const timers = []
  const track = (id, clear) => (timers.push(() => clear(id)), id)
  plugin.default.register({
    source: 'plugin:better-voice',
    storage: { get: (k, d) => store[k] ?? d, set: (k, v) => (store[k] = v) },
    rest: backend,
    addEventListener: (t, type, f, o) => {
      t.addEventListener(type, f, o)
      const off = () => t.removeEventListener(type, f, o)
      offs.push(off)
      return off
    },
    setInterval: (f, ms) => track(setInterval(f, ms), clearInterval),
    setTimeout: (f, ms) => {
      const id = track(setTimeout(f, ms), clearTimeout)
      return () => clearTimeout(id) // Hermes returns a stop function, not an id
    },
    register: c => c.id === 'bar' && (env.bar = c.render),
    registerSettingsPage() {},
    onDispose: f => offs.push(f),
    onEvent: () => () => {},
    os: { writeClipboard: async () => true }
  })
  const dispose = () => {
    for (const off of offs.splice(0).reverse()) off()
    for (const t of timers.splice(0)) t()
  }
  const setPrefs = patch => {
    store.settings = { ...store.settings, ...patch }
    window.dispatchEvent(new window.StorageEvent('storage', { key: 'hermes.plugin.better-voice.settings', newValue: '1' }))
  }
  await sleep(30)
  try {
    await fn({ dispose, setPrefs })
  } catch (e) {
    eq(name + ': ' + e.stack, 'threw', 'ok')
  }
  dispose()
  await sleep(20)
}

// ── hands ──
export const state = () => document.querySelector('[data-composer-target="main"]').dataset.lwSt || null
export const key = (type, code, o = {}, el = box) => {
  const e = new window.KeyboardEvent(type, { code, key: code === 'Space' ? ' ' : code, bubbles: true, cancelable: true, ...o })
  el.dispatchEvent(e)
  return e
}
export const fire = (el, type, o = {}) => {
  const e = new (type.startsWith('pointer') ? G.PointerEvent : window.MouseEvent)(type, { bubbles: true, cancelable: true, button: 0, detail: 1, ...o })
  el.dispatchEvent(e)
  return e
}
export const tapMic = async () => {
  fire(micB, 'pointerdown')
  await sleep(30)
  fire(micB, 'pointerup')
  fire(micB, 'click')
  await sleep(30)
}
export const speak = async (ms, amp = 0.3) => {
  const n = Math.ceil(ms / 64)
  for (let i = 0; i < n; i++) {
    const f = new Float32Array(1024)
    for (let j = 0; j < 1024; j++) f[j] = amp * Math.sin(j * 0.3)
    env.proc?.onaudioprocess?.({ inputBuffer: { getChannelData: () => f } })
    await sleep(4)
  }
}
export const quiet = ms => speak(ms, 0.001)
export const takesStarted = () => env.calls.filter(c => c === 'POST /takes').length
// hold Space, say something, let go (a push-to-talk take)
export const dictate = async (ms = 800, el = box) => {
  key('keydown', 'Space', {}, el)
  await sleep(400)
  await speak(ms)
  key('keyup', 'Space', {}, el)
}
export const until = async (f, ms = 4000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (f()) return true
    await sleep(20)
  }
  return false
}

// what the row above the composer (VoiceBar) shows now, as plain nodes
export const barNodes = () => {
  const out = []
  const walk = n => {
    if (Array.isArray(n)) return n.forEach(walk)
    if (!n || typeof n !== 'object') return
    out.push(n)
    walk(n.props.children)
  }
  const el = env.bar()
  walk(el.type(el.props).props.children)
  return out
}
