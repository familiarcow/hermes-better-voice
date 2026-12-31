/**
 * better-voice (desktop half) v1.1.2 — local dictation that never loses speech.
 *
 *  - Settings → Plugins → Better Voice (or ⌘K → "Better Voice: settings"): hold-to-talk trigger, hold delay, beeps,
 *    insert style, live preview, hide the voice-mode button, auto-send after a take lands, include attachments.
 *  - Enter while a take is recording/transcribing queues the send until the last take for that composer lands
 *    (Escape or the toast's Cancel unqueues). Sends go to the take's own chat only: by clicking that composer's own
 *    Send button (text + attachments, the app clears the draft) when it is visible, idle and enabled, else through
 *    host.composer.submit (text only; attachments stay in the composer). An auto-send that was scheduled when you
 *    switched chats still goes, on schedule, to its own chat (visible surface → composer.submit, else that chat's
 *    backend: host.requestProfile 'prompt.submit' queued); a compact row in the focused composer can cancel it.
 *  - Hold-to-talk trigger (default SPACE): Space = empty composer 250 ms / with text 350 ms (adjustable); another key
 *    (right ⌥/⌘/⌃, F-keys…) or a mouse button (middle/back/forward) = hold for the hold delay, release to stop. The
 *    trigger only fires in a composer (keys: the focused editor; mouse: over the input box). An optional second
 *    trigger works the same way; a take ends on the release of the trigger that started it.
 *    Hold the mic button = push-to-talk; tap mic = toggle.
 *  - ONE plugin recorder for every take: you can start a new take while earlier ones are still transcribing.
 *  - Streams 16 kHz audio to the gateway's better-voice backend (/api/plugins/better-voice): live words while you
 *    talk, accurate whisper-turbo text when you stop. Finished takes are inserted into the composer IN ORDER.
 *  - × on a transcribing row (progress bar along its bottom) cancels it (keeps the live preview text if any); stuck takes auto-cancel.
 *  - Results that finished while the app was closed are offered via ⌘K → "Better Voice: restore recent dictations".
 *  - ⌘Z (Ctrl+Z) right after a take lands removes that whole take (up to 5 back, per composer + chat, while the text
 *    is untouched; ⇧⌘Z puts it back). Any edit, a send or a chat switch hands ⌘Z back to the editor's own undo.
 *  - Only sends a message when you press Enter during a take, or with auto-send on. Replaces hold-to-talk +
 *    voice-hud (remove those; they would conflict).
 *  - Live corrections (with stt.better_voice.transcribe_while_recording on): the accurate engine's text for each
 *    finished stretch replaces the fast preview's words in place; the not-yet-confirmed tail is dimmer and shimmers.
 *  - Animations (Settings → Text, on by default; off under prefers-reduced-motion), all on one set of motion tokens
 *    taken from Hermes Desktop (MOTION_TOKENS): new live words fade in from the accent, corrected words cross-fade in
 *    place, the newest unconfirmed words shimmer, landed text glows briefly in the composer (CSS Custom Highlight API:
 *    no DOM change), rows slide in/out, the mic eases red -> accent while transcribing, nested settings reveal.
 *  - If the backend is unreachable, this plugin stops intercepting and the stock mic works as usual.
 *  - Optional (macOS, off by default): lower other audio while dictating, to a % of the current volume. Same computer:
 *    the plugin's /duck routes; gateway elsewhere: a 127.0.0.1 helper set up from Settings (see createDucker).
 *  - Hands-free mode (Settings → Hands-free, off by default): the mic stays open, a desktop VAD (engine.py's Segmenter,
 *    ported) turns each stretch of speech into a normal take, a pause sends (held while Hermes replies), voice
 *    commands "send it" / "scratch that" / "stop listening"; optional spoken replies (macOS say via /speak).
 * Local only: audio goes to your own gateway, nothing else. Plain ESM, no eval, scoped timers/listeners.
 */
import {
  atom,
  Button,
  host,
  ListRow,
  PALETTE_AREA,
  pluginSettingsHref,
  SegmentedControl,
  SETTINGS_PLUGINS_AREA,
  ToggleRow,
  useValue
} from '@hermes/plugin-sdk'
import { useEffect, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'better-voice'

// First-run value for 'Hide the stock voice-conversation button'. On since hands-free mode replaces Hermes's own voice
// mode (Tyler, hands-free decision 6); the setting stays and turning it off shows the button again.
const HIDE_VOICE_BUTTON_ON_FIRST_RUN = true

const DEFAULTS = {
  // One switch (Settings → Hermes interface): Better Voice owns the composer's voice controls (the Portal Dictate
  // button and Hermes's dictation shortcut become Better Voice, the voice menus carry Better Voice's options, and
  // Hermes's duplicates are hidden: its voice-conversation button, "Read replies aloud"). Off = all stock.
  // It replaces hideVoiceModeButton (the old "Hide voice-conversation button"), whose saved value it inherits.
  replaceVoice: true,
  autoSend: false,
  autoSendDelaySec: 3, // 0-10; 0 = immediately
  holdDelayMs: 250, // 150 | 250 | 400; with text in the composer: + 100
  beeps: true,
  beepSound: 'softsub', // see BEEP_SOUNDS; beeps:false = off
  insertStyle: 'inline', // 'inline' | 'block'
  livePreview: true,
  trigger: { kind: 'key', code: 'Space' }, // or { kind: 'mouse', button: MouseEvent.button }
  trigger2: null, // optional second trigger, same shape; never equal to `trigger`
  sendAttachments: true, // click the composer's own Send button so attachments go too
  duckOthers: false, // macOS: lower other audio while dictating
  duckLevelPct: 25, // 0-50 in steps of 5: % OF THE CURRENT volume (relative, never louder)
  animations: true, // live words fade in from the accent; landed text glows briefly (off under prefers-reduced-motion)
  removeFillers: true, // drop "um", "uh", "erm", "hmm" from the inserted text and the live preview
  // hands-free mode: keeps listening, sends after a pause, until you turn it off
  handsFree: true, // the feature: on by default so a mic tap starts hands-free (Telegram-style: tap = hands-free, hold = talk)
  hfTrigger: null, // tap to start/stop: a key or mouse button, never one of the hold triggers, never Space
  hfMicTap: true, // tapping the mic starts hands-free (holding it is still push-to-talk)
  hfPauseSend: false, // send after a pause; off ("Never"): the message sends when you stop hands-free (or "send it")
  hfPauseSec: 2, // that pause: 0.5-30 s in steps of 0.5
  hfKeepListening: true, // off: one message, then hands-free turns off
  hfIdleMin: 5, // turns itself off after this many minutes without speech
  hfCommands: true, // spoken commands
  hfSendPhrase: 'send it',
  hfCancelPhrase: 'scratch that',
  hfStopPhrase: 'stop listening',
  hfDoubleSpace: false, // double-tap Space (empty composer) also starts/stops it
  speakReplies: false, // read Hermes's replies aloud in hands-free mode (macOS `say`)
  speakMax: 'two' // 'two' sentences | 'para' (first paragraph) | 'all'
}
const HOLD_CHOICES = [150, 250, 400]
export const HF_PAUSE_MIN = 0.5
export const HF_PAUSE_MAX = 30
// a pause length: a number of seconds, 0.5-30 in steps of 0.5; anything else -> null
export const cleanPause = v => {
  if (v === null || v === '' || typeof v === 'boolean') return null
  const n = Number(v)
  if (!Number.isFinite(n)) return null
  return Math.min(HF_PAUSE_MAX, Math.max(HF_PAUSE_MIN, Math.round(n * 2) / 2))
}
// "2 s", "0.5 s", "12.5 s"
export const pauseLabel = sec => `${sec} s`
// Settings saved by the first hands-free build had hfSendAfterSec (1|2|3|5|8, 0 = never, default 2). Its default (2)
// and Never become "Send after a pause" off; a pause someone picked on purpose (1/3/5/8) keeps sending after it.
const LEGACY_PAUSES = [1, 3, 5, 8]
const legacyPause = r => (LEGACY_PAUSES.includes(Number(r.hfSendAfterSec)) ? Number(r.hfSendAfterSec) : null)
const HF_IDLE_CHOICES = [2, 5, 15, 30]
const PHRASE_MAX = 40
// a command phrase: letters, spaces and apostrophes, lowercase, at most PHRASE_MAX characters; '' = off
export const cleanPhrase = s =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[’]/g, "'")
    .replace(/[^\p{L}' ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PHRASE_MAX)
    .trim()

// Start/stop sounds, synthesized with Web Audio (no audio files). Each voice: oscillator `type`, pitch f0 -> f1
// (exponential sweep over `sweep` s), peak `vol`, `atk` attack, `dur` total length, `sat` = tanh saturation
// amount (adds harmonics so low 808-style tones are audible on laptop speakers). Start rises/hits, stop is lower.
const BEEP_SOUNDS = {
  softsub: { label: 'Soft sub', start: { type: 'sine', f0: 65.4, f1: 65.4, sweep: 0.01, vol: 0.2, atk: 0.02, dur: 0.24, sat: 1.5, at: 0 }, stop: { type: 'sine', f0: 49, f1: 49, sweep: 0.01, vol: 0.2, atk: 0.02, dur: 0.26, sat: 1.5, at: 0 } },
  marimba: { label: 'Marimba', start: [{ type: 'sine', f0: 523, f1: 523, sweep: 0.01, vol: 0.09, atk: 0.002, dur: 0.16, sat: 0, at: 0 }, { type: 'sine', f0: 659, f1: 659, sweep: 0.01, vol: 0.09, atk: 0.002, dur: 0.2, sat: 0, at: 0.08 }], stop: [{ type: 'sine', f0: 659, f1: 659, sweep: 0.01, vol: 0.09, atk: 0.002, dur: 0.16, sat: 0, at: 0 }, { type: 'sine', f0: 523, f1: 523, sweep: 0.01, vol: 0.09, atk: 0.002, dur: 0.2, sat: 0, at: 0.08 }] },
}
const DELAY_CHOICES = [0, 1, 2, 3, 5, 10]
// The live-preview engine (FastConformer) outputs all-lowercase words with no punctuation. Fix the two most visible
// cases for display only: the first word is capitalised, and "i" / "i'm" / "i'll" / "i've" / "i'd" become "I…".
// Display-only: the final engine's properly cased text is what lands in the composer.
export function casePreviewWord(w, i) {
  if (typeof w !== 'string' || !w) return w
  if (/^i(?:['’](?:m|ll|ve|d|s))?$/.test(w)) return 'I' + w.slice(1)
  if (i === 0 && /^[a-z]/.test(w)) return w.charAt(0).toUpperCase() + w.slice(1)
  return w
}

// Filler sounds only: um, uh, uhm, erm, hmm and their drawn-out forms ("ummm"). Words that can carry meaning ("like",
// "you know", "so", "err", "mm" as in 5 mm) are kept, and so is anything in capitals (ER, HMM: an acronym).
const FILLER_WORD = /^(?:um+|uh+|uh+m+|erm+|hm+)$/
export function isFillerWord(w) {
  const s = String(w || '').replace(/[.,!?;:…-]+$/, '')
  return s !== s.toUpperCase() && FILLER_WORD.test(s.toLowerCase())
}
export function removeFillers(text) {
  if (typeof text !== 'string' || !text) return text
  const out = []
  let capNext = false
  for (const tok of text.split(/(\s+)/)) {
    if (/^\s+$/.test(tok) || !tok) continue
    const m = tok.match(/^(.*?)([.,!?;:…-]*)$/)
    const word = m[1], punct = m[2]
    if (isFillerWord(word)) {
      // keep a sentence end ("so. um." -> "so."); drop a bare comma/ellipsis after the filler
      if (/[.!?]/.test(punct) && out.length && !/[.!?]$/.test(out[out.length - 1])) {
        out[out.length - 1] = out[out.length - 1].replace(/[,;:…-]+$/, '') + punct.replace(/[^.!?]/g, '').slice(0, 1)
      }
      if (!out.length || /[.!?]$/.test(out[out.length - 1])) capNext = true
      continue
    }
    let w = tok
    if (capNext && /^[a-z]/.test(w)) w = w.charAt(0).toUpperCase() + w.slice(1)
    capNext = false
    out.push(w)
  }
  return out.join(' ')
}

const LAND_STEPS = 10 // landed-text highlight: colour steps over the 'land' duration (see MOTION)

// ── motion tokens: ONE set for every animation in the plugin, taken from Hermes Desktop ──
// Hermes defines its motion tokens in apps/desktop/src/app/redesign/tokens/motion.css on :root[data-shell='portal']
// (the Portal shell only), so each of ours is var(--hermes-token, <Hermes's own value>): Portal users get Hermes's
// live values, Classic users get the same numbers as fallbacks. CSS reads ours as var(--lw-<name>); JS-driven motion
// (progress finish, landed glow, row removal, ripple) reads the same values through motionMs().
// [our name, Hermes variable, fallback]
export const MOTION_TOKENS = [
  ['fast', '--portal-motion-fast', '120ms'], // hover/state colour, waveform glide, exits
  ['base', '--portal-motion-base', '180ms'], // disclosures, reveals, row enter
  ['slow', '--portal-motion-slow', '240ms'], // drawers, decorative fades
  ['type', '--portal-motion-type-in', '260ms'], // one live word arriving (Hermes's type-in)
  ['stagger', '--portal-motion-type-in-step', '32ms'], // ripple step between new words
  ['land', '--portal-motion-title-reveal', '650ms'], // landed-text glow in the composer
  ['beat', '', '70ms'], // short hold before a collapse / a content fade (Hermes status-stack/drawer.css collapse delay)
  ['shimmer', '', '1.6s'], // one sheen sweep (Hermes's --overview-shimmer-duration / tw-shimmer default; scoped there, so a constant)
  ['enter', '--portal-ease', 'cubic-bezier(.2,.8,.2,1)'], // Hermes's "one easing (a quick settle)"
  ['exit', '', 'cubic-bezier(.4,0,.7,.2)'], // Hermes --hud-ease-exit (scoped to its HUD, so a constant): accelerates away
  ['standard', '', 'cubic-bezier(.4,0,.2,1)'], // Hermes status-drawer collapse / Tailwind ease-in-out
  ['typeEase', '--portal-ease-type-in', 'cubic-bezier(.2,.7,.2,1)'], // Hermes type-in
  ['open', '', 'cubic-bezier(.16,1,.3,1)'] // Hermes status-drawer open / enter animations
]
export const MOTION = Object.fromEntries(MOTION_TOKENS.map(([k, , v]) => [k, v]))
// the :root block that defines --lw-<name> for every token
export function motionCss() {
  return ':root{' + MOTION_TOKENS.map(([k, h, v]) => `--lw-${k}:${h ? `var(${h},${v})` : v}`).join(';') + '}'
}
// "150ms" / ".2s" / "200" -> ms (NaN-safe: the fallback when unparsable)
export function parseMs(v, fallback) {
  const m = /^\s*(-?[\d.]+)\s*(ms|s)?\s*$/.exec(String(v ?? ''))
  if (!m || !Number.isFinite(Number(m[1]))) return fallback
  return Math.round(Number(m[1]) * (m[2] === 's' ? 1000 : 1))
}
// Auto-send bar fill for linear time t in [0, 1]: half linear, half quadratic ease-out, so the countdown still
// reads as time (62.5% at the halfway point) but slows into the send instead of hitting the end at full speed.
export const sendFill = t => {
  const x = Math.max(0, Math.min(1, Number(t) || 0))
  return 0.5 * x + 0.5 * (1 - (1 - x) * (1 - x))
}

// ── hold-to-talk trigger: only keys/buttons that never type text ──
const MOD_CODES = ['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight']
const OTHER_CODES = ['Space', 'Insert', 'Pause', 'ScrollLock']
const FKEY_RE = /^F([1-9]|1\d|2[0-4])$/
const validKeyCode = c => typeof c === 'string' && (OTHER_CODES.includes(c) || MOD_CODES.includes(c) || FKEY_RE.test(c))
// 0 = primary (clicks), 2 = secondary (context menu): never triggers
const validButton = b => Number.isInteger(b) && b >= 1 && b <= 15 && b !== 2
const SPACE_TRIGGER = { kind: 'key', code: 'Space' }
// a valid trigger, normalized, or null
const parseTrigger = t => {
  if (t && t.kind === 'mouse' && validButton(Number(t.button))) return { kind: 'mouse', button: Number(t.button) }
  if (t && t.kind === 'key' && validKeyCode(t.code)) return { kind: 'key', code: t.code }
  return null
}
const sanitizeTrigger = t => parseTrigger(t) || { ...SPACE_TRIGGER }
// optional second trigger: same rules, null when unset/invalid or when it duplicates the first
const sanitizeTrigger2 = (t, first) => {
  const t2 = parseTrigger(t)
  return t2 && !sameTrigger(t2, first) ? t2 : null
}
// hands-free start/stop trigger: same keys/buttons as the hold triggers except Space (it types), never equal to one
const sanitizeHfTrigger = (t, first, second) => {
  const h = parseTrigger(t)
  if (!h || (h.kind === 'key' && h.code === 'Space')) return null
  return sameTrigger(h, first) || (second && sameTrigger(h, second)) ? null : h
}
const SPEAK_MAX_IDS = ['two', 'para', 'all']
const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent || '')
const UNDO_KEY = IS_MAC ? '⌘Z' : 'Ctrl+Z'
const KEY_NAMES = {
  Space: 'Space',
  ControlLeft: 'Left Control',
  ControlRight: 'Right Control',
  AltLeft: IS_MAC ? 'Left Option' : 'Left Alt',
  AltRight: IS_MAC ? 'Right Option' : 'Right Alt',
  MetaLeft: IS_MAC ? 'Left Command' : 'Left Meta',
  MetaRight: IS_MAC ? 'Right Command' : 'Right Meta',
  ScrollLock: 'Scroll Lock'
}
const BUTTON_NAMES = { 1: 'Middle mouse button', 3: 'Back mouse button', 4: 'Forward mouse button' }
const triggerLabel = t =>
  t.kind === 'mouse' ? BUTTON_NAMES[t.button] || `Mouse button ${t.button}` : KEY_NAMES[t.code] || t.code
const sameTrigger = (a, b) => a.kind === b.kind && a.code === b.code && a.button === b.button
const sameOptTrigger = (a, b) => (a && b ? sameTrigger(a, b) : !a && !b)
const triggersOf = p => (p.trigger2 ? [p.trigger, p.trigger2] : [p.trigger])
// the event's own modifier flag is set while a modifier trigger is down; any OTHER modifier = a shortcut, not a hold
const otherMods = (e, code) => {
  const own = MOD_CODES.includes(code) ? code.replace(/(Left|Right)$/, '') : ''
  return (
    (e.ctrlKey && own !== 'Control') || (e.altKey && own !== 'Alt') || (e.metaKey && own !== 'Meta') || e.shiftKey
  )
}
// Settings → Hold delay description; names both triggers when a second one is set
const holdDelayDescription = p => {
  const trigs = triggersOf(p)
  const space = trigs.some(t => sameTrigger(t, SPACE_TRIGGER))
  if (trigs.length === 1)
    return space
      ? 'How long to hold Space or the mic before recording starts (+100 ms when the composer has text).'
      : `How long to hold ${triggerLabel(p.trigger)} or the mic before recording starts.`
  const names = trigs.map(triggerLabel).join(', ')
  return `How long to hold ${names} or the mic before recording starts${space ? ' (Space: +100 ms when the composer has text)' : ''}.`
}
// which configured trigger (if any) this key event / mouse button is
const keyTriggerFor = (p, e) =>
  triggersOf(p).find(t => t.kind === 'key' && t.code === e.code && !otherMods(e, t.code)) || null
const mouseTriggerFor = (p, button) => triggersOf(p).find(t => t.kind === 'mouse' && t.button === button) || null

const sanitize = raw => {
  const r = raw && typeof raw === 'object' ? raw : {}
  const bool = (k, d) => (typeof r[k] === 'boolean' ? r[k] : d)
  const delay = Number(r.autoSendDelaySec)
  const trigger = sanitizeTrigger(r.trigger)
  return {
    replaceVoice: bool('replaceVoice', bool('hideVoiceModeButton', DEFAULTS.replaceVoice)),
    autoSend: bool('autoSend', DEFAULTS.autoSend),
    autoSendDelaySec: Number.isFinite(delay) ? Math.max(0, Math.min(10, Math.round(delay))) : DEFAULTS.autoSendDelaySec,
    holdDelayMs: HOLD_CHOICES.includes(Number(r.holdDelayMs)) ? Number(r.holdDelayMs) : DEFAULTS.holdDelayMs,
    beeps: bool('beeps', DEFAULTS.beeps),
    beepSound: Object.prototype.hasOwnProperty.call(BEEP_SOUNDS, r.beepSound) ? r.beepSound : DEFAULTS.beepSound,
    insertStyle: r.insertStyle === 'block' ? 'block' : 'inline',
    livePreview: bool('livePreview', DEFAULTS.livePreview),
    trigger,
    trigger2: sanitizeTrigger2(r.trigger2, trigger),
    sendAttachments: bool('sendAttachments', DEFAULTS.sendAttachments),
    duckOthers: bool('duckOthers', DEFAULTS.duckOthers),
    duckLevelPct: DUCK_LEVELS.includes(Number(r.duckLevelPct)) ? Number(r.duckLevelPct) : DEFAULTS.duckLevelPct,
    animations: bool('animations', DEFAULTS.animations),
    removeFillers: bool('removeFillers', DEFAULTS.removeFillers),
    handsFree: bool('handsFree', DEFAULTS.handsFree),
    hfTrigger: sanitizeHfTrigger(r.hfTrigger, trigger, sanitizeTrigger2(r.trigger2, trigger)),
    hfMicTap: bool('hfMicTap', DEFAULTS.hfMicTap),
    hfPauseSend: bool('hfPauseSend', legacyPause(r) !== null),
    hfPauseSec: cleanPause(r.hfPauseSec) ?? legacyPause(r) ?? DEFAULTS.hfPauseSec,
    hfKeepListening: bool('hfKeepListening', DEFAULTS.hfKeepListening),
    hfIdleMin: HF_IDLE_CHOICES.includes(Number(r.hfIdleMin)) ? Number(r.hfIdleMin) : DEFAULTS.hfIdleMin,
    hfCommands: bool('hfCommands', DEFAULTS.hfCommands),
    hfSendPhrase: typeof r.hfSendPhrase === 'string' ? cleanPhrase(r.hfSendPhrase) : DEFAULTS.hfSendPhrase,
    hfCancelPhrase: typeof r.hfCancelPhrase === 'string' ? cleanPhrase(r.hfCancelPhrase) : DEFAULTS.hfCancelPhrase,
    hfStopPhrase: typeof r.hfStopPhrase === 'string' ? cleanPhrase(r.hfStopPhrase) : DEFAULTS.hfStopPhrase,
    hfDoubleSpace: bool('hfDoubleSpace', DEFAULTS.hfDoubleSpace),
    speakReplies: bool('speakReplies', DEFAULTS.speakReplies),
    speakMax: SPEAK_MAX_IDS.includes(r.speakMax) ? r.speakMax : DEFAULTS.speakMax
  }
}
// Settings saved before hands-free existed get its defaults, and the stock voice button hidden once (decision 6:
// hidden by default now that hands-free replaces it; the toggle still shows it again).
const migrate = saved => (saved && typeof saved === 'object' && !('handsFree' in saved) ? { ...saved, hideVoiceModeButton: true } : saved)

// ── text animations: pure helpers (tests/anim.mjs) ──
// Live preview words keep a stable key while they stay the same, so React keeps their element and the CSS fade-in
// runs once per word. From the first word that differs, every word gets a fresh key (= a new element = it fades in).
// prev: { words, keys, next } from the last call (or null). Returns the same shape plus `fresh`: index of the
// first new word (words.length when nothing changed).
export function previewWords(prev, text) {
  const words = String(text || '').split(/\s+/).filter(Boolean)
  const p = prev || { words: [], keys: [], next: 0 }
  let i = 0
  while (i < words.length && i < p.words.length && words[i] === p.words[i]) i++
  let next = p.next
  const keys = p.keys.slice(0, i)
  for (let k = i; k < words.length; k++) keys.push(next++)
  return { words, keys, next, fresh: i }
}
// ── live corrections (tests/livefix.mjs) ──
// With transcribe-while-recording on, the gateway sends `confirmed`: the final engine's text for the stretches it has
// decoded so far, always from the start of the take. The fast preview's `partial` also covers the whole take, so the
// preview words that the confirmed text replaces are found by aligning the two (edit distance over normalised words,
// anchored at the start, the preview's end free); the preview words after that point are the unconfirmed tail.
const normWord = w => String(w).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const splitWords = s => String(s || '').split(/\s+/).filter(Boolean)
export function liveSplit(confirmed, partial) {
  const c = splitWords(confirmed)
  const p = splitWords(partial)
  if (!c.length) return { confirmed: [], tail: p }
  const cn = c.map(normWord)
  const pn = p.map(normWord)
  // row[j] = edit distance between all of c (so far) and p[0..j); keep the last row
  let row = Array.from({ length: p.length + 1 }, (_, j) => j)
  for (let i = 1; i <= c.length; i++) {
    const nx = new Array(p.length + 1)
    nx[0] = i
    for (let j = 1; j <= p.length; j++) {
      nx[j] = Math.min(row[j] + 1, nx[j - 1] + 1, row[j - 1] + (cn[i - 1] === pn[j - 1] ? 0 : 1))
    }
    row = nx
  }
  let best = 0
  for (let j = 1; j <= p.length; j++) if (row[j] <= row[best]) best = j // ties: the later cut (fewer duplicated words)
  return { confirmed: c, tail: p.slice(best) }
}
// The text the row shows (and the fallback when the final pass never comes): confirmed text + the preview's tail.
export function liveText(confirmed, partial) {
  const s = liveSplit(confirmed, partial)
  return s.confirmed.concat(s.tail).join(' ')
}
// Stable keys over the shown words when words can change anywhere (a correction lands in the middle, the tail keeps
// going): words in the longest common subsequence with the last render keep their key (no fade replay); every other
// word gets a new key, so only corrected and new words fade in. prev: { words, keys, next } or null.
// Returns { words, keys, next, fresh: [indices of new words] }.
export function correctedWords(prev, words) {
  const p = prev || { words: [], keys: [], next: 0 }
  const a = p.words
  const n = a.length
  const m = words.length
  let s = 0
  while (s < n && s < m && a[s] === words[s]) s++
  let e = 0
  while (e < n - s && e < m - s && a[n - 1 - e] === words[m - 1 - e]) e++
  const keys = new Array(m)
  for (let i = 0; i < s; i++) keys[i] = p.keys[i]
  for (let i = 0; i < e; i++) keys[m - 1 - i] = p.keys[n - 1 - i]
  // LCS over the changed middle only (usually a few words)
  const A = a.slice(s, n - e)
  const B = words.slice(s, m - e)
  const L = Array.from({ length: A.length + 1 }, () => new Array(B.length + 1).fill(0))
  for (let i = A.length - 1; i >= 0; i--)
    for (let j = B.length - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  let next = p.next
  const fresh = []
  let i = 0
  for (let j = 0; j < B.length; j++) {
    while (i < A.length && A[i] !== B[j] && L[i + 1][j] >= L[i][j + 1]) i++
    if (i < A.length && A[i] === B[j]) {
      keys[s + j] = p.keys[s + i]
      i++
    } else {
      keys[s + j] = next++
      fresh.push(s + j)
    }
  }
  return { words, keys, next, fresh }
}
// How each word of the live preview changed since the last partial, by position: 'same' (unchanged; no animation),
// 'changed' (a different word now sits where one was: the correction cross-fade, old word fading out under the new),
// 'new' (appended past the old end: the normal fade-in). prevWords/words: arrays of words.
export function wordKinds(prevWords, words) {
  const p = prevWords || []
  return (words || []).map((w, i) => (i >= p.length ? 'new' : p[i] === w ? 'same' : 'changed'))
}
// The newest `n` words while recording are the ones the fast preview model may still revise: [from, words.length).
export function unconfirmedFrom(count, recording, n = 3) {
  return recording ? Math.max(0, count - n) : count
}
// The span a single insert added: text offsets [start, end) in `after`, trimmed of surrounding whitespace, or
// null when nothing visible was added. `at` = { start, length } when the caller knows exactly what it typed where
// (insert at the caret / replace a highlight); otherwise the common prefix/suffix of before/after decides.
export function insertedSpan(before, after, at) {
  before = String(before || '')
  after = String(after || '')
  let start
  let end
  if (at && Number.isInteger(at.start) && Number.isInteger(at.length) && at.start >= 0 && at.start + at.length <= after.length) {
    start = at.start
    end = at.start + at.length
  } else {
    let p = 0
    while (p < before.length && p < after.length && before[p] === after[p]) p++
    let s = 0
    while (s < before.length - p && s < after.length - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++
    start = p
    end = after.length - s
  }
  while (start < end && /\s/.test(after[start])) start++
  while (end > start && /\s/.test(after[end - 1])) end--
  return end > start ? [start, end] : null
}

// ── the composer's editor as plain text, the way Hermes reads it (rich-editor.ts composerPlainText): text, <br> = a
// newline, a chip = its ref text, a line's own <div>/<p> ends with a newline. Offsets into it survive re-renders. ──
// → [{ n: node, text, end?: true for a block's closing newline }]
export function editorSegs(box) {
  const out = []
  const walk = n => {
    if (n.nodeType === 3) return void (n.nodeValue && out.push({ n, text: n.nodeValue }))
    if (n.nodeType !== 1) return
    const ref = n !== box && n.dataset?.refText
    if (ref) return void out.push({ n, text: ref })
    if (n.tagName === 'BR') return void out.push({ n, text: '\n' })
    const had = out.length
    n.childNodes.forEach(walk)
    if (n !== box && (n.tagName === 'DIV' || n.tagName === 'P') && out.length > had) out.push({ n, text: '\n', end: true })
  }
  walk(box)
  // only the placeholder <br> that keeps an empty editor's height: empty
  return out.length === 1 && out[0].n.tagName === 'BR' && box.childNodes.length === 1 ? [] : out
}
export const editorText = box => editorSegs(box).map(s => s.text).join('')
// a DOM position (node, o) as an offset into that text
export function editorOffset(box, node, o) {
  const child = node.nodeType === 1 ? node.childNodes[o] : null
  let pos = 0
  for (const s of editorSegs(box)) {
    if (s.n === node && !s.end) return pos + (node.nodeType === 3 ? o : 0)
    const holds = s.n.contains(node)
    const earlier = !!((child || node).compareDocumentPosition(s.n) & 2) || (!child && s.n !== node && node.contains(s.n)) // 2 = PRECEDING
    if (s.end ? earlier && !holds : earlier || holds) pos += s.text.length
  }
  return pos
}
// offsets back to a Range. At a boundary a highlight starts in the node after it, a caret stays in the text before it.
export function editorRange(box, start, end) {
  const r = document.createRange()
  const put = (off, side, next) => {
    let pos = 0
    for (const s of editorSegs(box)) {
      const to = pos + s.text.length
      if (s.n.nodeType === 3) {
        if (off < to || (off === to && !next)) return r[`set${side}`](s.n, off - pos)
      } else if (off <= pos) {
        if (s.end) return r[`set${side}`](s.n, s.n.childNodes.length)
        return r[`set${side}Before`](s.n)
      }
      pos = to
    }
    r[`set${side}`](box, box.childNodes.length)
  }
  put(start, 'Start', end > start)
  put(end, 'End', false)
  return r
}
// A take that is still to land remembers its spot ({ start, end, full }). Another take just replaced old[at.start,
// at.end) with at.length characters, giving `now`: the spot moves with the text around it. Same spot → after it.
export function moveSel(sel, old, now, at) {
  if (!sel || old.slice(0, sel.end) !== sel.full.slice(0, sel.end)) return sel // edited before it since: it no longer applies
  const by = at.length - (at.end - at.start)
  if (sel.start >= at.end) return { start: sel.start + by, end: sel.end + by, full: now }
  if (sel.end <= at.start) return { ...sel, full: now }
  return { start: at.start + at.length, end: at.start + at.length, full: now } // its highlight was just replaced
}

// ── ⌘Z (Ctrl+Z off-Mac) right after a take lands removes that whole take ──
// Hermes's composer owns its undo stack (composer/undo-history.ts) but a plugin append (host.composer.insertText →
// appendExternalText → paintDraft) banks no undo point, so its ⌘Z skipped the take and undid the edit before it.
// Each landed take is kept here, per composer + chat, as the draft text before and after it; ⌘Z takes the newest
// one off while the draft is still exactly what that take left. Anything else falls through to Hermes's own undo.
export const TAKE_UNDO_MAX = 5
// The same keys Hermes's composer treats as undo / redo (undo-history.ts isUndoShortcut / isRedoShortcut).
export function undoKeyKind(e) {
  if (!e || e.altKey || e.isComposing) return null
  const k = String(e.key || '').toLowerCase()
  if ((e.metaKey || e.ctrlKey) && k === 'z') return e.shiftKey ? 'redo' : 'undo'
  if (e.ctrlKey && !e.metaKey && !e.shiftKey && k === 'y') return 'redo'
  return null
}
// What one insert added: { start, added } with before === after.slice(0, start) + after.slice(start + added.length),
// or null when the change was not one insertion (something else changed too).
export function takeDelta(before, after) {
  before = String(before ?? '')
  after = String(after ?? '')
  if (after.length <= before.length) return null
  let p = 0
  while (p < before.length && before[p] === after[p]) p++
  let s = 0
  while (s < before.length - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++
  if (p + s !== before.length) return null
  return { start: p, added: after.slice(p, after.length - s) }
}
// A landed take worth an undo entry: the draft changed by exactly this take's text (plus the separator the insert
// added). `placed` = the exact string placeAtSelection typed. Returns the entry or null.
export function takeEntry(before, after, text, placed = null) {
  const d = takeDelta(before, after)
  if (!d) return null
  if (placed != null && d.added !== placed) {
    // the diff takes the longest common prefix; slide the split left (same text) to where the typed string starts,
    // so the caret goes back to the exact spot
    const len = d.added.length
    for (let s = d.start; s > 0 && after[s - 1] === after[s - 1 + len]; ) {
      s--
      if (after.slice(s, s + len) === placed) {
        d.start = s
        d.added = placed
        break
      }
    }
  }
  const fits = placed != null ? d.added === placed || d.added.trim() === String(placed).trim() : d.added.trim() === String(text ?? '').trim()
  if (!fits || !d.added.trim()) return null
  return { before: String(before ?? ''), after: String(after ?? ''), start: d.start, added: d.added }
}
// What ⌘Z ('undo') or ⇧⌘Z ('redo') would make of `draft` with this entry: { text, caret } or null when the draft is
// no longer the state the entry left (an edit, a paste, a send got there first).
export function takeUndoPlan(e, draft, kind = 'undo') {
  if (!e) return null
  if (kind === 'undo') return draft === e.after ? { text: e.before, caret: e.start } : null
  return draft === e.before ? { text: e.after, caret: e.start + e.added.length } : null
}
// Per-composer stacks (key = sendKey: composer target + chat). undo: oldest first, at most `max`; redo: what ⌘Z took.
export function createTakeUndo(max = TAKE_UNDO_MAX) {
  const undo = new Map()
  const redo = new Map()
  const top = (m, key) => {
    const l = m.get(key)
    return l && l.length ? l[l.length - 1] : null
  }
  const pop = (m, key) => {
    const l = m.get(key)
    l?.pop()
    if (l && !l.length) m.delete(key)
  }
  const add = (m, key, e) => {
    const l = m.get(key) || []
    l.push(e)
    if (l.length > max) l.splice(0, l.length - max)
    m.set(key, l)
  }
  return {
    push(key, e) {
      add(undo, key, e)
      redo.delete(key) // a new take: what was undone before it can no longer come back in place
    },
    top: key => top(undo, key),
    topRedo: key => top(redo, key),
    undone(key, e) {
      if (top(undo, key) !== e) return
      pop(undo, key)
      add(redo, key, e)
    },
    redone(key, e) {
      if (top(redo, key) !== e) return
      pop(redo, key)
      add(undo, key, e)
    },
    has: key => undo.has(key),
    size: key => undo.get(key)?.length || 0,
    drop(key) {
      undo.delete(key)
      redo.delete(key)
    },
    clear() {
      undo.clear()
      redo.clear()
    }
  }
}
const SEND_RETRY_MS = 10_000
const PENDING = new Set(['recording', 'processing', 'ready', 'inserting'])
const MIN_TAKE_S = 0.35
const WARM_MS = 30_000
const ARM_WARM_MS = 2_000 // after an arm that never became a take (a typed space): close the warmed mic soon
const ARM_WARM_AFTER_MS = 120 // a mouse button or non-typing key held this long warms the mic early; Space never does (see armHold)
const PREROLL_SAMPLES = 8000 // 500 ms @ 16 kHz

// ── mic capture: AudioWorklet (ScriptProcessorNode is deprecated) ──
// The worklet sees 128-frame render quanta; it gathers them into MIC_CHUNK-frame blocks (the size the old
// ScriptProcessor delivered) and posts each block to the main thread, which converts it exactly as before.
// Loaded from a Blob URL: the plugin is one file, and Desktop loads plugins (and its own Gemini mic worklet) from blob:.
export const MIC_CHUNK = 2048
export const MIC_WORKLET = 'better-voice-mic'
export const MIC_WORKLET_SOURCE = `
class BetterVoiceMic extends AudioWorkletProcessor {
  constructor() {
    super()
    this.buf = new Float32Array(${MIC_CHUNK})
    this.off = 0
    this.port.onmessage = e => { if (e.data === 'stop') this.done = true }
  }
  process(inputs) {
    if (this.done) return false
    const ch = inputs[0] && inputs[0][0]
    if (!ch) return true
    let i = 0
    while (i < ch.length) {
      const take = Math.min(ch.length - i, this.buf.length - this.off)
      this.buf.set(ch.subarray(i, i + take), this.off)
      this.off += take
      i += take
      if (this.off === this.buf.length) {
        const full = this.buf
        this.buf = new Float32Array(${MIC_CHUNK})
        this.off = 0
        this.port.postMessage(full, [full.buffer])
      }
    }
    return true
  }
}
registerProcessor('${MIC_WORKLET}', BetterVoiceMic)
`

// Float32 [-1, 1] at inRate -> Int16 at 16 kHz. 16 kHz context normally; linear decimation if the browser
// ignored the requested rate.
export const toInt16 = (f32, inRate) => {
  let src = f32
  if (inRate !== 16000) {
    const ratio = inRate / 16000
    const n = Math.floor(f32.length / ratio)
    src = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const p = i * ratio
      const j = Math.floor(p)
      const frac = p - j
      src[i] = f32[j] * (1 - frac) + (f32[j + 1] ?? f32[j]) * frac
    }
  }
  const out = new Int16Array(src.length)
  for (let i = 0; i < src.length; i++) {
    const v = Math.max(-1, Math.min(1, src[i]))
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff
  }
  return out
}

// Build the capture node: AudioWorkletNode when the context supports it, else the old ScriptProcessor.
// onBlock(Float32Array) gets MIC_CHUNK frames per call either way. Returns { node, stop } — stop() silences
// the callback, tells the worklet to end, and disconnects.
export const createMicNode = async (ac, onBlock) => {
  if (ac.audioWorklet?.addModule && typeof AudioWorkletNode === 'function') {
    const url = URL.createObjectURL(new Blob([MIC_WORKLET_SOURCE], { type: 'text/javascript' }))
    try {
      await ac.audioWorklet.addModule(url)
      const node = new AudioWorkletNode(ac, MIC_WORKLET, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit'
      })
      node.port.onmessage = e => {
        if (e.data instanceof Float32Array) onBlock(e.data)
      }
      return {
        node,
        kind: 'worklet',
        stop: () => {
          node.port.onmessage = null
          try {
            node.port.postMessage('stop')
            node.port.close()
          } catch {
            /* ignore */
          }
          node.disconnect()
        }
      }
    } catch {
      /* fall through to ScriptProcessor */
    } finally {
      URL.revokeObjectURL(url)
    }
  }
  const node = ac.createScriptProcessor(MIC_CHUNK, 1, 1)
  node.onaudioprocess = e => onBlock(e.inputBuffer.getChannelData(0))
  return {
    node,
    kind: 'script',
    stop: () => {
      node.onaudioprocess = null
      node.disconnect()
    }
  }
}
const SEND_EVERY_MS = 250
const MAX_POST = 1024 * 1024 // bytes of audio per request (the gateway refuses more than 2 MiB)
const GIVE_UP_MS = 10 * 60_000
const COMPOSER = '[data-composer-target]' // chat surface (app/chat/index.tsx:759)
// The chat's input form is found through OUR OWN bar: the composer.top slot renders inside the composer's form
// (ComposerPrimitive.Root, app/chat/composer/index.tsx:1345-1527, slot at :1497). No app markup selectors.
const LW_BAR = '[data-lw-bar]'
const composerFormOf = el => {
  const f = el instanceof Element ? el.closest('form') : null
  return f && f.querySelector(LW_BAR) && f.closest(COMPOSER) ? f : null
}
// the stock Send button's aria-label when idle (controls.tsx:105,188 → i18n/en.ts:3365 composer.send). When the
// agent is busy it reads Stop / Queue message / Steer… / Redirect… instead, so those are never clicked.
const SEND_LABELS = new Set(['Send'])
const START_VOICE_LABEL = 'Start voice conversation'
const PORTAL_VOICE_LABEL = 'Talk to Hermes' // the same button in the Portal composer (portal-actions.tsx, en.ts composer.talk)
const ABORT_MIN_MS = 90_000 // auto-cancel a take stuck in 'processing' after max(90 s, 3 × audio + 60 s)
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/
const randomId = () => `desk-${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 8)}`

const sleep = ms => new Promise(r => setTimeout(r, ms))
const MIC_RE = /^(voice|stop|transcribing) dictation$/i
const isMic = el => el instanceof HTMLButtonElement && MIC_RE.test((el.getAttribute('aria-label') || '').trim())
const targetOf = el => el?.closest?.(COMPOSER)?.dataset?.composerTarget || 'main'
// HUD mode (?win=hud) and the Portal composer fold the mic into a "Voice controls" menu; its dictation row
// (role menuitemcheckbox, text Voice/Stop/Transcribing dictation) is the mic there (app/chat/composer/voice-menu.tsx).
export const isDictationItemLike = (role, text) =>
  (role === 'menuitemcheckbox' || role === 'menuitem') && MIC_RE.test(String(text || '').trim())
// ── "Better Voice replaces Hermes's voice controls" (Settings → Hermes interface, replaceVoice) ──
// The Portal composer's Dictate switch (composer/portal/portal-mic-button.tsx): found by its class / data-dictation
// attribute, never its label, so every UI language matches (en "Dictate", de "Diktieren", ...).
export const isDictateBtn = el =>
  !!el &&
  el.tagName === 'BUTTON' &&
  (el.classList.contains('portal-composer-mic') || el.hasAttribute('data-dictation')) &&
  !!el.closest?.(COMPOSER)
// Which composer voice menu an open Radix menu is, from its trigger (aria-labelledby): 'opts' = the Portal split ▾
// (portal-voice-options-menu.tsx), 'more' = the Portal "…" (portal-more-menu.tsx), 'fold' = the folded classic
// "Voice" menu (voice-menu.tsx: HUD, narrow tiles; recognised by its dictation row). Else null.
export const voiceMenuKind = (trig, menu) => {
  if (!trig || !trig.closest?.(COMPOSER)) return null
  if (trig.classList.contains('portal-composer-voice-toggle')) return 'opts'
  if (trig.classList.contains('portal-composer-more')) return 'more'
  const dict = [...(menu?.querySelectorAll?.('[role="menuitemcheckbox"]') || [])].some(it =>
    isDictationItemLike(it.getAttribute('role'), it.textContent)
  )
  return dict ? 'fold' : null
}
// Hermes's "Read replies aloud" row in a voice menu, by position (language-independent): 'opts' / 'more' list
// [wake word, read aloud] as their checkbox rows, 'fold' lists [dictation, read aloud, wake word].
export const speakRowOf = (kind, menu) => {
  const rows = [...(menu?.querySelectorAll?.('[role="menuitemcheckbox"]') || [])].filter(r => !r.hasAttribute('data-lw-row'))
  if (kind === 'opts' || kind === 'more') return rows.length >= 2 ? rows[rows.length - 1] : null
  if (kind === 'fold') {
    const i = rows.findIndex(it => isDictationItemLike(it.getAttribute('role'), it.textContent))
    return i >= 0 && rows[i + 1] ? rows[i + 1] : null
  }
  return null
}
// The engine status line in the voice menu, from the last /health reply.
export function engineLine(h, { healthy = false, serverOff = false, busy = false } = {}) {
  if (serverOff) return 'Better Voice is off on the Hermes server'
  if (!healthy || !h) return 'Engine: not connected'
  const name = h.final && h.final !== 'none' && h.final !== 'unknown' ? ` · ${h.final}` : ''
  if (h.worker === 'warm' || h.turbo === 'loaded') return `Engine: warm${name}`
  if (h.worker === 'dead' || busy) return `Engine: loading…${name}`
  return `Engine: unloaded (loads on first use)${name}`
}
// The Dictate button's tooltip / accessible name while Better Voice owns it.
export function dictateTip(st, { handsFree = false, micTap = true } = {}) {
  if (st === 'hf') return 'Better Voice hands-free: tap to stop'
  if (st === 'recording') return 'Better Voice: tap to stop'
  if (st === 'busy') return 'Better Voice: transcribing… tap to dictate again'
  return handsFree && micTap ? 'Better Voice: tap for hands-free, hold to talk' : 'Better Voice: tap to dictate, hold to talk'
}
export const isHudSearch = search => {
  try {
    return new URLSearchParams(search || '').get('win') === 'hud'
  } catch {
    return false
  }
}
// The plugin's own settings key in ctx.storage (localStorage 'hermes.plugin.<id>.settings'): another window (the
// HUD, or the main window) wrote it, so this window re-reads its settings.
export const isSettingsStorageKey = key => typeof key === 'string' && /^hermes\.plugin\.[^.]+\.settings$/.test(key)
const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`

// ── shared store (one source of truth for the gestures, the queue, and every composer's bar) ──
const S = { healthy: false, serverOff: false, recording: null, takes: [], failed: [], tick: 0 }
const subs = new Set()
const notify = () => {
  S.tick++
  subs.forEach(f => f(S.tick))
}
let seqN = 0
const rootEl = () => document.documentElement

// ── lower other audio while dictating (macOS) ──
// Two transports, chosen automatically (resolve()):
//  - 'helper': a tiny helper on THIS computer at 127.0.0.1:HELPER_PORT (desktop/helper/), for split setups where
//    the gateway runs elsewhere. Token-gated (X-BV-Token).
//  - 'gateway': the plugin's own /duck/* routes, only when the gateway runs on this same computer.
// The level is RELATIVE (a % of the current volume) and the volume is never raised. Holds carry a 3 s lease that
// is renewed every second, so a crash/reload/quit restores the volume by itself; the server side also keeps a
// crash-restore state file and leaves a volume the user changed mid-take alone. Everything here fails open:
// dictation never waits on it and an error just means the audio isn't lowered.
const HELPER_PORT = 47821
const HELPER_VERSION = '1.0' // desktop/helper/bv-helper.pl $VERSION; an older running helper shows "Update"
const DUCK_LEASE_MS = 3000
const DUCK_RENEW_MS = 1000
const DUCK_LEVELS = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50]
const LOOPBACK_HOST = /^(127\.\d+\.\d+\.\d+|localhost|\[?::1\]?)$/i
const verLess = (a, b) => {
  const pa = String(a || '0').split('.').map(Number)
  const pb = String(b || '0').split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d < 0
  }
  return false
}
// This file's version: the app half. The Hermes half reports its own in /health, and the two update separately when
// Hermes runs on another computer.
const APP_VERSION = '1.1.2'
// Settings → Version, from the last /health reply. Better Voice never checks the network: `update` is what Hermes's own
// plugin check found (engine.py update_info). where: 'local' | 'remote' | 'unknown' (where the Hermes half runs).
// → { text, hint, command, attn }; attn = the user has something to do.
export function updateView(h, where = 'unknown', app = APP_VERSION) {
  const running = h?.version
  if (!running) return { text: `v${app}`, hint: '', command: '', attn: false }
  const installed = h.update?.installed || running
  const cmd = 'hermes plugins update better-voice'
  if (installed !== running)
    return { text: `v${installed} is installed; v${running} is still running`, hint: 'Restart Hermes, on the computer it runs on, to finish the update.', command: '', attn: true }
  if (h.update?.available === true)
    return { text: `Update available (you have v${running})`, hint: 'Update it in Capabilities → Plugins, or run this where Hermes runs:', command: cmd, attn: true }
  if (verLess(running, app))
    return { text: `Hermes has v${running}; this app has v${app}`, hint: 'Update the Hermes side. Run this where Hermes runs:', command: cmd, attn: true }
  if (verLess(app, running)) {
    const again = 'Capabilities → Plugins → Install from Git → FamiliarCow/hermes-better-voice, with Desktop and Force reinstall on.'
    const reload = 'press ⌘K (Ctrl+K) → Reload desktop plugins.'
    return {
      text: `This app has v${app}; Hermes has v${running}`,
      hint: where === 'local' ? `To finish the update, ${reload}` : where === 'remote' ? `Update this computer: ${again}` : `First ${reload} If this stays: ${again}`,
      command: '',
      attn: true
    }
  }
  return { text: `v${running}${h.update?.available === false ? ' · up to date' : ''}`, hint: '', command: '', attn: false }
}
// What the "Audio control on this computer" row says and offers, from createDucker().resolve()'s answer.
// `seen` = a helper has answered with the right key on this computer before (so silence means "not responding").
// attn: needs the user (accent button + a one-line hint under it).
const DUCK_HINT = act => `Click ${{ setup: 'Set up', update: 'Update', repair: 'Repair' }[act]}, press Enter in the chat that opens, then approve`
export function duckStateFor(info, seen) {
  const h = info && info.helper
  if (h && h.token_ok === true) {
    if (verLess(h.version, HELPER_VERSION))
      return { text: `Update available (v${h.version} → v${HELPER_VERSION})`, action: 'update', attn: true, hint: DUCK_HINT('update') }
    return { ok: true, text: `Connected (v${h.version})`, action: 'remove' }
  }
  if (info && info.mode === 'gateway') return { ok: true, text: 'Works on this computer', action: null }
  if (info && info.local)
    return { text: 'Restart Hermes to finish updating Better Voice, then reopen this page.', action: null }
  if (h && h.token_ok === false)
    return { text: "Helper installed, but its key doesn't match", action: 'repair', attn: true, hint: DUCK_HINT('repair') }
  if (seen) return { text: 'Helper not responding', action: 'repair', attn: true, hint: DUCK_HINT('repair') }
  return { text: 'Needs a small helper on this computer', action: 'setup', attn: true, hint: DUCK_HINT('setup') }
}
// After the user flips "Lower other audio" ON: open the setup chat only when the helper is simply missing and Hermes
// is known to run on another computer (never on the same computer or when that is unknown, never when a helper is
// connected or merely needs update/repair).
export const autoSetupWanted = (info, seen) => !!info && info.where === 'remote' && duckStateFor(info, seen).action === 'setup'
// Where the gateway runs, from the active connection id and host.connections() rows: 'local' | 'remote' | 'unknown'.
// Desktop's own spawned gateway is connection 'local'; a registered URL/SSH connection counts as local when its host
// is loopback. Anything else (Tailscale, LAN, SSH, cloud) is another computer. No usable answer = 'unknown'.
export function classifyGateway(id, rows) {
  if (id === 'local') return 'local'
  if (!Array.isArray(rows)) return 'unknown'
  const row = rows.find(r => r && (id ? r.id === id : r.primary))
  if (!row) return 'unknown'
  if (row.kind === 'local') return 'local'
  let h = ''
  try {
    h = row.url ? new URL(row.url).hostname : row.kind === 'ssh' ? String(row.host || '') : ''
  } catch {
    return 'unknown'
  }
  if (!h) return 'unknown'
  return LOOPBACK_HOST.test(h) ? 'local' : 'remote'
}
// Which row sits under "Lower other audio": 'helper' (Set up/Update/Repair/Remove) only when Hermes is known to run
// on another computer; 'restart' when it runs here but its audio routes are missing (an update not loaded yet);
// otherwise nothing at all: same computer just works, and unknown hides the helper (ducking still uses one if present).
export function duckRowKind(info) {
  if (!info) return null
  if (info.where === 'remote') return 'helper'
  if (info.where === 'local' && info.mode !== 'helper' && !info.gateway) return 'restart'
  return null
}

// deps: { helper(path, {method, body}) -> {status, json}, gateway(path, {method, body}) -> json,
//         isLocalGateway() -> true | false | null (unknown), enabled() -> bool, level() -> 0-50, startDelayMs() -> ms,
//         setTimeout, clearTimeout, setInterval, clearInterval, now() }
export function createDucker(deps) {
  let cache = null // { at, info }
  let chain = Promise.resolve() // hold/renew/release go out strictly in order
  let take = null // { mode, delay, renew, holding, cancelled }
  const run = fn => {
    const p = chain.then(fn, fn)
    chain = p.catch(() => {})
    return p
  }
  const helperStatus = async () => {
    try {
      const r = await deps.helper('/status', { method: 'GET' })
      return r && r.status === 200 && r.json && r.json.version ? r.json : null
    } catch {
      return null
    }
  }
  const gatewayStatus = async () => {
    try {
      const j = await deps.gateway('/duck/status', { method: 'GET' })
      return j && typeof j === 'object' ? j : null
    } catch {
      return null // an older gateway without the routes (not restarted yet) lands here
    }
  }
  // { mode: 'helper'|'gateway'|'none', helper: status|null, local: bool, where: 'local'|'remote'|'unknown',
  //   gateway: status|null }
  const resolve = async (force = false) => {
    if (!force && cache && deps.now() - cache.at < 15_000) return cache.info
    const helper = await helperStatus()
    let where = 'unknown'
    try {
      const r = await deps.isLocalGateway()
      where = r === true ? 'local' : r === false ? 'remote' : 'unknown'
    } catch {
      where = 'unknown'
    }
    const local = where === 'local'
    const gateway = local ? await gatewayStatus() : null
    let mode = 'none'
    if (helper && helper.token_ok === true) mode = 'helper'
    else if (local && gateway && gateway.supported) mode = 'gateway'
    const info = { mode, helper, local, where, gateway }
    cache = { at: deps.now(), info }
    return info
  }
  const send = async (mode, path, body) => {
    try {
      if (mode === 'helper') {
        const r = await deps.helper(path, { method: 'POST', body })
        if (r && r.status === 401) cache = null // token changed (repair re-keyed it): re-resolve next time
        return r && r.json
      }
      return await deps.gateway(`/duck${path}`, { method: 'POST', body })
    } catch {
      cache = null
      return null
    }
  }
  const start = () => {
    if (take) stop()
    if (!deps.enabled()) return
    const t = { mode: 'none', delay: 0, renew: 0, holding: false, cancelled: false }
    take = t
    // lower just AFTER the start beep, so the beep is heard at the normal volume
    t.delay = deps.setTimeout(async () => {
      t.delay = 0
      const info = await resolve()
      if (t.cancelled || info.mode === 'none') return
      t.mode = info.mode
      const level = deps.level()
      t.holding = true // from here on, stop() always sends a release (even if this hold's answer never arrives)
      run(() => send(t.mode, '/hold', { level, lease_ms: DUCK_LEASE_MS }))
      t.renew = deps.setInterval(() => {
        if (!t.cancelled) run(() => send(t.mode, '/hold', { level, lease_ms: DUCK_LEASE_MS }))
      }, DUCK_RENEW_MS)
    }, Math.max(0, deps.startDelayMs()))
  }
  // -> { held, done }: `done` resolves once the volume is back (await it, capped, before the stop beep)
  const stop = () => {
    const t = take
    take = null
    if (!t) return { held: false, done: Promise.resolve() }
    t.cancelled = true
    if (t.delay) deps.clearTimeout(t.delay)
    if (t.renew) deps.clearInterval(t.renew)
    if (!t.holding) return { held: false, done: Promise.resolve() }
    return { held: true, done: run(() => send(t.mode, '/release', {})) }
  }
  return { resolve, start, stop, invalidate: () => (cache = null), get active() { return !!take } }
}

// ── Settings → Engines: pure view of the gateway's GET /engines report (tested in tests/engines_view.mjs) ──
const ENGINE_NAMES = {
  moonshine: 'Moonshine',
  'sherpa-fastconformer': 'FastConformer (sherpa-onnx)',
  'faster-whisper': 'faster-whisper (CPU)',
  'mlx-whisper': 'Whisper on the Apple GPU (mlx)'
}
export const engineName = id => {
  if (!id || id === 'none') return 'Off'
  const [e, m] = String(id).split(':')
  return m ? `${ENGINE_NAMES[e] || e} · ${m}` : ENGINE_NAMES[e] || e
}
const fmtSize = b => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b > 0 ? `${Math.round(b / 1e6)} MB` : '')
// kind: 'preview' | 'final'. Returns the dropdown's choices (installed + supported only) and value, plus the notes
// to show under it: the config default in use (Settings has nothing saved yet), what is actually in use when that
// differs, and one missing engine to add. Settings is canonical: a choice saved here always beats a config key.
// where: 'local' (Hermes runs on this computer: plain wording) | 'remote' | 'unknown' (say which computer).
export function engineView(kind, report, where) {
  const k = report && report.kinds && report.kinds[kind]
  if (!k) return null
  const opts = (k.options || []).filter(o => o.installed && o.supported)
  const choices = opts.map(o => ({ id: o.id, label: engineName(o.id) + (o.id === k.recommended ? ' (recommended)' : '') }))
  if (kind === 'preview') choices.push({ id: 'none', label: 'Off' + (k.recommended === 'none' ? ' (recommended)' : '') })
  const has = id => choices.some(c => c.id === id)
  const cfg = k.from_config || []
  // while a config default is in use nothing is selected, so picking any engine (even the one in use) saves it here
  const value = has(k.saved) ? k.saved : !cfg.length && has(k.effective) ? k.effective : ''
  const missing = (k.options || []).filter(o => o.supported && !o.installed && o.command)
  missing.sort((a, b) => (b.id === k.recommended) - (a.id === k.recommended))
  let add = null
  if (missing.length) {
    const m = missing[0]
    const rec = m.id === k.recommended
    const size = fmtSize(m.size)
    add = {
      text:
        `${rec ? 'Recommended for this machine' : 'Not installed'}: ${engineName(m.id)}${size ? ` (${size} download)` : ''}. ` +
        (where === 'local' ? 'Add it by running this in Terminal' : 'Add it by running this on the computer Hermes runs on') +
        (missing.length > 1 ? ` (+${missing.length - 1} more: --list shows them):` : ':'),
      command: m.command
    }
  }
  return {
    choices,
    value,
    override: fromConfigNote(cfg),
    inUse: k.effective && k.effective !== value ? `In use now: ${engineName(k.effective)}` : '',
    add
  }
}
// Informational note while a stt.better_voice config key is in effect because nothing is saved in Settings yet
// (keys: 'name=value' strings from the report's from_config), or ''. Never says config "wins": a pick here replaces it.
export function fromConfigNote(keys, now) {
  if (!keys || !keys.length) return ''
  return `Using ${keys.map(k => `stt.better_voice.${k}`).join(', ')} from your Hermes config${now ? ` (${now})` : ''} until you pick here.`
}
// Settings → Engines → "Transcribe while recording" from report.stream ({saved: auto|on|off, effective, auto,
// final_engine, from_config}). value = the saved choice ('' while a config default is in use, so any pick saves);
// note = the config default in use, or what Automatic does right now.
export const STREAM_CHOICES = [
  { id: 'auto', label: 'Automatic' },
  { id: 'on', label: 'On' },
  { id: 'off', label: 'Off' }
]
export function streamView(report) {
  const s = report && report.stream
  if (!s) return null
  const cfg = s.from_config || []
  const value = cfg.length ? '' : STREAM_CHOICES.some(c => c.id === s.saved) ? s.saved : 'auto'
  let note = ''
  if (cfg.length) note = fromConfigNote(cfg, s.effective ? 'on' : 'off')
  else if (value === 'auto')
    note = `Automatic: ${s.effective ? 'on' : 'off'} now` + (s.final_engine ? `, because the final engine is ${engineName(s.final_engine)}.` : '.')
  return { value, note, effective: !!s.effective }
}
// Settings → Engines → "Unload when idle" from report.idle ({saved, effective, from_config}; minutes, 0 = keep
// loaded). value = the saved choice ('' while a config default is in use); note = that config default.
export const IDLE_CHOICES = [
  { id: '5', label: '5 min' },
  { id: '10', label: '10 min' },
  { id: '30', label: '30 min' },
  { id: '0', label: 'Keep loaded' }
]
export function idleView(report) {
  const s = report && report.idle
  if (!s) return null
  const cfg = s.from_config || []
  const value = cfg.length ? '' : IDLE_CHOICES.some(c => c.id === String(s.saved)) ? String(s.saved) : '10'
  const eff = Number(s.effective)
  const note = fromConfigNote(cfg, eff > 0 ? `they unload after ${eff} min` : 'they stay loaded')
  return { value, note }
}
// "Last take" line from report.last ({preview, final, fallback, source, error}), or '' before any dictation.
export function lastTakeText(last) {
  if (!last || !last.at) return ''
  const p = last.preview ? engineName(last.preview) : 'no live preview'
  const f = last.final
    ? engineName(last.final) + (last.fallback ? ' (fallback: the chosen engine failed)' : '')
    : last.source === 'preview'
      ? `none: kept the preview text${last.error ? ` (${last.error})` : ''}`
      : `failed${last.error ? ` (${last.error})` : ''}`
  return `Preview: ${p}. Final: ${f}.`
}

// ── per-agent scope (chat switching) ──
// Hermes Desktop sends every plugin REST call to the agent that OWNS the focused chat (apps/desktop/src/api/plugins.ts
// pluginRequestScope/pluginRest). An agent whose profile lacks this plugin answers 404 for every route, so readiness is
// cached per (connection, profile) scope, never globally. A scope never checked is not ready (fail closed).
export const scopeKeyOf = (connectionId, profile) => `${connectionId || ''}|${profile || ''}`
const NOT_FOUND = /\b404\b|not found/i
export function scopeHealth() {
  const m = new Map() // scope key -> { healthy, missing, fails }
  return {
    get: key => m.get(key) || null,
    ready: key => !!m.get(key)?.healthy,
    known: key => m.has(key),
    // r: the /health reply; err: the thrown error (one or the other)
    record(key, r, err) {
      const prev = m.get(key) || { healthy: false, missing: false, fails: 0 }
      let next
      if (err === undefined) {
        const ok = !!r?.ok
        next = { healthy: ok, missing: false, fails: ok ? 0 : prev.fails + 1 }
      } else {
        const missing = NOT_FOUND.test(String(err?.message || err)) // this agent has no better-voice routes
        const fails = prev.fails + 1
        // a 404 is definitive; one transient network error keeps a scope that was ready, two do not
        next = { healthy: !missing && prev.healthy && fails < 2, missing, fails }
      }
      m.set(key, next)
      return next
    },
    clear: () => m.clear()
  }
}
// Same chat? a, b: { stored, addr } (durable stored id / runtime id; both null = the fresh draft). Either id
// matching is enough, so a runtime id appearing later for the same stored chat is not a switch.
export function sameChat(a, b) {
  const as = a?.stored || null, aa = a?.addr || null, bs = b?.stored || null, ba = b?.addr || null
  if (as && bs) return as === bs
  if (aa && ba) return aa === ba
  return !as && !aa && !bs && !ba
}
// What a chat change does to a take ('gone' = its tile composer left the DOM). 'discard': still recording (no send,
// no insert); 'detach': transcribing/landing for a chat that is no longer focused (never sent; lands only in its own
// chat's draft, by address); 'keep': unaffected.
export function takeFate(t, focused, gone = false) {
  if (!t || t.aborted || (!gone && sameChat(t, focused))) return 'keep'
  if (t.state === 'recording') return 'discard'
  if (t.state === 'processing' || t.state === 'ready' || t.state === 'inserting') return 'detach'
  return 'keep'
}
// A send (auto-send or queued Enter) only ever goes into the chat that is focused now, never for a detached take.
// (A scheduled auto-send whose chat lost focus goes through deliverAway instead: addressed to its own chat only.)
export const maySend = (chat, focused, detached = false) => !detached && sameChat(chat, focused)

// ── send after a chat switch ("send away") ──
// A take whose auto-send was scheduled (countdown running, or transcribing with auto-send on) keeps its schedule
// after a chat switch and is sent to the chat it was dictated in, never to the chat on screen.
// The message = that chat's draft + dictation that landed while away (not in the draft: its composer is unmounted).
export const joinDraft = (draft, extra = []) =>
  [String(draft || '').replace(/\s+$/, ''), ...extra.map(s => String(s || '').trim())].filter(s => s.trim()).join('\n\n')
// The route (host.profileRoutes() entry) that owns a chat, from its owner ({ connectionId, profile }) at take start.
export function routeFor(routes, owner) {
  if (!owner?.connectionId || !Array.isArray(routes)) return null
  const hit = routes.filter(r => r && r.connectionId === owner.connectionId && r.profile === owner.profile)
  return hit.length === 1 ? hit[0] : null // ambiguous or gone: never guess a backend
}
export const SESSION_BUSY = /session[ _]busy|\b4009\b/i // the settle race (submit.ts:279); 'queued' sends otherwise queue
export const AWAY_BUSY_MS = 120_000
// One send to a chat that is not focused. job: { addr (runtime id), stored, owner, extra: [text], mustInclude }.
// io: { getDraft(id), submitVisible(id, text) → bool, clearVisible(id), route(owner) → route|null,
//       request(route, method, params), now(), sleep(ms) }.
// → { how: 'visible' | 'gateway' | 'empty' | 'fallback', base, why }
//   visible:  a mounted surface shows that chat (e.g. a tile side by side): host.composer.submit, as if Enter
//   gateway:  host.requestProfile(route, 'prompt.submit', { queued: true }): runs after a reply in progress, never
//             interrupts it (Hermes' queue-drain semantics, use-prompt-actions/submit.ts:1382-1387)
//   fallback: nothing sent; the text stays in (or lands in) that chat's draft
export async function deliverAway(job, io) {
  const id = job.stored || job.addr
  if (!id) return { how: 'fallback', why: 'no-session' }
  let draft = null
  try {
    draft = await io.getDraft(id)
  } catch {
    draft = null
  }
  const extra = job.extra || []
  if (typeof draft !== 'string' && !extra.length) return { how: 'fallback', why: 'no-draft' }
  const base = typeof draft === 'string' ? draft : ''
  // the stash lags the editor: never send something other than what was dictated (the newest text must be there)
  const must = String(job.mustInclude || '').trim()
  if (must && !base.includes(must) && !extra.some(x => String(x).includes(must))) return { how: 'fallback', why: 'stale-draft' }
  const text = joinDraft(base, extra)
  if (!text.trim()) return { how: 'empty', base }
  let shown = false
  try {
    shown = io.submitVisible(id, text) === true
  } catch {
    shown = false
  }
  if (shown) {
    try {
      await io.clearVisible(id)
    } catch {
      /* sent; the draft stays */
    }
    return { how: 'visible', base }
  }
  if (!job.addr) return { how: 'fallback', why: 'no-runtime' }
  let route = null
  try {
    route = await io.route(job.owner)
  } catch {
    route = null
  }
  if (!route) return { how: 'fallback', why: 'no-route' }
  const deadline = io.now() + (job.busyMs ?? AWAY_BUSY_MS)
  for (;;) {
    try {
      await io.request(route, 'prompt.submit', { session_id: job.addr, text, queued: true })
      return { how: 'gateway', base }
    } catch (e) {
      const why = String(e?.message || e)
      // no answer in time: it may have been taken. Never resend (a duplicate turn); say so instead
      if (/timed? ?out/i.test(why)) return { how: 'unknown', base, why }
      if (!SESSION_BUSY.test(why) || io.now() >= deadline) return { how: 'fallback', why }
      await io.sleep(1000) // still settling the last turn: Hermes' own clients retry the same way
    }
  }
}
// What an auto-send countdown does when it reaches 0. cd: its chat; focused: the chat on screen.
// 'hold' (recording in this chat's composer area: wait for the stop) | 'wait' (a later take for that chat is still
// landing) | 'away' (send to its own chat: deliverAway) | 'here' (send in the focused chat's composer: sendNow).
// A chat switch never turns a scheduled send into one for the newly focused chat: only sameChat → 'here'.
export function fireAction(cd, focused, { recording = false, pending = 0 } = {}) {
  const away = !sameChat(cd, focused)
  if (!away && recording) return 'hold'
  if (away && pending) return 'wait'
  return away ? 'away' : 'here'
}
export const awayMissText = (title, unknown = false) =>
  unknown
    ? `Your message to ${title || 'that chat'} may not have been sent — Hermes didn't answer. Check that chat`
    : `Your message to ${title || 'that chat'} wasn't sent — it's in that chat's draft`
// Inline row text after an attempt to dictate in a chat whose profile has no better-voice routes (not installed there,
// or not enabled: both answer 404, so the row gives the fix for each).
export function missingText(profile) {
  const cli = profile ? `hermes -p ${profile}` : 'hermes'
  return (
    `Better Voice isn't on for ${profile ? `the ${profile}` : 'this'} profile. Turn it on for that profile in Capabilities → Plugins, ` +
    `or where Hermes runs: ${cli} plugins enable better-voice ` +
    `(not installed there yet: ${cli} plugins install FamiliarCow/hermes-better-voice --enable)`
  )
}

// ── hands-free mode: pure helpers (tests/handsfree.mjs) ──
// While hands-free is on the mic stays open; a small energy VAD (a port of the gateway's Segmenter, engine.py) turns
// each stretch of speech into a normal take, and a pause sends the message.
export const VAD_FRAME = 320 // 20 ms at 16 kHz, same as engine.py SEG_FRAME
export const HF = {
  onsetMs: 200, // a take starts after this much voice...
  onsetWinMs: 300, // ...within this window
  endMs: 700, // a take ends after this much silence...
  endLongMs: 1400, // ...or this much when the words so far trail off ("and", "um", "the"…)
  pauseMs: 250, // a pause this long inside a take marks where a voice command may start
  cmdAfterMs: 500, // a command phrase fires after this much silence
  minVoicedMs: 500, // a take with less voice than this is dropped silently
  prerollSamples: 12800, // 800 ms of audio before the onset goes into the take
  speakGraceMs: 500, // a spoken reply can't be talked over in its first half second (its own start)
  speakBoostDb: 8 // while a reply plays, voice must be this much louder to count (echo residue)
}
// Energy of one frame in dBFS (engine.py Segmenter._frame_db). pcm: Int16Array.
export function frameDb(pcm, from = 0, to = pcm.length) {
  const n = to - from
  if (n <= 0) return -90
  let e = 0
  for (let i = from; i < to; i++) e += pcm[i] * pcm[i]
  e /= n
  return e > 0 ? 10 * Math.log10(e / (32768 * 32768)) : -90
}
// Stateful VAD over 16 kHz Int16 blocks. The noise floor drops fast into pauses and rises 0.25 dB/s, voiced means
// louder than max(floor + 10 dB, -62 dB): the same numbers as engine.py, so desktop and gateway agree.
// feed(pcm, boostDb = 0) -> { frames, voiced } for the frames finished by this block; the state carries:
//   sil (silent frames in a row), run (voiced frames within the last onset window), voicedTotal.
// warmup: for the first N frames the floor follows the quietest frame so far instead of the first one (hands-free can
// start while you are already talking; engine.py's Segmenter starts at a take's first frame, which is never speech-only).
export function createVad({ warmup = 0 } = {}) {
  const st = { floor: null, rest: new Int16Array(0), sil: 0, win: [], winVoiced: 0, voicedTotal: 0, frames: 0 }
  const winN = Math.round(HF.onsetWinMs / 20)
  const push = (d, boost) => {
    let f = st.floor
    if (f === null) f = warmup && d <= -89 ? null : d
    else if (st.frames < warmup) f = d > -89 ? Math.min(f, d) : f // digital silence (a cold mic's first blocks) never seeds it
    else if (d < f) f = f * 0.6 + d * 0.4
    else f += 0.005
    st.floor = f
    const v = f !== null && d > Math.max(f + 10 + boost, -62 + boost)
    st.sil = v ? 0 : st.sil + 1
    st.win.push(v ? 1 : 0)
    st.winVoiced += v ? 1 : 0
    if (st.win.length > winN) st.winVoiced -= st.win.shift()
    if (v) st.voicedTotal++
    st.frames++
    return v
  }
  return {
    state: st,
    feed(pcm, boostDb = 0) {
      let buf = pcm
      if (st.rest.length) {
        buf = new Int16Array(st.rest.length + pcm.length)
        buf.set(st.rest, 0)
        buf.set(pcm, st.rest.length)
      }
      const n = Math.floor(buf.length / VAD_FRAME) * VAD_FRAME
      let frames = 0
      let voiced = 0
      for (let off = 0; off < n; off += VAD_FRAME) {
        frames++
        if (push(frameDb(buf, off, off + VAD_FRAME), boostDb)) voiced++
      }
      st.rest = buf.slice(n)
      return { frames, voiced }
    },
    silMs: () => st.sil * 20,
    onset: () => st.winVoiced * 20 >= HF.onsetMs,
    reset() {
      st.sil = 0
      st.win = []
      st.winVoiced = 0
    }
  }
}
// How long a pause ends a take: longer when the words so far trail off (copied from Hermes's voice-endpointing.ts).
const TRAILING = new Set(['and', 'but', 'so', 'or', 'um', 'uh', 'the', 'a', 'an', 'to', 'of', 'because', 'with', 'for', 'if', 'that', 'like', 'then', 'my', 'your'])
export function endSilenceMs(partial) {
  const w = splitWords(partial)
  const last = w.length ? normWord(w[w.length - 1]) : ''
  return TRAILING.has(last) ? HF.endLongMs : HF.endMs
}
// One-letter slips allowed in words of 4+ letters ("scrach" = "scratch"); short words must match exactly.
const near = (a, b) => {
  if (a === b) return true
  if (a.length < 4 || b.length < 4 || Math.abs(a.length - b.length) > 1) return false
  let i = 0
  let j = 0
  let edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++
      j++
      continue
    }
    if (++edits > 1) return false
    if (a.length > b.length) i++
    else if (b.length > a.length) j++
    else {
      i++
      j++
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1
}
export const phraseWords = s => splitWords(s).map(normWord).filter(Boolean)
// Does `text` END with this phrase? -> index of the phrase's first word, or -1.
function endsWithPhrase(words, phrase) {
  const p = phraseWords(phrase)
  if (!p.length || words.length < p.length) return -1
  const at = words.length - p.length
  for (let k = 0; k < p.length; k++) if (!near(words[at + k], p[k])) return -1
  return at
}
// A voice command: the phrase must be the LAST words of the take and start right after a pause, i.e. at the take's
// start (a take begins after silence) or at a pause snapshot (the preview's word count when the voice came back after
// ≥ HF.pauseMs; the preview lags, so one word later still counts). "can you send it" in one breath is just text.
// phrases: { send, cancel, stop } (empty = off). -> { kind, at } | null
export function matchCommand(text, pauses, phrases) {
  const words = phraseWords(text)
  if (!words.length || !phrases) return null
  for (const kind of ['stop', 'cancel', 'send']) {
    const at = endsWithPhrase(words, phrases[kind])
    if (at < 0) continue
    if (at === 0 || (pauses || []).some(p => at === p || at === p + 1)) return { kind, at }
  }
  return null
}
// Remove the command phrase from the end of the final (punctuated) text: "Fix the tests. Send it." -> "Fix the
// tests." Only trailing words that match the phrase are removed, never other words. -> { text, found }
export function stripCommand(text, phrase) {
  const s = String(text || '').trim()
  const p = phraseWords(phrase)
  if (!p.length || !s) return { text: s, found: false }
  const toks = s.split(/\s+/)
  const words = toks.map(normWord)
  // trailing tokens that are punctuation only ("…", "-") don't count as words
  let end = toks.length
  while (end > 0 && !words[end - 1]) end--
  const at = endsWithPhrase(words.slice(0, end), phrase)
  if (at < 0) return { text: s, found: false }
  const kept = toks.slice(0, at).join(' ').replace(/[\s,;:–—-]+$/, '')
  return { text: kept, found: true }
}
// Whisper's usual output for near-silence or a breath. Only a take that is nothing but this is dropped (hands-free).
// Only for takes with little voice (hfFinal): a clearly spoken "thank you" to Hermes is kept.
const HALLUCINATIONS = new Set(['you', 'thank you', 'thank you very much', 'thanks for watching', 'thank you for watching', 'thank you so much for watching', 'subtitles by the amaraorg community', 'please subscribe'])
export const isHallucination = text => {
  const w = phraseWords(text)
  return !w.length || HALLUCINATIONS.has(w.join(' '))
}
// Double-tap detector (Space taps with an empty composer): tap(now) is true on the second tap within `win` ms.
export function createDoubleTap(win = 400) {
  let last = -Infinity
  return {
    tap(now) {
      if (now - last <= win) {
        last = -Infinity
        return true
      }
      last = now
      return false
    },
    reset() {
      last = -Infinity
    }
  }
}
// Spoken replies: the reply as plain speech (no code, links or markdown), cut to "speak at most".
// max: 'two' (first two sentences) | 'para' (first paragraph) | 'all'.
export function speakable(text, max = 'two') {
  let t = String(text || '')
  t = t.replace(/```[\s\S]*?(```|$)/g, ' (code) ')
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  t = t.replace(/https?:\/\/\S+/g, ' link ')
  t = t.replace(/`([^`]*)`/g, '$1')
  t = t.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
  t = t.replace(/(\*\*|__|\*|_|~~)(?=\S)([\s\S]*?\S)\1/g, '$2')
  t = t.replace(/^\s*\|.*\|\s*$/gm, ' ')
  const paras = t.split(/\n\s*\n/).map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (!paras.length) return ''
  if (max === 'para') return paras[0].slice(0, 4000)
  const all = paras.join(' ')
  if (max === 'all') return all.slice(0, 4000)
  const sentences = all.match(/[^.!?]+(?:[.!?]+["')\]]*|$)/g) || [all]
  return sentences.slice(0, 2).join(' ').replace(/\s+/g, ' ').trim().slice(0, 4000)
}
// How hands-free stopped, and whether that sends the message. With "Send after a pause" off, stopping it on purpose
// is how you send: the start/stop key, the mic, double-tap Space, ⌘K / the Hermes keybinding, the HUD/Portal menu
// row, the "stop listening" phrase. Never: the ✕ (cancel), idle auto-off, a chat switch, the mic failing, turning
// the feature off in Settings, the plugin unloading, or after its own send ("Keep listening" off).
export const HF_STOP_SENDS = ['key', 'mic', 'space', 'command', 'menu', 'phrase']
export const hfStopSends = (why, p) => !p?.hfPauseSend && HF_STOP_SENDS.includes(why)
// what will send the message, for the status row
export const hfSendsWhen = p => (p?.hfPauseSend ? `sends after a ${pauseLabel(p.hfPauseSec)} pause` : 'sends when you stop')
// The hands-free row's state: speaking > waiting (due, Hermes still replying) > sending (the pause bar) > listening.
// p: the prefs; the listening states say what will send the message.
export function hfStatus({ speaking = false, waiting = false, sending = false, recording = false, busy = false } = {}, p = null) {
  const how = p ? ` · ${hfSendsWhen(p)}` : ''
  if (speaking) return { id: 'speaking', text: 'Speaking the reply (talk or press a key to stop)' }
  if (waiting) return { id: 'waiting', text: 'Waiting for Hermes to finish, then sending' }
  if (sending) return { id: 'sending', text: p && !p.hfPauseSend ? 'Sending' : 'Sending after the pause' }
  if (recording) return { id: 'hearing', text: `Listening${how}` }
  if (busy) return { id: 'listening', text: `Listening while Hermes replies${how}` }
  return { id: 'listening', text: `Listening${how}` }
}
// The row left behind when hands-free turned itself off after a silence (its text was not sent)
export const hfIdleNote = (min, unsent) =>
  `Hands-free turned off after ${min} min of silence${unsent ? '. Your message is still in the composer, not sent' : ''}`
// What one composer's voice bar shows (VoiceBar renders exactly this). Everything is keyed by the composer target
// and the chat: S.recording, hands-free and the countdowns are window-wide, so another composer's (or chat's) take,
// recording or still transcribing, never shows here.
//   rows: push-to-talk / plain takes, one row each (unchanged)
//   hf:   while hands-free runs in THIS composer and chat: the one bar, every take of that chat folded into it
//         (live: the take being recorded; working: takes still transcribing; shown: whose words the bar shows),
//         with its state text and what Escape will do. rows is then empty: one bar, one mic, one ✕.
// hf: { on, target, chat, escArmed, speaking }; countdowns: [{ target, addr, stored, hf, waiting }];
// pendingSend: a queued or counting-down send for this composer's chat (Escape cancels it first)
export function barModel({ target, takes = [], recording = null, chat = null, hf = null, countdowns = [], pendingSend = false, busy = false, prefs = null } = {}) {
  if (!target) return { rows: [], hf: null }
  const pending = takes
    .filter(t => t.target === target && !t.detached && (t.state === 'recording' || t.state === 'processing'))
    .sort((x, y) => x.seq - y.seq)
  const here = !!hf?.on && target === hf.target && sameChat(hf.chat, chat)
  if (!here) return { rows: pending, hf: null }
  const mine = pending.filter(t => sameChat(t, hf.chat)) // another chat's take here is detached on the next check
  const live = mine.find(t => t === recording) || null
  const working = mine.filter(t => t.state === 'processing')
  const cd = countdowns.find(c => c.hf && c.target === target && sameChat(c, chat))
  const status = hfStatus({ speaking: !!hf.speaking, waiting: !!cd?.waiting, sending: !!cd, recording: !!live, busy }, prefs)
  const hasTake = !!live || working.length > 0 || !!pendingSend
  const esc = hf.escArmed ? 'Esc again exits hands-free' : hasTake ? 'Esc cancels this take' : 'Esc exits hands-free'
  const ht = prefs?.hfTrigger
  const stopBy = [ht ? triggerLabel(ht) : '', prefs?.hfCommands && prefs?.hfStopPhrase ? `“${prefs.hfStopPhrase}”` : ''].filter(Boolean).join(' or ')
  const stop = stopBy ? `${stopBy} ${prefs?.hfPauseSend ? 'stops' : 'stops and sends'}` : ''
  return {
    rows: [],
    hf: {
      live,
      working,
      shown: live || working[working.length - 1] || null,
      status,
      hasTake,
      esc,
      hint: [stop, esc].filter(Boolean).join(' · ')
    }
  }
}
// Escape while hands-free runs in this composer (nested): a reply being read out stops first; then the current take
// (recording, transcribing, or its queued / counting-down send) is cancelled and hands-free keeps listening; the
// next Escape (or the first, with nothing to cancel) exits hands-free without sending. 'pass' = not ours.
export function hfEscape({ here = false, armed = false, hasTake = false, speaking = false } = {}) {
  if (!here) return 'pass'
  if (speaking) return 'hush'
  return armed || !hasTake ? 'exit' : 'cancel'
}
// The composer mic's state, per composer (data-lw-st): only the composer that owns the recording / transcribing
// take / hands-free session shows it, so two composers never both show a recording mic.
export function composerLw(target, { recording = null, takes = [], hf = null } = {}) {
  if (recording && recording.target === target) return 'recording'
  if (takes.some(t => t.target === target && t.state === 'processing')) return 'busy'
  if (hf?.on && hf.target === target) return 'hf'
  return null
}
// The echo guard: a take that only repeats what was just spoken (the speaker leaking into the mic) is dropped.
export function isEcho(take, spoken) {
  const a = phraseWords(take).join(' ')
  const b = phraseWords(spoken).join(' ')
  return a.split(' ').length >= 3 && !!b && b.includes(a)
}

export default {
  id: ID,
  name: 'Better Voice',
  register(ctx) {
    const api = (path, opts) => ctx.rest(path, opts)
    // Everything is 'info': the app auto-dismisses info toasts (~5 s) but keeps warning/error until clicked.
    const toast = (message, _kind, extra) => {
      try {
        host.notify({ kind: 'info', message, durationMs: 8000, ...(extra || {}) })
      } catch {
        /* toast unavailable */
      }
    }
    const root = rootEl()
    let disposed = false
    const IS_HUD = isHudSearch(typeof location === 'undefined' ? '' : location.search) // the HUD window (?win=hud)

    // the agent whose backend ctx.rest reaches right now (= the focused chat's owner) and the focused chat
    const rd = (a, d = null) => {
      try {
        return a?.get?.() ?? d
      } catch {
        return d
      }
    }
    const scopeNow = () => {
      const o = rd(host.state?.focusedSessionOwner)
      const profile = o?.profile || rd(host.state?.profile, '') || ''
      return { key: scopeKeyOf(o?.connectionId || rd(host.state?.connectionId, ''), profile), profile }
    }
    const chatNow = () => ({ stored: rd(host.state?.focusedStoredSessionId), addr: rd(host.state?.focusedSessionId) })
    const ownerNow = () => {
      const o = rd(host.state?.focusedSessionOwner)
      return o?.connectionId ? { connectionId: String(o.connectionId), profile: String(o.profile || '') } : null
    }
    const health = scopeHealth()
    const notices = new Map() // scope key -> inline row text (a take that could not start)
    let missed = null // { key, chat }: dictation was tried in this chat, whose profile has no Better Voice (missingText row)
    // a call for a take of another agent waits until that agent's chat is focused again (ctx.rest can't address it)
    const later = new Map() // scope key -> [fn]
    const forScope = (t, fn) => {
      if (!t.scope || t.scope === scopeNow().key) return fn()
      if (!later.has(t.scope)) later.set(t.scope, [])
      later.get(t.scope).push(fn)
    }

    // persistent client id (survives app restarts) so results that finished while we were gone can be found again
    let CLIENT = ''
    try {
      CLIENT = String(ctx.storage.get('clientId', '') || '')
    } catch {
      CLIENT = ''
    }
    if (!SAFE_ID.test(CLIENT)) {
      CLIENT = randomId()
      try {
        ctx.storage.set('clientId', CLIENT)
      } catch {
        /* storage unavailable: per-launch id, recovery just finds nothing */
      }
    }
    const ownIds = new Set() // take ids created/handled by this session (never offered as "from last session")

    // ── settings (ctx.storage 'settings'; applied live through the prefs atom) ──
    let saved = null
    try {
      saved = ctx.storage.get('settings', null)
    } catch {
      saved = null
    }
    const firstRun = !saved || typeof saved !== 'object'
    const migrated = !firstRun && migrate(saved) !== saved
    const prefs = atom(sanitize(firstRun ? { ...DEFAULTS, replaceVoice: HIDE_VOICE_BUTTON_ON_FIRST_RUN } : migrate(saved)))
    if (firstRun || migrated || !('replaceVoice' in saved)) {
      try {
        ctx.storage.set('settings', prefs.get())
      } catch {
        /* storage unavailable: settings last for this launch only */
      }
    }
    const P = () => prefs.get()
    // hands-free mode state (see the hands-free controller below). session: bumped on every start/stop, so a take
    // or a callback from an earlier session never acts on a later one.
    const hf = {
      on: false,
      session: 0,
      target: 'main',
      chat: { stored: null, addr: null },
      vad: null,
      lastVoice: 0, // the last kept take (the idle timeout counts from here)
      warmAt: 0,
      lastTake: null, // { text, addr, stored, target }: the last hands-free take that landed ("scratch that" alone removes it)
      timer: 0,
      speech: null, // { src, text, at }: a reply being spoken
      spoken: null, // { text, at }: the last reply spoken (echo guard)
      escArmed: false, // Escape just cancelled a take: the next Escape exits hands-free (hfEscape)
      hush: false // ...and the rest of the sentence being said then does not start a new take (until a pause)
    }
    const dbl = createDoubleTap(350)

    // ── styles ──
    const style = document.createElement('style')
    style.dataset.plugin = ID
    style.textContent = `
      /* Motion tokens (see MOTION_TOKENS): every duration/easing below is one of these. */
      ${motionCss()}
      [data-lw-st="recording"] button[data-lw-mic]{color:#ef4444 !important;box-shadow:none !important}
      /* transcribing: the mic eases from recording red to the accent, then back to its normal colour when done */
      [data-lw-st="busy"] button[data-lw-mic]{color:var(--ui-accent,var(--color-primary)) !important}
      html[data-lw="recording"] [data-lw-dict]{color:#ef4444 !important}
      /* the composer mic follows ITS composer's take / hands-free session only (data-lw-st, composerLw): with two
         composers on screen (main + a tile) only the one recording shows it; the Voice menu row above is window-wide */
      button[data-lw-mic]{transition:color var(--lw-base) var(--lw-standard),opacity var(--lw-fast) var(--lw-standard)}
      /* Mic -> waveform morph. The mic glyph shrinks into its capsule while five bars split out of the same
         spot and spread into a waveform; each bar pair follows its own frequency band of your voice
         (centre = lows, inner = mids, outer = highs: sibilants flick the outer bars). Stop reverses it.
         Bar heights glide between meter readings (a short transition re-targeted every frame), never step. */
      button[data-lw-mic] svg{transform-origin:50% 33%;transition:scale var(--lw-slow) var(--lw-enter),opacity var(--lw-fast) var(--lw-standard)}
      [data-lw-st="recording"] button[data-lw-mic] svg{scale:.25;opacity:0}
      .lw-wave{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;gap:var(--lw-gap);pointer-events:none;--lw-bw:2px;--lw-gap:2px;--lw-bh:15px}
      .lw-wave>i{display:block;flex:none;width:var(--lw-bw);height:calc(var(--lw-bh) * .55);border-radius:9999px;background:currentColor;
        --lw-in:calc((2 - var(--k)) * (var(--lw-bw) + var(--lw-gap)));
        translate:var(--lw-in) -3px;opacity:0;
        transition:translate var(--lw-slow) var(--lw-enter),opacity var(--lw-fast) var(--lw-standard),height var(--lw-fast) var(--lw-enter)}
      .lw-wave>i:nth-child(1){--k:0;--lw-v:var(--lw-b2,0)}
      .lw-wave>i:nth-child(2){--k:1;--lw-v:var(--lw-b1,0)}
      .lw-wave>i:nth-child(3){--k:2;--lw-v:var(--lw-b0,0)}
      .lw-wave>i:nth-child(4){--k:3;--lw-v:var(--lw-b1,0)}
      .lw-wave>i:nth-child(5){--k:4;--lw-v:var(--lw-b2,0)}
      [data-lw-st="recording"] button[data-lw-mic] .lw-wave>i,.lw-ic .lw-wave>i{translate:0 0;opacity:1;height:calc(var(--lw-bw) + (var(--lw-bh) - var(--lw-bw)) * var(--lw-v))}
      /* the bar's own icon mounts already recording, so it plays the same morph once on mount; when the take moves
         to transcribing (.lw-busy) it eases red -> accent and cross-fades back: bars fold in, the mic glyph returns */
      .lw-ic{position:relative;color:#ef4444;background:rgba(239,68,68,.14);transition:color var(--lw-base) var(--lw-standard),background-color var(--lw-base) var(--lw-standard)}
      .lw-ic.lw-busy{color:var(--ui-accent,var(--color-primary));background:color-mix(in srgb,var(--ui-accent,var(--color-primary)) 14%,transparent)}
      .lw-ic .lw-wave{--lw-bw:1.5px;--lw-gap:1.5px;--lw-bh:11px}
      .lw-ic svg{animation:lw-mic-out var(--lw-slow) var(--lw-enter) forwards;transform-origin:50% 33%}
      .lw-ic .lw-wave>i{animation:lw-bar-in var(--lw-slow) var(--lw-enter) backwards}
      .lw-ic.lw-busy svg{animation:lw-mic-in var(--lw-slow) var(--lw-enter) both}
      .lw-ic.lw-busy .lw-wave>i{animation:lw-bar-out var(--lw-fast) var(--lw-exit) forwards}
      @keyframes lw-mic-out{from{scale:1;opacity:1}to{scale:.25;opacity:0}}
      @keyframes lw-mic-in{from{scale:.25;opacity:0}to{scale:1;opacity:1}}
      @keyframes lw-bar-in{from{translate:var(--lw-in) -2px;opacity:0}}
      @keyframes lw-bar-out{to{translate:var(--lw-in) -2px;opacity:0}}
      @media (prefers-reduced-motion:reduce){
        button[data-lw-mic],.lw-ic{transition:none}
        button[data-lw-mic] svg,.lw-wave>i{transition:none}
        .lw-ic svg{animation:none;opacity:0}
        .lw-ic .lw-wave>i{animation:none}
        .lw-ic.lw-busy svg{animation:none;opacity:1}
        .lw-ic.lw-busy .lw-wave>i{animation:none;opacity:0}
      }
      html[data-lw-hide-voice] span:has(> button[aria-label="${START_VOICE_LABEL}"]){display:none !important}
      html[data-lw-hide-voice] button[aria-label="${START_VOICE_LABEL}"]{display:none !important}
      html[data-lw-hide-voice] span:has(> button[aria-label="${PORTAL_VOICE_LABEL}"]){display:none !important}
      html[data-lw-hide-voice] button[aria-label="${PORTAL_VOICE_LABEL}"]{display:none !important}
      /* the Portal "Talk to Hermes" circle by its class too, so other UI languages hide it as well */
      html[data-lw-hide-voice] span:has(> button.portal-composer-talk){display:none !important}
      html[data-lw-hide-voice] button.portal-composer-talk{display:none !important}
      /* Better Voice owns the voice controls (replaceVoice): Hermes rows it replaces are hidden (data-lw-hide), a
         rerouted Hermes row shows Better Voice's content instead of its own (data-lw-over), and rows / notes it adds
         (data-lw-row) borrow the look of the row next to them */
      [data-lw-hide]{display:none !important}
      [data-lw-over]>:not(.lw-ov){display:none !important}
      .lw-ov{display:contents}
      [data-lw-row]{cursor:default;user-select:none;outline:none}
      [data-lw-row][role]:hover,[data-lw-row][data-highlighted]{background:color-mix(in srgb,currentColor 8%,transparent)}
      .lw-mtxt{display:flex;flex-direction:column;min-width:0;flex:1 1 auto}
      .lw-mhint{font-size:.75rem;opacity:.65}
      .lw-chk{flex:none;width:.875rem;text-align:center;font-size:.75rem;line-height:1}
      [aria-checked="true"] .lw-chk::before{content:"✓"}
      .lw-note{padding:.375rem .5rem;font-size:.75rem;opacity:.7;cursor:default}
      /* the Dictate button / fan disc while Better Voice is on in that composer: pressed look */
      [data-lw-st="recording"] button[data-lw-dictate],[data-lw-st="hf"] button[data-lw-dictate]{background:color-mix(in srgb,currentColor 12%,transparent) !important}
      [data-lw-st="recording"] button[data-lw-vtrig]{color:#ef4444 !important}
      :is([data-lw-st="hf"],[data-lw-st="busy"]) button[data-lw-vtrig]{color:var(--ui-accent,var(--color-primary)) !important}
      button[data-lw-speak][aria-pressed="true"]{color:var(--ui-accent,var(--color-primary)) !important;background:color-mix(in srgb,var(--ui-accent,var(--color-primary)) 14%,transparent) !important}
      /* hands-free on, between takes: the mic shows its bars in the accent at the room's level; red while you talk */
      [data-lw-st="hf"] button[data-lw-mic]{color:var(--ui-accent,var(--color-primary)) !important}
      [data-lw-st="hf"] button[data-lw-mic] svg{scale:.25;opacity:0}
      [data-lw-st="hf"] button[data-lw-mic] .lw-wave>i{translate:0 0;opacity:1;height:calc(var(--lw-bw) + (var(--lw-bh) - var(--lw-bw)) * var(--lw-v))}
      .lw-ic.lw-hf{color:var(--ui-accent,var(--color-primary));background:color-mix(in srgb,var(--ui-accent,var(--color-primary)) 14%,transparent)}
      .lw-ic.lw-hf.lw-hot{color:#ef4444;background:rgba(239,68,68,.14)}
      /* hands-free: the dictation bar itself, with an accent edge (recording red while it hears you) and a
         "Hands-free" pill. Its text is one line that keeps the newest words in view (RTL overflow, LTR text), so it
         never grows and shrinks between takes. */
      .lw-hfbar{box-shadow:inset 2px 0 0 var(--ui-accent,var(--color-primary)),inset 0 1px 0 rgba(255,255,255,.35);transition:box-shadow var(--lw-base) var(--lw-standard)}
      .lw-hfbar.lw-hot{box-shadow:inset 2px 0 0 #ef4444,inset 0 1px 0 rgba(255,255,255,.35)}
      .lw-hftxt{display:block;overflow:hidden;white-space:nowrap;direction:rtl;text-align:left;transition:color var(--lw-base) var(--lw-standard)}
      .lw-hftxt>span{direction:ltr;unicode-bidi:isolate}
      .lw-hfhint{white-space:nowrap}
      @container (max-width:30rem){.lw-hfhint{display:none}}
      .lw-sr{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
      .lw-rows{container-type:inline-size}
      .lw-meta{display:flex;align-items:flex-start;gap:.5rem;flex-shrink:0;margin-left:auto}
      .lw-txt{transition:color var(--lw-base) var(--lw-standard)}
      @container (max-width:40rem){
        .lw-row{flex-wrap:wrap}
        .lw-txt{order:5;flex:1 1 100%;margin-top:.125rem}
      }
      /* transcribing: a hairline along the row's bottom edge fills over the server's time estimate, with a soft sheen
         sweeping along it; when the text is ready it eases to full (JS) and stays full while the row fades */
      .lw-prog{position:absolute;left:0;right:0;bottom:0;height:2px;transform-origin:left center;transform:scaleX(0);opacity:.85;pointer-events:none;will-change:transform}
      .lw-prog.lw-sweep{background-image:linear-gradient(90deg,transparent,rgba(255,255,255,.38),transparent);background-size:40% 100%;background-repeat:no-repeat;
        animation:lw-sweep var(--lw-shimmer) var(--lw-standard) infinite}
      @keyframes lw-sweep{from{background-position:-70% 0}to{background-position:170% 0}}
      .lw-done .lw-prog{transform:scaleX(1) !important}
      /* one accent everywhere: the app theme's accent (--ui-accent, what tabs/selections use); recording stays red */
      .lw-acc{color:var(--ui-accent,var(--color-primary))}
      .lw-acc-bg{background:var(--ui-accent,var(--color-primary))}
      .lw-tag{border-radius:9999px;padding:0 .4rem;font-size:.625rem;line-height:1rem;font-weight:600;background:color-mix(in srgb,currentColor 14%,transparent)}
      /* Text animations (Settings → Text → Animations). Only opacity/transform/colour/a 1.5px blur, all short.
         Live words: each NEW word arrives in the accent, slightly blurred and transparent, and settles into the row's
         own text colour (no 'to' keyframe = it ends on the normal colour), on Hermes's type-in timing. Words already
         shown keep their element, so they never replay; re-keyed words that did not change (.lw-w0) don't animate. */
      .lw-w{animation:lw-word-in var(--lw-type) var(--lw-typeEase) backwards}
      /* live corrections: words the accurate engine hasn't confirmed yet are dimmer; they brighten when confirmed */
      .lw-w,.lw-w0,.lw-wc{transition:opacity var(--lw-base) var(--lw-standard)}
      .lw-tail{opacity:.6}
      @keyframes lw-word-in{from{color:var(--ui-accent,var(--color-primary));opacity:0;filter:blur(1.5px)}
        45%{color:var(--ui-accent,var(--color-primary));opacity:1;filter:blur(0)}}
      /* Correction: a word that CHANGED (not appended) cross-fades in place: the old word (data-was) fades out
         underneath while the new one fades in with a faint accent flash */
      .lw-wc{position:relative;animation:lw-word-fix var(--lw-type) var(--lw-typeEase) backwards}
      .lw-wc::before{content:attr(data-was);position:absolute;left:0;top:0;white-space:pre;pointer-events:none;opacity:0;
        animation:lw-word-was var(--lw-type) var(--lw-standard)}
      @keyframes lw-word-fix{from{opacity:0}
        40%{opacity:1;color:color-mix(in srgb,var(--ui-accent,var(--color-primary)) 55%,currentColor)}}
      @keyframes lw-word-was{from{opacity:.75}to{opacity:0;filter:blur(1.5px)}}
      /* Not-yet-confirmed words (the preview model may still revise them): a soft light sweep, like Hermes's
         "Thinking" shimmer (tw-shimmer: linear, ~1.6 s, a dimmer band of the text colour). The gradient is fixed to
         the viewport so one band travels across consecutive words. Motion-only: off with Animations/reduced motion. */
      @media (prefers-reduced-motion:no-preference){
        html:not([data-lw-anim="off"]) .lw-unconfirmed{
          background-image:linear-gradient(100deg,currentColor 0 38%,color-mix(in srgb,currentColor 38%,transparent) 50%,currentColor 62% 100%);
          background-size:320px 100%;background-repeat:repeat-x;background-attachment:fixed;
          -webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
        html:not([data-lw-anim="off"]) .lw-w.lw-unconfirmed{animation:lw-word-in var(--lw-type) var(--lw-typeEase) backwards,lw-shimmer var(--lw-shimmer) linear infinite}
        html:not([data-lw-anim="off"]) .lw-wc.lw-unconfirmed{animation:lw-word-fix var(--lw-type) var(--lw-typeEase) backwards,lw-shimmer var(--lw-shimmer) linear infinite}
        html:not([data-lw-anim="off"]) .lw-w0.lw-unconfirmed{animation:lw-shimmer var(--lw-shimmer) linear infinite}
      }
      @keyframes lw-shimmer{from{background-position:0 0}to{background-position:320px 0}}
      /* dictation rows slide in/out (Hermes's enter animation: .375rem up, base, its drawer-open curve); a finished
         row fades out quickly while its text lands in the composer */
      .lw-rw{animation:lw-row-in var(--lw-base) var(--lw-open)}
      .lw-rw.lw-out{animation:lw-row-out var(--lw-fast) var(--lw-exit) forwards;pointer-events:none}
      @keyframes lw-row-in{from{opacity:0;transform:translateY(.375rem)}}
      @keyframes lw-row-out{to{opacity:0;transform:translateY(-3px)}}
      /* Settings: nested rows reveal/collapse (Hermes's composer status drawer: grid rows 0fr <-> 1fr, open on the
         drawer curve, collapse on standard after a short beat; content fades). Unclipped once open, for focus rings. */
      .lw-reveal{display:grid;grid-template-rows:0fr;transition:grid-template-rows var(--lw-base) var(--lw-standard) var(--lw-beat)}
      .lw-reveal.lw-open{grid-template-rows:1fr;transition:grid-template-rows var(--lw-slow) var(--lw-open)}
      .lw-reveal-in{min-height:0;overflow:hidden}
      .lw-reveal.lw-open>.lw-reveal-in{animation:lw-unclip 0s linear var(--lw-slow) forwards}
      @keyframes lw-unclip{to{overflow:visible}}
      .lw-reveal-in>*{opacity:0;translate:0 -.25rem;transition:opacity var(--lw-fast) var(--lw-standard),translate var(--lw-base) var(--lw-standard)}
      .lw-reveal.lw-open .lw-reveal-in>*{opacity:1;translate:0 0;transition:opacity var(--lw-base) var(--lw-standard) var(--lw-beat),translate var(--lw-slow) var(--lw-open)}
      /* landed text in the composer: CSS Custom Highlight API steps (no DOM change, undo/caret untouched),
         accent -> normal over the 'land' token; the step names are lw-land-0 (strongest) .. lw-land-${LAND_STEPS - 1} */
      ${Array.from({ length: LAND_STEPS }, (_, k) => {
        const f = 1 - k / LAND_STEPS
        return `::highlight(lw-land-${k}){color:color-mix(in srgb,var(--ui-accent,var(--color-primary)) ${Math.round(85 * f)}%,currentColor);background-color:color-mix(in srgb,var(--ui-accent,var(--color-primary)) ${Math.round(16 * f)}%,transparent)}`
      }).join('\n      ')}
      /* Animations off: same end states as reduced motion, no movement */
      html[data-lw-anim="off"] :is(.lw-w,.lw-wc,.lw-rw,.lw-prog,.lw-reveal-in,.lw-ic .lw-wave>i){animation:none}
      html[data-lw-anim="off"] .lw-wc::before{animation:none}
      html[data-lw-anim="off"] .lw-ic svg{animation:none;opacity:0}
      html[data-lw-anim="off"] .lw-ic.lw-busy svg{opacity:1}
      html[data-lw-anim="off"] .lw-ic.lw-busy .lw-wave>i{opacity:0}
      html[data-lw-anim="off"] :is(.lw-reveal,.lw-reveal-in>*,.lw-txt,.lw-hftxt,.lw-hfbar,.lw-ic,button[data-lw-mic],button[data-lw-mic] svg,.lw-wave>i){transition:none}
      @media (prefers-reduced-motion:reduce){
        .lw-w,.lw-wc,.lw-wc::before,.lw-rw,.lw-prog,.lw-reveal-in{animation:none}
        .lw-done .lw-prog{transition:none}
        .lw-reveal,.lw-reveal-in>*,.lw-txt,.lw-hftxt,.lw-hfbar{transition:none}
      }
      html[data-lw-anim="off"] .lw-reveal.lw-open>.lw-reveal-in{overflow:visible}
      @media (prefers-reduced-motion:reduce){.lw-reveal.lw-open>.lw-reveal-in{overflow:visible}}
      html[data-lw-anim="off"] :is(.lw-w,.lw-w0,.lw-wc){transition:none}
      @media (prefers-reduced-motion:reduce){.lw-w,.lw-w0,.lw-wc{transition:none}}
    `
    document.head.appendChild(style)
    // ── Better Voice in Hermes's voice menus (replaceVoice) ──
    // One menu per composer, Hermes's own: the Portal split ▾ (and its "…" when the ▾ is folded away), the folded
    // classic "Voice" menu (HUD, narrow tiles). In it: Hands-free on/off and Spoken replies (Better Voice's), the
    // engine status, "Better Voice settings". Hermes's "Read replies aloud" row is rerouted to Spoken replies (same
    // row, Better Voice's content); its voice-conversation rows are hidden; the wake word stays (Hermes's feature).
    // The classic fan's speaker disc is rerouted the same way. Rows we add are plain DOM inside Radix's menu: mouse
    // only (arrow keys move over Hermes's own rows; the rerouted row is one of those).
    let lastHealth = null // the last /health reply: the engine status line
    let healthAskedAt = 0
    const mk = (tag, cls, text) => {
      const n = document.createElement(tag)
      if (cls) n.className = cls
      if (text != null) n.textContent = text
      return n
    }
    // paint a row (ours, or a Hermes row we took over): Portal rows = Hermes's switch + label (+ hint); classic rows
    // = a check mark + label. Children we add carry .lw-ov; a taken-over row hides its own (data-lw-over).
    const paintRow = (row, { portal, label, hint = '', checked = null, chevron = false }) => {
      const sig = JSON.stringify([portal, label, hint, checked, chevron])
      if (checked !== null && row.getAttribute('aria-checked') !== String(checked)) row.setAttribute('aria-checked', String(checked))
      if (row.dataset.lwSig === sig && row.querySelector(':scope > .lw-ov')) return
      row.dataset.lwSig = sig
      row.querySelectorAll(':scope > .lw-ov').forEach(n => n.remove())
      const add = n => {
        n.classList.add('lw-ov')
        row.appendChild(n)
      }
      if (checked !== null) add(portal ? mk('span', 'sw portal-composer-switch') : mk('span', 'lw-chk'))
      const txt = mk('span', 'lw-mtxt')
      txt.appendChild(mk('span', '', label))
      if (hint) txt.appendChild(mk('span', portal ? 'portal-composer-voice-hint' : 'lw-mhint', hint))
      add(txt)
      if (chevron) add(mk('span', 'lw-mhint', '›'))
    }
    // a row of our own, shaped like `ref` (a Hermes row in the same menu): its classes, none of Radix's wiring
    const ownRow = (ref, kind, role) => {
      const r = ref.cloneNode(false)
      for (const a of [...r.attributes]) if (a.name === 'id' || a.name.startsWith('data-') || a.name.startsWith('aria-')) r.removeAttribute(a.name)
      r.setAttribute('data-lw-row', kind)
      r.setAttribute('role', role)
      r.setAttribute('tabindex', '-1')
      return r
    }
    const hiddenByUs = el => {
      el.setAttribute('data-lw-hide', '')
    }
    function syncMenu(menu, kind) {
      const portal = kind === 'opts' || kind === 'more'
      const speak = speakRowOf(kind, menu)
      if (!speak) return
      if (!menu.hasAttribute('data-lw-menu')) {
        menu.setAttribute('data-lw-menu', kind)
        if (Date.now() - healthAskedAt > 5000) {
          healthAskedAt = Date.now()
          Promise.resolve()
            .then(() => checkHealth())
            .catch(() => {})
        }
      }
      // Hermes's duplicates: the call-kind note (voice conversation) in the ▾; the conversation start + its engine
      // rows above the dictation row in the folded menu
      if (kind === 'opts') for (const n of menu.querySelectorAll('[role="note"]')) if (!n.hasAttribute('data-lw-row')) hiddenByUs(n)
      if (kind === 'fold') {
        for (const c of [...menu.children]) {
          if (c.matches('[data-lw-dict]') || c.querySelector('[data-lw-dict]')) break
          if (!c.hasAttribute('data-lw-row')) hiddenByUs(c)
        }
      }
      // Spoken replies: Hermes's "Read replies aloud" row, rerouted (its own checked state is put back by unMenus)
      if (!speak.hasAttribute('data-lw-over')) speak.dataset.lwChecked = speak.getAttribute('aria-checked') ?? ''
      speak.setAttribute('data-lw-over', 'speak')
      paintRow(speak, { portal, label: 'Spoken replies', hint: 'Better Voice reads replies aloud in hands-free', checked: !!P().speakReplies })
      // Hands-free, just above it
      let hfMenuRow = menu.querySelector('[data-lw-row="hf"]')
      if (!hfMenuRow) {
        hfMenuRow = ownRow(speak, 'hf', 'menuitemcheckbox')
        speak.before(hfMenuRow)
      }
      const hfHint = hf.on ? 'Listening. Stopping sends your message' : P().handsFree ? 'Keeps listening across messages' : 'Off in Better Voice settings; this turns it on'
      paintRow(hfMenuRow, { portal, label: 'Hands-free', hint: hfHint, checked: !!hf.on })
      // engine status + Better Voice settings, just below
      let st = menu.querySelector('[data-lw-row="status"]')
      if (!st) {
        st = mk('div', portal ? 'portal-composer-voice-note lw-note' : 'lw-note')
        st.setAttribute('data-lw-row', 'status')
        st.setAttribute('role', 'note')
        speak.after(st)
      }
      const busy = !!S.recording || S.takes.some(t => t.state === 'processing')
      const line = engineLine(lastHealth, { healthy: S.healthy, serverOff: S.serverOff, busy })
      if (st.textContent !== line) st.textContent = line
      let set = menu.querySelector('[data-lw-row="settings"]')
      if (!set) {
        set = ownRow(speak, 'settings', 'menuitem')
        st.after(set)
      }
      paintRow(set, { portal, label: updateView(lastHealth).attn ? 'Better Voice settings · update' : 'Better Voice settings', chevron: true })
    }
    // the classic fan (VoiceFan: hover the mic): its discs are [Read replies aloud, wake word]; the first is rerouted
    function syncFan() {
      const hub = document.querySelector(`${COMPOSER} button[data-lw-mic][aria-haspopup]`)
      // the fan is a role=group of pressed-state discs in its own portal on <body>, open while the hub is expanded
      const fans = hub && hub.getAttribute('aria-expanded') === 'true'
        ? [...document.body.children]
            .map(c => (c.matches('[role="group"]') ? c : c.querySelector(':scope > [role="group"]')))
            .filter(g => g && g.querySelectorAll(':scope > button[aria-pressed]').length === 2) // [speaker, wake word]
        : []
      for (const fan of fans) {
        const disc = fan.querySelector(':scope > button[aria-pressed]')
        if (!disc || !hub) continue
        if (!disc.hasAttribute('data-lw-speak')) {
          disc.dataset.lwLabel = disc.getAttribute('aria-label') || ''
          disc.dataset.lwPressed = disc.getAttribute('aria-pressed') || 'false'
          disc.setAttribute('data-lw-speak', '')
        }
        const on = !!P().speakReplies
        const tip = on ? 'Better Voice: stop spoken replies (hands-free)' : 'Better Voice: spoken replies (hands-free)'
        if (disc.getAttribute('aria-pressed') !== String(on)) disc.setAttribute('aria-pressed', String(on))
        if (disc.getAttribute('aria-label') !== tip) disc.setAttribute('aria-label', tip)
      }
    }
    function unMenus() {
      document.querySelectorAll('[data-lw-row]').forEach(n => n.remove())
      document.querySelectorAll('.lw-ov').forEach(n => n.remove())
      for (const n of document.querySelectorAll('[data-lw-over]')) {
        n.removeAttribute('data-lw-over')
        if (n.dataset.lwChecked) n.setAttribute('aria-checked', n.dataset.lwChecked)
        delete n.dataset.lwChecked
        delete n.dataset.lwSig
      }
      document.querySelectorAll('[data-lw-hide]').forEach(n => n.removeAttribute('data-lw-hide'))
      document.querySelectorAll('[data-lw-menu]').forEach(n => n.removeAttribute('data-lw-menu'))
      for (const d of document.querySelectorAll('button[data-lw-speak]')) {
        d.removeAttribute('data-lw-speak')
        d.setAttribute('aria-label', d.dataset.lwLabel || '')
        d.setAttribute('aria-pressed', d.dataset.lwPressed || 'false')
        delete d.dataset.lwLabel
        delete d.dataset.lwPressed
      }
    }
    function syncMenus() {
      if (disposed) return
      if (!P().replaceVoice) {
        if (document.querySelector('[data-lw-row], [data-lw-over], [data-lw-hide], button[data-lw-speak]')) unMenus()
        return
      }
      for (const menu of document.querySelectorAll('[role="menu"]')) {
        const id = menu.getAttribute('aria-labelledby')
        const trig = id ? document.getElementById(id) : null
        const kind = voiceMenuKind(trig, menu)
        if (!kind) continue
        if (kind === 'fold') trig.setAttribute('data-lw-vtrig', '')
        syncMenu(menu, kind)
      }
      syncFan()
    }
    // a click on one of Better Voice's menu rows / the rerouted Hermes row / the fan disc (capture, before React)
    function menuClick(e) {
      if (!P().replaceVoice) return false
      const t = e.target instanceof Element ? e.target : null
      const row = t?.closest('[data-lw-row], [data-lw-over], button[data-lw-speak]')
      if (!row) return false
      eat(e)
      const what = row.getAttribute('data-lw-row') || row.getAttribute('data-lw-over') || 'speak'
      const targetNow = () => {
        const id = row.closest('[role="menu"]')?.getAttribute('aria-labelledby')
        const trig = id ? document.getElementById(id) : null
        return trig?.closest(COMPOSER) ? targetOf(trig) : focusedTarget()
      }
      if (what === 'speak') update({ speakReplies: !P().speakReplies })
      else if (what === 'hf') {
        if (hf.on) hfStop('menu')
        else if (!blocked()) {
          if (!P().handsFree) update({ handsFree: true }) // the user asked for it here: the feature turns on
          hfStart(targetNow())
        }
      } else if (what === 'settings') {
        if (hasSettingsPage && typeof pluginSettingsHref === 'function') host.navigate(pluginSettingsHref(PLUGIN_ID))
      }
      syncMenus()
      return true
    }
    // Radix mounts a menu into a fresh portal when its trigger is pressed (pointerdown / Enter / Space / arrow keys)
    // and the fan opens on hover: re-sync over the next frames after such an input (the 400 ms tick is the backstop).
    // No document-wide observer (catalog rule 8).
    let menuKick = 0 // frames left to re-sync (a new input restarts the count)
    let menuStepping = false
    const kickMenus = () => {
      if (!P().replaceVoice) return
      menuKick = 6
      const once = () => {
        if (disposed) return
        try {
          syncMenus()
        } catch (err) {
          console.warn('[better-voice] voice menu', err)
        }
      }
      ctx.setTimeout(once, 0) // the menu this input opens is in the DOM by then
      if (menuStepping) return
      menuStepping = true
      const step = () => {
        once()
        if (!disposed && --menuKick > 0) ctx.setTimeout(step, menuKick > 3 ? 16 : 60)
        else menuStepping = false
      }
      ctx.setTimeout(step, 16)
    }
    const applyHideVoice = () => root.toggleAttribute('data-lw-hide-voice', !!P().replaceVoice)
    applyHideVoice()
    const applyAnim = () => (P().animations ? root.removeAttribute('data-lw-anim') : root.setAttribute('data-lw-anim', 'off'))
    applyAnim()
    const reducedMotion = () => {
      try {
        return window.matchMedia('(prefers-reduced-motion: reduce)').matches
      } catch {
        return false
      }
    }
    const animOn = () => P().animations && !reducedMotion()
    // <html data-lw>: 'recording' (red mic) | 'busy' (a take is transcribing: accent mic) | absent
    const syncLw = () => {
      // per composer: only the one that owns the take / hands-free session shows a live mic (composerLw)
      for (const el of document.querySelectorAll(COMPOSER)) {
        const st = composerLw(el.dataset.composerTarget, { recording: S.recording, takes: S.takes, hf })
        if ((el.dataset.lwSt || null) !== st) st ? (el.dataset.lwSt = st) : delete el.dataset.lwSt
        // the Dictate button Better Voice owns: pressed while it records / hands-free runs here; its name says so
        for (const b of el.querySelectorAll('button[data-lw-dictate]')) {
          const pressed = st === 'recording' || st === 'hf' ? 'true' : 'false'
          if (b.getAttribute('aria-pressed') !== pressed) b.setAttribute('aria-pressed', pressed)
          const hfHere = hf.on && hf.target === el.dataset.composerTarget // hands-free here (red while a take records)
          const tip = dictateTip(hfHere ? 'hf' : st, { handsFree: P().handsFree, micTap: P().hfMicTap })
          if (b.getAttribute('aria-label') !== tip) b.setAttribute('aria-label', tip)
        }
      }
      syncMenus()
      if (S.recording) return
      if (S.takes.some(t => t.state === 'processing')) root.dataset.lw = 'busy'
      else if (hf.on) root.dataset.lw = 'hf'
      else if (root.dataset.lw === 'busy' || root.dataset.lw === 'hf') delete root.dataset.lw
    }
    subs.add(syncLw)
    // a motion token in ms, as the page resolves it (Hermes's live value in Portal, our fallback otherwise).
    // Read at most once a second (the shell can switch at runtime; the progress glide asks every frame).
    let motionAt = -1e9
    const motionCache = new Map()
    const motionMs = name => {
      const now = performance.now()
      if (now - motionAt > 1000) {
        motionCache.clear()
        motionAt = now
      }
      if (!motionCache.has(name)) {
        const fb = parseMs(MOTION[name], 0)
        let v = fb
        try {
          v = parseMs(getComputedStyle(root).getPropertyValue(`--lw-${name}`), fb)
        } catch {
          /* fallback */
        }
        motionCache.set(name, v)
      }
      return motionCache.get(name)
    }

    // tag the real mic button(s) so CSS never touches look-alike buttons (e.g. the scroll rail)
    let levelStale = false // set when tagging changed: the meter re-reads its element list on its next frame
    // Five waveform bars live (hidden) inside each tagged mic button, so the mic -> waveform morph is a plain
    // CSS transition when recording starts and reverses when it stops. Re-added if the app re-renders them away.
    const waveEl = () => {
      const s = document.createElement('span')
      s.className = 'lw-wave'
      s.setAttribute('aria-hidden', 'true')
      for (let i = 0; i < 5; i++) s.appendChild(document.createElement('i'))
      return s
    }
    const ensureWave = b => {
      if (b.querySelector(':scope > .lw-wave')) return
      if (getComputedStyle(b).position === 'static') {
        b.style.position = 'relative'
        b.dataset.lwPos = '1' // undone on dispose
      }
      b.appendChild(waveEl())
    }
    const tagMics = () => {
      for (const b of document.querySelectorAll('button[aria-label]')) {
        if (b.hasAttribute('data-lw-dictate')) continue // the Portal Dictate button (below)
        const on = isMic(b)
        if (on !== b.hasAttribute('data-lw-mic')) {
          on ? b.setAttribute('data-lw-mic', '') : b.removeAttribute('data-lw-mic')
          if (!on) b.querySelector(':scope > .lw-wave')?.remove()
          levelStale = true
        }
        if (on) ensureWave(b)
      }
      for (const it of document.querySelectorAll('[role="menuitemcheckbox"]')) {
        const on = isDictationItemLike(it.getAttribute('role'), it.textContent)
        if (on !== it.hasAttribute('data-lw-dict')) on ? it.setAttribute('data-lw-dict', '') : it.removeAttribute('data-lw-dict')
      }
      // the Portal Dictate button: Better Voice's mic while replaceVoice is on (data-lw-mic = same looks as the
      // classic mic: red / waveform / accent); off = Hermes's own again, name restored
      const own = !!P().replaceVoice
      for (const b of document.querySelectorAll('button.portal-composer-mic, button[data-dictation]')) {
        const on = own && isDictateBtn(b)
        if (on === b.hasAttribute('data-lw-dictate')) {
          if (on) ensureWave(b)
          continue
        }
        levelStale = true
        if (on) {
          b.dataset.lwLabel = b.getAttribute('aria-label') || ''
          b.setAttribute('data-lw-dictate', '')
          b.setAttribute('data-lw-mic', '')
          ensureWave(b)
        } else untagDictate(b)
      }
    }
    const untagDictate = b => {
      b.removeAttribute('data-lw-dictate')
      b.removeAttribute('data-lw-mic')
      b.querySelector(':scope > .lw-wave')?.remove()
      if (b.dataset.lwPos) {
        b.style.removeProperty('position')
        delete b.dataset.lwPos
      }
      if (b.dataset.lwLabel !== undefined) b.setAttribute('aria-label', b.dataset.lwLabel)
      delete b.dataset.lwLabel
      b.setAttribute('aria-pressed', b.dataset.dictation === 'on' ? 'true' : 'false')
    }
    tagMics()
    ctx.setInterval(() => {
      tagMics()
      syncLw() // a composer that just mounted (a tile opened) picks up its own mic state
    }, 400)

    // ── beeps ──
    let beepCtx = null
    const satCurve = amt => {
      const n = 256
      const c = new Float32Array(n)
      for (let i = 0; i < n; i++) c[i] = Math.tanh(((i / (n - 1)) * 2 - 1) * (1 + amt)) / Math.tanh(1 + amt)
      return c
    }
    // role: 'start' | 'stop'; force = play even when beeps are off (settings preview)
    const beep = (role, force = false, sound = P().beepSound) => {
      if (!force && !P().beeps) return
      try {
        const spec = (BEEP_SOUNDS[sound] || BEEP_SOUNDS.softsub)[role]
        beepCtx = beepCtx || new AudioContext()
        if (beepCtx.state === 'suspended') beepCtx.resume()
        for (const v of Array.isArray(spec) ? spec : [spec]) {
          const t0 = beepCtx.currentTime + (v.at || 0)
          const o = beepCtx.createOscillator()
          const g = beepCtx.createGain()
          o.type = v.type
          o.frequency.setValueAtTime(v.f0, t0)
          o.frequency.exponentialRampToValueAtTime(Math.max(1, v.f1), t0 + v.sweep)
          g.gain.setValueAtTime(0.0001, t0)
          g.gain.linearRampToValueAtTime(v.vol, t0 + v.atk)
          g.gain.exponentialRampToValueAtTime(0.0001, t0 + v.dur)
          let node = o
          if (v.sat) {
            const w = beepCtx.createWaveShaper()
            w.curve = satCurve(v.sat)
            o.connect(w)
            node = w
          }
          node.connect(g).connect(beepCtx.destination)
          o.start(t0)
          o.stop(t0 + v.dur + 0.02)
        }
      } catch {
        /* silent */
      }
    }

    // ── lower other audio while dictating (see createDucker) ──
    // The helper's key: made here, kept in ctx.storage, handed to the helper by its install command.
    let duckToken = ''
    try {
      duckToken = String(ctx.storage.get('duckToken', '') || '')
    } catch {
      duckToken = ''
    }
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(duckToken)) {
      const b = new Uint8Array(24)
      crypto.getRandomValues(b)
      duckToken = Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
      try {
        ctx.storage.set('duckToken', duckToken)
      } catch {
        /* per-launch key: setup would need repeating after a restart */
      }
    }
    const helperFetch = async (path, { method = 'GET', body } = {}) => {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 800)
      try {
        const r = await fetch(`http://127.0.0.1:${HELPER_PORT}${path}`, {
          method,
          headers: { 'x-bv-token': duckToken, ...(body ? { 'content-type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: ac.signal,
          cache: 'no-store',
          credentials: 'omit'
        })
        let json = null
        try {
          json = await r.json()
        } catch {
          json = null
        }
        return { status: r.status, json }
      } finally {
        clearTimeout(timer)
      }
    }
    // Where is the gateway: 'local' | 'remote' | 'unknown' (see classifyGateway). Never throws.
    const gatewayWhere = async () => {
      try {
        const id = host.state?.connectionId?.get?.() ?? null
        if (id === 'local') return 'local'
        const rows = typeof host.connections === 'function' ? await host.connections() : null
        return classifyGateway(id, rows)
      } catch {
        return 'unknown'
      }
    }
    const isLocalGateway = async () => {
      const w = await gatewayWhere()
      return w === 'local' ? true : w === 'remote' ? false : null
    }
    const duck = createDucker({
      helper: helperFetch,
      gateway: (path, opts) => api(path, { ...opts, timeoutMs: 2000 }),
      isLocalGateway,
      enabled: () => IS_MAC && !!P().duckOthers,
      level: () => P().duckLevelPct,
      startDelayMs: () => {
        if (!P().beeps) return 0
        const spec = (BEEP_SOUNDS[P().beepSound] || BEEP_SOUNDS.softsub).start
        return Math.round(Math.max(...(Array.isArray(spec) ? spec : [spec]).map(v => (v.at || 0) + v.dur)) * 1000) + 20
      },
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: id => clearTimeout(id),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: id => clearInterval(id),
      now: () => Date.now()
    })

    // ── microphone: one stream, warm for WARM_MS after the last take ──
    let mic = null // { stream, ac, an, proc: { node, kind, stop }, ring: Int16Array[], ringN }
    let micOpening = null
    let warmTimer = 0
    let raf = 0
    let level = 0

    const closeMic = () => {
      clearTimeout(warmTimer)
      cancelAnimationFrame(raf)
      raf = 0
      const m = mic
      mic = null
      micOpening = null
      if (!m) return
      try {
        m.proc.stop()
        m.stream.getTracks().forEach(t => t.stop())
        m.ac.close().catch(() => {})
      } catch {
        /* already closed */
      }
    }

    const onAudio = (m, f32) => {
      if (mic !== m) return
      const pcm = toInt16(f32, m.ac.sampleRate)
      // pre-roll ring (last ~500 ms) so a hold threshold never clips the first word
      m.ring.push(pcm)
      m.ringN += pcm.length
      const keep = hf.on ? HF.prerollSamples : PREROLL_SAMPLES // hands-free: a longer pre-roll, the onset needs 200 ms of voice
      while (m.ringN - m.ring[0].length >= keep) m.ringN -= m.ring.shift().length
      const t = S.recording
      if (t) append(t, pcm)
      if (hf.on && hf.vad) hfAudio(pcm)
    }

    const ensureMic = () => {
      if (mic) {
        clearTimeout(warmTimer)
        return Promise.resolve(mic)
      }
      if (micOpening) return micOpening
      micOpening = (async () => {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('microphone_unavailable')
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: false
        })
        // the plugin was unloaded while the mic opened (getUserMedia can't be cancelled), or no context: release it
        const drop = err => {
          stream.getTracks().forEach(t => t.stop())
          ac?.close().catch(() => {})
          throw err
        }
        let ac = null
        if (disposed) drop(new Error('disposed'))
        try {
          try {
            ac = new AudioContext({ sampleRate: 16000 })
          } catch {
            ac = new AudioContext()
          }
        } catch (err) {
          drop(err)
        }
        if (ac.state === 'suspended') await ac.resume().catch(() => {})
        const src = ac.createMediaStreamSource(stream)
        const an = ac.createAnalyser()
        an.fftSize = 512
        const m = { stream, ac, an, proc: null, ring: [], ringN: 0 }
        try {
          m.proc = await createMicNode(ac, f32 => onAudio(m, f32))
        } catch (err) {
          drop(err)
        }
        if (disposed) {
          m.proc.stop()
          drop(new Error('disposed'))
        }
        const mute = ac.createGain()
        mute.gain.value = 0
        src.connect(an)
        src.connect(m.proc.node)
        m.proc.node.connect(mute)
        mute.connect(ac.destination)
        mic = m
        // it opened after everyone who wanted it left: it must still close
        if (!hold && !starting && !S.recording && !hf.on) scheduleWarmClose(ARM_WARM_MS)
        stream.getAudioTracks().forEach(t => {
          t.onended = () => {
            if (mic === m) {
              if (S.recording) stopTake('device')
              hfStop('lost') // the mic went away (unplugged, permission): an error, never sends
              closeMic()
            }
          }
        })
        return m
      })()
      micOpening.catch(() => {
        micOpening = null
      })
      return micOpening
    }

    const scheduleWarmClose = (ms = WARM_MS) => {
      clearTimeout(warmTimer)
      if (hf.on) return // an open hands-free mic stays open
      warmTimer = setTimeout(() => {
        if (S.recording || hf.on) return // stopping schedules the close again
        if (hold || starting || (micOpening && !mic)) return scheduleWarmClose(ms) // in use or still opening: look again
        closeMic()
      }, ms)
    }

    // The level lives ONLY on the elements that draw it (tagged mic buttons + the bar's .lw-ic icon), never on
    // <html>: an inherited custom property on the root re-styles the whole document every frame.
    const LEVEL_SEL = 'button[data-lw-mic], .lw-ic:not(.lw-busy)'
    const METER_MS = 33 // ~30 fps
    let levelEls = []
    let levelAt = 0 // last list refresh
    const refreshLevelEls = () => {
      levelEls = [...document.querySelectorAll(LEVEL_SEL)]
      levelAt = performance.now()
    }
    const BAND_VARS = ['--lw-b0', '--lw-b1', '--lw-b2']
    let bands = [0, 0, 0]
    const clearLevel = () => {
      const all = new Set([...levelEls, ...document.querySelectorAll('[style*="--lw-level"],[style*="--lw-b0"]')])
      for (const el of all) {
        el.style.removeProperty('--lw-level')
        for (const k of BAND_VARS) el.style.removeProperty(k)
      }
      levelEls = []
      level = 0
      bands = [0, 0, 0]
    }
    root.style.removeProperty('--lw-level') // left on <html> by v0.6.x before a hot reload

    // Waveform bands (Hz): centre bar = voice body, inner pair = vowels/formants, outer pair = consonants/sibilants.
    const BAND_HZ = [[90, 500], [500, 1500], [1500, 4500]]
    const startMeter = () => {
      const buf = new Float32Array(512)
      let freq = null
      let ranges = null
      let last = 0
      let shown = ''
      if (mic) {
        try {
          mic.an.smoothingTimeConstant = 0.5 // snappier spectrum so syllables read as movement
        } catch {
          /* ignore */
        }
        freq = new Uint8Array(mic.an.frequencyBinCount)
        const binHz = mic.ac.sampleRate / mic.an.fftSize
        ranges = BAND_HZ.map(([lo, hi]) => [
          Math.max(1, Math.round(lo / binHz)),
          Math.max(2, Math.min(freq.length, Math.round(hi / binHz)))
        ])
      }
      document.querySelectorAll('button[data-lw-mic]').forEach(ensureWave)
      refreshLevelEls()
      const tick = now => {
        const m = mic
        if (!m || !(S.recording || hf.on) || disposed) {
          raf = 0
          clearLevel()
          return
        }
        raf = requestAnimationFrame(tick)
        if (now - last < METER_MS) return
        if (!S.recording && reducedMotion()) {
          // hands-free between takes with reduced motion: the bars stay still
          if (level) clearLevel()
          return
        }
        last = now
        m.an.getFloatTimeDomainData(buf)
        let sum = 0
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
        const rms = Math.sqrt(sum / buf.length)
        const target = Math.min(1, Math.pow(rms * 9, 0.7))
        level = target > level ? target : level * 0.85 + target * 0.15
        // Bar heights: loudness sets the overall height, the spectrum sets the shape. Each band is compared with
        // the loudest band, so silence stays flat and "sss" lifts the outer bars while "ooo" lifts the centre.
        if (freq && ranges) {
          m.an.getByteFrequencyData(freq)
          const e = ranges.map(([a, b]) => {
            let s = 0
            for (let i = a; i < b; i++) s += freq[i]
            return s / Math.max(1, b - a) / 255
          })
          const peak = Math.max(0.05, ...e)
          for (let k = 0; k < 3; k++) {
            const shape = Math.pow(e[k] / peak, 1.4)
            const t = Math.min(1, level * (0.35 + 0.65 * shape) * (k === 0 ? 1 : 1.15))
            bands[k] = t > bands[k] ? bands[k] * 0.3 + t * 0.7 : bands[k] * 0.78 + t * 0.22
          }
        } else {
          bands = [level, level * 0.8, level * 0.6]
        }
        // new bar rows / re-tagged mics join within 250 ms; fresh elements get the current value at once
        let fresh = false
        if (levelStale || now - levelAt > 250) {
          levelStale = false
          refreshLevelEls()
          fresh = true
        }
        const bv = bands.map(b => b.toFixed(2))
        const v = level.toFixed(2) + '|' + bv.join('|')
        if (v === shown && !fresh) return
        shown = v
        for (const el of levelEls) {
          if (!el.isConnected) continue
          el.style.setProperty('--lw-level', level.toFixed(2))
          for (let k = 0; k < 3; k++) el.style.setProperty(BAND_VARS[k], bv[k])
        }
      }
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(tick)
    }

    // ── takes ──
    const append = (t, pcm) => {
      if (t.n + pcm.length > t.pcm.length) {
        const bigger = new Int16Array(Math.max(t.pcm.length * 2, t.n + pcm.length))
        bigger.set(t.pcm.subarray(0, t.n))
        t.pcm = bigger
      }
      t.pcm.set(pcm, t.n)
      t.n += pcm.length
    }

    const newTake = target => {
      let addr = null
      try {
        addr = host.state.focusedSessionId.get() ?? null
      } catch {
        addr = null
      }
      let stored = null // durable id: a tile's composer target is `tile:<stored id>` (sdk/composer.ts:52)
      try {
        stored = host.state.focusedStoredSessionId.get() ?? null
      } catch {
        stored = null
      }
      const id = `lw-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
      ownIds.add(id)
      return {
        id,
        seq: ++seqN,
        target,
        addr,
        stored,
        scope: scopeNow().key, // its backend: network calls pause while another agent's chat is focused
        owner: ownerNow(), // { connectionId, profile } of its chat: where a send after a chat switch goes
        t0: Date.now(),
        pcm: new Int16Array(16000 * 30),
        n: 0,
        sent: 0,
        created: false,
        stopped: false,
        stopAt: 0,
        aborted: false, // set once by abort(); every pump/poll loop exits on it and ignores late results
        state: 'recording', // recording | processing | ready | inserting | inserted | failed | empty
        partial: '',
        confirmed: '', // live corrections: final-engine text of the stretches decoded while recording
        text: '',
        tries: 0,
        failSince: 0
      }
    }

    let ticker = 0
    let starting = null // pending start (mic opening): { target, hold, opt, scope }
    let stopWanted = false
    let discardWanted = false // Escape pressed while the mic was still warming up

    // opt.hf: a hands-free take (started by the voice-activity detector; ends on a pause, no per-take beeps)
    const startTake = async (target, hold, opt = {}) => {
      if (starting && !S.recording && !opt.hf && S.healthy) {
        // pressed again while the mic is still opening: the take that is about to start is this press's
        Object.assign(starting, { target, hold, opt, scope: scopeNow().key })
        stopWanted = false
        discardWanted = false
        return true
      }
      if (!S.healthy || S.recording || starting) return false
      stopSpeaking() // you're talking: a reply being read out stops at once
      const mine = { target, hold, opt, scope: scopeNow().key }
      const session0 = hf.session
      starting = mine
      stopWanted = false
      discardWanted = false
      let m
      try {
        m = await ensureMic()
      } catch {
        starting = null
        if (!disposed) toast('Microphone unavailable for dictation', 'warning')
        return false
      }
      starting = null
      ;({ target, hold, opt } = mine)
      if (S.recording) return false
      const bail = () => (scheduleWarmClose(), false) // no take after all: the mic it opened must still close
      if (scopeNow().key !== mine.scope || !S.healthy) return bail() // the chat changed to another agent while the mic opened
      if (discardWanted) {
        discardWanted = false
        return bail()
      }
      if (opt.hf && (!hf.on || hf.session !== session0)) return bail() // hands-free stopped while the mic opened
      const t = newTake(target)
      t.hold = hold
      if (opt.hf) hfMark(t)
      hf.escArmed = false // a new take of any kind: Escape cancels this one first
      t.sel = captureSel(target)
      const key = sendKey(t.target, t.addr)
      const was = countdowns.get(key)
      t.hfHadCd = !!was?.hf // a hands-free send was counting down: resumed if this take comes to nothing
      if (was?.hf) t.hfPrevCd = { owner: was.owner, text: was.mustInclude } // ...for the same chat, with its draft guard
      if (was?.hf && was.why !== 'pause') t.hfCarry = was.why // you asked for that send ("send it", stopping): this take joins it
      cancelCountdown(key, '') // a new take for this chat restarts auto-send when it lands
      if (!opt.hf) beep('start')
      // pre-roll first, then live audio flows in through onAudio
      for (const c of m.ring) append(t, c)
      S.recording = t
      S.takes.push(t)
      duck.start() // lowers other audio just after the start beep (when enabled)
      root.dataset.lw = 'recording'
      startMeter()
      clearInterval(ticker)
      ticker = setInterval(notify, 250)
      notify()
      pump(t)
      if (stopWanted) stopTake('release')
      return true
    }

    const stopTake = why => {
      if (starting && !S.recording) {
        stopWanted = true
        return
      }
      const t = S.recording
      if (!t) return
      S.recording = null
      t.stopped = true
      t.stopAt = Date.now()
      startProg() // progress bar starts on a local guess; the server estimate refines it
      clearInterval(ticker)
      root.dataset.lw = 'busy' // straight from recording red to the accent; syncLw clears it if nothing transcribes
      cancelAnimationFrame(raf)
      raf = 0
      clearLevel()
      // put other audio back first, so the stop beep plays at the normal volume (capped wait; never blocks)
      const unduck = duck.stop()
      if (why !== 'discard' && !t.hf) {
        if (unduck.held) Promise.race([unduck.done, sleep(300)]).then(() => beep('stop'))
        else beep('stop')
      }
      scheduleWarmClose()
      if (t.n / 16000 < MIN_TAKE_S || (t.hf && why !== 'discard' && t.hfVoicedMs < HF.minVoicedMs && !phraseWords(t.partial).length)) {
        // accidental tap/hold, or (hands-free) a cough or a door: drop it
        t.state = 'inserted'
        t.outcome = 'dropped'
        dropRemote(t)
        S.takes = S.takes.filter(x => x !== t)
        settleSends()
        if (t.hfStopSend) {
          justInserted.push(t) // the take that hands-free's sending stop ended was a cough: send what is there
          drain()
        } else if (t.hf || t.hfHadCd) hfResume(t)
      } else {
        t.state = 'processing'
        if (t.hf) hf.lastVoice = Date.now()
      }
      if (hf.on && !t.hf) {
        // push-to-talk inside hands-free: the detector heard those words too; it must not start a take from them
        hf.vad?.reset()
        if (mic) Object.assign(mic, { ring: [], ringN: 0 })
      }
      if (hf.on) startMeter() // the bars keep following the room between hands-free takes
      notify()
    }

    // ── network: audio pump (retry-safe, offset addressed) ──
    const copyBytes = (t, from, to) => {
      const u8 = new Uint8Array(t.pcm.buffer, 0, t.n * 2)
      return u8.slice(from, to).buffer
    }

    // best-effort server-side cancel; also used when an in-flight request lands after an abort
    const dropRemote = t => {
      forScope(t, () => api(`/takes/${t.id}`, { method: 'DELETE' }).catch(() => {}))
    }

    // End a take cleanly: no row, no insert, no send. 'unreachable' keeps its audio for ⌘K → retry failed dictations.
    const endTake = (t, why) => {
      if (disposed || t.aborted) return
      if (t === S.recording) {
        stopTake('discard')
        keepEating()
        if (hold) clearTimeout(hold.timer)
        hold = null // the trigger's release now does nothing
        micG = null
      }
      t.aborted = true
      if (why === 'unreachable' && t.n / 16000 >= MIN_TAKE_S) {
        t.state = 'failed'
        S.failed.push(t)
      } else {
        t.state = 'cancelled'
        t.outcome = 'dropped'
        if (why !== 'missing') dropRemote(t)
      }
      S.takes = S.takes.filter(x => x !== t)
      settleSends()
      drain()
      notify()
    }
    // The very first call of a take failed. A 404 = this agent has no better-voice routes; anything else is
    // re-checked with /health, and the take ends unless the backend answers. Returns true if the take ended.
    const startFailed = async (t, e) => {
      if (NOT_FOUND.test(String(e?.message || e))) {
        health.record(t.scope, null, e)
        syncScope()
        missed = { key: t.scope, chat: { stored: t.stored, addr: t.addr } }
        endTake(t, 'missing')
        return true
      }
      await checkHealth()
      if (t.aborted || health.ready(t.scope)) return false
      notices.set(t.scope, 'Better Voice could not reach its backend, so that dictation stopped. Its audio is kept: ⌘K → "Better Voice: retry failed dictations".')
      endTake(t, 'unreachable')
      return true
    }

    const pump = async t => {
      let backoff = 500
      while (!disposed && !t.aborted && t.state !== 'inserted') {
        if (t.scope !== scopeNow().key) {
          await sleep(500) // another agent's chat is focused: its backend doesn't have this take
          continue
        }
        try {
          if (!t.created) {
            try {
              await api('/takes', { method: 'POST', body: { take_id: t.id, client_id: CLIENT, sample_rate: 16000 } })
            } catch (e) {
              const first = !t.startChecked
              t.startChecked = true
              if (first && !t.aborted && !disposed && (await startFailed(t, e))) return
              throw e
            }
            t.created = true
            if (t.aborted) return dropRemote(t) // the create may have landed after abort's DELETE
          }
          const end = Math.min(t.n * 2, t.sent + MAX_POST) // a restarted gateway gets the whole take again: in slices
          if (t.sent < end) {
            const bytes = copyBytes(t, t.sent, end)
            const r = await api(`/takes/${t.id}/audio?offset=${t.sent}`, {
              method: 'POST',
              upload: { filename: 'a.pcm', contentType: 'application/octet-stream', bytes }
            })
            if (t.aborted) return dropRemote(t)
            t.sent += bytes.byteLength
            if (r && typeof r.partial === 'string' && r.partial) t.partial = r.partial
            if (r && typeof r.confirmed === 'string') t.confirmed = r.confirmed // live corrections ('' / absent = none)
            else if (r) t.confirmed = ''
            if (t.hf && t.state === 'recording') hfPreviewCmd(t)
            if (r && r.full && S.recording === t) {
              // the gateway keeps 10 minutes per take: stop here rather than record audio that is dropped
              stopTake('cap')
              toast('Dictation stopped at the 10-minute limit. Start a new one to keep going.', 'warning')
            }
            backoff = 500
            t.failSince = 0
            notify()
          }
          if (t.stopped && t.sent >= t.n * 2) {
            if (t.state !== 'processing') return
            const er = await api(`/takes/${t.id}/end`, { method: 'POST', body: { total_bytes: t.n * 2 } })
            if (t.aborted) return dropRemote(t)
            setEta(t, er?.eta_ms)
            return poll(t)
          }
          if (!t.stopped) await sleep(SEND_EVERY_MS)
        } catch (e) {
          if (t.aborted || disposed) return
          const msg = String(e?.message || e)
          if (/not_recording|truncated/.test(msg)) {
            // the gateway ended the take after an upload gap and has only part of it: hand it the whole take
            if (t.sent < t.n * 2 || /truncated/.test(msg)) {
              t.recovered = true
              try {
                await recover(t)
                if (t.aborted) return dropRemote(t)
              } catch {
                /* poll's own recovery and give-up still apply */
              }
            }
            return poll(t)
          }
          if (/unknown_take|404/.test(msg)) {
            t.created = false
            t.sent = 0
          } else if (/gap|409|missing_bytes/.test(msg)) {
            t.sent = 0
          }
          t.failSince = t.failSince || Date.now()
          if (Date.now() - t.failSince > GIVE_UP_MS) return giveUp(t)
          await sleep(backoff)
          backoff = Math.min(8000, backoff * 2)
        }
      }
    }

    const wav = t => {
      const data = new Uint8Array(t.pcm.buffer, 0, t.n * 2)
      const h = new DataView(new ArrayBuffer(44))
      const w = (o, s) => [...s].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)))
      w(0, 'RIFF')
      h.setUint32(4, 36 + data.length, true)
      w(8, 'WAVEfmt ')
      h.setUint32(16, 16, true)
      h.setUint16(20, 1, true)
      h.setUint16(22, 1, true)
      h.setUint32(24, 16000, true)
      h.setUint32(28, 32000, true)
      h.setUint16(32, 2, true)
      h.setUint16(34, 16, true)
      w(36, 'data')
      h.setUint32(40, data.length, true)
      const out = new Uint8Array(44 + data.length)
      out.set(new Uint8Array(h.buffer), 0)
      out.set(data, 44)
      return out.buffer
    }

    const recover = t =>
      api(`/recover?take_id=${encodeURIComponent(t.id)}&client_id=${encodeURIComponent(CLIENT)}`, {
        method: 'POST',
        upload: { filename: 'take.wav', contentType: 'audio/wav', bytes: wav(t) },
        timeoutMs: 60_000
      })

    const giveUp = t => {
      if (t.aborted || t.state === 'inserted' || disposed) return
      const live = liveText(t.confirmed, t.partial)
      if (live) {
        t.text = live
        t.state = 'ready'
        toast('Gateway unreachable: inserted the live preview text for one dictation', 'warning')
      } else {
        t.state = 'failed'
        S.failed.push(t)
        toast('A dictation could not be transcribed. Use ⌘K → "Better Voice: retry failed dictations".', 'warning')
      }
      notify()
      drain()
    }

    // Cancel a 'processing' take: user cancel discards it; a timeout keeps the live preview text. Idempotent.
    const UNDO_MS = 8000
    const abort = (t, why) => {
      if (disposed || t.aborted || t.state !== 'processing') return
      t.aborted = true
      if (why === 'user') {
        // soft cancel: hide the row, keep the gateway take alive for UNDO_MS so Undo can restore it
        t.state = 'cancelled'
        t.undoable = true
        t.dropTimer = setTimeout(() => {
          t.undoable = false
          dropRemote(t)
        }, UNDO_MS)
        toast('Dictation discarded', 'info', {
          action: {
            label: 'Undo',
            onClick: () => {
              if (disposed || !t.undoable) return
              t.undoable = false
              clearTimeout(t.dropTimer)
              t.aborted = false
              t.state = 'processing'
              t.stopAt = Date.now()
              startProg() // progress bar starts on a local guess; the server estimate refines it
              if (!S.takes.includes(t)) S.takes.push(t)
              notify()
              if (t.sent < t.n * 2) pump(t)
              else poll(t)
            }
          }
        })
        notify()
        drain()
        return
      }
      const p = liveText(t.confirmed, t.partial)
      let outcome
      if (p) {
        t.text = p
        t.state = 'ready'
        outcome = 'inserted the live preview text'
      } else {
        t.text = ''
        t.state = 'empty'
        outcome = 'dictation discarded'
      }
      dropRemote(t)
      toast(`Transcription timed out; ${outcome}`)
      notify()
      drain()
    }

    const overdue = t => {
      if (t.state !== 'processing' || !t.stopAt) return false
      const limit = Math.max(ABORT_MIN_MS, (3 * t.n) / 16 + 60_000) // 3 × audio ms + 60 s
      return Date.now() - t.stopAt > limit
    }

    // ── transcribing progress: the server says how long the final pass should take (learned on its machine);
    // the row's bottom hairline fills linearly over that, then eases toward 98% if it runs long. Never goes back.
    const setEta = (t, ms) => {
      if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return
      const now = Date.now()
      if (!t.etaStart || t.etaStart < (t.stopAt || 0)) {
        t.etaStart = t.stopAt || now // first estimate, or a retry/undo restarted the take
        t.etaEnd = 0
        t.prog = 0
        t.finishing = false
      }
      if (ms === 0 && t.etaEnd) return // server's estimate ran out: keep the old end so the bar eases instead of jumping
      t.etaEnd = now + ms
      startProg()
    }
    // Until (or unless: older server) the server sends an estimate, guess from the take length: mostly fixed
    // overhead (Whisper pads to 30 s windows) plus a little per audio second.
    const guessEnd = t => t.stopAt + 2500 + (t.n / 16) * 0.15
    const progOf = t => {
      if (!t.etaEnd && !t.stopAt) return t.prog || 0
      const start = t.etaEnd ? t.etaStart : t.stopAt
      const end = t.etaEnd || guessEnd(t)
      const span = Math.max(300, end - start)
      const lin = (Date.now() - start) / span
      // steady fill to 95% exactly at the estimate; only creeps (toward 99%) if it actually runs over
      return lin <= 1 ? 0.95 * lin : 0.95 + 0.04 * (1 - Math.exp(-(lin - 1) * 2))
    }
    let progRaf = 0
    const startProg = () => {
      if (progRaf || disposed) return
      const frame = () => {
        progRaf = 0
        if (disposed) return
        const live = S.takes.filter(t => t.state === 'processing' && !t.finishing && (t.etaEnd || t.stopAt))
        const now = performance.now()
        const glideMs = motionMs('fast') // time constant of the glide toward a new estimate
        for (const t of live) {
          // glide toward the target (no jumps when a new estimate arrives); never go backwards
          const dt = Math.min(100, now - (t.progAt || now))
          t.progAt = now
          const target = progOf(t), cur = t.prog || 0
          t.prog = Math.max(cur, cur + (target - cur) * Math.min(1, dt / glideMs))
          const el = document.querySelector(`[data-lw-prog="${t.id}"]`)
          if (el) el.style.transform = `scaleX(${t.prog.toFixed(4)})`
        }
        if (live.length) progRaf = requestAnimationFrame(frame)
      }
      progRaf = requestAnimationFrame(frame)
    }

    // done: ease the bar to full (no snap), then let the row clear
    const finishBar = async t => {
      const el = document.querySelector(`[data-lw-prog="${t.id}"]`)
      if (!el) return
      t.finishing = true
      // eases the rest of the way on Hermes's settle curve: base when nearly there, up to slow from further back
      const base = motionMs('base'), slow = motionMs('slow')
      const ms = animOn() ? Math.round(base + (slow - base) * Math.min(1, 2 * (1 - (t.prog || 0)))) : 0
      el.classList.remove('lw-sweep')
      el.style.transition = ms ? `transform ${ms}ms var(--lw-enter)` : 'none'
      void el.offsetWidth
      el.style.transform = 'scaleX(1)'
      t.prog = 1
      await sleep(ms + 40)
    }

    const poll = async t => {
      let fails = 0
      while (!disposed && !t.aborted) {
        // poll faster around the expected finish so the bar completes the moment the text is ready
        const left = t.etaEnd ? t.etaEnd - Date.now() : 1e9
        await sleep(left < 900 ? 200 : 700)
        if (disposed || t.aborted) return
        if (t.scope !== scopeNow().key) continue // another agent's chat is focused: wait for this take's own
        if (overdue(t)) return abort(t, 'timeout')
        try {
          const r = await api(`/takes/${t.id}`)
          if (disposed || t.aborted || t.state !== 'processing') return // aborted meanwhile: ignore late results
          fails = 0
          t.failSince = 0
          if (r?.partial) t.partial = r.partial
          if (r?.state !== 'done') t.confirmed = typeof r?.confirmed === 'string' ? r.confirmed : '' // keep it while the bar finishes
          setEta(t, r?.eta_ms)
          if (r?.auto_ended && typeof r.have === 'number' && r.have < t.n * 2 && !t.recovered) {
            t.recovered = true // ended after an upload gap with part of the audio: replace it with the whole take, once
            try {
              await recover(t)
              if (t.aborted) return dropRemote(t)
            } catch {
              /* keep polling what is there */
            }
            continue
          }
          if (r?.state === 'done') {
            await finishBar(t)
            if (disposed || t.aborted || t.state !== 'processing') return
            t.text = String(r.text || '').trim()
            if (P().removeFillers) t.text = removeFillers(t.text).trim()
            if (t.hf) hfFinal(t)
            t.state = t.text ? 'ready' : 'empty'
            notify()
            return drain()
          }
          if (r?.state === 'error') {
            t.state = 'failed'
            S.failed.push(t)
            toast(`Transcription failed (${r.error || 'error'}). Use ⌘K → "Better Voice: retry failed dictations".`, 'warning')
            notify()
            return drain()
          }
          notify()
        } catch (e) {
          if (disposed || t.aborted) return
          const msg = String(e?.message || e)
          if (/unknown_take|404/.test(msg)) {
            try {
              await recover(t)
              if (t.aborted) return dropRemote(t) // recovery re-created it after the abort's DELETE
              continue
            } catch {
              /* fall through to backoff */
            }
          }
          t.failSince = t.failSince || Date.now()
          if (Date.now() - t.failSince > GIVE_UP_MS) return giveUp(t)
          await sleep(Math.min(8000, 500 * 2 ** Math.min(fails++, 4)))
        }
      }
    }

    // ── sending: Enter-while-transcribing queue + auto-send. Always addressed to the take's own chat. ──
    const focusedSid = () => {
      try {
        return host.state.focusedSessionId.get() ?? null
      } catch {
        return null
      }
    }
    const sendKey = (target, addr) => `${target}|${addr ?? ''}`
    // a take without a session id came from the fresh-draft composer: address it as 'new' (fail-closed), never 'active'
    const sidOf = addr => addr ?? 'new'
    const pendingFor = (target, addr) =>
      S.takes.filter(t => t.target === target && (t.addr ?? null) === (addr ?? null) && PENDING.has(t.state))
    const queues = new Map() // sendKey -> { key, target, addr, carrier }
    const countdowns = new Map() // sendKey -> { key, target, addr, left, stop }
    const sending = new Set() // sendKeys with a submit in flight
    const hfUnsent = new Set() // sendKeys whose draft got hands-free text since its last send (stopping may send it)
    let justInserted = [] // takes inserted into a composer during the current drain pass

    // ── the composer's own Send button (submits text + attachments and clears the draft through the app's path).
    // Only for the ONE visible surface that owns this take's chat, only when idle, enabled and labelled Send.
    const isShown = el => !el.closest('[data-pane-hidden]') && el.getClientRects().length > 0
    const surfaceShowsChat = (target, addr, stored) => {
      try {
        if (target === 'main') return (host.state.activeSessionId.get() ?? null) === (addr ?? null) // sdk/index.ts:562
        if (typeof target === 'string' && target.startsWith('tile:')) return !!stored && target === `tile:${stored}`
      } catch {
        /* state unavailable */
      }
      return false
    }
    // → HTMLButtonElement | 'wait' (right surface, no usable Send button yet) | 'none' (use submit())
    const findSendButton = (target, addr, stored) => {
      if (!target || !surfaceShowsChat(target, addr, stored)) return 'none'
      try {
        if (addr && host.state.busyBySession.get()?.[addr]) return 'none' // busy: Send would steer/queue (sdk/index.ts:573)
      } catch {
        /* unknown: the label check below still guards */
      }
      const surfaces = [...document.querySelectorAll(COMPOSER)].filter(
        s => s.dataset.composerTarget === target && isShown(s)
      )
      if (surfaces.length !== 1) return 'none' // ambiguous or not on screen: never guess a pane
      const s = surfaces[0]
      const forms = new Set(
        [...s.querySelectorAll(LW_BAR)].map(composerFormOf).filter(f => f && f.closest(COMPOSER) === s)
      )
      if (forms.size !== 1) return 'none'
      const [form] = forms
      // the Send/Stop button is the form's only submit button (controls.tsx:187-193)
      const btns = [...form.querySelectorAll('button[type="submit"]')].filter(isShown)
      if (btns.length !== 1) return 'wait'
      const b = btns[0]
      if (!SEND_LABELS.has((b.getAttribute('aria-label') || '').trim())) return 'wait' // Stop / Queue / Steer …
      if (b.disabled || b.getAttribute('aria-disabled') === 'true') return 'wait'
      return b
    }
    const BUTTON_WAIT_MS = 1500 // the button's enabled gate lags the editor by a render (composer/index.tsx:1374-1393)

    const sendNow = async (target, addr, stored) => {
      const key = sendKey(target, addr)
      if (sending.has(key)) return
      if (!maySend({ stored, addr }, chatNow())) return // the user moved to another chat: never send (text stays in the draft)
      sending.add(key)
      const sid = sidOf(addr)
      const deadline = Date.now() + SEND_RETRY_MS
      const viaButton = P().sendAttachments
      const buttonDeadline = Date.now() + BUTTON_WAIT_MS
      try {
        while (!disposed) {
          if (pendingFor(target, addr).length) return // a new take for this chat started: it decides again when it lands
          let btn = 'none'
          if (viaButton) {
            btn = findSendButton(target, addr, stored)
            if (btn instanceof HTMLButtonElement) {
              takeUndo.drop(key) // sent: its takes are not undoable any more
              // the button exists only with a payload (controls.tsx:97,174: empty + idle shows the voice button),
              // so this also sends "attachments only"; submitDraft reads the live editor DOM (use-composer-submit.ts:482-499)
              markSent(addr, stored)
              btn.click()
              return
            }
          }
          let text = null
          try {
            text = await host.composer.getDraft(sid)
          } catch {
            text = null
          }
          if (disposed) return
          if (typeof text === 'string' && !text.trim()) return // never send an empty draft
          if (btn === 'wait' && Date.now() < buttonDeadline) {
            await sleep(250)
            continue
          }
          if (typeof text === 'string') {
            let ok = false
            try {
              ok = host.composer.submit(sid, text) === true
            } catch {
              ok = false
            }
            if (ok) {
              markSent(addr, stored)
              takeUndo.drop(key)
              // submit() sends the text but leaves the draft in place (attachments too): clear the text as Enter would
              try {
                await host.composer.setDraft(sid, '')
              } catch {
                /* draft stays; the message was still sent */
              }
              return
            }
          }
          if (Date.now() > deadline) return toast('Could not send; text left in composer')
          await sleep(500)
        }
      } finally {
        sending.delete(key)
      }
    }

    const unqueue = key => {
      if (!queues.delete(key)) return
      notify()
    }
    const DEAD = new Set(['cancelled', 'failed', 'empty'])
    const settleSends = () => {
      for (const [key, q] of [...queues]) {
        const c = q.carrier
        if (c.outcome === 'dropped' || DEAD.has(c.state)) {
          unqueue(key)
          continue
        }
        if (pendingFor(q.target, q.addr).length) continue // later takes for this composer still landing
        if (c.outcome !== 'inserted') {
          unqueue(key)
          continue
        }
        queues.delete(key)
        hfUnsent.delete(key)
        notify()
        sendNow(q.target, q.addr, c.stored)
      }
    }

    let sendRaf = 0
    const sendLoop = () => {
      sendRaf = 0
      if (disposed || !countdowns.size) return
      notify()
      sendRaf = requestAnimationFrame(sendLoop)
    }
    const ensureSendLoop = () => {
      if (!sendRaf && countdowns.size && !disposed) sendRaf = requestAnimationFrame(sendLoop)
    }
    const cancelCountdown = key => {
      const cd = countdowns.get(key)
      if (!cd) return false
      countdowns.delete(key)
      cd.stop?.()
      unpark(cd.extra.splice(0), false) // dictation parked for a send away lands in its chat's draft instead
      syncLeases()
      notify()
      return true
    }
    const cancelAllCountdowns = () => {
      for (const key of [...countdowns.keys()]) cancelCountdown(key)
    }
    // t: the take that just landed (its chat's owner + the text the draft must still hold when sent away)
    // opt: { delay (s), hf } — hands-free sends use their own pause and wait for Hermes to finish replying
    const startCountdown = (target, addr, stored, t = null, opt = null) => {
      const key = sendKey(target, addr)
      const old = countdowns.get(key)
      if (old) old.stop?.()
      const delay = opt?.delay ?? P().autoSendDelaySec
      const cd = {
        key,
        target,
        addr,
        stored,
        owner: t?.owner ?? old?.owner ?? null,
        extra: old?.extra || [], // takes that landed while away: not in the (unmounted) draft, sent with it
        mustInclude: t?.landed || (t?.text ?? old?.mustInclude ?? ''), // as it went in (spacing, a dropped full stop)
        left: delay,
        total: delay,
        hf: !!opt?.hf,
        why: opt?.why ?? null, // hands-free: 'send' ("send it") | 'stop' (stopping it) | 'pause' (Send after a pause)
        hfSession: opt?.hf ? hf.session : 0,
        waiting: false, // hands-free: due, holding until Hermes finishes its reply (never interrupts it)
        stop: null,
        tick: Date.now()
      }
      countdowns.set(key, cd)
      ensureSendLoop()
      syncLeases()
      notify()
      const step = () => {
        cd.stop = null
        if (disposed || countdowns.get(key) !== cd) return
        if (cd.left <= 0) {
          const act = fireAction(cd, chatNow(), { recording: !!(S.recording || starting), pending: pendingFor(target, addr).length })
          if (act === 'hold' || act === 'wait') {
            // hold: recording in another chat, send when the user stops. wait: a later take for that (away) chat is
            // still transcribing; it restarts this countdown when it lands
            cd.stop = ctx.setTimeout(step, 500)
            return
          }
          if (act === 'here' && cd.hf && busyFor(addr)) {
            // Hermes is still replying: the message waits (queued), then goes; talking meanwhile adds to it
            if (!cd.waiting) {
              cd.waiting = true
              notify()
            }
            cd.stop = ctx.setTimeout(step, 400)
            return
          }
          countdowns.delete(key)
          hfUnsent.delete(key) // this send takes the draft as it is
          takeUndo.drop(key)
          notify() // drop the ring row
          if (cd.hf && cd.hfSession === hf.session && hf.on && sameChat(cd, hf.chat)) hfSent(cd)
          if (act === 'away') return sendAway(cd) // its chat lost focus: send to it, never the chat on screen
          unpark(cd.extra.splice(0), true) // back in that chat before the switch check ran: land them first
          if (pendingFor(target, addr).length) return
          sendNow(target, addr, stored)
          return
        }
        const dt = Math.min(1, cd.left) // whole seconds, then the half second a hands-free pause may end with
        cd.left -= dt // the dictation row's bottom bar shows the countdown; no toast
        cd.dt = dt
        cd.tick = Date.now()
        notify()
        cd.stop = ctx.setTimeout(step, dt * 1000)
      }
      step()
    }

    // ── send away: a scheduled auto-send whose chat lost focus still goes, on schedule, to that chat ──
    // Paths (deliverAway): a visible surface showing that chat → host.composer.submit; else Hermes' own
    // prompt.submit on the chat's backend (host.requestProfile, route from host.profileRoutes) with queued: true;
    // else the text stays in that chat's draft and ONE inline row says so.
    const routes = new Map() // owner key -> Promise<route|null>
    const awayRoute = owner => {
      if (!owner?.connectionId || typeof host.profileRoutes !== 'function' || typeof host.requestProfile !== 'function')
        return Promise.resolve(null)
      const k = `${owner.connectionId}|${owner.profile}`
      if (!routes.has(k)) {
        const p = Promise.resolve()
          .then(() => host.profileRoutes(owner.connectionId))
          .then(list => routeFor(list, owner))
          .catch(() => null)
        routes.set(k, p)
        p.then(r => {
          if (!r) routes.delete(k) // not found (yet): ask again next time
        })
      }
      return routes.get(k)
    }
    const awayIo = {
      getDraft: id => host.composer.getDraft(id),
      submitVisible: (id, text) => host.composer.submit(id, text),
      clearVisible: id => host.composer.setDraft(id, ''), // submit() leaves the draft in place
      route: awayRoute,
      request: (route, method, params) => host.requestProfile(route, method, params),
      now: () => Date.now(),
      sleep
    }
    // the chat's title for the rows (session.title, read-only); '' until it answers
    const titles = new Map() // runtime id -> title
    const titleOf = c => (c?.addr && titles.get(c.addr)) || 'another chat'
    const fetchTitle = (addr, owner) => {
      if (!addr || titles.has(addr)) return
      titles.set(addr, '')
      awayRoute(owner)
        .then(r => (r ? host.requestProfile(r, 'session.title', { session_id: addr }) : null))
        .then(res => {
          const title = String(res?.title || '').trim()
          if (title && !disposed) {
            titles.set(addr, title)
            notify()
          }
        })
        .catch(() => {})
    }
    // Keep each away chat's backend socket (and so its runtime session) alive until its send is done
    // (host.retainProfile, sdk/index.ts:1295-1318: a non-retained secondary socket reaps the session → 4001).
    const leases = new Map() // runtime id -> { release, dead }
    const inFlight = new Map() // runtime id -> owner: away sends on the wire
    const syncLeases = () => {
      const now = chatNow()
      const want = new Map(inFlight)
      for (const cd of countdowns.values()) if (cd.addr && !sameChat(cd, now)) want.set(cd.addr, cd.owner)
      for (const t of S.takes) if (t.away && !t.aborted && t.addr && !sameChat(t, now)) want.set(t.addr, t.owner)
      for (const [addr, owner] of want) {
        fetchTitle(addr, owner)
        if (leases.has(addr) || !owner || typeof host.retainProfile !== 'function') continue
        const l = { release: null, dead: false }
        leases.set(addr, l)
        awayRoute(owner)
          .then(r => (r ? host.retainProfile(r) : null))
          .then(rel => {
            if (typeof rel !== 'function') return
            if (l.dead) rel()
            else l.release = rel
          })
          .catch(() => {})
      }
      for (const [addr, l] of [...leases]) {
        if (want.has(addr) && !disposed) continue
        l.dead = true
        leases.delete(addr)
        try {
          l.release?.()
        } catch {
          /* already released */
        }
      }
    }
    // takes parked in an away countdown go back into the landing queue (by address: their chat's draft only).
    // armed: still auto-sent when they land (the user is back in that chat); otherwise never sent.
    const unpark = (list, armed) => {
      if (!list.length) return
      for (const t of list) {
        t.state = 'ready'
        t.outcome = undefined
        t.detached = true
        t.away = armed
        t.tries = 0
        S.takes.push(t)
      }
      drain()
    }
    // a dictation that lands while its chat is away and unmounted: carried by that chat's countdown, not the draft
    const parkAway = t => {
      t.state = 'inserted'
      t.outcome = 'away' // not 'inserted': a queued Enter-send must not fire on it
      startCountdown(t.target, t.addr, t.stored, t, t.hf || t.hfCarry ? { delay: hfDelay(t) || 1, hf: true, why: hfWhy(t) } : undefined) // >= 1 s: t joins cd.extra below before it fires
      countdowns.get(sendKey(t.target, t.addr))?.extra.push(t)
    }
    // ONE inline row (latest wins) when a send away could not happen; cleared on return to that chat
    let awayMiss = null // { text, stored, addr }
    // a gateway send leaves the old text in that chat's stashed draft (setDraft can't reach an unmounted
    // composer): clear it when the chat is opened again, only if it still holds exactly what was sent
    const sentDrafts = new Map() // stored||addr -> { stored, addr, base }
    const clearReturned = async e => {
      const id = e.stored || e.addr
      for (let i = 0; i < 16 && !disposed; i++) {
        await sleep(250)
        if (!sameChat(e, chatNow())) return
        let d = null
        try {
          d = await host.composer.getDraft(id)
        } catch {
          d = null
        }
        if (typeof d !== 'string') continue
        if (d.trim() !== e.base.trim()) return // the user changed it, or it was already cleared: leave it
        try {
          if (await host.composer.setDraft(id, '')) return
        } catch {
          /* composer not mounted yet */
        }
      }
    }
    const sendAway = async cd => {
      if (sending.has(cd.key)) return
      sending.add(cd.key)
      const extra = cd.extra.splice(0)
      if (cd.addr) inFlight.set(cd.addr, cd.owner)
      let r
      try {
        r = await deliverAway(
          { addr: cd.addr, stored: cd.stored, owner: cd.owner, extra: extra.map(t => t.text), mustInclude: cd.mustInclude },
          awayIo
        )
      } catch (e) {
        r = { how: 'fallback', why: String(e?.message || e) }
      } finally {
        sending.delete(cd.key)
        if (cd.addr) inFlight.delete(cd.addr)
      }
      if (disposed) return
      if (r.how === 'visible' || r.how === 'gateway') {
        for (const t of extra) forScope(t, () => api(`/takes/${t.id}/ack`, { method: 'POST' }).catch(() => {}))
        if (r.how === 'gateway' && r.base.trim()) {
          const e = { stored: cd.stored, addr: cd.addr, base: r.base }
          sentDrafts.set(cd.stored || cd.addr, e)
          if (sameChat(e, chatNow())) clearReturned(e) // already back in that chat
        }
      } else if (r.how !== 'empty') {
        unpark(extra, false) // never lose text: it lands in that chat's draft when it is open
        awayMiss = { text: awayMissText(titleOf(cd), r.how === 'unknown'), stored: cd.stored, addr: cd.addr }
      }
      syncLeases()
      notify()
    }

    // after each drain pass: fire queued sends whose last take landed, then arm auto-send
    const afterInserts = () => {
      const list = justInserted
      justInserted = []
      settleSends()
      if (disposed) return
      const seen = new Set()
      for (const t of list) {
        // hands-free takes follow hands-free's own pause; push-to-talk takes the Auto-send setting
        // a push-to-talk take that interrupted a hands-free send continues it
        const hfT = !!t.hf || (t.hfHadCd && ((hf.on && sameChat(t, hf.chat)) || !!t.hfCarry))
        if (hfT ? t.hfNoSend : !P().autoSend) continue
        // restored, in-place replacements, other chat: never auto-sent — unless its send was already scheduled
        // when the chat switched (t.away)
        if (t.restored || t.edited || (t.detached && !t.away)) continue
        const delay = hfT ? hfDelay(t) : P().autoSendDelaySec
        const key = sendKey(t.target, t.addr)
        // "Send after a pause" off: only "send it", Enter or stopping hands-free sends (stopping: only text it put there)
        const why = hfT ? hfWhy(t) : null
        if (hfT && (!why || (why === 'stop' && !hfUnsent.has(key)))) continue
        if (seen.has(key) || queues.has(key) || sending.has(key)) continue
        seen.add(key)
        if (pendingFor(t.target, t.addr).length) {
          if (why && why !== 'pause') hfHandOn(t, why)
          continue // not the last take for this composer
        }
        startCountdown(t.target, t.addr, t.stored, hfT ? hfCdCarrier(t) : t, hfT ? { delay, hf: true, why } : undefined)
      }
    }

    // Escape: a clean exit. Whatever is recording or transcribing for this composer is thrown away: nothing is
    // transcribed, nothing is inserted, no undo. Returns true if there was anything to discard.
    // Only this chat's: a take still transcribing for a chat you left shares the composer target, and keeps going.
    const takesHere = target =>
      S.takes.filter(t => t.target === target && !t.detached && sameChat(t, chatNow()) && (t.state === 'recording' || t.state === 'processing'))
    const discardTakes = target => {
      const mine = takesHere(target)
      if (!mine.length && !(starting && !S.recording)) return false
      keepEating()
      disarmHold()
      if (hold) {
        clearTimeout(hold.timer)
        hold = null
      }
      if (starting && !S.recording) discardWanted = true // the mic is still warming up: drop the take the moment it exists
      for (const t of mine) {
        if (t === S.recording) stopTake('discard')
        t.aborted = true
        t.state = 'cancelled'
        t.outcome = 'dropped'
        dropRemote(t)
        S.takes = S.takes.filter(x => x !== t)
      }
      settleSends()
      drain()
      notify()
      return true
    }

    // Enter (no modifiers) while a take for this composer is pending → queue the send; Escape unqueues
    const consume = e => {
      e.preventDefault()
      e.stopImmediatePropagation()
      // onKeyDown won't see this key: do its "any other key disarms a not-yet-started key hold" part here
      if (hold && hold.kind === 'key') disarmHold()
    }
    // Escape while hands-free runs in this composer (hfEscape): #1 cancels the current take and keeps listening,
    // #2 (or #1 with nothing to cancel) exits hands-free without sending. Before, Escape only reached the take
    // discard below: with no take it did nothing, and hands-free never stopped. Returns true if it was ours.
    const hfEsc = target => {
      if (!hf.on || capturing || target !== hf.target || !sameChat(hf.chat, chatNow())) return false
      const key = sendKey(target, focusedSid())
      const hasTake =
        queues.has(key) || countdowns.has(key) || !!(starting && !S.recording) || takesHere(target).length > 0
      const step = hfEscape({ here: true, armed: hf.escArmed, hasTake, speaking: !!hf.speech })
      if (step === 'hush') stopSpeaking() // a reply being read out stops first (as any key does)
      else if (step === 'cancel') {
        unqueue(key)
        cancelCountdown(key) // its text stays in the composer, unsent
        discardTakes(target)
        hf.escArmed = true
        hf.hush = true // the rest of the sentence being said does not start a new take
        notify()
      } else {
        discardTakes(target) // Escape never inserts: a take started since the first Escape goes too
        hfStop('esc') // what is already in the composer stays there, unsent
      }
      return true
    }
    // the user sends this composer's message by hand (Enter, the Send button)
    const userSent = target => {
      const key = sendKey(target, focusedSid())
      const chat = chatNow()
      markSent(chat.addr, chat.stored)
      cancelCountdown(key) // the auto-send countdown is moot
      takeUndo.drop(key) // and what it sends is no longer a take ⌘Z can take back
      hfUnsent.delete(key)
    }
    const onSendClick = e => {
      const b = e.target instanceof Element ? e.target.closest('button[type="submit"]') : null
      if (!b || !b.closest(COMPOSER) || b.disabled || !SEND_LABELS.has((b.getAttribute('aria-label') || '').trim())) return
      userSent(targetOf(b))
    }
    const onSendKeys = e => {
      if (e.key !== 'Enter' && e.key !== 'Escape') return
      if (e.isComposing || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target
      // hands-free is hands-free: Escape with nothing focused (the page itself) reaches it too; inside a dialog, a
      // field or another composer it is left alone (Hermes's own Escape is never swallowed there)
      if (e.key === 'Escape' && hf.on && (el === document.body || el === document.documentElement) && hfEsc(hf.target)) return consume(e)
      if (!(el instanceof HTMLElement) || !el.isContentEditable || !el.closest(COMPOSER)) return
      const target = targetOf(el)
      const addr = focusedSid()
      const key = sendKey(target, addr)
      if (e.key === 'Escape') {
        if (hfEsc(target)) return consume(e)
        if (queues.has(key)) {
          consume(e)
          unqueue(key)
        } else if (countdowns.has(key)) {
          consume(e)
          cancelCountdown(key)
        } else if (discardTakes(target)) {
          consume(e)
        }
        return
      }
      if (queues.has(key)) return consume(e) // already queued: Enter again does nothing extra
      const pend = pendingFor(target, addr)
      if (!pend.length) return userSent(target)
      consume(e)
      const carrier = pend.reduce((a, b) => (b.seq > a.seq ? b : a))
      queues.set(key, { key, target, addr, carrier })
      notify()
    }

    // typing during an auto-send countdown restarts it (cheap: one map lookup per input event)
    const onComposerInput = e => {
      if (!countdowns.size && !hfUnsent.size) return
      const el = e.target
      if (!(el instanceof HTMLElement) || !el.closest(COMPOSER)) return
      const key = sendKey(targetOf(el), focusedSid())
      const box = composerBox(targetOf(el))
      if (box && !editorText(box).trim()) hfUnsent.delete(key) // emptied: what is typed next is not hands-free's to send
      const cd = countdowns.get(key)
      if (cd) {
        if (box) cd.mustInclude = editorText(box).trim() // you edited it: this is the message now, wherever it is sent from
        // a send with no pause of its own (stopping hands-free, waiting for a reply to finish) still waits for you to
        // stop typing
        cd.left = cd.total = Math.max(cd.total ?? P().autoSendDelaySec, 2)
        cd.waiting = false
      }
    }

    // ── insert at the caret / replace the highlighted text ──
    const composerBox = target =>
      target
        ? document.querySelector(`[data-composer-target="${CSS.escape(target)}"] [contenteditable="true"]`)
        : document.querySelector(`${COMPOSER} [contenteditable="true"]`)
    // remember where the caret / highlight was when recording started (as text offsets, so re-renders can't invalidate it)
    let lastSel = null // { target, sel, at }: the last caret/highlight seen inside a composer
    const readSel = target => {
      const box = composerBox(target)
      const s = window.getSelection()
      if (!box || !s || !s.rangeCount) return null
      const r = s.getRangeAt(0)
      if (!box.contains(r.startContainer) || !box.contains(r.endContainer)) return null
      const full = editorText(box)
      const start = editorOffset(box, r.startContainer, r.startOffset)
      const end = r.collapsed ? start : editorOffset(box, r.endContainer, r.endOffset)
      return full ? { start, end, full } : null
    }
    ctx.addEventListener(document, 'selectionchange', () => {
      try {
        const n = window.getSelection()?.anchorNode
        const host = n && (n.nodeType === 1 ? n : n.parentElement)?.closest(COMPOSER)
        if (!host) return
        const target = host.dataset.composerTarget
        const sel = readSel(target)
        if (sel) lastSel = { target, sel, at: Date.now() }
      } catch {
        /* ignore */
      }
    })
    const captureSel = target => {
      try {
        const live = readSel(target)
        if (live) return live
        // focus already left the editor (e.g. the mic button was clicked): use the last spot seen there if it still matches
        const box = composerBox(target)
        if (lastSel && box && lastSel.target === target && Date.now() - lastSel.at < 120000 && editorText(box) === lastSel.sel.full) return lastSel.sel
        return null
      } catch {
        return null
      }
    }
    // true when the text went in at the saved spot; false = use the normal append-at-end insert
    const placeAtSelection = t => {
      const sel = t.sel
      if (!sel) return false
      try {
        if (!surfaceShowsChat(t.target, t.addr, t.stored)) return false
        const box = composerBox(t.target)
        if (!box) return false
        const full = editorText(box)
        const replacing = sel.end > sel.start
        if (!replacing && sel.start >= sel.full.length) return false // caret at the very end: the normal insert already does this
        // the text around the spot must be what it was (typing elsewhere is fine)
        if (full.slice(0, sel.start) !== sel.full.slice(0, sel.start)) return false
        if (full.slice(sel.start, sel.end) !== sel.full.slice(sel.start, sel.end)) return false
        let text = t.text.replace(/\s*\n\s*/g, ' ').trim()
        const after = full.slice(sel.end)
        const before = full.slice(0, sel.start)
        // a short fix for a word or phrase should read like part of the sentence, not a new one
        if (text.split(/\s+/).length <= 4 && (replacing || after.trim())) {
          const old = full.slice(sel.start, sel.end)
          text = text.replace(/[.!?]+$/, '')
          if (replacing && /^[a-z]/.test(old)) text = text.charAt(0).toLowerCase() + text.slice(1)
        }
        if (before && !/\s$/.test(before)) text = ' ' + text
        if (after && !/^[\s.,;:!?)]/.test(after)) text += ' '
        const r = editorRange(box, sel.start, sel.end)
        box.focus()
        const s = window.getSelection()
        s.removeAllRanges()
        s.addRange(r)
        if (!document.execCommand('insertText', false, text)) return false
        t.landAt = { start: sel.start, length: text.length, text }
        t.edited = replacing
        // takes still to land in this composer remember spots in the text as it was: move them along
        const now = editorText(box)
        for (const x of S.takes)
          if (x !== t && x.sel && x.target === t.target && (x.addr ?? null) === (t.addr ?? null) && PENDING.has(x.state))
            x.sel = moveSel(x.sel, full, now, { start: sel.start, end: sel.end, length: text.length })
        return true
      } catch {
        return false
      }
    }

    // ── landed text: a brief accent glow that fades to the normal colour ──
    // CSS Custom Highlight API (Hermes's own chat text effects use it too, overlay/text-effect.ts): a Range over the
    // inserted text is moved through LAND_STEPS named highlights, strongest first. Nothing in the editor's DOM
    // changes, so undo, the caret and the draft are untouched; if the editor re-renders, the live Range collapses
    // and the glow simply ends early.
    const canHighlight = () => typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight === 'function'
    const landings = new Set()
    const landName = k => `lw-land-${k}`
    const landDrop = (k, r) => {
      const h = CSS.highlights.get(landName(k))
      if (!h) return
      h.delete(r)
      if (!h.size) CSS.highlights.delete(landName(k))
    }
    const clearLanding = () => {
      for (const L of landings) cancelAnimationFrame(L.raf)
      landings.clear()
      if (!canHighlight()) return
      for (let k = 0; k < LAND_STEPS; k++) CSS.highlights.delete(landName(k))
    }
    const glow = r => {
      const L = { k: -1, raf: 0 }
      const landMs = motionMs('land')
      let t0 = 0
      const step = now => {
        if (!t0) t0 = now
        const p = (now - t0) / landMs
        const k = Math.floor(p * p * LAND_STEPS) // ease-in: holds the accent a moment, then settles faster
        if (k !== L.k) {
          if (L.k >= 0) landDrop(L.k, r)
          if (k >= LAND_STEPS || disposed) return landings.delete(L)
          let h = CSS.highlights.get(landName(k))
          if (!h) CSS.highlights.set(landName(k), (h = new Highlight()))
          h.add(r)
          L.k = k
        }
        L.raf = requestAnimationFrame(step)
      }
      landings.add(L)
      L.raf = requestAnimationFrame(step)
    }
    // before: the editor's text just before the insert; at: { start, length } when we typed it ourselves
    const land = (target, before, at) =>
      requestAnimationFrame(() => {
        try {
          if (disposed) return
          // Only glow when the text joined existing text (an insertion or an added sentence). Into an empty composer
          // it's obvious where the text went, so the highlight is just noise.
          if (!String(before || '').trim()) return
          const box = composerBox(target)
          if (!box) return
          const span = insertedSpan(before, editorText(box), at)
          const r = span && editorRange(box, span[0], span[1])
          if (r) glow(r)
        } catch {
          /* purely cosmetic */
        }
      })

    // ── ⌘Z / Ctrl+Z: the whole last take comes out in one step (pure parts: createTakeUndo, takeEntry) ──
    // An entry is eligible only while the composer still shows exactly what its take left (checked on the editor's
    // text before the key is claimed, then on the draft itself). Typing, a paste, a send, a native undo: the next ⌘Z
    // finds a mismatch, the stack for that composer is dropped and the key reaches Hermes's own undo untouched.
    // A chat switch or a send drops it too. Takes already sent are gone from the draft, so they never match.
    const takeUndo = createTakeUndo()
    const readDraft = async sid => {
      try {
        const d = await host.composer.getDraft(sid)
        return typeof d === 'string' ? d : null
      } catch {
        return null
      }
    }
    const boxText = target => {
      try {
        return composerBox(target)?.textContent ?? null
      } catch {
        return null
      }
    }
    const rememberTake = async (t, sid, draft0) => {
      const key = sendKey(t.target, t.addr)
      const draft1 = await readDraft(sid)
      if (draft1 !== null) t.landed = takeDelta(draft0, draft1)?.added.trim() || t.landed
      const e = draft1 === null ? null : takeEntry(draft0, draft1, t.text, t.landAt ? t.landAt.text : null)
      if (!e) return takeUndo.drop(key) // the draft also changed some other way: older entries no longer line up
      Object.assign(e, { target: t.target, addr: t.addr ?? null, sid, text: t.text, hf: !!t.hf, shown: boxText(t.target), shownBefore: null })
      takeUndo.push(key, e)
    }
    // ⌘Z would take a take out of this composer right now (the countdown row's hint)
    const undoReady = key => {
      const e = takeUndo.top(key)
      return !!e && e.shown != null && boxText(e.target) === e.shown
    }
    // the caret at a plain-text offset of the draft (composerPlainText: text, <br> = newline, chips = their ref text)
    const caretAt = (target, offset) => {
      const box = composerBox(target)
      if (!box) return
      const r = document.createRange()
      let left = offset
      let done = false
      const walk = n => {
        if (done) return
        if (n.nodeType === 3) {
          const len = n.nodeValue.length
          if (left <= len) {
            r.setStart(n, left)
            done = true
          } else left -= len
          return
        }
        if (n.nodeType !== 1) return
        const ref = n.dataset?.refText
        if (ref || n.tagName === 'BR') {
          if (left <= 0) {
            r.setStartBefore(n)
            done = true
          } else left -= ref ? ref.length : 1
          return
        }
        for (const c of [...n.childNodes]) walk(c)
        if (!done && n !== box && (n.tagName === 'DIV' || n.tagName === 'P') && (n.textContent || '')) left -= 1
      }
      walk(box)
      if (!done) {
        r.selectNodeContents(box)
        r.collapse(false)
      } else r.collapse(true)
      const s = window.getSelection()
      s.removeAllRanges()
      s.addRange(r)
    }
    const replayed = new WeakSet() // ⌘Z events handed back to the editor for its own undo
    // the editor's own undo/redo after all (its keydown handler owns ⌘Z: composer/index.tsx isUndoShortcut)
    const replayUndo = (el, kind) => {
      if (disposed || !el?.isConnected) return
      const ev = new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', metaKey: IS_MAC, ctrlKey: !IS_MAC, shiftKey: kind === 'redo', bubbles: true, cancelable: true })
      replayed.add(ev)
      el.dispatchEvent(ev)
    }
    let undoChain = Promise.resolve()
    let undoBusy = 0
    const runTakeUndo = async (key, kind, el) => {
      const e = kind === 'undo' ? takeUndo.top(key) : takeUndo.topRedo(key)
      const draft = e ? await readDraft(e.sid) : null
      const plan = e && draft !== null ? takeUndoPlan(e, draft, kind) : null
      const ok = !!plan && !disposed && sendKey(e.target, focusedSid()) === key && (await host.composer.setDraft(e.sid, plan.text).catch(() => false))
      if (!ok) {
        takeUndo.drop(key)
        return replayUndo(el, kind)
      }
      if (kind === 'undo') {
        takeUndo.undone(key, e)
        cancelCountdown(key) // it was counting down to send this take: nothing goes
        if (hf.lastTake && hf.lastTake.text === e.text && (hf.lastTake.addr ?? null) === e.addr) hf.lastTake = null // "scratch that" must not reach further back
        if (!plan.text.trim()) hfUnsent.delete(key)
      } else takeUndo.redone(key, e)
      await new Promise(res => requestAnimationFrame(res)) // the composer focuses itself after a repaint: caret after that
      if (disposed) return
      caretAt(e.target, plan.caret)
      if (kind === 'undo') e.shownBefore = boxText(e.target)
      else e.shown = boxText(e.target)
    }
    // kind 'undo' | 'redo', el: the focused composer editor. true = it is a take's to handle (the caller eats the event)
    const claimTakeUndo = (kind, el) => {
      const target = targetOf(el)
      const key = sendKey(target, focusedSid())
      const e = kind === 'undo' ? takeUndo.top(key) : takeUndo.topRedo(key)
      if (!e) return false
      if (!undoBusy) {
        // before claiming the key: the editor must show exactly what this entry left (the draft is checked again)
        const want = kind === 'undo' ? e.shown : e.shownBefore
        if (want == null || boxText(target) !== want) {
          takeUndo.drop(key)
          return false
        }
      }
      // one at a time; a press while one runs is checked on the draft when its turn comes (replayed if not ours)
      undoBusy++
      undoChain = undoChain
        .then(() => runTakeUndo(key, kind, el))
        .catch(() => {})
        .finally(() => undoBusy--)
      return true
    }
    let undoKeyAt = 0
    const onUndoKeys = e => {
      if (replayed.has(e)) return
      const kind = undoKeyKind(e)
      if (!kind) return
      undoKeyAt = 0
      const el = e.target
      if (!(el instanceof HTMLElement) || !el.isContentEditable || !el.closest(COMPOSER)) return
      if (!claimTakeUndo(kind, el)) return
      consume(e)
      undoKeyAt = Date.now()
    }
    // Electron's Edit menu (role 'undo') can take ⌘Z before the page sees a keydown: it arrives as beforeinput
    // historyUndo / historyRedo (Hermes claims it the same way, use-composer-undo.ts). Window capture runs first.
    const onUndoInput = e => {
      const it = e.inputType
      if (it !== 'historyUndo' && it !== 'historyRedo') return
      const el = document.activeElement
      if (!(el instanceof HTMLElement) || !el.isContentEditable || !el.closest(COMPOSER)) return
      const ours = (undoKeyAt && Date.now() - undoKeyAt < 300) || claimTakeUndo(it === 'historyUndo' ? 'undo' : 'redo', el)
      undoKeyAt = 0
      if (!ours) return
      e.preventDefault()
      e.stopImmediatePropagation()
    }

    // ── ordered insertion ──
    let draining = false
    let drainTimer = 0
    const insert = async t => {
      let ok = false
      let before = null // editor text before the insert, for the landing glow
      try {
        if (animOn() && canHighlight()) {
          const box = composerBox(t.target)
          before = box ? editorText(box) : null
        }
      } catch {
        before = null
      }
      t.landAt = null
      // the draft before the insert, for ⌘Z (one whole take off); a detached take (other chat) gets no undo entry
      const undoSid = t.detached ? null : sidOf(t.addr)
      let draft0 = null
      if (undoSid !== null) draft0 = await readDraft(undoSid)
      try {
        // a detached take is addressed to its own chat only (null would mean "whichever composer is active")
        const to = t.detached ? sidOf(t.addr) : t.addr
        ok = placeAtSelection(t) || (await host.composer.insertText(to, t.text, { mode: P().insertStyle }))
      } catch {
        ok = false
      }
      if (ok && before !== null) land(t.target, before, t.landAt)
      if (ok && t.landAt) t.landed = t.landAt.text.trim()
      if (ok && typeof draft0 === 'string') await rememberTake(t, undoSid, draft0)
      if (ok) {
        t.state = 'inserted'
        t.outcome = 'inserted'
        justInserted.push(t)
        if (t.hf) {
          hf.lastTake = { text: t.text, landed: t.landed || t.text, addr: t.addr, stored: t.stored, target: t.target }
          hfUnsent.add(sendKey(t.target, t.addr))
        }
        forScope(t, () => api(`/takes/${t.id}/ack`, { method: 'POST' }).catch(() => {}))
        return true
      }
      if (t.away && autoOn(t) && !sameChat(t, chatNow())) {
        // its send was scheduled when the chat switched and that chat's composer isn't on screen: the text rides
        // with the countdown (sent with the draft; acked once sent). A failed send lands it in the draft instead.
        parkAway(t)
        return true
      }
      if (++t.tries > 300) {
        try {
          await ctx.os.writeClipboard(t.text)
        } catch {
          /* clipboard unavailable */
        }
        toast('Dictation copied to clipboard (its chat was not open)', 'warning')
        t.state = 'inserted'
        t.outcome = 'dropped' // not in the composer: a queued send must not fire
        forScope(t, () => api(`/takes/${t.id}/ack`, { method: 'POST' }).catch(() => {})) // delivered: don't offer it again on restore
        return true
      }
      return false
    }

    let drainPending = false
    const drain = async () => {
      if (disposed) return
      if (draining) {
        drainPending = true // a take became ready mid-drain (e.g. abort): run once more when this pass ends
        return
      }
      drainPending = false
      draining = true
      let again = false
      try {
        const groups = new Map()
        for (const t of [...S.takes].sort((a, b) => a.seq - b.seq)) {
          if (t.state === 'inserted') continue
          const k = String(t.addr)
          if (!groups.has(k)) groups.set(k, [])
          groups.get(k).push(t)
        }
        for (const list of groups.values()) {
          for (const t of list) {
            if (t.state === 'ready') {
              if (!(await insert(t))) {
                again = true
                break
              }
            } else if (t.state === 'failed' || t.state === 'empty' || t.state === 'cancelled') {
              if (t.state === 'empty') forScope(t, () => api(`/takes/${t.id}/ack`, { method: 'POST' }).catch(() => {}))
              if (t.state === 'empty' && (t.hf || t.hfHadCd)) {
                // "send it" on its own, or the last take before a sending stop: sends what is already in the draft
                if (t.hfSendNow || t.hfStopSend) justInserted.push(t)
                else if (!t.hfNoResume) hfResume(t)
              }
              t.state = 'inserted'
              t.outcome = 'dropped'
            } else break // recording / processing: later takes wait for this one
          }
        }
        S.takes = S.takes.filter(t => t.state !== 'inserted')
      } finally {
        draining = false
        afterInserts()
        notify()
      }
      if (drainPending && !disposed) {
        drainPending = false
        return drain()
      }
      if (again) {
        clearTimeout(drainTimer)
        drainTimer = setTimeout(drain, 2000)
      }
    }

    // ── orphan recovery: results that finished after the app (or this plugin) went away ──
    let orphansChecked = false
    const restoring = new Set() // ids queued for insertion by the restore command (no double restore)
    const fetchOrphans = async () => {
      const list = await api(`/takes?client_id=${encodeURIComponent(CLIENT)}`)
      return (Array.isArray(list) ? list : [])
        .filter(
          x =>
            x &&
            x.state === 'done' &&
            typeof x.take_id === 'string' &&
            SAFE_ID.test(x.take_id) &&
            !ownIds.has(x.take_id) &&
            !restoring.has(x.take_id) &&
            String(x.text || '').trim()
        )
        .sort((a, b) => (Number(a.created) || 0) - (Number(b.created) || 0))
    }
    const announceOrphans = async () => {
      let list = []
      try {
        list = await fetchOrphans()
      } catch {
        return // older backend / offline: nothing to offer
      }
      if (disposed || !list.length) return
      const n = list.length
      toast(`${n} finished dictation${n === 1 ? '' : 's'} from your last session. ⌘K → "Better Voice: restore recent dictations"`)
    }
    const restoreRecent = async () => {
      let list = []
      try {
        list = await fetchOrphans()
      } catch {
        return toast('Could not reach the dictation backend', 'warning')
      }
      if (disposed) return
      if (!list.length) return toast('No recent dictations to restore')
      let addr = null
      try {
        addr = host.state.focusedSessionId.get() ?? null
      } catch {
        addr = null
      }
      for (const x of list) {
        restoring.add(x.take_id)
        ownIds.add(x.take_id)
        // same ordered-insert path as live takes: queued after anything already pending for this chat
        S.takes.push({
          id: x.take_id,
          seq: ++seqN,
          target: null,
          addr,
          scope: scopeNow().key,
          t0: Date.now(),
          n: 0,
          stopped: true,
          stopAt: 0,
          aborted: false,
          restored: true,
          state: 'ready',
          partial: '',
          text: String(x.text).trim(),
          tries: 0,
          failSince: 0
        })
      }
      toast(`Restoring ${list.length} dictation${list.length === 1 ? '' : 's'}`)
      notify()
      drain()
    }
    ctx.register({
      id: 'restore',
      area: PALETTE_AREA,
      data: {
        id: 'better-voice.restore',
        label: 'Better Voice: restore recent dictations',
        keywords: ['dictation', 'voice', 'restore', 'recover', 'whisper'],
        run: restoreRecent
      }
    })

    // ── health / fallback (per agent scope: S.healthy / S.serverOff mirror the focused chat's agent) ──
    let scopeSeen = null
    const syncScope = () => {
      const s = scopeNow()
      const h = health.get(s.key)
      S.healthy = !!h?.healthy
      S.serverOff = !!h?.missing // route gone: plugin off on the server, or this agent doesn't have it
      if (s.key === scopeSeen) return
      scopeSeen = s.key
      if (!health.known(s.key)) checkHealth() // never checked: not ready until it answers
      const fns = later.get(s.key)
      later.delete(s.key)
      for (const fn of fns || []) fn() // deletes/acks held for this agent
    }
    // May this chat's profile lack Better Voice? (its routes answered 404, or it has not answered yet)
    const maybeMissing = () => S.serverOff || !health.known(scopeNow().key)
    // Every deliberate attempt to dictate asks this first. True = it can't start here. If the profile has no Better
    // Voice, the composer row says so and how to fix it; that row never shows without an attempt.
    const blocked = () => {
      syncScope()
      if (S.healthy) return false
      if (maybeMissing()) {
        missed = { key: scopeNow().key, chat: chatNow() }
        if (S.serverOff) checkHealth() // it may have been turned on since the last check
        notify()
      }
      return true
    }
    const checkHealth = async () => {
      const key = scopeNow().key // the scope this request goes to (read synchronously, like pluginRest)
      const was = health.get(key)
      try {
        const r = await api('/health')
        if (key === scopeNow().key) lastHealth = r // the voice menu's engine line
        if (health.record(key, r).healthy) {
          notices.delete(key)
          if (!orphansChecked) {
            orphansChecked = true
            if (!IS_HUD) announceOrphans() // the main window shows it (settings2)
          }
        }
      } catch (err) {
        // the routes went away under a dictation in progress: that is a real error, not a passive banner
        if (health.record(key, null, err).missing && !was?.missing && key === scopeNow().key && (hf.on || S.takes.some(t => t.scope === key && !t.aborted && PENDING.has(t.state))))
          missed = { key, chat: chatNow() }
      }
      if (missed?.key === key && !health.get(key)?.missing) missed = null // available again, or a different problem
      syncScope()
      notify()
    }
    syncScope()
    ctx.setInterval(() => {
      if (document.visibilityState === 'visible') checkHealth()
    }, 60_000)

    // ── chat switching: a take belongs to the chat it started in ──
    // recording → discarded (nothing sent or inserted); transcribing / landing → detached: inserted only into its
    // own chat's draft (by address; it waits there until that chat is open, then the clipboard fallback). With
    // auto-send on, a detached take stays armed (t.away) and an auto-send countdown keeps running: both are sent,
    // on schedule, to their own chat (sendAway), never to the newly focused one. Queued Enter-sends are cancelled.
    let chatSeen = chatNow()
    let chatTimer = 0
    // the composer the focused chat is typed in: its tile when one is open, else the primary composer
    const focusedTarget = () => {
      const s = rd(host.state?.focusedStoredSessionId)
      return s && document.querySelector(`[data-composer-target="${CSS.escape(`tile:${s}`)}"]`) ? `tile:${s}` : 'main'
    }
    const tileGone = t =>
      typeof t.target === 'string' && t.target.startsWith('tile:') && !document.querySelector(`[data-composer-target="${CSS.escape(t.target)}"]`)
    // A message sent from a fresh draft (by hand or by voice) turns it into a chat: the same conversation, so what is
    // being dictated, landing or counting down for the draft goes on there.
    let draftSent = null // { at, busy }: the last send from a fresh draft, and which chats were replying then
    const markSent = (addr, stored) => {
      if (!addr && !stored) draftSent = { at: Date.now(), busy: { ...host.state.busyBySession?.get() } }
    }
    const draftBecame = now => {
      if (chatSeen.addr || chatSeen.stored || !now.addr || !draftSent || Date.now() - draftSent.at > 10_000) return
      // the chat that send created is the one now focused and replying to it (an older chat you click is not)
      if (!busyFor(now.addr) || draftSent.busy[now.addr]) return
      draftSent = null
      chatSeen = now
      takeUndo.clear() // its takes were sent
      if (hf.on && !hf.chat.addr && !hf.chat.stored) hf.chat = now
      for (const t of S.takes) {
        if (t.addr || t.stored || t.detached) continue
        if (hfUnsent.delete(sendKey(t.target, null))) hfUnsent.add(sendKey(t.target, now.addr))
        t.addr = now.addr
        t.stored = now.stored
        t.owner = t.owner || ownerNow()
      }
      for (const [key, q] of [...queues]) {
        if (q.addr) continue
        queues.delete(key)
        const to = sendKey(q.target, now.addr)
        queues.set(to, { ...q, key: to, addr: now.addr })
      }
      // a send already counting down for the draft moves with it (the switch rule would cancel it otherwise)
      for (const cd of [...countdowns.values()]) {
        if (cd.addr || cd.stored) continue
        const carrier = { owner: ownerNow(), text: cd.mustInclude }
        countdowns.delete(cd.key)
        cd.stop?.()
        startCountdown(cd.target, now.addr, now.stored, carrier, { delay: Math.max(1, cd.left), hf: cd.hf, why: cd.why })
      }
    }
    const checkChat = () => {
      if (disposed) return
      syncScope()
      const now = chatNow()
      draftBecame(now)
      const moved = !sameChat(now, chatSeen)
      chatSeen = now
      hfCheckChat(now)
      if (missed && (missed.key !== scopeNow().key || !sameChat(missed.chat, now))) missed = null
      if (moved) keepEating()
      if (moved) {
        disarmHold()
        takeUndo.clear() // ⌘Z never reaches into the chat that was left (nor back into it on return)
        if (starting && !S.recording) discardWanted = true // the mic is still opening for the old chat
      }
      let changed = false
      for (const t of [...S.takes]) {
        const fate = takeFate(t, now, tileGone(t))
        if (fate === 'discard') {
          endTake(t, 'switch')
          changed = true
        } else if (fate === 'detach' && !t.detached) {
          t.detached = true
          // auto-send was armed for it: it still goes to its own chat once it lands (Tyler, send-after-switch)
          t.away = autoOn(t) && !t.restored && !t.edited
          changed = true
        }
      }
      for (const [key, q] of [...queues]) if (!maySend(q.carrier, now, q.carrier.detached)) unqueue(key)
      for (const cd of [...countdowns.values()]) {
        if (sameChat(cd, now)) {
          // back in that chat before it fired: dictation parked for it lands in the composer and the countdown
          // restarts when it does (as for any newly landed take)
          if (cd.extra.length) unpark(cd.extra.splice(0), true)
        } else if (!cd.addr && !cd.stored) {
          // a fresh draft has no session a send could address: cancel, and say where the text is
          cancelCountdown(cd.key)
          awayMiss = { text: awayMissText('the new chat'), stored: null, addr: null }
        }
        // otherwise it keeps its schedule and is sent to its own chat (step → sendAway)
      }
      if (moved) {
        if (hfNote && !sameChat(hfNote.chat, now)) hfNote = null
        if (awayMiss && (awayMiss.stored || awayMiss.addr) && sameChat(awayMiss, now)) awayMiss = null // there now
        for (const [k, e] of [...sentDrafts]) {
          if (!sameChat(e, now)) continue
          sentDrafts.delete(k)
          clearReturned(e)
        }
      }
      syncLeases()
      if (changed) drain()
      if (changed || moved) notify()
    }
    const onFocusChange = () => {
      syncScope()
      notify()
      clearTimeout(chatTimer)
      chatTimer = setTimeout(() => {
        chatTimer = 0
        checkChat()
      }, 300) // let focus settle (a click into another tile moves it in steps)
    }
    const unlisten = []
    // the hands-free row says "Listening while Hermes replies": re-render when the reply starts/ends
    for (const a of [host.state?.busy, host.state?.busyBySession]) {
      try {
        if (typeof a?.listen === 'function') unlisten.push(a.listen(() => hf.on && notify()))
      } catch {
        /* atom unavailable */
      }
    }
    for (const a of [host.state?.focusedSessionOwner, host.state?.focusedStoredSessionId, host.state?.focusedSessionId, host.state?.profile, host.state?.connectionId]) {
      try {
        if (typeof a?.listen === 'function') unlisten.push(a.listen(onFocusChange))
      } catch {
        /* atom unavailable */
      }
    }
    ctx.setInterval(() => {
      if (!chatTimer && (S.recording || S.takes.length || countdowns.size || queues.size || hf.on)) checkChat() // backstop: tile closed, missed event
    }, 1000)

    // ── hands-free mode: the mic stays open, each stretch of speech is a normal take; stopping it sends (or, with
    // "Send after a pause" on, a pause does) ──
    // Start/stop: its own key or mouse button (Settings), a tap on the mic, a Hermes keybinding, ⌘K, double-tap Space
    // (optional), "stop listening". Takes reuse everything push-to-talk has (preview, ordered insert, ✕, Escape, Undo,
    // recovery); sends reuse the auto-send countdown with hands-free's own pause, held while Hermes is replying.
    // A chat switch stops it cleanly (the recording take is discarded like any other; scheduled sends still go to
    // their own chat). Stopping it on purpose sends what is unsent when "Send after a pause" is off (hfStopSends);
    // the ✕, idle auto-off, errors and pause-send on leave it in the composer.
    // Does a landed take of this kind get sent by itself? (push-to-talk: Auto-send; hands-free: its pause, "send it"
    // or a sending stop)
    const autoOn = t => (t.hf ? !t.hfNoSend && !!hfWhy(t) : !!P().autoSend || !!t.hfCarry)
    // why it gets sent. hfCarry: a send you asked for that this take interrupted; it goes once this take lands
    const hfWhy = t => (t.hfSendNow ? 'send' : t.hfStopSend ? 'stop' : t.hfCarry || (P().hfPauseSend ? 'pause' : null))
    // a landed hands-free take's countdown: "send it" 1 s, a sending stop at once, else the pause (0 = no pause send)
    const hfDelay = t => ({ send: 1, pause: P().hfPauseSec })[hfWhy(t)] ?? 0
    const busyFor = addr => {
      try {
        return addr ? !!host.state.busyBySession.get()?.[addr] : !!host.state.busy.get()
      } catch {
        return false
      }
    }
    const hfPhrases = () =>
      P().hfCommands ? { send: P().hfSendPhrase, cancel: P().hfCancelPhrase, stop: P().hfStopPhrase } : null
    const hfMark = t => {
      t.hf = true
      t.hfSession = hf.session
      t.hfVoicedMs = HF.onsetMs // the onset that started it
      t.hfPauses = [] // preview word counts where the voice came back after a pause (where a command may start)
      t.hfCmd = null
    }
    const hfBegin = () => {
      if (!hf.on || S.recording || starting || !S.healthy) return
      if (!sameChat(hf.chat, chatNow())) return // checkChat stops it
      if (tileGone({ target: hf.target })) hf.target = focusedTarget() // its tile closed; the chat is still on screen
      hf.escArmed = false // a new take: Escape cancels this one first, the one after exits hands-free
      startTake(hf.target, false, { hf: true })
    }
    // every mic block while hands-free is on
    const hfAudio = pcm => {
      const speaking = !!hf.speech
      const silBefore = hf.vad.silMs()
      const r = hf.vad.feed(pcm, speaking ? HF.speakBoostDb : 0)
      if (!r.frames) return
      const t = S.recording
      if (t && t.hf) {
        t.hfVoicedMs += r.voiced * 20
        if (r.voiced && silBefore >= HF.pauseMs) t.hfPauses.push(phraseWords(t.partial).length)
        const sil = hf.vad.silMs()
        if (t.hfCmd && sil >= HF.cmdAfterMs) return hfEndTake(t)
        if (sil >= endSilenceMs(t.partial)) stopTake('hf-pause')
        return
      }
      if (t || starting) return // a push-to-talk take is recording (or one is starting)
      if (hf.hush) {
        if (hf.vad.silMs() < HF.endMs) return // Escape cancelled a take mid-sentence: wait for a pause first
        hf.hush = false
      }
      if (speaking && Date.now() - hf.speech.at < HF.speakGraceMs) return
      if (hf.vad.onset()) hfBegin() // talking over a spoken reply stops it (startTake)
    }
    // a command phrase heard in the live preview (it is acted on when the final text lands; the take ends sooner)
    const hfPreviewCmd = t => {
      const m = matchCommand(t.partial, t.hfPauses, hfPhrases())
      t.hfCmd = m ? m.kind : null
    }
    const hfEndTake = t => {
      stopTake('hf-command')
      if (t.hfCmd === 'stop' && t.hfSession === hf.session) {
        if (!hfStopSends('phrase', P())) t.hfNoSend = true
        hfStop('phrase') // with "Send after a pause" off it marks this take (and the rest) to send when they land
      }
    }
    // the final text of a hands-free take: commands are acted on and removed, near-silence and echo are dropped
    const hfFinal = t => {
      const ph = hfPhrases()
      let kind = null
      if (ph) {
        const m = matchCommand(t.text, t.hfPauses, ph)
        kind = m ? m.kind : t.hfCmd // the preview heard it but the final text lacks it: still act, keep the text
        if (kind) t.text = stripCommand(t.text, ph[kind]).text
      }
      if (!kind && t.hfVoicedMs < 1200 && isHallucination(t.text)) t.text = ''
      if (hf.spoken && Date.now() - hf.spoken.at < 15_000 && isEcho(t.text, hf.spoken.text)) t.text = ''
      if (t.hfScratched) t.text = ''
      if (kind === 'cancel') {
        if (!t.text) hfScratch(t) // "scratch that" on its own: the previous hands-free take goes
        t.text = '' // otherwise this take goes
        t.hfNoResume = true // and the send that was counting down stays cancelled
      } else if (kind === 'send') t.hfSendNow = true
      else if (kind === 'stop') {
        // heard only in the final text: stop now (a sending stop marks this take too, it is still pending)
        if (hf.on && t.hfSession === hf.session) hfStop('phrase')
        else if (!t.hfStopSend) t.hfNoSend = true
      }
    }
    // "scratch that" alone: remove the previous hands-free take of this chat (still transcribing: drop it when it
    // lands; already in the composer: take it back out if the draft still ends with it; never other text)
    const hfScratch = t => {
      const prev = S.takes
        .filter(x => x !== t && x.hf && x.seq < t.seq && (x.addr ?? null) === (t.addr ?? null) && PENDING.has(x.state))
        .sort((a, b) => b.seq - a.seq)[0]
      if (prev) {
        prev.hfScratched = true // still transcribing: its text is dropped when it lands
        if (prev.state === 'ready') {
          prev.text = ''
          prev.state = 'empty'
          prev.hfNoResume = true
        }
        return
      }
      const last = hf.lastTake
      hf.lastTake = null
      if (!last || !last.text || (last.addr ?? null) !== (t.addr ?? null)) return
      const sid = sidOf(last.addr)
      Promise.resolve()
        .then(() => host.composer.getDraft(sid))
        .then(d => {
          if (typeof d !== 'string') return
          // still exactly as that take left it (⌘Z's record): put back what was there, wherever in the text it went
          const key = sendKey(last.target, last.addr)
          const e = takeUndo.top(key)
          const plan = e && e.text === last.text ? takeUndoPlan(e, d, 'undo') : null
          if (plan) {
            takeUndo.undone(key, e)
            if (!plan.text.trim()) hfUnsent.delete(key)
            return host.composer.setDraft(sid, plan.text)
          }
          const body = d.replace(/\s+$/, '')
          if (!body.endsWith(last.text)) return // edited since: leave it
          const rest = body.slice(0, body.length - last.text.length).replace(/\s+$/, '')
          if (!rest) hfUnsent.delete(key)
          return host.composer.setDraft(sid, rest)
        })
        .catch(() => {})
    }
    // a hands-free take came to nothing (a cough, "thank you"…): a send it interrupted counts down again
    const hfResume = t => {
      if (!t.hfHadCd || t.hfNoSend) return
      const why = t.hfCarry || 'pause'
      if (why === 'pause' && (!hf.on || (t.hf && t.hfSession !== hf.session) || !P().hfPauseSend || !sameChat(t, hf.chat))) return
      const key = sendKey(t.target, t.addr)
      if (countdowns.has(key)) return
      if (pendingFor(t.target, t.addr).length) return why === 'pause' ? undefined : hfHandOn(t, why)
      startCountdown(t.target, t.addr, t.stored, hfCdCarrier(t), { delay: hfDelay(t), hf: true, why })
    }
    // a send you asked for, with later takes for the same message still landing: the last of them sends it
    const hfHandOn = (t, why) => {
      const last = pendingFor(t.target, t.addr).reduce((a, b) => (b.seq > a.seq ? b : a))
      last.hfHadCd = true
      last.hfCarry = last.hfCarry || why
      last.hfPrevCd = last.hfPrevCd || t.hfPrevCd || { owner: t.owner ?? null, text: t.landed || t.text }
    }
    // what a resumed / "send it"-only countdown carries: the interrupted send's owner and draft guard
    const hfCdCarrier = t => ({ owner: t.hfPrevCd?.owner ?? t.owner ?? null, text: t.landed || t.text || t.hfPrevCd?.text || t.hfStopText || '' })
    // a hands-free message just went out
    const hfSent = cd => {
      hf.lastTake = null // "scratch that" never reaches into a sent message
      if (hf.on && !P().hfKeepListening) hfStop('sent') // one message, then off
    }
    const hfWarm = load => {
      hf.warmAt = Date.now()
      api('/keepwarm', { method: 'POST', body: { load: !!load }, timeoutMs: 5000 }).catch(() => {})
    }
    const hfTick = () => {
      if (!hf.on || disposed) return
      const now = Date.now()
      if (!mic && !micOpening) return hfStop('lost')
      if (!S.recording && now - hf.lastVoice > P().hfIdleMin * 60_000) return hfStop('idle')
      if (now - hf.warmAt > 60_000) hfWarm(false) // an open hands-free mic counts as use: models stay loaded
    }
    // adopt: a take the mic tap already started (its first words are kept)
    const hfStart = async (target = focusedTarget(), { adopt = null } = {}) => {
      if (hf.on || disposed || blocked()) return false
      hf.on = true
      hf.session++
      hfNote = null
      const mine = hf.session
      hf.target = target || 'main'
      hf.chat = chatNow()
      hf.lastVoice = Date.now()
      hf.lastTake = null
      hf.escArmed = false
      hf.hush = false
      hf.vad = createVad({ warmup: 25 }) // 500 ms
      dbl.reset()
      notify()
      try {
        await ensureMic()
      } catch {
        if (hf.session === mine) {
          hf.on = false
          hf.vad = null
          notify()
          toast('Microphone unavailable for hands-free mode', 'warning')
        }
        return false
      }
      if (!hf.on || hf.session !== mine) return false
      clearTimeout(warmTimer)
      // the noise floor learns from the audio just before the start (the warm mic's pre-roll), then starts fresh
      for (const c of mic?.ring || []) hf.vad.feed(c)
      hf.vad.reset()
      if (adopt && adopt === S.recording) hfMark(adopt)
      else beep('start')
      hfWarm(true) // load the engines now, before the first take
      clearInterval(hf.timer)
      hf.timer = setInterval(hfTick, 5000)
      if (!raf) startMeter()
      syncLw()
      notify()
      return true
    }
    let hfNote = null // { text, chat, target }: the row left after an idle auto-off (cleared on start, ✕ or leaving)
    // why: how it stopped (hfStopSends lists the ones that send): 'key' | 'mic' | 'space' | 'command' | 'menu' |
    // 'phrase' | 'cancel' (the ✕) | 'esc' (Escape, nested: hfEsc) | 'idle' | 'sent' | 'lost' (mic gone) | 'settings' |
    // 'switch' | 'off' (unload)
    const hfStop = why => {
      if (!hf.on) return
      const ended = hf.session
      const send = hfStopSends(why, P())
      hf.on = false
      hf.session++
      hf.escArmed = false
      hf.hush = false
      clearInterval(hf.timer)
      hf.timer = 0
      stopSpeaking()
      const t = S.recording
      const key = sendKey(hf.target, hf.chat.addr)
      if (send) {
        // "Send after a pause" off: stopping sends the message. Takes still transcribing land first, in order, and
        // the last one starts the send (afterInserts); a send waits while Hermes replies and follows the chat-switch
        // rules like any scheduled send. Only a draft hands-free put text in is sent. "send it" countdowns keep going.
        const stopText = hf.lastTake?.landed || ''
        for (const x of S.takes) {
          if (!x.hf || x.hfSession !== ended || x.hfNoSend) continue
          x.hfStopSend = true
          x.hfStopText = stopText
        }
        if (t && t.hf) stopTake('hf-stop') // a cough-only take is dropped there and still triggers the send
        const pend = pendingFor(hf.target, hf.chat.addr).length
        if (!pend && !countdowns.has(key) && hfUnsent.has(key) && sameChat(hf.chat, chatNow()))
          startCountdown(hf.target, hf.chat.addr, hf.chat.stored, { owner: ownerNow(), text: stopText }, { delay: 0, hf: true, why: 'stop' })
      } else if (why !== 'switch') {
        // stopped without sending: what is unsent stays in the composer (decision 4). A chat switch instead keeps
        // the sends already scheduled for that chat, and its recording take is discarded by the switch rule.
        for (const x of S.takes) {
          if (x.hf && x.hfSession === ended) x.hfNoSend = true
          if (sameChat(x, hf.chat)) x.hfCarry = null
        }
        for (const cd of [...countdowns.values()]) if (cd.hf && sameChat(cd, hf.chat)) cancelCountdown(cd.key)
        if (t && t.hf) stopTake('hf-stop')
      }
      hfNote = why === 'idle' ? { text: hfIdleNote(P().hfIdleMin, hfUnsent.has(key)), chat: hf.chat, target: hf.target } : null
      hf.vad = null
      if (why !== 'off') beep('stop')
      scheduleWarmClose()
      syncLw()
      notify()
    }
    const hfToggle = how => (hf.on ? hfStop(how) : hfStart(focusedTarget()))
    // chat focus moved: that stops hands-free (a fresh draft that became a chat is the same one: draftBecame)
    const hfCheckChat = now => {
      if (!hf.on || sameChat(hf.chat, now)) return
      hfStop('switch')
    }

    // ── spoken replies (off by default): macOS `say` on the gateway, played here so it stops the moment you talk ──
    let speakSeq = 0
    const stopSpeaking = () => {
      speakSeq++
      const s = hf.speech
      hf.speech = null
      if (!s) return
      hf.spoken = { text: s.text, at: Date.now() }
      try {
        s.src.onended = null
        s.src.stop()
      } catch {
        /* already ended */
      }
      notify()
    }
    const speakText = async text => {
      stopSpeaking()
      const mine = ++speakSeq
      const live = () => mine === speakSeq && hf.on && !S.recording && !disposed
      let r = null
      try {
        r = await api('/speak', { method: 'POST', body: { text }, timeoutMs: 40_000 })
      } catch {
        return // no `say` (not macOS) or it failed: replies just stay silent
      }
      if (!live() || !r || typeof r.audio !== 'string') return
      try {
        const bin = atob(r.audio)
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
        beepCtx = beepCtx || new AudioContext()
        if (beepCtx.state === 'suspended') await beepCtx.resume().catch(() => {})
        const buf = await beepCtx.decodeAudioData(bytes.buffer)
        if (!live()) return
        const src = beepCtx.createBufferSource()
        src.buffer = buf
        src.connect(beepCtx.destination)
        src.onended = () => {
          if (hf.speech?.src !== src) return
          hf.speech = null
          hf.spoken = { text, at: Date.now() }
          notify()
        }
        hf.speech = { src, text, at: Date.now() }
        src.start()
        notify()
      } catch {
        hf.speech = null
      }
    }
    // a reply finished in the hands-free chat: read it out (Settings → Sound → Spoken replies)
    const hfReply = ev => {
      if (!hf.on || !P().speakReplies || disposed) return
      const now = chatNow()
      const sid = ev?.session_id
      if (!sid || !sameChat(hf.chat, now) || sid !== now.addr) return
      const text = speakable(ev?.payload?.text || ev?.payload?.rendered || '', P().speakMax)
      if (text) speakText(text)
    }
    try {
      const on = typeof ctx.onEvent === 'function' ? ctx.onEvent : host.onEvent
      if (typeof on === 'function') on('message.complete', hfReply)
    } catch {
      /* no event tap: spoken replies stay off */
    }
    ctx.register({
      id: 'handsfree',
      area: PALETTE_AREA,
      data: {
        id: 'better-voice.handsfree',
        label: 'Better Voice: start/stop hands-free',
        keywords: ['dictation', 'voice', 'hands-free', 'handsfree', 'conversation', 'listen'],
        run: () => hfCommand()
      }
    })
    // Hermes Settings → Keybindings lists it (unbound by default): a chord of your choice starts/stops hands-free
    try {
      ctx.register({
        id: 'handsfree-key',
        area: 'keybinds', // KEYBINDS_AREA (sdk/index.ts); a string so older hosts without the export still load
        data: { id: 'better-voice.handsfree', category: 'composer', defaults: [], label: 'Better Voice: start/stop hands-free', run: () => hfCommand() }
      })
    } catch {
      /* older host: the palette entry and the start/stop key still work */
    }
    // palette / keybinding: hands-free off in Settings -> one actionable note (opens the settings)
    const hfCommand = () => {
      if (hf.on) return hfStop('command') // ⌘K / the Hermes keybinding
      if (!P().handsFree) {
        return toast('Hands-free mode is off', 'info', {
          action: {
            label: 'Settings',
            onClick: () => {
              if (hasSettingsPage && typeof pluginSettingsHref === 'function') host.navigate(pluginSettingsHref(PLUGIN_ID))
            }
          }
        })
      }
      hfStart(focusedTarget())
    }

    // ── gestures ──
    // One hold gesture at a time. It remembers the key/button that armed it, so changing the trigger in settings
    // mid-hold never strands a recording: the original key/button still releases it.
    let hold = null // { kind: 'key', code } | { kind: 'mouse', button } + { target, timer, started }
    let micG = null // { target, at, wasRecording }
    let capturing = false // the settings page is listening for a new trigger: gestures stand down
    let swallow = null // { button, until }: eat the mouseup/auxclick of a captured or released trigger button

    // a hold key still down after its hold was ended for it (chat switch, Escape): its key repeats stay eaten, or
    // they flood the composer now on screen with spaces
    let heldKey = null
    const keepEating = () => {
      if (hold && hold.kind === 'key') heldKey = hold.code
    }
    const releaseHold = () => {
      if (!hold) return
      clearTimeout(hold.timer)
      clearTimeout(hold.warm)
      const { started, tapSpace, kind, code, emptyBox, warmed } = hold
      hold = null
      if (!started && warmed) scheduleWarmClose(ARM_WARM_MS) // a long tap, not a take: the mic armHold warmed must not stay open
      if (started) {
        if (warmed && !S.recording && !starting) scheduleWarmClose(ARM_WARM_MS) // the hold never became a take
        stopTake('release')
      } else if (tapSpace) document.execCommand('insertText', false, ' ') // it was a plain space tap: type it over the highlight like normal
      else if (kind === 'key' && code === 'Space' && emptyBox && P().handsFree && P().hfDoubleSpace && dbl.tap(Date.now()))
        hfToggle('space') // double-tap Space in an empty composer (Settings → Hands-free, off by default)
    }
    const disarmHold = () => {
      if (hold && !hold.started) {
        clearTimeout(hold.timer)
        clearTimeout(hold.warm)
        const { warmed } = hold
        hold = null
        if (warmed) scheduleWarmClose(ARM_WARM_MS)
      }
    }
    const armHold = (spec, target, delay, onStart) => {
      hold = { ...spec, target, started: false, timer: 0, warm: 0, warmed: false }
      const mine = hold
      // Warm the mic part-way through arming so the first word is not clipped. Never for Space: people type it, a slow
      // tap outlasts any cutoff short of the hold delay, and each one lit the macOS mic indicator.
      // Nor where Better Voice is missing (spec.off): nothing can start there.
      if (spec.code !== 'Space' && !spec.off) mine.warm = setTimeout(() => {
        if (hold !== mine || disposed) return
        mine.warmed = true
        ensureMic().catch(() => {})
      }, Math.min(ARM_WARM_AFTER_MS, delay))
      hold.timer = setTimeout(() => {
        if (hold !== mine || disposed) return
        mine.started = true
        onStart?.()
        if (!blocked()) startTake(target, true)
      }, delay)
    }
    const eat = e => {
      e.preventDefault()
      e.stopImmediatePropagation()
    }

    let hfKey = null // the hands-free start/stop key while it is down (its keyup is eaten too)
    // A modifier as the start/stop key (Right ⌘): it is also half of every shortcut, so it only counts when pressed
    // and released alone. Registered first: ⌘Z and Enter handlers stop the event before onKeyDown would see it.
    let hfMod = null
    const onModUsed = e => {
      if (hfMod && e.code !== hfMod) hfMod = null
    }
    const onKeyDown = e => {
      if (capturing) return
      if (hf.speech) stopSpeaking() // any key stops a reply being read out
      if (heldKey && e.code === heldKey) {
        if (e.repeat) return eat(e)
        heldKey = null // pressed anew
      }
      const ht = P().handsFree ? P().hfTrigger : null
      if (ht && ht.kind === 'key' && e.code === ht.code && !otherMods(e, ht.code) && !e.isComposing) {
        // the start/stop key works anywhere in the window, not only in a composer
        if (MOD_CODES.includes(e.code)) {
          if (!e.repeat) hfMod = e.code
          return
        }
        eat(e)
        hfKey = e.code
        if (!e.repeat) hfToggle('key')
        return
      }
      // No Better Voice in this chat's profile: a completed hold still gets an answer (blocked), but until then the
      // key keeps its stock action, so typing there is untouched.
      const off = !S.healthy
      if (off && !maybeMissing()) return
      if (hold && hold.kind === 'key' && !hold.started && e.code !== hold.code) {
        disarmHold() // any other key first = typing / a shortcut, not a hold
        return
      }
      // either trigger can start a hold; while one is held, only that same key/button matters: the other trigger
      // does nothing (no second take, no stop, no typed space / F-key action)
      const trig = keyTriggerFor(P(), e)
      if (hold && hold.started && trig && !(hold.kind === 'key' && hold.code === trig.code) && !e.isComposing) {
        eat(e)
        return
      }
      const code = hold && hold.kind === 'key' ? hold.code : trig?.code
      if (!code || e.code !== code || otherMods(e, code) || e.isComposing) return
      if (hold) {
        if (hold.kind === 'key') eat(e) // auto-repeat while held
        return
      }
      let el = e.target
      let redirected = false
      if (!(el instanceof HTMLElement)) return
      if (!(el.isContentEditable && el.closest(COMPOSER))) {
        // Focus is on the chat/page, not a text field: the app would forward the keystroke into the composer as typed
        // text (and auto-repeat floods it with spaces). Take the key ourselves: focus the composer and start the hold.
        // Never steal it from real controls (buttons, links, inputs, other editors).
        if (el.isContentEditable || el.closest('input, textarea, select, button, a[href], [role="button"], [role="textbox"], [contenteditable="true"], dialog, [role="dialog"], [role="menu"], [role="listbox"]')) return
        const box = composerBox(focusedTarget()) // the chat on screen's own composer, never another pane's
        if (!(box instanceof HTMLElement)) return
        if (e.repeat) {
          if (S.recording || hold) eat(e)
          return
        }
        if (S.recording) return
        if (!off) box.focus()
        el = box
        redirected = true
      }
      const emptyBox = !(el.textContent || '').trim()
      if (e.repeat || S.recording) return
      const target = targetOf(el)
      if (code !== 'Space') {
        // a non-typing key: no text conflict, so plain hold-for-delay; its own action is suppressed
        if (!off) eat(e)
        armHold({ kind: 'key', code, off }, target, P().holdDelayMs)
        return
      }
      if (off && (redirected || emptyBox || window.getSelection()?.isCollapsed !== false)) {
        const before = editorText(el)
        armHold({ kind: 'key', code, emptyBox, off }, target, P().holdDelayMs + (emptyBox ? 0 : 100), () => {
          // it was a hold: take back the one space this press typed, if that is all that changed
          const now = readSel(target)
          const norm = s => s.replace(/\u00a0/g, ' ')
          if (now && now.start === now.end && now.start > 0 && norm(now.full[now.start - 1]) === ' ' && norm(now.full.slice(0, now.start - 1) + now.full.slice(now.start)) === norm(before))
            document.execCommand('delete')
        })
        return
      }
      if (redirected) {
        eat(e) // the space never reaches the composer, so there is nothing to undo
        armHold({ kind: 'key', code, emptyBox }, target, P().holdDelayMs)
        return
      }
      const nonEmpty = (el.textContent || '').trim() !== ''
      const sel = window.getSelection()
      if (nonEmpty && !(sel && sel.isCollapsed)) {
        // highlighted text: don't let the space overwrite it. Hold = dictate over the highlight; a quick tap still types the space.
        eat(e)
        armHold({ kind: 'key', code, tapSpace: true }, target, P().holdDelayMs)
        return
      }
      if (!nonEmpty) eat(e)
      const spot = nonEmpty ? readSel(target) : null
      armHold({ kind: 'key', code, emptyBox }, target, P().holdDelayMs + (nonEmpty ? 100 : 0), () => {
        // this press typed one space at the caret: take it back out, wherever in the text it was
        const now = spot && document.activeElement === el ? readSel(target) : null
        const norm = s => s.replace(/\u00a0/g, ' ')
        if (now && now.start === now.end && now.start === spot.start + 1 && norm(now.full) === norm(`${spot.full.slice(0, spot.start)} ${spot.full.slice(spot.start)}`))
          document.execCommand('delete')
      })
    }

    const onKeyUp = e => {
      if (hfMod && e.code === hfMod) {
        hfMod = null
        hfToggle('key')
        return eat(e)
      }
      if (hfKey && e.code === hfKey) {
        hfKey = null
        return eat(e)
      }
      if (heldKey && e.code === heldKey) {
        heldKey = null
        if (!hold) return eat(e)
      }
      if (!hold || hold.kind !== 'key' || e.code !== hold.code) return
      if (!hold.off || hold.started) eat(e)
      releaseHold()
    }

    // mouse trigger: press over a composer's input box. mousedown's default is what starts middle-click autoscroll
    // and back/forward history (lib/middle-click.ts:32-41, preview-pane.tsx:1443-1452), so it is cancelled there;
    // mouseup + auxclick are eaten too (Linux middle-paste, link middle-click).
    const onMouseDown = e => {
      if (capturing) return
      if (hf.speech) stopSpeaking()
      const ht = P().handsFree ? P().hfTrigger : null
      if (ht && ht.kind === 'mouse' && e.button === ht.button) {
        // the start/stop button works anywhere in the window; no autoscroll/back/paste on its release
        eat(e)
        swallow = { button: e.button, until: Date.now() + 1000 }
        hfToggle('key')
        return
      }
      if (hold && hold.kind === 'mouse' && e.button === hold.button) return eat(e)
      const off = !S.healthy // as in onKeyDown: a click there keeps its stock action, a completed hold is answered
      if ((off && !maybeMissing()) || !mouseTriggerFor(P(), e.button)) return
      const box = composerFormOf(e.target)
      if (!box) return
      if (!off) eat(e)
      if (hold || S.recording) {
        // the other trigger (or any trigger mid-take) does nothing; still no autoscroll/back/paste on its release
        swallow = { button: e.button, until: Date.now() + 1000 }
        return
      }
      armHold({ kind: 'mouse', button: e.button, off }, targetOf(box), P().holdDelayMs)
    }
    const onMouseUp = e => {
      if (hold && hold.kind === 'mouse' && e.button === hold.button) {
        if (hold.off && !hold.started) return releaseHold()
        eat(e)
        swallow = { button: e.button, until: Date.now() + 1000 }
        releaseHold()
        return
      }
      if (swallow && e.button === swallow.button && Date.now() < swallow.until) eat(e)
    }
    const onAuxClick = e => {
      if (swallow && e.button === swallow.button && Date.now() < swallow.until) eat(e)
    }

    // the Portal Dictate button while Better Voice owns it (replaceVoice): Hermes's own dictation must never start
    // from it, even while the backend is unreachable (then the press does nothing) or missing in
    // this profile (then the composer row says so)
    const ownedDictate = b => !!b && !!P().replaceVoice && isDictateBtn(b)
    const micBtn = e => {
      const b = e.target instanceof Element ? e.target.closest('button') : null
      return b && (isMic(b) || ownedDictate(b)) ? b : null
    }
    // a tap / Enter / Space / the Hermes shortcut: toggle. Hands-free when that is on and "Mic tap starts hands-free".
    const micToggle = (target, why = 'mic') => {
      if (hf.on) return hfStop(why)
      if (S.recording) return stopTake('release')
      if (P().handsFree && P().hfMicTap) return hfStart(target)
      ensureMic().catch(() => {})
      startTake(target, false)
    }

    const onPointerDown = e => {
      if (e.button !== 0) return
      const btn = micBtn(e)
      if (!btn) return
      if (!S.healthy) {
        if (ownedDictate(btn)) {
          eat(e) // never Hermes's dictation; the classic mic falls back to it as before
          blocked()
        }
        return
      }
      e.preventDefault()
      e.stopImmediatePropagation()
      const target = targetOf(btn)
      if (hf.on) {
        micG = { target, at: Date.now(), hfStop: true } // a tap on the mic stops hands-free
        return
      }
      // hands-free on in Settings: a TAP starts hands-free (keeping what this take already heard); a hold is still
      // push-to-talk
      micG = { target, at: Date.now(), wasRecording: !!S.recording, hf: !S.recording && P().handsFree && P().hfMicTap }
      if (!micG.wasRecording) {
        ensureMic().catch(() => {})
        startTake(target, false)
      }
    }

    const onPointerUp = () => {
      if (!micG) return
      const g = micG
      micG = null
      if (g.hfStop) return hfStop('mic')
      const held = Date.now() - g.at >= P().holdDelayMs
      if (g.wasRecording || held) stopTake('release')
      else if (g.hf) {
        const t = S.recording
        if (t && t.target === g.target && !t.hf) hfStart(g.target, { adopt: t })
        else {
          if (starting && !S.recording) discardWanted = true // still opening: hands-free's own detector takes over
          hfStart(g.target)
        }
      }
      // quick tap while idle: stays recording (toggle mode); the next tap stops it
    }

    // the folded voice menu's dictation row (HUD, Portal): Better Voice instead of the stock recorder. Only for a menu
    // opened from a composer; anything else keeps its own behaviour. Radix runs pointer-up, Enter and Space on an
    // item through click(), so catching click (capture, before React) covers all of them.
    const dictItem = e => {
      const it = e.target instanceof Element ? e.target.closest('[role="menuitemcheckbox"], [role="menuitem"]') : null
      if (!it || !isDictationItemLike(it.getAttribute('role'), it.textContent)) return null
      if (it.getAttribute('aria-disabled') === 'true' || it.hasAttribute('data-disabled')) return null
      const id = it.closest('[role="menu"]')?.getAttribute('aria-labelledby')
      const trig = id ? document.getElementById(id) : null
      return trig && trig.closest(COMPOSER) ? { it, trig } : null
    }
    const onClick = e => {
      if (menuClick(e)) return // Better Voice's rows in Hermes's voice menus (replaceVoice)
      if (!S.healthy) {
        const b = e.target instanceof Element ? e.target.closest('button') : null
        if (ownedDictate(b)) {
          eat(e)
          if (e.detail === 0) blocked() // Enter / Space on the button (a pointer press was answered on the way down)
        }
        return
      }
      const di = dictItem(e)
      if (di) {
        eat(e)
        micToggle(targetOf(di.trig), 'menu')
        return
      }
      const btn = micBtn(e)
      if (!btn) return
      e.preventDefault()
      e.stopImmediatePropagation()
      // keyboard activation (Enter/Space on the focused button): plain toggle (hands-free when that is on)
      if (e.detail === 0) micToggle(targetOf(btn), 'mic')
    }
    // Hermes's dictation shortcut (composer.dictate, ⌃⇧D by default or whatever the user bound it to): Hermes turns
    // the key into a 'hermes:composer-dictation' window event for one composer (composer/focus.ts
    // requestComposerDictation). Caught first (capture, at the window) so Hermes's own dictation never starts, and
    // it toggles Better Voice in that composer instead. The user's binding is honoured because Hermes resolves it.
    const DICTATION_EVENT = 'hermes:composer-dictation'
    const onDictationRequest = e => {
      if (!P().replaceVoice) return
      e.stopImmediatePropagation()
      if (blocked()) return
      const target = typeof e.detail?.target === 'string' && e.detail.target ? e.detail.target : focusedTarget()
      micToggle(target, 'mic')
    }

    // the press was taken away (window blur, pointercancel). Still within the tap time it was neither a tap nor a
    // hold: nothing starts or stops. Past it, it was a hold: that ends like a release.
    const onPointerCancel = () => {
      if (!micG) return
      const g = micG
      if (!g.hfStop && Date.now() - g.at >= P().holdDelayMs) return onPointerUp()
      micG = null
      if (g.hfStop || g.wasRecording) return
      if (S.recording) endTake(S.recording, 'cancel')
      else if (starting) discardWanted = true
    }
    const onBlur = () => {
      hfMod = null
      releaseHold()
      onPointerCancel()
    }

    const opts = { capture: true }
    for (const type of ['keydown', 'pointerdown', 'mousedown', 'wheel']) ctx.addEventListener(window, type, onModUsed, { capture: true, passive: true })
    ctx.addEventListener(window, 'keydown', onUndoKeys, opts) // ⌘Z / Ctrl+Z right after a take: that whole take
    ctx.addEventListener(window, 'beforeinput', onUndoInput, opts)
    ctx.addEventListener(window, 'keydown', onSendKeys, opts) // before onKeyDown; they handle disjoint keys
    ctx.addEventListener(window, 'input', onComposerInput, opts)
    ctx.addEventListener(window, 'keydown', onKeyDown, opts)
    ctx.addEventListener(window, 'keyup', onKeyUp, opts)
    ctx.addEventListener(window, 'pointerdown', onPointerDown, opts)
    ctx.addEventListener(window, 'pointerup', onPointerUp, opts)
    ctx.addEventListener(window, 'pointercancel', onPointerCancel, opts)
    ctx.addEventListener(window, 'click', onSendClick, opts)
    ctx.addEventListener(window, 'click', onClick, opts)
    ctx.addEventListener(window, DICTATION_EVENT, onDictationRequest, opts)
    // a voice menu / the fan may be opening: give Better Voice's rows to it (kickMenus)
    const onMenuInput = e => {
      const t = e.target instanceof Element ? e.target : null
      if (!t || !P().replaceVoice) return
      if (e.type === 'keydown' && !['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(e.key)) return
      if (e.type === 'pointerover' && !t.closest('button[data-lw-mic]')) return
      if (t.closest(COMPOSER) || t.closest('[role="menu"]')) kickMenus()
    }
    for (const type of ['pointerdown', 'keydown', 'pointerover']) ctx.addEventListener(window, type, onMenuInput, opts)
    ctx.addEventListener(window, 'mousedown', onMouseDown, opts)
    ctx.addEventListener(window, 'mouseup', onMouseUp, opts)
    ctx.addEventListener(window, 'auxclick', onAuxClick, opts)
    ctx.addEventListener(window, 'blur', onBlur)
    ctx.addEventListener(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') releaseHold()
    })

    // ── ⌘K: retry failed dictations ──
    const retryFailed = async () => {
      const list = S.failed.splice(0)
      if (!list.length) return toast('No failed dictations')
      for (const t of list) {
        t.state = 'processing'
        t.failSince = 0
        t.stopAt = Date.now() // fresh auto-abort window for the retry
        startProg() // progress bar starts on a local guess; the server estimate refines it
        t.aborted = false
        t.scope = scopeNow().key // retried through the agent focused now
        if (!sameChat(t, chatNow())) t.detached = true // lands in its own chat's draft, never sent
        S.takes.push(t)
        try {
          await recover(t)
        } catch {
          /* poll will keep retrying */
        }
        poll(t)
      }
      notify()
    }
    ctx.register({
      id: 'retry',
      area: PALETTE_AREA,
      data: {
        id: 'better-voice.retry',
        label: 'Better Voice: retry failed dictations',
        keywords: ['dictation', 'voice', 'retry', 'whisper'],
        run: retryFailed
      }
    })

    // ── the bar (top of every composer; shows only for its own composer) ──
    function MicIcon() {
      return jsxs('svg', {
        viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 2,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
        children: [
          jsx('rect', { key: 'r', x: 9, y: 2, width: 6, height: 12, rx: 3 }),
          jsx('path', { key: 'p', d: 'M5 11a7 7 0 0 0 14 0M12 18v4' })
        ]
      })
    }
    function WaveIcon() {
      return jsx('span', {
        className: 'lw-wave',
        'aria-hidden': 'true',
        children: [0, 1, 2, 3, 4].map(i => jsx('i', {}, i))
      })
    }
    function XIcon() {
      return jsx('svg', {
        viewBox: '0 0 24 24', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 2.5,
        strokeLinecap: 'round', 'aria-hidden': 'true',
        children: jsx('path', { d: 'M6 6l12 12M18 6L6 18' })
      })
    }
    // live words as spans with stable keys (see previewWords): only words that are new since the last partial mount,
    // so only they play the fade-in; a batch of new words ripples in left to right (35 ms apart, capped)
    // Live corrections (transcribe while recording): t.confirmed (final engine, normal colour) + the preview's
    // unconfirmed tail (dimmer, .lw-tail). Words the correction changed get new keys and fade in like new words; a
    // tail word that the final engine agrees with keeps its element and just brightens.
    const previewSpans = t => {
      const conf = t.confirmed || ''
      if (t.pvText !== t.partial || t.pvConf !== conf) {
        const noFill = s => (P().removeFillers ? s.split(/\s+/).filter(w => w && !isFillerWord(w)).join(' ') : s)
        const live = noFill(t.partial || '')
        let pv
        let nc = 0
        let fresh
        if (conf) {
          const sp = liveSplit(noFill(conf), live)
          nc = sp.confirmed.length
          pv = correctedWords(t.pv, sp.confirmed.concat(sp.tail))
          fresh = new Set(pv.fresh)
        } else {
          pv = previewWords(t.pv, live)
          fresh = new Set(pv.keys.map((_, i) => i).filter(i => i >= pv.fresh))
        }
        // per key: ripple delay + kind ('same' | 'changed' | 'new', see wordKinds) + the word it replaced.
        // Kept for keys that survive, so a word's class never flips on a later render (no replayed animation).
        const kinds = wordKinds(t.pv?.words, pv.words)
        const delays = new Map()
        const kind = new Map()
        const was = new Map()
        const step = motionMs('stagger')
        let n = 0
        pv.keys.forEach((k, i) => {
          if (!fresh.has(i)) {
            delays.set(k, t.pv?.delays?.get(k) ?? 0)
            kind.set(k, t.pv?.kind?.get(k) ?? 'same')
            if (t.pv?.was?.has(k)) was.set(k, t.pv.was.get(k))
            return
          }
          kind.set(k, kinds[i])
          if (kinds[i] === 'same') return delays.set(k, 0) // re-keyed but unchanged: no animation
          if (kinds[i] === 'changed') was.set(k, casePreviewWord(t.pv.words[i], i))
          delays.set(k, Math.min(step * 6, n++ * step)) // a batch ripples in left to right
        })
        t.pv = { words: pv.words, keys: pv.keys, next: pv.next, delays, kind, was, nc }
        t.pvText = t.partial
        t.pvConf = conf
      }
      const { words, keys, delays, kind, was, nc } = t.pv
      // with live corrections everything after the confirmed words is unconfirmed; otherwise the newest few words
      const from = conf ? nc : unconfirmedFrom(words.length, t.state === 'recording')
      return words.map((w, i) => {
        // confirmed words come from the final engine, already cased; only the preview's words get the display fix
        const s = conf && i < nc ? w : casePreviewWord(w, i)
        const k = kind.get(keys[i])
        return jsx('span', {
          className:
            (k === 'changed' ? 'lw-w lw-wc' : k === 'same' ? 'lw-w0' : 'lw-w') +
            (i >= from ? ' lw-unconfirmed' : '') +
            (conf && i >= nc ? ' lw-tail' : ''),
          'data-was': k === 'changed' ? was.get(keys[i]) : undefined,
          style: delays.get(keys[i]) ? { animationDelay: `${delays.get(keys[i])}ms` } : undefined,
          children: i < words.length - 1 ? s + ' ' : s
        }, keys[i])
      })
    }
    function VoiceBar() {
      const [, set] = useState(0)
      const ref = useRef(null)
      const shown = useRef(new Map()) // take id -> { el, seq }: rows on screen last render
      const gone = useRef(new Map()) // rows that just finished, fading out (~150 ms) while their text lands
      const [target, setTarget] = useState(null)
      useEffect(() => {
        subs.add(set)
        setTarget(ref.current?.closest?.(COMPOSER)?.dataset?.composerTarget ?? null)
        return () => subs.delete(set)
      }, [])
      const focusedChat = chatNow()
      // one bar per composer, for ITS takes only; with hands-free on here, every take of its chat folds into one bar
      const model = barModel({
        target,
        takes: S.takes,
        recording: S.recording,
        chat: focusedChat,
        hf: { on: hf.on, target: hf.target, chat: hf.chat, escArmed: hf.escArmed, speaking: !!hf.speech },
        countdowns: [...countdowns.values()],
        pendingSend: !!target && (queues.has(sendKey(target, focusedChat.addr)) || countdowns.has(sendKey(target, focusedChat.addr))),
        busy: busyFor(hf.chat.addr),
        prefs: P()
      })
      const rows = model.rows
      const hasRec = rows.some(t => t.state === 'recording') || !!model.hf
      useEffect(() => {
        if (hasRec) levelStale = true // a .lw-ic icon just mounted: the meter picks it up on its next frame
      }, [hasRec])
      // "Queued send" goes on the latest pending row of each chat with a queued send in this composer
      const willSend = new Set()
      for (const q of queues.values()) {
        if (q.target !== target) continue
        const mine = rows.filter(t => (t.addr ?? null) === (q.addr ?? null))
        if (mine.length) willSend.add(mine[mine.length - 1].id)
      }
      const preview = P().livePreview
      const sendTag = t =>
        willSend.has(t.id) ? jsx('span', { key: 'q', className: 'lw-tag lw-acc mt-0.5 shrink-0', children: 'Queued send' }) : null
      const rowEls = rows.map(t => {
              const rec = t.state === 'recording'
              const row = jsxs('div', {
                key: t.id,
                role: 'status',
                'aria-live': 'polite',
                className: 'lw-row flex items-start gap-2 rounded-xl border border-border/55 bg-muted/55 px-3 py-2 text-xs text-muted-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.35)] backdrop-blur-sm',
                style: { position: 'relative', overflow: 'hidden' },
                children: [
                  rec
                    ? null
                    : jsx('span', {
                        key: 'b',
                        className: 'lw-prog lw-acc-bg' + (t.finishing ? '' : ' lw-sweep'),
                        'data-lw-prog': t.id,
                        style: { transform: `scaleX(${t.prog || 0})` }
                      }),
                  // the same icon element through both states (so it can cross-fade): red waveform while recording,
                  // easing to the accent mic glyph once the take is transcribing
                  jsx('div', {
                    key: 'i',
                    className: 'lw-ic flex size-5 shrink-0 items-center justify-center rounded-full' + (rec ? '' : ' lw-busy'),
                    children: [jsx(MicIcon, {}, 'mic'), jsx(WaveIcon, {}, 'wave')]
                  }),
                  rec ? jsx('span', { key: 't', className: 'mt-0.5 shrink-0 font-mono text-[0.6875rem]', children: fmt((Date.now() - t.t0) / 1000) }) : null,
                  jsx('span', {
                    key: 'x',
                    className: (rec ? 'font-medium text-foreground/85' : 'text-foreground/60') + ' lw-txt mt-0.5 min-w-0 flex-1 whitespace-normal break-words',
                    children: preview && (t.partial || t.confirmed) ? previewSpans(t) : rec ? 'Dictating' : ''
                  }),
                  jsx('span', {
                    key: 'm',
                    className: 'lw-meta',
                    children: [
                  sendTag(t),
                  rec
                    ? null
                    : jsx('button', {
                        key: 'c',
                        type: 'button',
                        'aria-label': 'Cancel transcription',
                        title: 'Cancel transcription',
                        className:
                          'pointer-events-auto -mr-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground/70 transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        style: { pointerEvents: 'auto' },
                        onPointerDown: e => e.stopPropagation(),
                        onMouseDown: e => e.stopPropagation(),
                        onClick: e => {
                          e.preventDefault()
                          e.stopPropagation()
                          abort(t, 'user')
                        },
                        children: jsx(XIcon, {})
                      })
                    ]
                  })
                ]
              })
              // every row sits in a wrapper that only animates: in on mount, out (lw-out) once the take is done
              return { id: t.id, seq: t.seq, el: jsx('div', { className: 'lw-rw', children: row }, t.id) }
            })
      // rows that left since the last render stay ~150 ms as a fading copy (same element, so nothing remounts)
      const now = new Set(rowEls.map(r => r.id))
      for (const [id, r] of shown.current) {
        // hands-free just took over this composer (a mic tap adopted the take): its one bar replaces the row at once
        if (now.has(id) || gone.current.has(id) || !animOn() || model.hf) continue
        // a take that finished keeps its bar full while fading (the copy's props hold an older fill)
        const st = S.takes.find(x => x.id === id)?.state
        const done = st === 'ready' || st === 'inserting' || st === 'inserted'
        gone.current.set(id, {
          id,
          seq: r.seq,
          el: jsx('div', { className: 'lw-rw lw-out' + (done ? ' lw-done' : ''), inert: true, 'aria-hidden': 'true', children: r.el.props.children }, id)
        })
        ctx.setTimeout(() => {
          gone.current.delete(id)
          set(n => n + 1)
        }, motionMs('fast') + 40)
      }
      for (const id of now) gone.current.delete(id)
      if (model.hf) gone.current.clear()
      shown.current = new Map(rowEls.map(r => [r.id, r]))
      const allRows = [...rowEls, ...gone.current.values()].sort((a, b) => a.seq - b.seq)
      const bar = allRows.length
        ? jsx('div', {
            className: 'lw-rows flex flex-col gap-2 pr-10 pb-1.5',
            children: allRows.map(r => r.el)
          })
        : null
      const sendRows = target
        ? [...countdowns.values()].filter(cd => cd.target === target && sameChat(cd, focusedChat)).map(cd => {
            // the first step is taken at once (left = len - dt), then one every dt seconds: fill over exactly len
            const len = cd.total ?? P().autoSendDelaySec
            const dt = cd.dt ?? 1
            const done = len - cd.left - dt + Math.min(dt, (Date.now() - cd.tick) / 1000)
            const lin = cd.waiting || !(len > 0) ? 1 : Math.max(0, Math.min(1, done / len))
            const fill = animOn() ? sendFill(lin) : lin
            return jsxs('div', {
              key: 'send-' + cd.key,
              role: 'status',
              'aria-live': 'polite',
              className: 'lw-row lw-rw mr-10 mb-2 flex items-center gap-2 rounded-xl border border-border/55 bg-muted/55 px-3 py-2 text-xs text-muted-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.35)] backdrop-blur-sm',
              style: { position: 'relative', overflow: 'hidden' },
              children: [
                jsx('span', { key: 'p', className: 'lw-prog lw-acc-bg', 'aria-hidden': 'true', style: { transform: `scaleX(${fill})` } }),
                jsx('span', { key: 't', className: 'min-w-0 flex-1 font-medium text-foreground/85', children: cd.waiting ? 'Sends when Hermes finishes replying' : cd.hf ? 'Sending' : 'Auto-sending' }),
                jsx('span', {
                  key: 'h',
                  className: 'shrink-0 text-[0.6875rem] text-muted-foreground/70',
                  // the take that is counting down can be taken back in one step (no new chrome: this row's own hint)
                  children: (cd.hf && hf.on && cd.hfSession === hf.session ? 'keep talking to add to it' : 'record again to keep going') + (undoReady(cd.key) ? ` · ${UNDO_KEY} undoes it` : '')
                }),
                jsx('button', {
                  key: 'c',
                  type: 'button',
                  'aria-label': 'Cancel auto-send',
                  title: 'Cancel auto-send',
                  className: 'pointer-events-auto -mr-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground',
                  style: { pointerEvents: 'auto' },
                  onPointerDown: e => e.stopPropagation(),
                  onMouseDown: e => e.stopPropagation(),
                  onClick: e => {
                    e.preventDefault()
                    e.stopPropagation()
                    cancelCountdown(cd.key, 'Auto-send cancelled; text left in composer')
                  },
                  children: jsx(XIcon, {})
                })
              ]
            })
          })
        : []
      // sends scheduled for chats that are not focused: one compact row each (chat title, countdown, ✕), shown in the
      // focused composer only. A dictation still transcribing for such a chat shows "after transcribing".
      const onFocused = !!target && target === focusedTarget()
      const awayRows = []
      if (onFocused) {
        const xBtn = (label, onClick) =>
          jsx('button', {
            key: 'c',
            type: 'button',
            'aria-label': label,
            title: label,
            className: 'pointer-events-auto -mr-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground',
            style: { pointerEvents: 'auto' },
            onPointerDown: e => e.stopPropagation(),
            onMouseDown: e => e.stopPropagation(),
            onClick: e => {
              e.preventDefault()
              e.stopPropagation()
              onClick()
              notify()
            },
            children: jsx(XIcon, {})
          })
        const awayRow = (key, chat, when, onCancel) =>
          jsxs('div', {
            key,
            role: 'status',
            className: 'lw-row lw-rw mr-10 mb-2 flex items-center gap-2 rounded-xl border border-border/55 bg-muted/55 px-3 py-1.5 text-xs text-muted-foreground',
            children: [
              jsxs('span', { key: 't', className: 'min-w-0 flex-1 truncate', children: ['Sending to ', jsx('span', { className: 'font-medium text-foreground/85', children: titleOf(chat) }, 'n')] }),
              jsx('span', { key: 'w', className: 'shrink-0 font-mono text-[0.6875rem] text-muted-foreground/70', children: when }),
              xBtn('Cancel this send (the text stays in that chat’s draft)', onCancel)
            ]
          })
        const rowFor = new Set()
        for (const cd of countdowns.values()) {
          if (sameChat(cd, focusedChat)) continue
          rowFor.add(cd.key)
          awayRows.push(awayRow('away-' + cd.key, cd, `${Math.max(0, cd.left)}s`, () => cancelCountdown(cd.key)))
        }
        for (const t of S.takes) {
          if (!t.away || t.aborted || sameChat(t, focusedChat) || !PENDING.has(t.state)) continue
          const key = sendKey(t.target, t.addr)
          if (rowFor.has(key)) continue
          rowFor.add(key)
          awayRows.push(
            awayRow('away-' + key, t, 'after transcribing', () => {
              // disarm every armed take for that chat: they still land in its draft, never sent
              for (const x of S.takes) if (x.away && sendKey(x.target, x.addr) === key) x.away = false
              syncLeases()
            })
          )
        }
        if (awayMiss) {
          const miss = awayMiss
          const canOpen = !!miss.stored && typeof host.openSession === 'function'
          awayRows.push(
            jsxs('div', {
              key: 'away-miss',
              role: 'status',
              className: 'lw-row mr-10 mb-2 flex items-start gap-2 rounded-xl border border-border/55 bg-muted/55 px-3 py-2 text-xs text-muted-foreground',
              children: [
                jsx('span', { key: 't', className: 'min-w-0 flex-1', children: miss.text }),
                canOpen
                  ? jsx('button', {
                      key: 'o',
                      type: 'button',
                      className: 'lw-acc pointer-events-auto shrink-0 cursor-pointer font-medium hover:underline',
                      style: { pointerEvents: 'auto' },
                      onPointerDown: e => e.stopPropagation(),
                      onMouseDown: e => e.stopPropagation(),
                      onClick: e => {
                        e.preventDefault()
                        e.stopPropagation()
                        awayMiss = null
                        notify()
                        Promise.resolve()
                          .then(() => host.openSession(miss.stored))
                          .catch(() => {})
                      },
                      children: 'Open chat'
                    })
                  : null,
                xBtn('Dismiss', () => {
                  awayMiss = null
                })
              ]
            })
          )
        }
      }
      // one inline row for the focused chat's agent: dictation was tried and its profile has no Better Voice, or a take
      // could not start
      const sc = scopeNow()
      const tried = missed && missed.key === sc.key && sameChat(missed.chat, focusedChat)
      const note = tried && S.serverOff && !S.healthy ? missingText(sc.profile) : notices.get(sc.key)
      const offRow =
        target && note && target === focusedTarget()
          ? jsxs('div', {
              key: 'off',
              role: 'status',
              className: 'lw-row mr-10 mb-2 flex items-start gap-2 rounded-xl border border-border/55 bg-muted/55 px-3 py-2 text-xs text-muted-foreground',
              children: [
                jsx('span', { key: 't', className: 'min-w-0 flex-1', children: note }),
                jsx('button', {
                  key: 'c',
                  type: 'button',
                  'aria-label': 'Dismiss',
                  title: 'Dismiss',
                  className: 'pointer-events-auto -mr-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground',
                  style: { pointerEvents: 'auto' },
                  onPointerDown: e => e.stopPropagation(),
                  onMouseDown: e => e.stopPropagation(),
                  onClick: e => {
                    e.preventDefault()
                    e.stopPropagation()
                    missed = null
                    notices.delete(sc.key)
                    notify()
                  },
                  children: jsx(XIcon, {})
                })
              ]
            })
          : null
      // hands-free: THE dictation bar of its composer, in every state (hearing you, listening between takes,
      // transcribing, sending, waiting for Hermes, speaking). Same row, same place, same key: it stays mounted across
      // takes and only its state changes. One mic/wave, a "Hands-free" pill, the live words (else the state), the
      // timer while it hears you, what Escape does, and one ✕ (stop hands-free without sending).
      let hfBar = null
      if (model.hf) {
        const h = model.hf
        const live = h.live
        const work = h.working[h.working.length - 1] || null
        const sh = h.shown
        const words = preview && sh && (sh.partial || sh.confirmed) ? previewSpans(sh) : null
        const queued = [...queues.values()].some(q => q.target === target && sameChat(q.carrier, hf.chat))
        hfBar = jsx('div', {
          key: 'hf',
          className: 'lw-rows flex flex-col gap-2 pr-10 pb-1.5',
          children: jsx('div', {
            className: 'lw-rw',
            children: jsxs('div', {
              'data-lw-hfbar': h.status.id,
              title: `Hands-free · ${h.hint ? h.hint + ' · ' : ''}✕ stops without sending`,
              className:
                'lw-row lw-hfbar flex items-center gap-2 rounded-xl border border-border/55 bg-muted/55 px-3 py-2 text-xs text-muted-foreground backdrop-blur-sm' +
                (live ? ' lw-hot' : ''),
              style: { position: 'relative', overflow: 'hidden', flexWrap: 'nowrap' },
              children: [
                // a take still transcribing: the usual hairline along the bottom edge
                work
                  ? jsx('span', {
                      key: 'b',
                      className: 'lw-prog lw-acc-bg' + (work.finishing ? '' : ' lw-sweep'),
                      'data-lw-prog': work.id,
                      'aria-hidden': 'true',
                      style: { transform: `scaleX(${work.prog || 0})` }
                    })
                  : null,
                // the state for screen readers (the live words are not read out word by word)
                jsx('span', { key: 's', role: 'status', 'aria-live': 'polite', className: 'lw-sr', children: `Hands-free: ${h.status.text}. ${h.esc}` }),
                // one icon through every state: accent bars at the room's level between takes, red while it hears you
                jsx('div', {
                  key: 'i',
                  'aria-hidden': 'true',
                  className: 'lw-ic lw-hf flex size-5 shrink-0 items-center justify-center rounded-full' + (live ? ' lw-hot' : ''),
                  children: [jsx(MicIcon, {}, 'mic'), jsx(WaveIcon, {}, 'wave')]
                }),
                jsx('span', { key: 'p', className: 'lw-tag lw-acc shrink-0', 'aria-hidden': 'true', children: 'Hands-free' }),
                jsx('span', {
                  key: 'x',
                  'aria-hidden': 'true',
                  className: 'lw-hftxt min-w-0 flex-1 ' + (live ? 'font-medium text-foreground/85' : 'text-foreground/70'),
                  children: jsx('span', { children: words || h.status.text })
                }),
                jsx('span', {
                  key: 'm',
                  className: 'lw-meta',
                  style: { alignItems: 'center' },
                  children: [
                    queued ? jsx('span', { key: 'q', className: 'lw-tag lw-acc shrink-0', children: 'Queued send' }) : null,
                    live ? jsx('span', { key: 't', className: 'shrink-0 font-mono text-[0.6875rem]', children: fmt((Date.now() - live.t0) / 1000) }) : null,
                    jsx('span', { key: 'h', className: 'lw-hfhint shrink-0 text-[0.6875rem] text-muted-foreground/70', children: h.hint }),
                    jsx('button', {
                      key: 'c',
                      type: 'button',
                      'aria-label': 'Stop hands-free',
                      title: 'Stop hands-free without sending (the text stays in the composer)',
                      className:
                        'pointer-events-auto -mr-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground/70 transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      style: { pointerEvents: 'auto' },
                      onPointerDown: e => e.stopPropagation(),
                      onMouseDown: e => e.stopPropagation(),
                      onClick: e => {
                        e.preventDefault()
                        e.stopPropagation()
                        hfStop('cancel') // the ✕: stop without sending
                      },
                      children: jsx(XIcon, {})
                    })
                  ]
                })
              ]
            })
          })
        })
      }
      // hands-free turned itself off after a silence: say so, and that the text was not sent (dismissible, no toast)
      const hfn = hfNote
      const hfNoteRow =
        target && hfn && !hf.on && target === hfn.target && sameChat(hfn.chat, focusedChat)
          ? jsxs('div', {
              key: 'hf-note',
              role: 'status',
              className: 'lw-row mr-10 mb-2 flex items-start gap-2 rounded-xl border border-border/55 bg-muted/55 px-3 py-2 text-xs text-muted-foreground',
              children: [
                jsx('span', { key: 't', className: 'min-w-0 flex-1', children: hfn.text }),
                jsx('button', {
                  key: 'c',
                  type: 'button',
                  'aria-label': 'Dismiss',
                  title: 'Dismiss',
                  className: 'pointer-events-auto -mr-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground',
                  style: { pointerEvents: 'auto' },
                  onPointerDown: e => e.stopPropagation(),
                  onMouseDown: e => e.stopPropagation(),
                  onClick: e => {
                    e.preventDefault()
                    e.stopPropagation()
                    hfNote = null
                    notify()
                  },
                  children: jsx(XIcon, {})
                })
              ]
            })
          : null
      return jsx('div', { ref, 'data-lw-bar': '', style: { display: 'contents' }, children: [offRow, hfNoteRow, hfBar || bar, ...sendRows, ...awayRows] })
    }
    ctx.register({ id: 'bar', area: 'composer.top', order: 0, render: () => jsx(VoiceBar, {}) })

    // ── settings page: Settings → Plugins → Better Voice ──
    const update = patch => {
      const next = sanitize({ ...P(), ...patch })
      try {
        ctx.storage.set('settings', next)
      } catch {
        /* storage unavailable: applies until restart */
      }
      applyPrefs(next)
    }
    // Settings changed in another window (the page lives in the main window; the HUD runs its own copy of this
    // plugin): the browser's storage event carries it here, so the HUD follows without a reload.
    ctx.addEventListener(window, 'storage', e => {
      if (!isSettingsStorageKey(e.key) || !e.newValue) return
      let saved = null
      try {
        saved = ctx.storage.get('settings', null)
      } catch {
        return
      }
      if (!saved || typeof saved !== 'object') return
      const next = sanitize(saved)
      if (JSON.stringify(next) !== JSON.stringify(P())) applyPrefs(next)
    })
    function applyPrefs(next) {
      const prev = P()
      prefs.set(next)
      applyHideVoice()
      applyAnim()
      if (prev.replaceVoice !== next.replaceVoice) {
        tagMics() // the Dictate button becomes Better Voice's / Hermes's again
        syncLw()
      }
      // a not-yet-started hold of the old trigger is dropped; a started one still ends on its own key/button
      if (!sameTrigger(prev.trigger, next.trigger) || !sameOptTrigger(prev.trigger2, next.trigger2)) disarmHold()
      if (prev.duckOthers && !next.duckOthers) duck.stop() // turned off mid-take: put the volume back now
      if (prev.autoSend && !next.autoSend) for (const cd of [...countdowns.values()]) if (!cd.hf) cancelCountdown(cd.key)
      if (prev.hfPauseSend && !next.hfPauseSend) for (const cd of [...countdowns.values()]) if (cd.why === 'pause') cancelCountdown(cd.key)
      if (next.autoSendDelaySec < prev.autoSendDelaySec)
        for (const cd of countdowns.values()) if (!cd.hf) cd.left = Math.min(cd.left, next.autoSendDelaySec)
      if (prev.handsFree && !next.handsFree) hfStop('settings') // turned off in Settings: never sends
      if (!next.speakReplies) stopSpeaking()
      notify() // re-render rows (live preview)
    }
    const seg = (value, choices, unit, onPick) =>
      jsx(SegmentedControl, {
        value: String(value),
        options: choices.map(n => ({ id: String(n), label: `${n}${unit}` })),
        onChange: v => onPick(Number(v))
      })
    // capture mode: the next non-typing key or non-primary mouse button becomes the trigger; Esc cancels
    const rejectReason = code =>
      /^(Shift|CapsLock)/.test(code)
        ? 'Shift and Caps Lock are used while typing; pick another key.'
        : 'That key types or edits text; pick a modifier (e.g. right ⌥/⌘), an F-key, or a mouse button.'
    // slot 'trigger' (required, resets to Space), 'trigger2' (optional, Clear = none) or 'hfTrigger' (hands-free
    // start/stop, optional, never Space). No slot may equal another.
    const SLOT_NAMES = { trigger: 'hold-to-talk trigger', trigger2: 'second trigger', hfTrigger: 'hands-free start/stop key' }
    const takenBy = (p, slot, trig) =>
      ['trigger', 'trigger2', 'hfTrigger'].find(s => s !== slot && p[s] && sameTrigger(p[s], trig)) || null
    const dupNote = (slot, trig, p = P()) =>
      `${triggerLabel(trig)} is already the ${SLOT_NAMES[takenBy(p, slot, trig)] || 'other trigger'}; pick another.`
    function TriggerPicker({ slot = 'trigger' }) {
      const p = useValue(prefs)
      const second = slot !== 'trigger' // optional slots: Clear = none
      const [listening, setListening] = useState(false)
      const [note, setNote] = useState('')
      useEffect(() => {
        if (!listening) return undefined
        capturing = true
        disarmHold()
        const done = () => setListening(false)
        const take = trig => {
          const cur = P()
          if (takenBy(cur, slot, trig)) return setNote(dupNote(slot, trig, cur)) // keep listening
          if (slot === 'hfTrigger' && trig.kind === 'key' && trig.code === 'Space')
            return setNote('Space types and is the hold-to-talk key; pick another key, or turn on double-tap Space below.')
          setNote('')
          update({ [slot]: trig })
          done()
        }
        const onKey = e => {
          eat(e)
          if (e.repeat) return
          if (e.code === 'Escape') {
            setNote('')
            return done()
          }
          if (validKeyCode(e.code)) take({ kind: 'key', code: e.code })
          else setNote(rejectReason(e.code))
        }
        const onDown = e => {
          if (e.button === 0) return // primary clicks keep working (Cancel, Reset, leaving the page)
          eat(e)
          if (validButton(e.button)) {
            swallow = { button: e.button, until: Date.now() + 1500 } // no back/forward or paste on release
            take({ kind: 'mouse', button: e.button })
          } else setNote('The right mouse button opens menus; pick another button.')
        }
        const onMenu = e => eat(e)
        const offs = [
          ctx.addEventListener(window, 'keydown', onKey, { capture: true }),
          ctx.addEventListener(window, 'keyup', eat, { capture: true }),
          ctx.addEventListener(window, 'mousedown', onDown, { capture: true }),
          ctx.addEventListener(window, 'contextmenu', onMenu, { capture: true })
        ]
        return () => {
          capturing = false
          offs.forEach(off => {
            try {
              off?.()
            } catch {
              /* already removed */
            }
          })
        }
      }, [listening])
      const current = p[slot]
      const isDefault = second ? !current : sameTrigger(current, SPACE_TRIGGER)
      return jsxs('div', {
        className: 'flex flex-col items-end gap-1',
        children: [
          jsxs('div', {
            key: 'b',
            className: 'flex items-center gap-1.5',
            children: [
              jsx(Button, {
                key: 'pick',
                type: 'button',
                size: 'sm',
                variant: 'outline',
                'aria-live': 'polite',
                onClick: () => {
                  setNote('')
                  setListening(v => !v)
                },
                children: listening
                  ? 'Press a key or mouse button… (Esc cancels)'
                  : current
                    ? triggerLabel(current)
                    : 'None'
              }),
              isDefault && !listening
                ? null
                : jsx(Button, {
                    key: 'reset',
                    type: 'button',
                    size: 'sm',
                    variant: 'ghost',
                    onClick: () => {
                      setNote('')
                      if (listening) return setListening(false)
                      if (second) return update({ [slot]: null })
                      if (takenBy(P(), slot, SPACE_TRIGGER)) return setNote(dupNote(slot, SPACE_TRIGGER))
                      update({ trigger: { ...SPACE_TRIGGER } })
                    },
                    children: listening ? 'Cancel' : second ? 'Clear' : 'Reset to Space'
                  })
            ]
          }),
          note ? jsx('span', { key: 'n', className: 'text-xs text-destructive', children: note }) : null
        ]
      })
    }

    // ── "Lower other audio" settings (macOS only) ──
    const helperCmd = action => {
      const dir = `~/.hermes/desktop-plugins/${PLUGIN_ID}/helper`
      return action === 'remove' ? `bash ${dir}/uninstall.sh` : `bash ${dir}/install.sh ${duckToken}`
    }
    const SETUP_ASK = {
      setup: 'Set up the Better Voice audio helper on this computer',
      update: 'Update the Better Voice audio helper on this computer',
      repair: 'Repair the Better Voice audio helper on this computer',
      remove: 'Remove the Better Voice audio helper from this computer'
    }
    // A fixed request for the agent (the plugin's better-voice-helper skill has the exact steps). It runs through
    // the agent's normal command approval on the user's computer; the user reads it and presses Enter.
    const setupRequest = action =>
      `${SETUP_ASK[action]}: the computer I'm using Hermes Desktop on, not the Hermes server. ` +
      `Follow the better-voice:better-voice-helper skill and run exactly this command on my computer:\n${helperCmd(action)}`
    const openSetupChat = async action => {
      try {
        await host.newChat()
      } catch {
        return false
      }
      for (let i = 0; i < 12; i++) {
        try {
          if (await host.composer.setDraft(null, setupRequest(action))) return true
        } catch {
          /* composer not mounted yet */
        }
        await sleep(150)
      }
      return false
    }
    const copyText = async text => {
      try {
        if (ctx.os && (await ctx.os.writeClipboard(text))) return true
      } catch {
        /* fall through */
      }
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch {
        return false
      }
    }
    const storageFlag = (key, value) => {
      try {
        if (value === undefined) return !!ctx.storage.get(key, false)
        ctx.storage.set(key, value)
      } catch {
        /* storage unavailable */
      }
      return !!value
    }
    const duckState = info => duckStateFor(info, storageFlag('duckHelperSeen'))
    // The user just flipped "Lower other audio" ON: check now and, if the helper is missing on a split setup, open
    // the setup chat once. A newer flip (on or off) supersedes a check still in flight. Never runs on page load.
    let duckFlip = 0
    const onDuckToggle = async on => {
      const mine = ++duckFlip
      update({ duckOthers: on })
      if (!on) return
      let info
      try {
        info = await duck.resolve(true)
      } catch {
        return
      }
      if (mine !== duckFlip || !P().duckOthers) return
      if (info.helper && info.helper.token_ok === true) storageFlag('duckHelperSeen', true)
      if (autoSetupWanted(info, storageFlag('duckHelperSeen'))) await openSetupChat('setup')
      // if the chat can't open, the row below still shows the accent Set up button and the hint
    }
    const DUCK_BUTTON = { setup: 'Set up', update: 'Update', repair: 'Repair', remove: 'Remove' }
    // The row under "Lower other audio": nothing on the same computer (it just works) or when that is unknown; the
    // helper row only when Hermes runs on another computer; a restart note when this computer's routes are missing.
    function DuckAudioRow() {
      const [info, setInfo] = useState(null)
      useEffect(() => {
        let alive = true
        const poll = async () => {
          const i = await duck.resolve(true)
          if (!alive) return
          if (i.helper && i.helper.token_ok === true) storageFlag('duckHelperSeen', true)
          setInfo(i)
        }
        poll()
        const id = setInterval(poll, 2000) // flips to "Connected" within ~2 s of the install finishing
        return () => {
          alive = false
          clearInterval(id)
        }
      }, [])
      const kind = duckRowKind(info)
      if (kind === 'restart')
        return jsx(ListRow, {
          title: 'Not active yet',
          description: 'Restart Hermes to finish updating Better Voice, then reopen this page.'
        })
      if (kind !== 'helper') return null
      return jsx(ListRow, {
        title: 'Audio control on this computer',
        description:
          'Hermes runs on another computer, so this one needs a small helper to change its volume. Turning the ' +
          'setting on opens the setup chat if it is missing; Set up opens it again. You approve the one command; ' +
          'Copy command lets you paste it into Terminal instead.',
        action: jsx(DuckStatus, { info })
      })
    }
    function DuckStatus({ info }) {
      const [note, setNote] = useState('')
      const [copied, setCopied] = useState(false)
      const st = duckState(info)
      const act = st.action
      return jsxs('div', {
        className: 'flex flex-col items-end gap-1',
        children: [
          jsxs('div', {
            key: 'r',
            className: 'flex items-center gap-1.5',
            children: [
              st.attn
                ? jsxs('span', {
                    key: 's',
                    role: 'status',
                    className: 'flex items-center gap-1.5 text-xs font-medium text-foreground',
                    children: [
                      jsx('span', { key: 'd', 'aria-hidden': 'true', className: 'lw-acc-bg inline-block size-2 shrink-0 rounded-full' }),
                      st.text
                    ]
                  })
                : jsx('span', {
                    key: 's',
                    role: 'status',
                    className: st.ok ? 'text-xs lw-acc' : 'text-xs text-muted-foreground',
                    children: st.ok ? `✓ ${st.text}` : st.text
                  }),
              act
                ? jsx(Button, {
                    key: 'a',
                    type: 'button',
                    size: 'sm',
                    variant: act === 'remove' ? 'ghost' : 'outline',
                    // accent-filled when it needs the user (setup/update/repair); our unlayered CSS beats the variant's
                    className: st.attn ? 'lw-acc-bg border-transparent text-white hover:opacity-90' : undefined,
                    onClick: async () => {
                      setNote('')
                      if (act === 'remove') storageFlag('duckHelperSeen', false)
                      if (!(await openSetupChat(act))) {
                        const ok = await copyText(helperCmd(act))
                        setNote(
                          ok
                            ? "Couldn't open a chat. The command is copied: paste it into Terminal on this computer."
                            : "Couldn't open a chat. Use Copy command and paste it into Terminal on this computer."
                        )
                      }
                    },
                    children: DUCK_BUTTON[act]
                  })
                : null,
              act
                ? jsx(Button, {
                    key: 'c',
                    type: 'button',
                    size: 'sm',
                    variant: 'ghost',
                    title: helperCmd(act).replace(duckToken, '…'),
                    onClick: async () => {
                      if (await copyText(helperCmd(act))) {
                        setCopied(true)
                        setTimeout(() => setCopied(false), 2000)
                      } else setNote("Couldn't copy. Allow clipboard access, or use the button on the left.")
                    },
                    children: copied ? 'Copied' : 'Copy command'
                  })
                : null
            ]
          }),
          st.hint && !note ? jsx('span', { key: 'h', className: 'text-right text-xs text-muted-foreground', children: st.hint }) : null,
          note ? jsx('span', { key: 'n', className: 'max-w-80 text-right text-xs text-muted-foreground', children: note }) : null
        ]
      })
    }
    function DuckLevel() {
      const p = useValue(prefs)
      const [v, setV] = useState(p.duckLevelPct)
      useEffect(() => setV(p.duckLevelPct), [p.duckLevelPct])
      const commit = () => {
        if (v !== P().duckLevelPct) update({ duckLevelPct: v })
      }
      return jsxs('div', {
        className: 'flex items-center gap-2',
        children: [
          jsx('input', {
            key: 'r',
            type: 'range',
            min: 0,
            max: 50,
            step: 5,
            value: v,
            'aria-label': 'Other audio level, percent of the current volume',
            className: 'h-1 w-40 cursor-pointer',
            style: { accentColor: 'var(--ui-accent, var(--color-primary))' },
            onChange: e => setV(Number(e.target.value)),
            // saved on release, not on every drag step
            onPointerUp: commit,
            onKeyUp: commit,
            onBlur: commit
          }),
          jsx('span', { key: 'v', className: 'w-9 text-right text-xs tabular-nums text-muted-foreground', children: `${v}%` })
        ]
      })
    }
    // Settings → Engines: which installed engine does the live preview and which the final text (gateway /engines).
    const ENGINE_ERRORS = {
      preview_not_installed: 'That preview engine is not installed.',
      final_not_installed: 'That final engine is not installed.',
      manifest_unreadable: "Couldn't read Better Voice's backends.json; run setup_runtime.py --check.",
      bad_transcribe_while_recording: "Couldn't save that choice.",
      bad_idle_unload_minutes: "Couldn't save that choice."
    }
    function EngineCommand({ command }) {
      const [copied, setCopied] = useState(false)
      return jsxs('div', {
        className: 'mt-1 flex items-center gap-2',
        children: [
          jsx('code', { key: 'c', className: 'min-w-0 select-all break-all rounded bg-muted px-1.5 py-0.5 text-[11px]', children: command }),
          jsx(Button, {
            key: 'b',
            type: 'button',
            size: 'sm',
            variant: 'ghost',
            onClick: async () => {
              if (await copyText(command)) {
                setCopied(true)
                setTimeout(() => setCopied(false), 2000)
              }
            },
            children: copied ? 'Copied' : 'Copy'
          })
        ]
      })
    }
    function EnginePick({ kind, title, description, report, busy, onPick, where }) {
      const v = engineView(kind, report, where)
      if (!v) return null
      const notes = [v.override, v.inUse].filter(Boolean)
      return jsxs('div', {
        children: [
          jsx(ListRow, {
            key: 'row',
            title,
            description,
            action: jsxs('select', {
              value: v.value,
              disabled: busy || !v.choices.length,
              'aria-label': title,
              className: 'h-8 max-w-72 rounded-md border border-border bg-background px-2 text-xs',
              onChange: e => onPick(kind, e.target.value),
              children: [
                v.value ? null : jsx('option', { key: '', value: '', disabled: true, children: 'Choose…' }),
                ...v.choices.map(c => jsx('option', { key: c.id, value: c.id, children: c.label }))
              ]
            })
          }),
          notes.length || v.add
            ? jsxs('div', {
                key: 'notes',
                className: '-mt-1 mb-2 text-xs text-muted-foreground',
                children: [
                  ...notes.map((n, i) => jsx('div', { key: `n${i}`, children: n })),
                  v.add ? jsx('div', { key: 'add', children: v.add.text }) : null,
                  v.add ? jsx(EngineCommand, { key: 'cmd', command: v.add.command }) : null
                ]
              })
            : null
        ]
      })
    }
    function Engines() {
      const [report, setReport] = useState(null)
      const [err, setErr] = useState('')
      const [busy, setBusy] = useState(false)
      const [where, setWhere] = useState('unknown')
      useEffect(() => {
        let alive = true
        gatewayWhere().then(w => alive && setWhere(w))
        const load = async () => {
          try {
            const r = await api('/engines')
            if (alive) {
              setReport(r)
              setErr('')
            }
          } catch {
            if (alive) setErr("Couldn't reach Better Voice in Hermes.")
          }
        }
        load()
        const id = setInterval(load, 10000) // keeps "Last take" current while the page is open
        return () => {
          alive = false
          clearInterval(id)
        }
      }, [])
      const onPick = async (kind, id) => {
        setBusy(true)
        setErr('')
        try {
          setReport(await api('/engines', { method: 'POST', body: { [kind]: id } }))
        } catch (e) {
          const code = Object.keys(ENGINE_ERRORS).find(c => String(e?.message || e).includes(c))
          setErr(code ? ENGINE_ERRORS[code] : "Couldn't save that choice.")
        } finally {
          setBusy(false)
        }
      }
      if (!report)
        return jsx('div', { className: 'py-2 text-xs text-muted-foreground', children: err || 'Checking engines…' })
      const last = lastTakeText(report.last)
      const sv = streamView(report)
      const iv = idleView(report)
      return jsxs('div', {
        children: [
          jsx(EnginePick, {
            key: 'p',
            kind: 'preview',
            title: 'Live preview engine',
            description: 'Streams words into the dictation row while you speak. Fast and approximate; the final text replaces it.',
            report,
            busy,
            onPick,
            where
          }),
          jsx(EnginePick, {
            key: 'f',
            kind: 'final',
            title: 'Final engine',
            description: 'Makes the text that lands in the composer when you stop. Applies from the next take; no restart.',
            report,
            busy,
            onPick,
            where
          }),
          sv
            ? jsxs('div', {
                key: 'stream',
                children: [
                  jsx(ListRow, {
                    key: 'row',
                    title: 'Transcribe while recording',
                    description:
                      'The final engine works through what you have said at each pause while you are still talking, so less ' +
                      'is left when you let go. Live corrections (earlier words fixing themselves as you talk) only happen ' +
                      'with this on. Automatic turns it on with Whisper on the Apple GPU and off with faster-whisper, where it ' +
                      'cost some accuracy. Applies from the next take.',
                    action: jsx(SegmentedControl, {
                      value: sv.value,
                      options: STREAM_CHOICES,
                      onChange: v => {
                        if (!busy && v !== sv.value) onPick('transcribe_while_recording', v)
                      }
                    })
                  }),
                  sv.note
                    ? jsx('div', { key: 'note', className: '-mt-1 mb-2 text-xs text-muted-foreground', children: sv.note })
                    : null
                ]
              })
            : null,
          iv
            ? jsxs('div', {
                key: 'idle',
                children: [
                  jsx(ListRow, {
                    key: 'row',
                    title: 'Unload when idle',
                    description:
                      'The speech models load when you start dictating and are let go after this long without one, ' +
                      'freeing about 2.5 GB. Loading again takes about a second, while you talk. All your Hermes ' +
                      'profiles share one copy; it stays loaded while any of them still wants it.',
                    action: jsx(SegmentedControl, {
                      value: iv.value,
                      options: IDLE_CHOICES,
                      onChange: v => {
                        if (!busy && v !== iv.value) onPick('idle_unload_minutes', v)
                      }
                    })
                  }),
                  iv.note
                    ? jsx('div', { key: 'note', className: '-mt-1 mb-2 text-xs text-muted-foreground', children: iv.note })
                    : null
                ]
              })
            : null,
          jsx(ListRow, {
            key: 'last',
            title: 'Last take',
            description: last || 'No dictation since Hermes started.'
          }),
          err ? jsx('div', { key: 'e', role: 'alert', className: 'text-xs text-muted-foreground', children: err }) : null
        ]
      })
    }
    // A titled group of rows (same look as Hermes's own settings section headings).
    const Section = (key, title, rows) =>
      jsxs('section', {
        key,
        className: 'mb-6',
        children: [
          jsx('div', {
            key: 'h',
            className:
              'mb-1 flex items-center gap-2 border-b border-border pb-1.5 pt-2 text-[length:var(--conversation-text-font-size)] font-medium',
            children: title
          }),
          ...rows.filter(Boolean)
        ]
      })
    // Rows that only matter when the row above is on: indented under it with a rule, so the link is visible.
    // They reveal/collapse smoothly (height via the grid 0fr -> 1fr trick, plus opacity) when the parent flips; the
    // rows stay mounted only while they are open or still collapsing, and are inert while closed.
    function Reveal({ open, children }) {
      const [mounted, setMounted] = useState(open)
      const [shown, setShown] = useState(open)
      useEffect(() => {
        if (open) {
          setMounted(true)
          // one frame closed first, so the open state is a transition rather than the first paint
          const r = requestAnimationFrame(() => requestAnimationFrame(() => setShown(true)))
          return () => cancelAnimationFrame(r)
        }
        setShown(false)
        const id = setTimeout(() => setMounted(false), animOn() ? motionMs('base') + motionMs('beat') + 40 : 0) // collapse = base after a beat
        return () => clearTimeout(id)
      }, [open])
      if (!mounted) return null
      return jsx('div', {
        className: 'lw-reveal' + (shown ? ' lw-open' : ''),
        inert: !open || undefined,
        'aria-hidden': open ? undefined : 'true',
        children: jsx('div', { className: 'lw-reveal-in', children })
      })
    }
    const Nested = (key, open, rows) =>
      jsx(Reveal, {
        key,
        open: !!open,
        children: jsx('div', { className: 'ml-3 border-l-2 border-border pl-4', children: rows.filter(Boolean) })
      })

    const duckRows = p =>
      !IS_MAC
        ? []
        : [
            jsx(ToggleRow, {
              key: 'duck',
              label: 'Lower other audio while dictating',
              description:
                'Turns other sound on this Mac (YouTube, Spotify, Music…) down while you hold to talk, and back up when you let go.',
              checked: p.duckOthers,
              onChange: on => onDuckToggle(on)
            }),
            Nested('duckKids', p.duckOthers, [
                  jsx(ListRow, {
                    key: 'duckLevel',
                    title: 'Level',
                    description: `A share of your current volume: at ${p.duckLevelPct}%, 60 becomes ${Math.round((60 * p.duckLevelPct) / 100)}. 0% = silent. It never turns anything up.`,
                    action: jsx(DuckLevel, {})
                  }),
                  jsx(DuckAudioRow, { key: 'duckStatus' })
                ])
          ]

    // a voice command phrase: saved on Enter or when the field loses focus; empty = that command is off
    function PhraseInput({ k, label }) {
      const p = useValue(prefs)
      const [v, setV] = useState(p[k])
      useEffect(() => setV(p[k]), [p[k]])
      const commit = () => {
        const c = cleanPhrase(v)
        setV(c)
        if (c !== P()[k]) update({ [k]: c })
      }
      return jsx('input', {
        type: 'text',
        value: v,
        maxLength: PHRASE_MAX,
        placeholder: 'off',
        spellCheck: false,
        'aria-label': label,
        className: 'h-8 w-44 rounded-md border border-border bg-background px-2 text-xs',
        onChange: e => setV(e.target.value),
        onBlur: commit,
        onKeyDown: e => {
          if (e.key === 'Enter') {
            e.preventDefault()
            commit()
          }
        }
      })
    }
    // the hands-free pause, in seconds: typed or stepped (0.5-30, half seconds); saved on Enter, blur or a step
    function PauseInput() {
      const p = useValue(prefs)
      const [v, setV] = useState(String(p.hfPauseSec))
      useEffect(() => setV(String(p.hfPauseSec)), [p.hfPauseSec])
      const commit = raw => {
        const c = cleanPause(raw) ?? P().hfPauseSec
        setV(String(c))
        if (c !== P().hfPauseSec) update({ hfPauseSec: c })
      }
      return jsxs('div', {
        className: 'flex items-center gap-1.5',
        children: [
          jsx('input', {
            key: 'n',
            type: 'number',
            min: HF_PAUSE_MIN,
            max: HF_PAUSE_MAX,
            step: 0.5,
            value: v,
            inputMode: 'decimal',
            'aria-label': 'Pause before sending, in seconds',
            className: 'h-8 w-20 rounded-md border border-border bg-background px-2 text-right text-xs tabular-nums',
            onChange: e => {
              const raw = e.target.value
              setV(raw)
              // a complete, in-range value (stepper arrows, arrow keys, typing) is saved at once; the field is not
              // rewritten while you type, so "0" on the way to "0.5" is left alone until Enter or blur
              const n = raw === '' ? NaN : Number(raw)
              if (cleanPause(n) === n && n !== P().hfPauseSec) update({ hfPauseSec: n })
            },
            onBlur: e => commit(e.target.value),
            onKeyDown: e => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commit(e.target.value)
              }
            }
          }),
          jsx('span', { key: 's', className: 'text-xs text-muted-foreground', children: 's' })
        ]
      })
    }
    const hfRows = p => [
      jsx(ToggleRow, {
        key: 'hf',
        label: 'Hands-free mode',
        description:
          'Start it once and talk: Better Voice keeps listening and puts each thing you say in the composer, across ' +
          'turns, until you stop it; stopping sends the message (or turn on Send after a pause). Hold-to-talk works ' +
          'as before. The microphone stays on ' +
          '(macOS shows its mic indicator) while hands-free is on.',
        checked: p.handsFree,
        onChange: on => update({ handsFree: on })
      }),
      Nested('hfKids', p.handsFree, [
        jsx(ListRow, {
          key: 'hfTrigger',
          title: 'Start/stop key',
          description:
            'Tap to turn hands-free on or off, anywhere in the window. A key (right ⌥/⌘/⌃, F-keys) or a mouse button; ' +
            'it must differ from your hold-to-talk triggers. For a key combination, use Hermes Settings → Keybindings → ' +
            '"Better Voice: start/stop hands-free". ⌘K has it too.',
          action: jsx(TriggerPicker, { slot: 'hfTrigger' })
        }),
        jsx(ToggleRow, {
          key: 'hfMic',
          label: 'Tap the mic to start',
          description: 'A tap on the composer mic starts (and stops) hands-free; holding it is still push-to-talk.',
          checked: p.hfMicTap,
          onChange: on => update({ hfMicTap: on })
        }),
        jsx(ToggleRow, {
          key: 'hfDouble',
          label: 'Double-tap Space to start',
          description: 'Two quick Space taps in an empty composer start or stop hands-free.',
          checked: p.hfDoubleSpace,
          onChange: on => update({ hfDoubleSpace: on })
        }),
        jsx(ToggleRow, {
          key: 'hfSend',
          label: 'Send after a pause',
          description: p.hfPauseSend
            ? `On: the message sends after you stay quiet for ${pauseLabel(p.hfPauseSec)} (a bar fills first; talk ` +
              'again before it fills to add to it). Stopping hands-free leaves unsent text in the composer.'
            : 'Off: the message sends when you stop hands-free (start/stop key, mic, double-tap Space, ⌘K, the menu ' +
              'or "stop listening"). The ✕ on the hands-free row stops without sending. Either way, "send it" sends ' +
              "right away, and while Hermes is replying the message waits and goes right after; it never interrupts.",
          checked: p.hfPauseSend,
          onChange: on => update({ hfPauseSend: on })
        }),
        Nested('hfSendKids', p.hfPauseSend, [
          jsx(ListRow, {
            key: 'hfPause',
            title: 'Pause length',
            description: `How long you stay quiet before it sends: ${pauseLabel(p.hfPauseSec)}. ${HF_PAUSE_MIN}–${HF_PAUSE_MAX} s, in half seconds.`,
            action: jsx(PauseInput, {})
          })
        ]),
        jsx(ToggleRow, {
          key: 'hfKeep',
          label: 'Keep listening after Hermes replies',
          description: 'Off: hands-free turns itself off after sending one message.',
          checked: p.hfKeepListening,
          onChange: on => update({ hfKeepListening: on })
        }),
        jsx(ListRow, {
          key: 'hfIdle',
          title: 'Turn off after',
          description: 'Hands-free turns itself off after this long without you saying anything.',
          action: seg(p.hfIdleMin, HF_IDLE_CHOICES, ' min', n => update({ hfIdleMin: n }))
        }),
        jsx(ToggleRow, {
          key: 'hfCmd',
          label: 'Voice commands',
          description:
            'Say a phrase on its own, after a short pause, as the last thing you say. It is removed from your message. ' +
            'Clear a phrase to turn that command off.',
          checked: p.hfCommands,
          onChange: on => update({ hfCommands: on })
        }),
        Nested('hfCmdKids', p.hfCommands, [
          jsx(ListRow, {
            key: 'hfSendP',
            title: 'Send now',
            description: 'Sends the message straight away (a short bar you can still cancel).',
            action: jsx(PhraseInput, { k: 'hfSendPhrase', label: 'Send phrase' })
          }),
          jsx(ListRow, {
            key: 'hfCancelP',
            title: 'Discard',
            description: 'Throws away what you just said. Said on its own, it removes the previous thing you said.',
            action: jsx(PhraseInput, { k: 'hfCancelPhrase', label: 'Discard phrase' })
          }),
          jsx(ListRow, {
            key: 'hfStopP',
            title: 'Stop listening',
            description: p.hfPauseSend
              ? 'Turns hands-free off; anything unsent stays in the composer.'
              : 'Turns hands-free off and sends the message (the phrase itself is left out).',
            action: jsx(PhraseInput, { k: 'hfStopPhrase', label: 'Stop phrase' })
          })
        ])
      ])
    ]
    // Version and updates: first on the page when there is something to do, last otherwise.
    const versionSection = v =>
      Section('sVersion', 'Version', [
        jsx(ListRow, {
          key: 'version',
          title: v.text,
          description: v.hint || 'Hermes checks for plugin updates by itself, once a day unless you changed that.'
        }),
        v.command ? jsx(EngineCommand, { key: 'cmd', command: v.command }) : null
      ])
    function SettingsPage() {
      const p = useValue(prefs)
      const [ver, setVer] = useState(() => updateView(lastHealth))
      useEffect(() => {
        let alive = true
        Promise.all([api('/health').catch(() => null), gatewayWhere()]).then(([h, w]) => alive && setVer(updateView(h, w)))
        return () => {
          alive = false
        }
      }, [])
      return jsxs('div', {
        children: [
          ver.attn ? versionSection(ver) : null,
          Section('sRecord', 'Recording', [
          jsx(ListRow, {
            key: 'trigger',
            title: 'Hold-to-talk trigger',
            description:
              'Hold this in a composer to dictate; release to stop. Click, then press a key (right ⌥/⌘/⌃, F-keys) or a ' +
              'mouse button (middle, back, forward). Letters, digits, Enter, Tab, Backspace and Esc are not allowed.',
            action: jsx(TriggerPicker, { slot: 'trigger' })
          }),
          jsx(ListRow, {
            key: 'trigger2',
            title: 'Second trigger (optional)',
            description:
              'Another key or mouse button that also holds to talk, with the same rules. Each one stops on its own ' +
              'release; pressing the other mid-take does nothing.',
            action: jsx(TriggerPicker, { slot: 'trigger2' })
          }),
          jsx(ListRow, {
            key: 'hold',
            title: 'Hold delay',
            description: holdDelayDescription(p),
            action: seg(p.holdDelayMs, HOLD_CHOICES, ' ms', n => update({ holdDelayMs: n }))
          })
          ]),
          Section('sHands', 'Hands-free', hfRows(p)),
          Section('sEngines', 'Engines', [jsx(Engines, { key: 'engines' })]),
          Section('sSound', 'Sound', [
          jsx(ListRow, {
            key: 'beepSound',
            title: 'Start/stop sound',
            description: 'A short tone when a take starts and stops. Clicking an option previews it.',
            action: jsx(SegmentedControl, {
              value: p.beeps ? p.beepSound : 'off',
              options: [
                { id: 'off', label: 'Off' },
                ...Object.keys(BEEP_SOUNDS).map(id => ({ id, label: BEEP_SOUNDS[id].label }))
              ],
              onChange: v => {
                if (v === 'off') return update({ beeps: false })
                update({ beeps: true, beepSound: v })
                beep('start', true, v)
                setTimeout(() => beep('stop', true, v), 600)
              }
            })
          }),
          ...duckRows(p),
          jsx(ToggleRow, {
            key: 'speak',
            label: 'Spoken replies',
            description:
              "Read Hermes's answers aloud in hands-free mode, with this Mac's own voice (macOS say: nothing to download). " +
              'It stops the moment you talk or press a key.',
            checked: p.speakReplies,
            onChange: on => update({ speakReplies: on })
          }),
          Nested('speakKids', p.speakReplies, [
            jsx(ListRow, {
              key: 'speakMax',
              title: 'Speak at most',
              description: 'Long answers are cut here; the full reply is always in the chat.',
              action: jsx(SegmentedControl, {
                value: p.speakMax,
                options: [
                  { id: 'two', label: '2 sentences' },
                  { id: 'para', label: '1 paragraph' },
                  { id: 'all', label: 'Everything' }
                ],
                onChange: v => update({ speakMax: v })
              })
            })
          ])
          ]),
          Section('sText', 'Text', [
          jsx(ToggleRow, {
            key: 'preview',
            label: 'Live preview',
            description: 'Show words in the dictation row while you speak; off shows only the timer, then a progress bar.',
            checked: p.livePreview,
            onChange: on => update({ livePreview: on })
          }),
          jsx(ToggleRow, {
            key: 'anim',
            label: 'Animations',
            description:
              'New live words fade in from the accent colour, dictated text glows briefly where it lands in the composer, and ' +
              'dictation rows slide in and out. Always off when your system asks to reduce motion.',
            checked: p.animations,
            onChange: on => update({ animations: on })
          }),
          jsx(ToggleRow, {
            key: 'fillers',
            label: 'Remove filler words',
            description: 'Leave out "um", "uh", "erm" and "hmm". Words that can carry meaning, like "like" or "you know", are kept.',
            checked: p.removeFillers,
            onChange: on => update({ removeFillers: on })
          }),
          jsx(ListRow, {
            key: 'style',
            title: 'Insert style',
            description: 'Inline continues the current line; Block puts each take in its own paragraph.',
            action: jsx(SegmentedControl, {
              value: p.insertStyle,
              options: [
                { id: 'inline', label: 'Inline' },
                { id: 'block', label: 'Block' }
              ],
              onChange: v => update({ insertStyle: v })
            })
          })
          ]),
          Section('sSend', 'Sending', [
          jsx(ToggleRow, {
            key: 'auto',
            label: 'Auto-send after transcribing',
            description: 'Once your dictation is transcribed, the message sends by itself after a short delay. A bar fills along the bottom of the dictation row until it sends; record again or click ✕ to stop it.',
            checked: p.autoSend,
            onChange: on => update({ autoSend: on })
          }),
          Nested('autoKids', p.autoSend, [
                jsx(ListRow, {
                  key: 'delay',
                  title: 'Delay',
                  description: 'Seconds after transcribing finishes before it sends. Typing restarts the countdown, Escape cancels. 0 = send immediately.',
                  action: seg(p.autoSendDelaySec, DELAY_CHOICES, ' s', n => update({ autoSendDelaySec: n }))
                })
              ]),
          jsx(ToggleRow, {
            key: 'attach',
            label: 'Include attachments when sending',
            description:
              'Auto-send and queued sends press the chat\'s own Send button, so attached files go too. Off (or when ' +
              'that button is not available, e.g. the agent is busy) sends the text only and leaves attachments.',
            checked: p.sendAttachments,
            onChange: on => update({ sendAttachments: on })
          }),
          jsx(ListRow, {
            key: 'enter',
            title: 'Enter while transcribing',
            description: 'Always on: Enter during a take sends once it lands. Escape unqueues the send; press it again to throw the dictation away.'
          })
          ]),
          Section('sApp', 'Hermes interface', [
          jsx(ToggleRow, {
            key: 'replace',
            label: 'Better Voice replaces Hermes\'s voice controls',
            description:
              'Hermes\'s Dictate button and its dictation shortcut (⌃⇧D unless you changed it) use Better Voice: tap ' +
              'to dictate (or start hands-free), hold to talk. The voice menu beside the mic carries Hands-free, Spoken ' +
              'replies, the engine status and these settings, and Hermes\'s duplicates are hidden (its voice-' +
              'conversation button, "Read replies aloud"). The wake word stays Hermes\'s. Off: all of it is Hermes\'s ' +
              'own again; the classic mic stays Better Voice\'s either way.',
            checked: p.replaceVoice,
            onChange: on => update({ replaceVoice: on })
          })
          ]),
          ver.attn ? null : versionSection(ver)
        ]
      })
    }
    // the settings registry is keyed by the plugin id the host assigned (ctx.source = 'plugin:<id>')
    const PLUGIN_ID = String(ctx.source || '').replace(/^plugin:/, '') || ID
    const settingsPage = { id: 'settings', title: 'Better Voice', icon: 'mic', render: () => jsx(SettingsPage, {}) }
    let hasSettingsPage = false
    try {
      if (typeof ctx.registerSettingsPage === 'function') {
        ctx.registerSettingsPage(settingsPage)
        hasSettingsPage = true
      } else if (SETTINGS_PLUGINS_AREA) {
        // older hosts: the same page spelled out as a contribution
        ctx.register({
          area: SETTINGS_PLUGINS_AREA,
          id: settingsPage.id,
          title: settingsPage.title,
          render: settingsPage.render,
          data: { icon: settingsPage.icon }
        })
        hasSettingsPage = true
      }
    } catch {
      hasSettingsPage = false // settings keep their saved/default values; the page just isn't shown
    }
    ctx.register({
      id: 'open-settings',
      area: PALETTE_AREA,
      data: {
        id: 'better-voice.settings',
        label: 'Better Voice: settings',
        keywords: ['dictation', 'voice', 'settings', 'preferences', 'whisper', 'auto-send'],
        run: () => {
          if (!hasSettingsPage || typeof pluginSettingsHref !== 'function') {
            return toast('Better Voice settings need a newer Hermes (Settings → Plugins)')
          }
          host.navigate(pluginSettingsHref(PLUGIN_ID))
        }
      }
    })

    ctx.onDispose(() => {
      disposed = true
      takeUndo.clear()
      try {
        hfStop('off')
      } catch {
        hf.on = false
      }
      clearInterval(hf.timer)
      duck.stop() // release now; the lease restores it anyway if this never arrives
      root.removeAttribute('data-lw-hide-voice')
      root.removeAttribute('data-lw-anim')
      clearLanding()
      try {
        cancelAllCountdowns(null) // ctx timers are cleared by the host too; this just drops our references
      } catch {
        countdowns.clear()
      }
      queues.clear()
      justInserted = []
      clearTimeout(drainTimer)
      clearInterval(ticker)
      cancelAnimationFrame(sendRaf)
      sendRaf = 0
      if (hold) clearTimeout(hold.timer)
      hold = null
      micG = null
      capturing = false
      swallow = null
      closeMic()
      try {
        beepCtx?.close?.()
      } catch {
        /* ignore */
      }
      beepCtx = null
      clearLevel()
      subs.delete(syncLw)
      delete root.dataset.lw
      document.querySelectorAll('[data-lw-st]').forEach(el => el.removeAttribute('data-lw-st'))
      root.style.removeProperty('--lw-level')
      style.remove()
      unMenus()
      document.querySelectorAll('button[data-lw-dictate]').forEach(untagDictate)
      document.querySelectorAll('[data-lw-vtrig]').forEach(b => b.removeAttribute('data-lw-vtrig'))
      document.querySelectorAll('[data-lw-mic]').forEach(b => {
        b.removeAttribute('data-lw-mic')
        b.querySelector(':scope > .lw-wave')?.remove()
        if (b.dataset.lwPos) {
          b.style.removeProperty('position')
          delete b.dataset.lwPos
        }
      })
      subs.clear()
      restoring.clear()
      clearTimeout(chatTimer)
      for (const off of unlisten.splice(0)) off?.()
      later.clear()
      health.clear()
      S.healthy = false
      S.serverOff = false
      S.recording = null
      S.takes = []
      S.failed = []
    })
  }
}
