// Hands-free "send after a pause" is optional (feat-hfsend). With it off (the default), stopping hands-free on purpose
// sends the message; the ✕, idle auto-off, a chat switch and errors never do. Covers the prefs (default, any
// 0.5-30 s pause, migration from hfSendAfterSec), which stop methods send, the status-row wording, and runs the real
// hfStop / afterInserts / startCountdown source (cut out of desktop/plugin.js) against small fakes.
// Usage: node tests/hfsend.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const orig = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
let src = orig
src = src.replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
src = src.replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
src = src.replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
src += '\nexport { sanitize as __sanitize, DEFAULTS as __DEFAULTS }\n'
const dir = mkdtempSync(join(tmpdir(), 'bv-hfsend-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const m = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)
const { hfStopSends, HF_STOP_SENDS, hfSendsWhen, hfStatus, hfIdleNote, cleanPause, pauseLabel, fireAction } = m
const sanitize = m.__sanitize

let ok = true
let n = 0
const eq = (name, got, want) => {
  const pass = JSON.stringify(got) === JSON.stringify(want)
  ok &&= pass
  n++
  console.log(pass ? 'PASS' : 'FAIL', name, pass ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
}
const has = (name, re) => eq(`wiring: ${name}`, re.test(orig), true)

// ── prefs: off by default, any pause 0.5-30 s in half seconds, migration from the first build's hfSendAfterSec ──
eq('default: send after a pause OFF', sanitize({}).hfPauseSend, false)
eq('default: pause 2 s', sanitize({}).hfPauseSec, 2)
eq('DEFAULTS has no hfSendAfterSec any more', 'hfSendAfterSec' in m.__DEFAULTS, false)
for (const v of [0.5, 1, 2, 2.5, 7.5, 12, 29.5, 30]) eq(`pause ${v} s kept`, sanitize({ hfPauseSend: true, hfPauseSec: v }).hfPauseSec, v)
eq('pause: below 0.5 -> 0.5', sanitize({ hfPauseSec: 0.1 }).hfPauseSec, 0.5)
eq('pause: 0 -> 0.5 (Never is the toggle, not 0)', sanitize({ hfPauseSec: 0 }).hfPauseSec, 0.5)
eq('pause: above 30 -> 30', sanitize({ hfPauseSec: 45 }).hfPauseSec, 30)
eq('pause: rounded to half seconds', [sanitize({ hfPauseSec: 2.3 }).hfPauseSec, sanitize({ hfPauseSec: 2.8 }).hfPauseSec], [2.5, 3])
eq('pause: a numeric string (the field) works', sanitize({ hfPauseSec: '4.5' }).hfPauseSec, 4.5)
eq('pause: junk -> 2 s', [sanitize({ hfPauseSec: 'abc' }).hfPauseSec, sanitize({ hfPauseSec: null }).hfPauseSec, sanitize({ hfPauseSec: true }).hfPauseSec], [2, 2, 2])
eq('cleanPause: empty field = nothing', cleanPause(''), null)
eq('pauseLabel', [pauseLabel(2), pauseLabel(0.5), pauseLabel(12.5)], ['2 s', '0.5 s', '12.5 s'])
eq('migrate: the old default 2 s -> off (2 s kept for when it is turned on)', [sanitize({ hfSendAfterSec: 2 }).hfPauseSend, sanitize({ hfSendAfterSec: 2 }).hfPauseSec], [false, 2])
eq('migrate: old Never (0) -> off', sanitize({ hfSendAfterSec: 0 }).hfPauseSend, false)
for (const v of [1, 3, 5, 8]) eq(`migrate: old ${v} s (picked on purpose) -> on, ${v} s`, [sanitize({ hfSendAfterSec: v }).hfPauseSend, sanitize({ hfSendAfterSec: v }).hfPauseSec], [true, v])
eq('migrate: the new keys win over the old one', [sanitize({ hfSendAfterSec: 5, hfPauseSend: false, hfPauseSec: 3 }).hfPauseSend, sanitize({ hfSendAfterSec: 5, hfPauseSend: false, hfPauseSec: 3 }).hfPauseSec], [false, 3])
eq('migrate: the old key is dropped once saved', 'hfSendAfterSec' in sanitize({ hfSendAfterSec: 5 }), false)
{
  const once = sanitize({ hfSendAfterSec: 5 })
  eq('sanitize idempotent after migration', JSON.stringify(sanitize(once)), JSON.stringify(once))
}

// ── which stop methods send ──
const OFF = sanitize({})
const ON = sanitize({ hfPauseSend: true, hfPauseSec: 3 })
for (const why of ['key', 'mic', 'space', 'command', 'menu', 'phrase']) {
  eq(`pause-send off: stopping by ${why} sends`, hfStopSends(why, OFF), true)
  eq(`pause-send on: stopping by ${why} keeps the text`, hfStopSends(why, ON), false)
}
for (const why of ['cancel', 'idle', 'switch', 'lost', 'settings', 'sent', 'off', undefined])
  eq(`never sends: ${why}`, hfStopSends(why, OFF), false)
eq('the sending methods, exactly', HF_STOP_SENDS, ['key', 'mic', 'space', 'command', 'menu', 'phrase'])

// ── status row wording ──
eq('status: off -> "sends when you stop"', hfStatus({}, OFF).text, 'Listening · sends when you stop')
eq('status: on -> "sends after a 3 s pause"', hfStatus({}, ON).text, 'Listening · sends after a 3 s pause')
eq('status: half seconds shown', hfStatus({}, sanitize({ hfPauseSend: true, hfPauseSec: 0.5 })).text, 'Listening · sends after a 0.5 s pause')
eq('status: while Hermes replies says it too', hfStatus({ busy: true }, OFF).text, 'Listening while Hermes replies · sends when you stop')
eq('status: hearing says it too', hfStatus({ recording: true }, ON).text, 'Listening · sends after a 3 s pause')
eq('status: "send it" bar with pause-send off is just "Sending"', hfStatus({ sending: true }, OFF).text, 'Sending')
eq('status: pause bar', hfStatus({ sending: true }, ON).text, 'Sending after the pause')
eq('status: waiting wins', hfStatus({ waiting: true, sending: true }, OFF).id, 'waiting')
eq('hfSendsWhen', [hfSendsWhen(OFF), hfSendsWhen(ON)], ['sends when you stop', 'sends after a 3 s pause'])
eq('idle note: text left', hfIdleNote(5, true), 'Hands-free turned off after 5 min of silence. Your message is still in the composer, not sent')
eq('idle note: nothing left', hfIdleNote(2, false), 'Hands-free turned off after 2 min of silence')

// ── each stop method passes its own reason ──
has('start/stop key (keyboard)', /if \(!e\.repeat\) hfToggle\('key'\)/)
has('start/stop key (mouse button)', /swallow = \{ button: e\.button, until: Date\.now\(\) \+ 1000 \}\s*hfToggle\('key'\)/)
has('double-tap Space', /hfToggle\('space'\) \/\/ double-tap Space/)
has('mic tap', /if \(g\.hfStop\) return hfStop\('mic'\)/)
has('mic keyboard activation', /if \(e\.detail === 0\) micToggle\(targetOf\(btn\), 'mic'\)/)
has('mic toggle: stops hands-free, then a take, else hands-free or a take', /if \(hf\.on\) return hfStop\(why\)\s*if \(S\.recording\) return stopTake\('release'\)\s*if \(P\(\)\.handsFree && P\(\)\.hfMicTap\) return hfStart\(target\)/)
has('HUD/Portal menu row', /micToggle\(targetOf\(di\.trig\), 'menu'\)/)
has('⌘K and the Hermes keybinding', /if \(hf\.on\) return hfStop\('command'\)/)
has('"stop listening" (preview)', /hfStop\('phrase'\) \/\/ with "Send after a pause" off/)
has('"stop listening" (final text)', /if \(hf\.on && t\.hfSession === hf\.session\) hfStop\('phrase'\)\s*else if \(!t\.hfStopSend\) t\.hfNoSend = true/)
has('the ✕ cancels', /hfStop\('cancel'\) \/\/ the ✕/)
has('idle auto-off', /return hfStop\('idle'\)/)
has('mic lost (tick)', /if \(!mic && !micOpening\) return hfStop\('lost'\)/)
has('mic lost (track ended)', /hfStop\('lost'\) \/\/ the mic went away/)
has('turned off in Settings', /hfStop\('settings'\) \/\/ turned off in Settings/)
has('chat switch', /\n {6}hfStop\('switch'\)\n/)
eq('wiring: no stop without a reason', /hfStop\(\)/.test(orig), false)
eq('wiring: no generic "user" reason left', /hfStop\('user'\)/.test(orig), false)
has('the ✕ title says it does not send', /title: 'Stop hands-free without sending/)
has('Settings: a toggle, with the pause nested under it', /label: 'Send after a pause',[\s\S]{0,900}Nested\('hfSendKids', p\.hfPauseSend, \[[\s\S]{0,300}action: jsx\(PauseInput, \{\}\)/)
has('Settings: the pause field is 0.5-30 in half steps', /type: 'number',\s*min: HF_PAUSE_MIN,\s*max: HF_PAUSE_MAX,\s*step: 0\.5/)

// ── the real code, run against fakes ──
const cut = (name, indent = 4) => {
  const re = new RegExp(`\\n {${indent}}const ${name} = [\\s\\S]*?\\n {${indent}}\\}\\n`)
  const hit = re.exec(orig)
  if (!hit) throw new Error(`cannot find ${name} in plugin.js`)
  return hit[0]
}
const hfStopSrc = cut('hfStop')
const afterInsertsSrc = cut('afterInserts')
const startCountdownSrc = cut('startCountdown')
const hfHandOnSrc = cut('hfHandOn')
const oneLine = name => {
  const hit = new RegExp(`\\n {4}const ${name} = .*\\n`).exec(orig)
  if (!hit) throw new Error(`cannot find ${name}`)
  return hit[0]
}

const A = { stored: 'sA', addr: 'rA' }
const B = { stored: 'sB', addr: 'rB' }
const sameChat = (a, b) => (a?.stored ?? null) === (b?.stored ?? null) && (a?.addr ?? null) === (b?.addr ?? null)
const PENDING = new Set(['recording', 'processing', 'ready'])

// a world: prefs, focused chat, takes; records what would be sent
function world({ prefs = OFF, focused = A, takes = [], unsent = true, busy = false } = {}) {
  const w = {
    prefs,
    focused,
    busy,
    S: { recording: null, takes },
    hf: { on: true, session: 7, timer: 0, chat: A, target: 'main', lastTake: { text: 'fix the tests' }, vad: {} },
    countdowns: new Map(),
    hfUnsent: new Set(unsent ? ['main|rA'] : []),
    started: [], // startCountdown calls
    cancelled: [],
    stopped: [],
    sent: [],
    justInserted: [],
    clock: 0,
    timers: [],
    hfNote: undefined
  }
  const env = {
    P: () => w.prefs,
    S: w.S,
    hf: w.hf,
    countdowns: w.countdowns,
    hfUnsent: w.hfUnsent,
    sameChat,
    chatNow: () => w.focused,
    ownerNow: () => ({ connectionId: 'local', profile: 'default' }),
    sendKey: (target, addr) => `${target}|${addr ?? ''}`,
    takeUndo: { has: () => false, drop: () => {}, clear: () => {} }, // ⌘Z take undo (tests/undotake.mjs)
    pendingFor: (target, addr) => w.S.takes.filter(t => t.target === target && (t.addr ?? null) === (addr ?? null) && PENDING.has(t.state)),
    stopTake: why => {
      const t = w.S.recording
      w.stopped.push(why)
      if (t) {
        w.S.recording = null
        t.state = 'processing'
      }
    },
    cancelCountdown: key => {
      w.cancelled.push(key)
      return w.countdowns.delete(key)
    },
    hfStopSends,
    hfIdleNote,
    stopSpeaking: () => {},
    beep: () => {},
    scheduleWarmClose: () => {},
    syncLw: () => {},
    notify: () => {},
    settleSends: () => {},
    queues: new Map(),
    sending: new Set(),
    disposed: false,
    hfCdCarrier: t => ({ owner: t.owner ?? null, text: t.text || t.hfStopText || '' }),
    fireAction,
    busyFor: () => w.busy,
    ensureSendLoop: () => {},
    syncLeases: () => {},
    starting: null,
    hfSent: () => {},
    sendAway: cd => w.sent.push({ how: 'away', key: cd.key, text: cd.mustInclude }),
    unpark: () => {},
    sendNow: (target, addr) => w.sent.push({ how: 'here', key: `${target}|${addr ?? ''}` }),
    ctx: { setTimeout: (f, ms) => (w.timers.push({ at: w.clock + ms, f }), w.timers.length) }
  }
  // the real startCountdown runs on the fake clock; a spy notes each call first
  const names = Object.keys(env)
  const body = `
    let hfNote = null
    let justInserted = w.justInserted
    ${oneLine('autoOn')}
    ${oneLine('hfWhy')}
    ${oneLine('hfDelay')}
    const realStart = (() => { ${startCountdownSrc}; return startCountdown })()
    const startCountdown = (...a) => { w.started.push({ key: env.sendKey(a[0], a[1]), delay: a[4]?.delay, text: a[3]?.text }); return realStart(...a) }
    ${hfHandOnSrc}
    ${hfStopSrc}
    ${afterInsertsSrc}
    return {
      hfStop: why => { hfStop(why); w.hfNote = hfNote },
      afterInserts: list => { justInserted = list; afterInserts() },
      startCountdown,
      autoOn
    }`
  Object.assign(w, new Function('w', 'env', ...names, body)(w, env, ...names.map(k => env[k])))
  w.run = ms => {
    const end = w.clock + ms
    for (;;) {
      w.timers.sort((a, b) => a.at - b.at)
      const next = w.timers[0]
      if (!next || next.at > end) break
      w.timers.shift()
      w.clock = next.at
      next.f()
    }
    w.clock = end
  }
  return w
}
const take = (o = {}) => ({ hf: true, hfSession: 7, target: 'main', addr: 'rA', stored: 'sA', state: 'inserted', text: '', ...o })

// every sending method: the landed text is sent at once, to its chat
for (const why of ['key', 'mic', 'space', 'command', 'menu', 'phrase']) {
  const w = world()
  w.hfStop(why)
  eq(`run: stop by ${why} (pause-send off) sends now`, [w.started.map(s => [s.key, s.delay]), w.sent], [[['main|rA', 0]], [{ how: 'here', key: 'main|rA' }]])
  eq(`run: stop by ${why}: hands-free is off`, w.hf.on, false)
}
// the ones that must not send
for (const why of ['cancel', 'idle', 'switch', 'lost', 'settings', 'sent', 'off']) {
  const w = world()
  w.hfStop(why)
  eq(`run: stop by ${why} never sends`, [w.started.length, w.sent.length], [0, 0])
}
{
  const w = world({ prefs: ON })
  w.hfStop('key')
  eq('run: pause-send on: the key keeps the text', [w.started.length, w.sent.length], [0, 0])
}
{
  const w = world({ unsent: false })
  w.hfStop('key')
  eq('run: nothing hands-free put in the draft: stopping sends nothing', w.started.length, 0)
}
{
  const w = world()
  w.hfStop('idle')
  eq('run: idle leaves a note saying the text was not sent', w.hfNote?.text, 'Hands-free turned off after 5 min of silence. Your message is still in the composer, not sent')
  const w2 = world()
  w2.hfStop('key')
  eq('run: no note after a normal stop', w2.hfNote, null)
}
// a take still transcribing: nothing yet; when it lands, it sends (in order: only after the last one)
{
  const t1 = take({ seq: 1, state: 'processing' })
  const t2 = take({ seq: 2, state: 'processing' })
  const w = world({ takes: [t1, t2] })
  w.hfStop('key')
  eq('run: takes still transcribing: nothing sent yet', [w.started.length, w.sent.length], [0, 0])
  eq('run: they are marked to send when they land', [t1.hfStopSend, t2.hfStopSend, t1.hfNoSend, t2.hfNoSend], [true, true, undefined, undefined])
  t1.state = 'inserted'
  t1.text = 'first part'
  w.afterInserts([t1])
  eq('run: the first lands, the second is still transcribing: wait', w.sent.length, 0)
  t2.state = 'inserted'
  t2.text = 'second part'
  w.S.takes = []
  w.afterInserts([t2])
  eq('run: the last one lands: sent once, at once, with its text as the guard', [w.started.map(s => [s.delay, s.text]), w.sent.length], [[[0, 'second part']], 1])
  w.afterInserts([t2])
  eq('run: a second pass never sends twice (the draft is no longer "unsent")', w.sent.length, 1)
}
// the recording take is stopped and sent when it lands; Hermes replying: it waits, then goes
{
  const rec = take({ seq: 3, state: 'recording' })
  const w = world({ takes: [rec], busy: true })
  w.S.recording = rec
  w.hfStop('mic')
  eq('run: the recording take is ended and kept', [w.stopped, rec.state, rec.hfStopSend], [['hf-stop'], 'processing', true])
  rec.state = 'inserted'
  rec.text = 'and run them'
  w.S.takes = []
  w.afterInserts([rec])
  eq('run: Hermes still replying: the send waits (queued)', [w.sent.length, w.countdowns.get('main|rA')?.waiting], [0, true])
  w.busy = false
  w.run(500)
  eq('run: then it goes', w.sent, [{ how: 'here', key: 'main|rA' }])
}
// the ✕ (cancel): pending takes never send
{
  const t1 = take({ seq: 1, state: 'processing' })
  const w = world({ takes: [t1] })
  w.hfStop('cancel')
  t1.state = 'inserted'
  t1.text = 'words'
  w.S.takes = []
  w.afterInserts([t1])
  eq('run: ✕ — a take landing afterwards is not sent', [t1.hfNoSend, w.sent.length], [true, 0])
}
// a chat switch: no marks; a take landing in the old chat stays in its draft
{
  const t1 = take({ seq: 1, state: 'processing' })
  const w = world({ takes: [t1] })
  w.focused = B
  w.hfStop('switch')
  eq('run: switch — nothing marked to send', [t1.hfStopSend, w.autoOn(t1)], [undefined, false])
}
// stop, then switch chats before the last take lands: it is still sent, to its own chat (send away)
{
  const t1 = take({ seq: 1, state: 'processing' })
  const w = world({ takes: [t1] })
  w.hfStop('key')
  eq('run: a stop-send take counts as scheduled (it is sent away after a switch)', w.autoOn(t1), true)
  w.focused = B
  t1.state = 'inserted'
  t1.text = 'for chat A'
  t1.detached = true
  t1.away = true
  w.S.takes = []
  w.afterInserts([t1])
  eq('run: …and goes to chat A, never the chat on screen', w.sent, [{ how: 'away', key: 'main|rA', text: 'for chat A' }])
}
// "send it" counting down when you stop: it keeps going (not doubled)
{
  const w = world()
  w.countdowns.set('main|rA', { key: 'main|rA', hf: true, stored: 'sA', addr: 'rA' })
  w.hfStop('key')
  eq('run: a "send it" countdown already running is not replaced or cancelled', [w.started.length, w.countdowns.has('main|rA'), w.cancelled], [0, true, []])
}
// the last take was a cough (dropped/empty): what is already there still goes
{
  const t1 = take({ seq: 1, state: 'inserted', text: '', hfStopSend: true, hfStopText: 'fix the tests' })
  const w = world()
  w.afterInserts([t1])
  eq('run: last take empty after a sending stop: the draft still goes', [w.started.map(s => [s.delay, s.text]), w.sent.length], [[[0, 'fix the tests']], 1])
}
// pause-send on: a landed take counts down for the chosen pause, half seconds included
{
  const w = world({ prefs: sanitize({ hfPauseSend: true, hfPauseSec: 2.5 }) })
  const t1 = take({ seq: 1, text: 'hello' })
  w.afterInserts([t1])
  eq('run: pause 2.5 s: counts down 2.5 s', w.started.map(s => s.delay), [2.5])
  w.run(2400)
  eq('run: …not sent at 2.4 s', w.sent.length, 0)
  w.run(150)
  eq('run: …sent by 2.55 s', w.sent.length, 1)
}
{
  const w = world({ prefs: sanitize({ hfPauseSend: true, hfPauseSec: 0.5 }) })
  w.afterInserts([take({ seq: 1, text: 'hi' })])
  w.run(450)
  const early = w.sent.length
  w.run(100)
  eq('run: pause 0.5 s sends after half a second', [early, w.sent.length], [0, 1])
}
{
  const w = world()
  w.afterInserts([take({ seq: 1, text: 'hello' })])
  w.run(60_000)
  eq('run: pause-send off: a landed take is never sent by itself', w.sent.length, 0)
}
{
  const w = world()
  w.afterInserts([take({ seq: 1, text: '', hfSendNow: true })])
  w.run(1000)
  eq('run: "send it" with pause-send off still sends (after its 1 s bar) and keeps listening', [w.sent.length, w.hf.on], [1, true])
}

console.log(`${n} checks`)
console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
