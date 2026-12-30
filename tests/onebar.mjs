// Hands-free uses ONE bar (fix-hfonebar): while hands-free is on, the normal dictation bar is the bar in every state,
// with a hands-free layer on it; one mic/wave, one ✕; it stays mounted across takes. Push-to-talk is unchanged.
// Concurrent sessions: every composer shows only ITS takes / hands-free session. Nested Escape.
// Runs the real VoiceBar / hfEsc / onSendKeys source (cut out of desktop/plugin.js) against a fake React and fakes,
// plus the pure barModel / hfEscape / composerLw. The push-to-talk render is compared with the HEAD-before-this-change
// VoiceBar (git show b22c965) when git has it.
// Usage: node tests/onebar.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const orig = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
const strip = s =>
  s
    .replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
    .replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
    .replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
const dir = mkdtempSync(join(tmpdir(), 'bv-onebar-'))
writeFileSync(join(dir, 'plugin.mjs'), strip(orig) + '\nexport { sanitize as __sanitize, sameChat as __sameChat }\n')
const m = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)
const { barModel, hfEscape, composerLw, hfStatus, hfStopSends, sendFill } = m
const sanitize = m.__sanitize
const sameChat = m.__sameChat

let ok = true
const eq = (name, got, want) => {
  const pass = JSON.stringify(got) === JSON.stringify(want)
  ok &&= pass
  console.log(pass ? 'PASS' : 'FAIL', name, pass ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
}
const has = (name, re) => eq(`wiring: ${name}`, re.test(orig), true)

// ── a fake React: jsx builds plain trees; hooks are no-ops; useState(null) is the composer target ──
// React's jsx(type, props, key) also takes the key from props.key (this plugin passes it there)
const el = (type, props, key) => ({ type: typeof type === 'function' ? type.name : type, key: key ?? props?.key ?? null, props: props || {} })
const kids = n => {
  const c = n?.props?.children
  return (Array.isArray(c) ? c : [c]).filter(x => x && typeof x === 'object')
}
const all = (n, out = []) => {
  if (!n || typeof n !== 'object') return out
  if (Array.isArray(n)) {
    for (const x of n) all(x, out)
    return out
  }
  out.push(n)
  for (const k of kids(n)) all(k, out)
  return out
}
const text = n => {
  if (n == null || n === false) return ''
  if (typeof n === 'string' || typeof n === 'number') return String(n)
  if (Array.isArray(n)) return n.map(text).join('')
  return text(n.props?.children)
}
const cut = (src, re, name) => {
  const hit = re.exec(src)
  if (!hit) throw new Error(`cannot find ${name}`)
  return hit[0]
}
const voiceBarSrc = src => cut(src, /\n {4}function VoiceBar\(\) \{[\s\S]*?\n {4}\}\n/, 'VoiceBar')

const A = { stored: 'sA', addr: 'rA' }
const B = { stored: 'sB', addr: 'rB' }
const P0 = sanitize({ handsFree: true, livePreview: true, hfTrigger: { kind: 'key', code: 'F13' } })
let seq = 0
const take = (o = {}) => ({ id: 't' + ++seq, seq, target: 'main', addr: A.addr, stored: A.stored, state: 'recording', t0: 0, partial: '', confirmed: '', prog: 0, ...o })

// one world = the module state VoiceBar reads; render(world, target) -> the tree it returns
function makeRender(src) {
  const body = voiceBarSrc(src)
  return (w, target = 'main') => {
    const env = {
      useState: init => [init === null ? target : init, () => {}],
      useRef: init => ({ current: init }),
      useEffect: () => {},
      jsx: el,
      jsxs: el,
      S: w.S,
      hf: w.hf,
      P: () => w.prefs,
      subs: new Set(),
      COMPOSER: '[data-composer-target]',
      queues: w.queues || new Map(),
      countdowns: w.countdowns || new Map(),
      chatNow: () => w.focused,
      focusedTarget: () => w.focusedTarget || 'main',
      scopeNow: () => ({ key: 'k', profile: 'default' }),
      notices: new Map(),
      noticeOff: new Set(),
      missingText: () => '',
      rd: (_a, d) => d,
      host: { state: {} },
      hfNote: null,
      awayMiss: null,
      titleOf: () => 'another chat',
      PENDING: new Set(['recording', 'processing', 'ready']),
      sendKey: (t, a) => `${t}|${a ?? ''}`,
      takeUndo: { has: () => false, drop: () => {}, clear: () => {} }, // ⌘Z take undo (tests/undotake.mjs)
      undoReady: () => false,
      busyFor: () => !!w.busy,
      sameChat,
      barModel,
      hfStatus,
      sendFill,
      animOn: () => true,
      motionMs: () => 150,
      ctx: { setTimeout: () => 0 },
      previewSpans: t => (t.confirmed || t.partial).split(' ').map((s, i) => el('span', { className: 'lw-w', children: s + ' ' }, 'w' + i)),
      fmt: s => `0:${String(Math.floor(s)).padStart(2, '0')}`,
      MicIcon: function MicIcon() {},
      WaveIcon: function WaveIcon() {},
      XIcon: function XIcon() {},
      notify: () => {},
      abort: () => {},
      cancelCountdown: () => {},
      hfStop: why => (w.stops = [...(w.stops || []), why]),
      syncLeases: () => {},
      unpark: () => {},
      levelStale: false
    }
    // eslint-disable-next-line no-new-func
    const f = new Function('env', `with (env) { ${body}; return VoiceBar }`)
    const scope = new Proxy(env, { has: () => true, get: (o, k) => (k in o ? o[k] : k === Symbol.unscopables ? undefined : globalThis[k]) })
    return f(scope)()
  }
}
const render = makeRender(orig)
const hfOn = (o = {}) => ({ on: true, session: 3, target: 'main', chat: A, speech: null, escArmed: false, ...o })
const hfOff = () => ({ on: false, session: 3, target: 'main', chat: A, speech: null, escArmed: false })
const view = tree => {
  const nodes = all(tree)
  return {
    nodes,
    bars: nodes.filter(n => n.props['data-lw-hfbar'] !== undefined),
    takeRows: nodes.filter(n => n.props.className === 'lw-rw' && n.key && n.key.startsWith('t')),
    mics: nodes.filter(n => n.type === 'MicIcon').length,
    stopX: nodes.filter(n => n.type === 'button' && n.props['aria-label'] === 'Stop hands-free').length,
    takeX: nodes.filter(n => n.type === 'button' && n.props['aria-label'] === 'Cancel transcription').length,
    slot: kids(tree).findIndex(n => n.key === 'hf'),
    hfKey: kids(tree).find(n => n.key === 'hf')?.key ?? null,
    hfText: (() => {
      const b = nodes.find(n => n.props['data-lw-hfbar'] !== undefined)
      return b ? text(kids(b).find(n => n.key === 'x')) : null
    })(),
    hint: nodes.find(n => n.props.className?.includes?.('lw-hfhint'))?.props.children ?? null,
    live: nodes.find(n => n.props['aria-live'] === 'polite' && n.props.className === 'lw-sr')?.props.children ?? null
  }
}

// ── one bar in every hands-free state ──
{
  const t1 = take({ hf: true, partial: 'fix the tests' })
  const cdKey = 'main|rA'
  const states = {
    'hearing speech': { S: { recording: t1, takes: [t1] } },
    'listening in silence': { S: { recording: null, takes: [] } },
    'transcribing the last take': { S: { recording: null, takes: [{ ...t1, state: 'processing' }] } },
    'next take while the last one transcribes': (() => {
      const a = take({ hf: true, state: 'processing', partial: 'first part' })
      const b = take({ hf: true, partial: 'second part' })
      return { S: { recording: b, takes: [a, b] } }
    })(),
    sending: { S: { recording: null, takes: [] }, countdowns: new Map([[cdKey, { key: cdKey, target: 'main', ...A, hf: true, hfSession: 3, left: 2, total: 2, dt: 1, tick: 0, extra: [] }]]) },
    'waiting for Hermes': { S: { recording: null, takes: [] }, busy: true, countdowns: new Map([[cdKey, { key: cdKey, target: 'main', ...A, hf: true, hfSession: 3, waiting: true, left: 0, total: 2, dt: 1, tick: 0, extra: [] }]]) },
    'speaking a reply': { S: { recording: null, takes: [] }, hfx: { speech: { text: 'hi', at: 0 } } }
  }
  const slots = new Set()
  for (const [name, s] of Object.entries(states)) {
    const w = { prefs: P0, focused: A, hf: hfOn(s.hfx), S: s.S, countdowns: s.countdowns, busy: s.busy }
    const v = view(render(w))
    eq(`${name}: exactly one bar`, v.bars.length, 1)
    eq(`${name}: no separate take rows`, v.takeRows.length, 0)
    eq(`${name}: one mic/wave indicator`, v.mics, 1)
    eq(`${name}: one ✕ on the bar (stop hands-free), no per-take ✕`, [v.stopX, v.takeX], [1, 0])
    eq(`${name}: the bar is keyed 'hf'`, v.hfKey, 'hf')
    slots.add(v.slot)
  }
  eq('the bar sits in the same slot in every state (React keeps it mounted across takes)', slots.size, 1)
  const hear = view(render({ prefs: P0, focused: A, hf: hfOn(), S: states['hearing speech'].S }))
  const quiet = view(render({ prefs: P0, focused: A, hf: hfOn(), S: { recording: null, takes: [] } }))
  eq('hearing: the live words are in the bar', hear.hfText, 'fix the tests ')
  eq('silence: the state text is in the bar', quiet.hfText, 'Listening · sends when you stop')
  eq('hearing: the bar edge turns red (lw-hot)', hear.bars[0].props.className.includes('lw-hot'), true)
  eq('silence: accent edge (no lw-hot)', quiet.bars[0].props.className.includes('lw-hot'), false)
  eq('waiting: the state text', view(render({ prefs: P0, focused: A, hf: hfOn(), ...states['waiting for Hermes'] })).hfText, 'Waiting for Hermes to finish, then sending')
  eq('speaking: the state text', view(render({ prefs: P0, focused: A, hf: hfOn({ speech: { text: 'x', at: 0 } }), S: { recording: null, takes: [] } })).hfText, 'Speaking the reply (talk or press a key to stop)')
  eq('preview off: the state text even while hearing', view(render({ prefs: { ...P0, livePreview: false }, focused: A, hf: hfOn(), S: states['hearing speech'].S })).hfText, 'Listening · sends when you stop')
  eq('a take transcribing between takes: its words stay in the bar until it lands', view(render({ prefs: P0, focused: A, hf: hfOn(), ...states['transcribing the last take'] })).hfText, 'fix the tests ')
  eq('hint: stop + Escape (compact)', hear.hint, 'F13 or “stop listening” stops and sends · Esc cancels this take')
  eq('hint: nothing to cancel -> Esc exits', quiet.hint, 'F13 or “stop listening” stops and sends · Esc exits hands-free')
  eq('hint: after the first Escape', view(render({ prefs: P0, focused: A, hf: hfOn({ escArmed: true }), S: { recording: null, takes: [] } })).hint, 'F13 or “stop listening” stops and sends · Esc again exits hands-free')
  eq('aria-live status text (screen readers)', quiet.live, 'Hands-free: Listening · sends when you stop. Esc exits hands-free')
  eq('the ✕ stops hands-free without sending', (() => {
    const w = { prefs: P0, focused: A, hf: hfOn(), S: { recording: null, takes: [] } }
    const x = view(render(w)).nodes.find(n => n.props['aria-label'] === 'Stop hands-free')
    x.props.onClick({ preventDefault() {}, stopPropagation() {} })
    return [w.stops, hfStopSends('cancel', P0)]
  })(), [['cancel'], false])
}

// ── push-to-talk (no hands-free) renders exactly as before this change ──
{
  const ptt = [
    ['recording', { S: (() => { const t = take({ partial: 'hello there' }); return { recording: t, takes: [t] } })() }],
    ['transcribing', { S: { recording: null, takes: [take({ state: 'processing', partial: 'hello there', prog: 0.4 })] } }],
    ['two takes', { S: (() => { const a = take({ state: 'processing', partial: 'one' }); const b = take({ partial: 'two' }); return { recording: b, takes: [a, b] } })() }]
  ]
  const g = spawnSync('git', ['-C', root, 'show', 'b22c965:desktop/plugin.js'], { encoding: 'utf8', maxBuffer: 64 << 20 })
  const renderOld = g.status === 0 ? makeRender(g.stdout) : null
  if (!renderOld) console.log('SKIP push-to-talk vs HEAD-before comparison (git show b22c965 unavailable)')
  // the top-level slot list lost the old hands-free row's (empty) slot; everything else must match exactly
  const norm = tree => JSON.stringify({ ...tree, props: { ...tree.props, children: tree.props.children.filter(Boolean) } }, (k, v) => (typeof v === 'function' ? '[fn]' : v))
  for (const [name, s] of ptt) {
    const w = { prefs: P0, focused: A, hf: hfOff(), ...s }
    const v = view(render(w))
    eq(`push-to-talk ${name}: no hands-free bar`, v.bars.length, 0)
    eq(`push-to-talk ${name}: one row per take`, v.takeRows.length, s.S.takes.length)
    if (renderOld) eq(`push-to-talk ${name}: identical to before`, norm(render(w)), norm(renderOld(w)))
  }
}

// ── concurrent sessions: each composer shows only its own ──
{
  // hands-free live in chat A (main) while a push-to-talk take of chat B is still transcribing in B's tile
  const live = take({ hf: true, partial: 'for A' })
  const tileB = take({ target: 'tile:sB', ...B, state: 'processing', partial: 'for B' })
  const w = { prefs: P0, focused: A, hf: hfOn(), S: { recording: live, takes: [live, tileB] } }
  const main = view(render(w, 'main'))
  const tile = view(render(w, 'tile:sB'))
  eq('two sessions: main shows one bar (hands-free), not B’s take', [main.bars.length, main.takeRows.length, main.mics], [1, 0, 1])
  eq('two sessions: B’s tile shows only its own row, no hands-free bar', [tile.bars.length, tile.takeRows.length, tile.takeRows[0]?.key], [0, 1, tileB.id])
  eq('two sessions: main’s words are A’s', main.hfText, 'for A ')

  // session 1's take still landing + session 2's live take in the same chat: one bar, live take's words, hairline for 1
  const s1 = take({ hf: true, hfSession: 2, state: 'processing', partial: 'earlier' })
  const s2 = take({ hf: true, hfSession: 3, partial: 'now' })
  const v = view(render({ prefs: P0, focused: A, hf: hfOn(), S: { recording: s2, takes: [s1, s2] } }))
  eq('finishing take + live take: one bar, no fight', [v.bars.length, v.takeRows.length], [1, 0])
  eq('finishing take + live take: the bar shows the live take', v.hfText, 'now ')
  eq('finishing take + live take: the hairline belongs to the finishing take', v.nodes.find(n => n.props['data-lw-prog'])?.props['data-lw-prog'], s1.id)

  // a take of another chat in the hands-free composer (focus just moved, not yet detached): never in this bar
  const other = take({ ...B, state: 'processing', partial: 'other chat' })
  const v2 = view(render({ prefs: P0, focused: A, hf: hfOn(), S: { recording: null, takes: [other] } }))
  eq('another chat’s take never shows in the hands-free bar', [v2.bars.length, v2.takeRows.length, v2.hfText], [1, 0, 'Listening · sends when you stop'])

  // hands-free in main, the focused chat is now B's tile: no bar in either for the wrong chat
  const v3 = view(render({ prefs: P0, focused: B, focusedTarget: 'tile:sB', hf: hfOn(), S: { recording: null, takes: [] } }, 'tile:sB'))
  eq('hands-free never renders in another composer', v3.bars.length, 0)
  // Portal / HUD composer next to main: a push-to-talk take there; main's hands-free bar is unaffected
  const portal = take({ target: 'portal', partial: 'portal words' })
  const w4 = { prefs: P0, focused: A, hf: hfOn(), S: { recording: portal, takes: [portal] } }
  eq('push-to-talk in another composer: main keeps one bar, not hearing (that take is not its)', [view(render(w4, 'main')).bars.length, view(render(w4, 'main')).bars[0].props.className.includes('lw-hot')], [1, false])
  eq('push-to-talk in another composer: its own row there', view(render(w4, 'portal')).takeRows.length, 1)

  // pure model, keyed by target + chat
  eq('barModel: hands-free elsewhere -> plain rows here', barModel({ target: 'tile:sB', takes: [tileB], chat: A, hf: hfOn() }).hf, null)
  eq('barModel: no target -> nothing', barModel({ target: null, takes: [live], hf: hfOn() }), { rows: [], hf: null })
  eq('barModel: the global S.recording of another composer is not "live" here', barModel({ target: 'main', takes: [portal], recording: portal, chat: A, hf: hfOn() }).hf.live, null)
  // the composer mic: per composer
  const st = { recording: live, takes: [live, tileB], hf: hfOn() }
  eq('composer mic: recording only in its composer, transcribing only in B’s', [composerLw('main', st), composerLw('tile:sB', st), composerLw('portal', st)], ['recording', 'busy', null])
  eq('composer mic: hands-free between takes', composerLw('main', { recording: null, takes: [], hf: hfOn() }), 'hf')
}

// ── nested Escape ──
eq('hfEscape: not ours -> pass (Hermes keeps its Escape)', hfEscape({ here: false, hasTake: true }), 'pass')
eq('hfEscape: a take -> cancel it, keep listening', hfEscape({ here: true, hasTake: true }), 'cancel')
eq('hfEscape: again -> exit', hfEscape({ here: true, hasTake: true, armed: true }), 'exit')
eq('hfEscape: nothing to cancel -> exit at once', hfEscape({ here: true }), 'exit')
eq('hfEscape: a reply being read out stops first', hfEscape({ here: true, speaking: true, hasTake: true }), 'hush')
eq('Escape exit never sends', hfStopSends('esc', P0), false)
{
  const hfEscSrc = cut(orig, /\n {4}const hfEsc = [\s\S]*?\n {4}\}\n/, 'hfEsc')
  const onSendKeysSrc = cut(orig, /\n {4}const onSendKeys = [\s\S]*?\n {4}\}\n/, 'onSendKeys')
  class FakeEl {
    constructor(o) {
      Object.assign(this, o)
    }
    closest() {
      return this.inComposer ? this : null
    }
  }
  const world = ({ on = true, takes = [], speech = null, target = 'main' } = {}) => {
    const w = { log: [], consumed: 0 }
    w.hf = { on, target, chat: A, speech, escArmed: false, hush: false }
    w.S = { recording: takes.find(t => t.state === 'recording') || null, takes }
    const body = new FakeEl({ tag: 'body' })
    w.document = { body, documentElement: new FakeEl({ tag: 'html' }) }
    const env = {
      hf: w.hf,
      S: w.S,
      capturing: false,
      starting: null,
      sameChat,
      chatNow: () => A,
      focusedSid: () => A.addr,
      sendKey: (t, a) => `${t}|${a ?? ''}`,
      takeUndo: { has: () => false, drop: () => {}, clear: () => {} }, // ⌘Z take undo (tests/undotake.mjs)
      queues: new Map(),
      countdowns: new Map(),
      hfEscape,
      stopSpeaking: () => w.log.push('hush'),
      unqueue: () => {},
      cancelCountdown: () => false,
      takesHere: t => w.S.takes.filter(x => x.target === t),
      discardTakes: t => {
        const mine = w.S.takes.filter(x => x.target === t)
        w.log.push('discard:' + t)
        w.S.takes = w.S.takes.filter(x => x.target !== t)
        if (w.S.recording?.target === t) w.S.recording = null
        return mine.length > 0
      },
      notify: () => {},
      hfStop: why => {
        w.log.push('stop:' + why)
        w.hf.on = false
      },
      consume: () => w.consumed++,
      HTMLElement: FakeEl,
      document: w.document,
      COMPOSER: '[data-composer-target]',
      targetOf: el => el.target || 'main',
      pendingFor: () => [],
      hfUnsent: new Set()
    }
    const f = new Function('env', `with (env) { ${hfEscSrc}; ${onSendKeysSrc}; return onSendKeys }`)
    w.keys = f(new Proxy(env, { has: () => true, get: (o, k) => (k in o ? o[k] : k === Symbol.unscopables ? undefined : globalThis[k]) }))
    w.esc = (where = 'box') =>
      w.keys({ key: 'Escape', target: where === 'body' ? body : new FakeEl({ isContentEditable: true, inComposer: true, target: where === 'box' ? 'main' : where }) })
    return w
  }
  {
    const w = world({ takes: [take({ hf: true })] })
    w.esc()
    eq('Esc #1 (a take is recording): the take is discarded, hands-free stays on', [w.log, w.hf.on, w.hf.escArmed, w.consumed], [['discard:main'], true, true, 1])
    eq('Esc #1: the rest of the sentence does not start a new take (hush until a pause)', w.hf.hush, true)
    eq('after Esc #1 the bar says what Esc does next', barModel({ target: 'main', takes: [], chat: A, hf: w.hf, prefs: P0 }).hf.esc, 'Esc again exits hands-free')
    w.esc()
    eq('Esc #2: exits hands-free without sending', [w.log, w.hf.on, w.consumed], [['discard:main', 'discard:main', 'stop:esc'], false, 2])
    w.esc()
    eq('Esc #3 (hands-free off, nothing pending): not swallowed (Hermes’s own Escape)', w.consumed, 2)
  }
  {
    const w = world()
    w.esc()
    eq('Esc with no current take: exits hands-free at once', [w.log.at(-1), w.hf.on], ['stop:esc', false])
  }
  {
    const w = world({ takes: [take({ hf: true, state: 'processing' })] })
    w.esc()
    eq('Esc #1 while a take is still transcribing: that take is cancelled, still listening', [w.log, w.hf.on], [['discard:main'], true])
  }
  {
    const w = world({ speech: { text: 'x' } })
    w.esc()
    eq('Esc while a reply is read out: only stops the reply', [w.log, w.hf.on, w.consumed], [['hush'], true, 1])
  }
  {
    const w = world()
    w.esc('body')
    eq('Esc with nothing focused (the page) reaches hands-free too', [w.log.at(-1), w.consumed], ['stop:esc', 1])
  }
  {
    const w = world({ on: false })
    w.esc('body')
    w.esc()
    eq('hands-free off: Escape on the page / in a composer with nothing pending is not swallowed', w.consumed, 0)
  }
  {
    const w = world()
    w.esc('tile:sB')
    eq('Escape in another composer: hands-free (in main) is left alone, nothing swallowed', [w.log.filter(x => !x.startsWith('discard:tile:sB')), w.hf.on, w.consumed], [[], true, 0])
  }
}
has('a new hands-free take disarms Escape (Esc cancels the new take first)', /hf\.escArmed = false[^\n]*\n\s*startTake\(hf\.target, false, \{ hf: true \}\)/)
has('hush: after Escape, a new take waits for a pause', /if \(hf\.hush\) \{\s*if \(hf\.vad\.silMs\(\) < HF\.endMs\) return/)
has('start and stop reset the Escape state', /hf\.escArmed = false\s*hf\.hush = false\s*hf\.vad = createVad/)
eq('wiring: the old separate hands-free row is gone', /\bhfRow\b/.test(orig), false)
has('the bar render: hands-free bar replaces the take rows', /children: \[offRow, hfNoteRow, hfBar \|\| bar, \.\.\.sendRows, \.\.\.awayRows\]/)
has('composer mic CSS is per composer, not window-wide', /\[data-lw-st="recording"\] button\[data-lw-mic\]\{color:#ef4444/)
eq('wiring: no window-wide mic state selector left', /html\[data-lw="(recording|busy|hf)"\] button\[data-lw-mic\]/.test(orig), false)
has('reduced motion / animations off cover the bar', /\.lw-txt,\.lw-hftxt,\.lw-hfbar\{transition:none\}/)

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
