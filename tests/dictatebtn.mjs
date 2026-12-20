// "Better Voice replaces Hermes's voice controls" (fix-dictatebtn): the Portal composer's Dictate button and Hermes's
// dictation shortcut (composer.dictate, ⌃⇧D) are Better Voice's toggle; Hermes's voice menus carry Better Voice's
// rows (Hands-free, Spoken replies, engine status, settings); Hermes's duplicates are hidden; the setting off
// restores everything stock. Runs the REAL desktop/plugin.js under jsdom (Hermes's own jsdom from its pnpm store)
// with stubbed SDK/React imports, a fake mic and a fake backend, and fake "stock" listeners standing in for React
// (a bubble click listener) and Hermes's dictation bus (a window listener for 'hermes:composer-dictation').
// It also runs the pre-change plugin.js (git HEAD of lower-audio, 094b8d5) to prove the test tells them apart.
// Usage: node tests/dictatebtn.mjs
import { readFileSync, writeFileSync, mkdtempSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')

// ── jsdom (Hermes's checkout ships one; skip cleanly when it is not there) ──
const findJsdom = () => {
  const store = join(homedir(), '.hermes', 'hermes-agent', 'node_modules', '.pnpm')
  if (!existsSync(store)) return null
  const d = readdirSync(store).find(n => /^jsdom@/.test(n))
  return d ? join(store, d, 'node_modules', 'jsdom', 'package.json') : null
}
const jsdomPkg = process.env.JSDOM_PKG || findJsdom()
if (!jsdomPkg || !existsSync(jsdomPkg)) {
  console.log('SKIP dictatebtn: jsdom not found (set JSDOM_PKG to a jsdom package.json)')
  process.exit(0)
}
const { JSDOM } = createRequire(jsdomPkg)('jsdom')

let ok = true
const eq = (name, got, want) => {
  const pass = JSON.stringify(got) === JSON.stringify(want)
  ok &&= pass
  console.log(pass ? 'PASS' : 'FAIL', name, pass ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'https://hermes.local/', pretendToBeVisual: true })
const { window } = dom
const G = globalThis
for (const k of ['window', 'document', 'navigator', 'location', 'HTMLElement', 'HTMLButtonElement', 'Element', 'Node', 'MutationObserver', 'CustomEvent', 'Event', 'KeyboardEvent', 'MouseEvent', 'StorageEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'URLSearchParams']) {
  try {
    Object.defineProperty(G, k, { value: k === 'window' ? window : window[k], configurable: true, writable: true })
  } catch {
    /* read-only in this node */
  }
}
G.CSS = window.CSS || { escape: v => String(v).replace(/["\\]/g, '\\$&') }
G.PointerEvent = window.PointerEvent || class extends window.MouseEvent {}
G.matchMedia = window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
// a fake mic: getUserMedia + an AudioContext with a ScriptProcessor (never fires: no audio, no posts needed)
const fakeNode = () => ({ connect() {}, disconnect() {}, gain: { value: 1 }, fftSize: 512, frequencyBinCount: 256, getByteFrequencyData() {}, getFloatTimeDomainData() {}, getByteTimeDomainData() {} })
class FakeAC {
  constructor() {
    this.state = 'running'
    this.sampleRate = 16000
    this.destination = fakeNode()
    this.currentTime = 0
  }
  resume() { return Promise.resolve() }
  close() { return Promise.resolve() }
  createMediaStreamSource() { return fakeNode() }
  createAnalyser() { return fakeNode() }
  createGain() { return fakeNode() }
  createScriptProcessor() { return { ...fakeNode(), onaudioprocess: null } }
  createOscillator() { return { ...fakeNode(), frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, start() {}, stop() {} } }
  createBiquadFilter() { return { ...fakeNode(), frequency: { value: 0 }, Q: { value: 0 } } }
}
G.AudioContext = window.AudioContext = FakeAC
let gum = 0
Object.defineProperty(window.navigator, 'mediaDevices', {
  value: { getUserMedia: async () => (gum++, { getTracks: () => [{ stop() {} }], getAudioTracks: () => [{ stop() {}, onended: null }] }) },
  configurable: true
})

// ── the page: two composers (main + a tile), Portal controls in each ──
const portalComposer = (target, label) => `
  <div data-composer-target="${target}"><form>
    <div data-lw-bar></div>
    <div contenteditable="true"></div>
    <div class="portal-composer-voice">
      <button type="button" class="portal-composer-mic" aria-label="${label}" aria-pressed="false" data-dictation="off" data-state="closed"><svg></svg></button>
      <button type="button" class="portal-composer-voice-toggle" id="opts-${target}" aria-label="Voice options"></button>
      <button type="button" class="portal-composer-more" id="more-${target}" aria-label="More"></button>
      <button type="button" class="portal-composer-talk" aria-label="Mit Hermes sprechen"></button>
    </div>
  </form></div>`
window.document.body.innerHTML = portalComposer('main', 'Diktieren') + portalComposer('tile-2', '口述')
const micOf = t => document.querySelector(`[data-composer-target="${t}"] .portal-composer-mic`)
const stOf = t => document.querySelector(`[data-composer-target="${t}"]`).dataset.lwSt || null

// "stock": React's root listener (bubble) and Hermes's dictation bus subscriber (bubble, on window)
let stockClicks = 0
let stockDictation = 0
document.addEventListener('click', e => {
  if (e.target.closest?.('.portal-composer-mic')) stockClicks++
})

// ── load a copy of plugin.js as a module with the SDK / React imports stubbed ──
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
    .replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect = () => {}, useRef = v => ({ current: v }), useState = v => [v, () => {}]\n')
    .replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx = () => null, jsxs = () => null\n')
const dir = mkdtempSync(join(tmpdir(), 'bv-dictatebtn-'))
let n = 0
const load = async code => {
  const f = join(dir, `plugin${++n}.mjs`)
  writeFileSync(f, strip(code))
  return import(pathToFileURL(f).href)
}
const navs = []
G.__host = {
  notify: () => {},
  navigate: href => navs.push(href),
  state: {
    focusedSessionOwner: { get: () => ({ connectionId: 'local', profile: 'default' }) },
    focusedSessionId: { get: () => 'rA', listen: () => () => {} },
    focusedStoredSessionId: { get: () => 'sA', listen: () => () => {} },
    profile: { get: () => 'default' },
    connectionId: { get: () => 'local' },
    busy: { get: () => false },
    busyBySession: { get: () => ({}) }
  }
}
// one plugin instance: its ctx, a settings store and a backend that answers health (and takes) as told
const start = async (code, { settings, healthy = true } = {}) => {
  const store = { settings: settings ? { ...settings } : undefined }
  const offs = []
  const timers = []
  const calls = []
  const ctx = {
    source: 'plugin:better-voice',
    storage: { get: (k, d) => (k in store && store[k] !== undefined ? store[k] : d), set: (k, v) => (store[k] = v) },
    rest: async (path, opts = {}) => {
      calls.push([opts.method || 'GET', path])
      if (path === '/health') {
        if (!healthy) throw new Error('404 Plugin not found')
        return { ok: true, worker: 'warm', turbo: 'loaded', final: 'mlx-whisper' }
      }
      if (path === '/takes' && opts.method === 'POST') return { take_id: opts.body?.take_id, live: true, state: 'recording' }
      if (/\/end$/.test(path)) return { state: 'processing' }
      return { ok: true, state: 'processing', have: 0 }
    },
    addEventListener: (t, type, fn, o) => {
      t.addEventListener(type, fn, o)
      const off = () => t.removeEventListener(type, fn, o)
      offs.push(off)
      return off
    },
    setInterval: (fn, ms) => (timers.push(setInterval(fn, ms)), timers[timers.length - 1]),
    setTimeout: (fn, ms) => (timers.push(setTimeout(fn, ms)), timers[timers.length - 1]),
    register: () => {},
    registerSettingsPage: () => {},
    onDispose: fn => offs.push(fn),
    onEvent: () => () => {},
    os: { writeClipboard: async () => true }
  }
  const m = await load(code)
  m.default.register(ctx)
  await sleep(30) // health answers
  return {
    m,
    store,
    calls,
    dispose: () => {
      for (const off of offs.splice(0).reverse()) {
        try {
          off()
        } catch {
          /* ignore */
        }
      }
      timers.forEach(t => (clearInterval(t), clearTimeout(t)))
    },
    // settings changed "in another window": the storage event path (the plugin re-reads ctx.storage)
    setPrefs: patch => {
      store.settings = { ...store.settings, ...patch }
      window.dispatchEvent(new window.StorageEvent('storage', { key: 'hermes.plugin.better-voice.settings', newValue: '1' }))
    }
  }
}
const fire = (el, type, o = {}) => {
  const Ctor = type.startsWith('pointer') ? G.PointerEvent : window.MouseEvent
  const e = new Ctor(type, { bubbles: true, cancelable: true, button: 0, detail: 1, ...o })
  el.dispatchEvent(e)
  return e
}
const tap = async (el, holdMs = 30) => {
  const d = fire(el, 'pointerdown')
  await sleep(holdMs)
  fire(el, 'pointerup')
  fire(el, 'click', { detail: 1 })
  await sleep(30)
  return d
}
const keyboardPress = async el => {
  fire(el, 'click', { detail: 0 })
  await sleep(30)
}
const shortcut = async target => {
  window.dispatchEvent(new window.CustomEvent('hermes:composer-dictation', { detail: { target } }))
  await sleep(30)
}

const BASE = { beeps: false, handsFree: false, hfMicTap: true, livePreview: false, holdDelayMs: 250 }

// ── 1. the pure helpers ──
{
  const m = await load(src)
  const mk = h => {
    const w = document.createElement('div')
    w.innerHTML = h
    document.body.appendChild(w)
    return w
  }
  const w = mk(`<div data-composer-target="x">
      <button class="portal-composer-mic" aria-label="Dictate">a</button>
      <button data-dictation="on" aria-label="Turn off dictation">b</button>
      <button class="portal-composer-mic" aria-label="Diktieren">c</button>
      <button class="portal-composer-mic" aria-label="Dicter">d</button>
      <button class="portal-composer-mic" aria-label="ディクテーション">e</button>
      <div class="portal-composer-mic">f</div>
      <button aria-label="Voice dictation">g</button>
    </div>
    <button class="portal-composer-mic" aria-label="Dictate">outside</button>`)
  const bs = [...w.querySelectorAll('button, div.portal-composer-mic')]
  eq('Dictate button matched by class/data-dictation in every language (en, off-label, de, fr, ja)', bs.slice(0, 5).map(m.isDictateBtn), [true, true, true, true, true])
  eq('not a button / the classic mic / outside a composer: not the Dictate button', [m.isDictateBtn(bs[5]), m.isDictateBtn(bs[6]), m.isDictateBtn(bs[7])], [false, false, false])
  w.remove()
  eq('engine line: warm', m.engineLine({ ok: true, worker: 'warm', turbo: 'cold', final: 'mlx-whisper' }, { healthy: true }), 'Engine: warm · mlx-whisper')
  eq('engine line: loading while a take waits on a cold engine', m.engineLine({ worker: 'cold', turbo: 'cold', final: 'none' }, { healthy: true, busy: true }), 'Engine: loading…')
  eq('engine line: unloaded', m.engineLine({ worker: 'cold', turbo: 'cold' }, { healthy: true }), 'Engine: unloaded (loads on first use)')
  eq('engine line: server off', m.engineLine(null, { serverOff: true }), 'Better Voice is off on the Hermes server')
  eq('engine line: not connected', m.engineLine(null, {}), 'Engine: not connected')
  eq('tooltip: idle, plain', m.dictateTip(null, {}), 'Better Voice: tap to dictate, hold to talk')
  eq('tooltip: idle, mic tap starts hands-free', m.dictateTip(null, { handsFree: true, micTap: true }), 'Better Voice: tap for hands-free, hold to talk')
  eq('tooltip: hands-free on', m.dictateTip('hf', {}), 'Better Voice hands-free: tap to stop')
}

// ── 2. the pre-change plugin does NOT own the Portal Dictate button (the test discriminates) ──
{
  const old = spawnSync('git', ['-C', root, 'show', '094b8d5:desktop/plugin.js'], { encoding: 'utf8' })
  if (old.status === 0 && old.stdout) {
    const p = await start(old.stdout, { settings: BASE })
    stockClicks = 0
    await tap(micOf('main'))
    eq('before this change: a tap on Dictate reaches Hermes (stock dictation)', stockClicks, 1)
    eq('before this change: Better Voice did not record', stOf('main'), null)
    p.dispose()
  } else console.log('SKIP pre-change comparison (git show 094b8d5 failed)')
}

// ── 3. this plugin, defaults (replaceVoice on, hands-free off) ──
let stockBus = null
const p = await start(src, { settings: BASE })
stockBus = () => stockDictation++
window.addEventListener('hermes:composer-dictation', stockBus) // Hermes subscribes after the plugin loaded
await sleep(450) // one tagging tick
const mic = micOf('main')
eq('default: replaceVoice on, saved', p.store.settings.replaceVoice, true)
eq('Dictate button tagged as Better Voice\'s mic', [mic.hasAttribute('data-lw-mic'), mic.hasAttribute('data-lw-dictate')], [true, true])
eq('its accessible name says Better Voice', mic.getAttribute('aria-label'), 'Better Voice: tap to dictate, hold to talk')
eq('the voice-conversation button is hidden by class, any language', document.documentElement.hasAttribute('data-lw-hide-voice'), true)

stockClicks = 0
// tap = toggle on
let d = await tap(mic)
eq('tap: pointerdown is eaten (stock never sees it)', d.defaultPrevented, true)
eq('tap: Better Voice records in THIS composer only', [stOf('main'), stOf('tile-2')], ['recording', null])
eq('tap: the button reads pressed', mic.getAttribute('aria-pressed'), 'true')
eq('tap: tooltip says how to stop', mic.getAttribute('aria-label'), 'Better Voice: tap to stop')
// tap again = off
await tap(mic)
eq('second tap: recording stopped', stOf('main') === 'recording', false)
eq('second tap: not pressed', mic.getAttribute('aria-pressed'), 'false')
await sleep(50)
// hold = push-to-talk
fire(mic, 'pointerdown')
await sleep(40)
eq('hold: records while held', stOf('main'), 'recording')
await sleep(300)
fire(mic, 'pointerup')
fire(mic, 'click', { detail: 1 })
await sleep(30)
eq('hold: release stops it', stOf('main') === 'recording', false)
await sleep(50)
// keyboard (Enter/Space on the focused button: click with detail 0) = toggle
await keyboardPress(mic)
eq('keyboard: starts', stOf('main'), 'recording')
await keyboardPress(mic)
eq('keyboard: stops', stOf('main') === 'recording', false)
await sleep(50)
// Hermes's dictation shortcut, for the tile composer
await shortcut('tile-2')
eq('⌃⇧D (composer.dictate): Better Voice records in the composer Hermes addressed', [stOf('main') === 'recording', stOf('tile-2')], [false, 'recording'])
await shortcut('tile-2')
eq('⌃⇧D again: stops', stOf('tile-2') === 'recording', false)
eq('stock dictation never ran: no click reached React, no bus event reached Hermes', [stockClicks, stockDictation], [0, 0])
await sleep(50)

// ── 4. hands-free: Settings has it on and "Mic tap starts hands-free" ──
p.setPrefs({ handsFree: true, hfMicTap: true })
await sleep(30)
eq('hands-free on in Settings: idle tooltip', mic.getAttribute('aria-label'), 'Better Voice: tap for hands-free, hold to talk')
await tap(mic)
await sleep(50)
eq('tap: hands-free on in this composer (red while the first take records)', ['hf', 'recording'].includes(stOf('main')) && stOf('tile-2') === null, true)
eq('hands-free: tooltip says how to stop', mic.getAttribute('aria-label'), 'Better Voice hands-free: tap to stop')
eq('hands-free: pressed', mic.getAttribute('aria-pressed'), 'true')
await tap(mic)
await sleep(30)
eq('tap again: hands-free off', ['hf', 'recording'].includes(stOf('main')), false)
p.setPrefs({ handsFree: false })
await sleep(30)

// ── 5. the voice menus ──
// Radix opens a menu on the trigger's pointerdown and mounts it in a fresh <body> portal
const addMenu = (html, trigId) => {
  const trig = document.getElementById(trigId)
  if (trig) fire(trig, 'pointerdown')
  const portal = document.createElement('div')
  portal.innerHTML = `<div role="menu" aria-labelledby="${trigId}">${html}</div>`
  document.body.appendChild(portal)
  return portal
}
// the Portal split ▾ (portal-voice-options-menu.tsx), German UI
let rowSelects = 0
const optsPortal = addMenu(
  `<div role="menuitemcheckbox" class="row portal-composer-voice-row" aria-checked="true"><span class="sw portal-composer-switch"></span><span><span>Aktivierungswort</span><span class="portal-composer-voice-hint">Sag „Hey Hermes“</span></span></div>
   <div role="menuitemcheckbox" class="row portal-composer-voice-row" aria-checked="false" id="speak"><span class="sw portal-composer-switch"></span><span>Antworten vorlesen</span></div>
   <div role="separator"></div>
   <div class="portal-composer-voice-note" role="note">Anrufe: Sprachkette</div>
   <div role="menuitem" class="row">Spracheinstellungen ›</div>`,
  'opts-main'
)
optsPortal.querySelector('#speak').addEventListener('click', () => rowSelects++) // Radix's own select
await sleep(30)
const om = optsPortal.firstElementChild
const kinds = [...om.children].map(c => c.getAttribute('data-lw-row') || c.getAttribute('data-lw-over') || (c.hasAttribute('data-lw-hide') ? 'hidden' : c.getAttribute('role')))
eq('▾ menu: wake word (Hermes), Hands-free, Spoken replies, status, Better Voice settings; call-kind hidden', kinds, ['menuitemcheckbox', 'hf', 'speak', 'status', 'settings', 'separator', 'hidden', 'menuitem'])
eq('▾ menu: status line', om.querySelector('[data-lw-row="status"]').textContent, 'Engine: warm · mlx-whisper')
const speakRow = om.querySelector('#speak')
eq('▾ menu: "Read replies aloud" shows Better Voice\'s Spoken replies (off)', [speakRow.querySelector('.lw-ov .lw-mtxt, .lw-mtxt')?.firstChild?.textContent, speakRow.getAttribute('aria-checked')], ['Spoken replies', 'false'])
eq('▾ menu: rows use Hermes\'s switch (Portal look)', !!speakRow.querySelector(':scope > .sw.portal-composer-switch.lw-ov'), true)
fire(speakRow, 'click')
await sleep(20)
eq('click Spoken replies: Better Voice\'s setting on, Hermes\'s row never selected', [p.store.settings.speakReplies, rowSelects, speakRow.getAttribute('aria-checked')], [true, 0, 'true'])
fire(speakRow, 'click')
await sleep(20)
eq('click again: off', p.store.settings.speakReplies, false)
const hfRowEl = om.querySelector('[data-lw-row="hf"]')
fire(hfRowEl, 'click')
await sleep(60)
eq('click Hands-free (feature off in Settings): turns the feature on and starts it in that composer', [p.store.settings.handsFree, ['hf', 'recording'].includes(stOf('main')), hfRowEl.getAttribute('aria-checked')], [true, true, 'true'])
fire(hfRowEl, 'click')
await sleep(30)
eq('click Hands-free again: stops', [['hf', 'recording'].includes(stOf('main')), hfRowEl.getAttribute('aria-checked')], [false, 'false'])
fire(om.querySelector('[data-lw-row="settings"]'), 'click')
eq('Better Voice settings row opens the plugin settings', navs.at(-1), '/settings/plugins/better-voice')
optsPortal.remove()
// the Portal "…" menu
const morePortal = addMenu(
  `<div role="menuitem">Modell</div><div role="separator"></div>
   <div role="menuitemcheckbox" aria-checked="false">Aktivierungswort</div>
   <div role="menuitemcheckbox" aria-checked="true" id="speak2">Antworten vorlesen</div>
   <div role="menuitem">Spracheinstellungen</div>`,
  'more-main'
)
await sleep(30)
eq('"…" menu: Read replies aloud rerouted, Hands-free above it', [!!morePortal.querySelector('#speak2[data-lw-over="speak"]'), morePortal.querySelector('#speak2').previousElementSibling?.getAttribute('data-lw-row')], [true, 'hf'])
eq('"…" menu: the row shows Better Voice\'s state, not Hermes\'s', morePortal.querySelector('#speak2').getAttribute('aria-checked'), 'false')
morePortal.remove()
// the folded classic "Voice" menu (HUD): [Start voice conversation, engine rows, dictation, read aloud, wake word]
const hud = document.createElement('div')
hud.innerHTML = `<div data-composer-target="hud"><form><div data-lw-bar></div><button id="vtrig" aria-label="Voice" aria-haspopup="menu">v</button></form></div>`
document.body.appendChild(hud)
const foldPortal = addMenu(
  `<div role="menuitem" id="startvoice">Start voice conversation</div><div role="separator"></div>
   <div class="label">Voice engine</div><div role="group"><div role="menuitemradio">Auto</div></div><div role="separator"></div>
   <div role="menuitemcheckbox">Voice dictation</div>
   <div role="menuitemcheckbox" id="speak3">Read replies aloud</div>
   <div role="menuitemcheckbox">Wake word</div>`,
  'vtrig'
)
await sleep(30)
const fm = foldPortal.firstElementChild
eq('folded menu: voice-conversation start + its engine rows hidden', [...fm.children].slice(0, 5).every(c => c.hasAttribute('data-lw-hide')), true)
eq('folded menu: dictation row kept, then Hands-free, Spoken replies, status, settings, wake word', [...fm.children].slice(5).map(c => c.getAttribute('data-lw-row') || c.getAttribute('data-lw-over') || c.textContent), ['Voice dictation', 'hf', 'speak', 'status', 'settings', 'Wake word'])
eq('folded menu: its trigger shows Better Voice state (data-lw-vtrig)', document.getElementById('vtrig').hasAttribute('data-lw-vtrig'), true)
eq('folded menu rows: classic look (check mark, no Portal switch)', [!!fm.querySelector('#speak3 .lw-chk'), !!fm.querySelector('#speak3 .portal-composer-switch')], [true, false])
// the classic fan (VoiceFan): hub = the classic mic, discs [Read replies aloud, wake word]
hud.querySelector('form').insertAdjacentHTML('beforeend', '<button aria-label="Voice dictation" aria-haspopup="true" aria-expanded="true">m</button>')
await sleep(450)
fire(hud.querySelector('button[aria-label="Voice dictation"]'), 'pointerover') // the fan opens on hover
const fan = document.createElement('div')
fan.innerHTML = '<div role="group" aria-label="Voice"><button aria-label="Read replies aloud" aria-pressed="false">s</button><button aria-label="Wake word" aria-pressed="true">w</button></div>'
document.body.appendChild(fan)
await sleep(30)
const disc = fan.querySelector('button')
eq('fan: speaker disc rerouted to Spoken replies; wake disc untouched', [disc.hasAttribute('data-lw-speak'), fan.querySelectorAll('button')[1].hasAttribute('data-lw-speak')], [true, false])
fire(disc, 'click')
await sleep(20)
eq('fan disc click: Spoken replies on, pressed', [p.store.settings.speakReplies, disc.getAttribute('aria-pressed')], [true, 'true'])
fire(disc, 'click')
await sleep(20)
eq('the Dictate button\'s accessible name follows Settings (hands-free was turned on from the menu)', mic.getAttribute('aria-label'), 'Better Voice: tap for hands-free, hold to talk')

// ── 6. setting off: everything stock again ──
const menuAgain = addMenu(
  `<div role="menuitemcheckbox" class="portal-composer-voice-row" aria-checked="false">Aktivierungswort</div>
   <div role="menuitemcheckbox" class="portal-composer-voice-row" aria-checked="true" id="speak4">Antworten vorlesen</div>`,
  'opts-main'
)
await sleep(30)
eq('rerouted row shows Better Voice\'s state (off) over Hermes\'s (on)', menuAgain.querySelector('#speak4').getAttribute('aria-checked'), 'false')
p.setPrefs({ replaceVoice: false })
await sleep(450)
eq('off: Dictate button untagged, its own name back', [mic.hasAttribute('data-lw-mic'), mic.hasAttribute('data-lw-dictate'), mic.getAttribute('aria-label')], [false, false, 'Diktieren'])
eq('off: menu rows removed, Hermes\'s row its own again (its checked state back)', [menuAgain.querySelectorAll('[data-lw-row]').length, menuAgain.querySelector('#speak4').hasAttribute('data-lw-over'), menuAgain.querySelectorAll('.lw-ov').length, menuAgain.querySelector('#speak4').getAttribute('aria-checked')], [0, false, 0, 'true'])
eq('off: fan disc its own again', [disc.hasAttribute('data-lw-speak'), disc.getAttribute('aria-label')], [false, 'Read replies aloud'])
eq('off: voice-conversation button shown', document.documentElement.hasAttribute('data-lw-hide-voice'), false)
stockClicks = 0
d = await tap(mic)
eq('off: a tap goes to Hermes (stock dictation), Better Voice does not record', [d.defaultPrevented, stockClicks, stOf('main')], [false, 1, null])
await shortcut('main')
eq('off: ⌃⇧D goes to Hermes', [stockDictation, stOf('main')], [1, null])
menuAgain.remove()
p.setPrefs({ replaceVoice: true })
await sleep(450)
eq('on again: re-tagged', mic.hasAttribute('data-lw-dictate'), true)
p.dispose()
window.removeEventListener('hermes:composer-dictation', stockBus)

// ── 7. backend unreachable: the owned Dictate button still never starts Hermes's dictation ──
{
  const q = await start(src, { settings: BASE, healthy: false })
  stockDictation = 0
  const bus = () => stockDictation++
  window.addEventListener('hermes:composer-dictation', bus)
  await sleep(450)
  stockClicks = 0
  const e = await tap(mic)
  await shortcut('main')
  eq('unreachable: tap and ⌃⇧D are eaten, nothing records, stock never runs', [e.defaultPrevented, stockClicks, stockDictation, stOf('main')], [true, 0, 0, null])
  window.removeEventListener('hermes:composer-dictation', bus)
  q.dispose()
}

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
