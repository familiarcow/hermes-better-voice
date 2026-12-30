// Send after a chat switch (desktop/plugin.js): a scheduled auto-send keeps its schedule and goes to the chat it was
// dictated in, never the newly focused one. Covers fireAction (what a countdown does at 0), deliverAway (visible
// surface → composer.submit; else prompt.submit on that chat's backend, queued; busy retry; fallbacks), routeFor,
// joinDraft, the row text, plus a wiring lint for the guards.
// Usage: node tests/sendaway.mjs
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
const dir = mkdtempSync(join(tmpdir(), 'bv-sendaway-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const { fireAction, deliverAway, routeFor, joinDraft, awayMissText, SESSION_BUSY } = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)

let ok = true
const eq = (name, got, want) => {
  const pass = JSON.stringify(got) === JSON.stringify(want)
  ok &&= pass
  console.log(pass ? 'PASS' : 'FAIL', name, pass ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
}

const A = { stored: 'sA', addr: 'rA' } // the chat the take was dictated in
const B = { stored: 'sB', addr: 'rB' } // the chat Tyler switched to
const ownerA = { connectionId: 'local', profile: 'default' }
const routeA = { connectionId: 'local', mode: 'local', profile: 'default', targetProfile: 'default' }

// A fake Hermes Desktop: drafts per stored id, which ids a visible surface shows, and a gateway script.
function fakeIo({ drafts = { sA: 'hello there' }, visible = [], gateway = [], routes = [routeA], clock = { t: 0 } } = {}) {
  const calls = []
  const io = {
    getDraft: async id => (calls.push(['getDraft', id]), id in drafts ? drafts[id] : null),
    submitVisible: (id, text) => (calls.push(['submit', id, text]), visible.includes(id)),
    clearVisible: async id => (calls.push(['setDraft', id, '']), true),
    route: async owner => (calls.push(['route', owner?.profile]), routeFor(routes, owner)),
    request: async (route, method, params) => {
      calls.push(['request', route.profile, method, params])
      const next = gateway.shift()
      if (next instanceof Error) throw next
      return next ?? { status: 'started' }
    },
    now: () => clock.t,
    sleep: async ms => {
      calls.push(['sleep', ms])
      clock.t += ms
    }
  }
  return { io, calls }
}
const ids = calls => calls.filter(c => ['getDraft', 'submit', 'setDraft'].includes(c[0])).map(c => c[1])
const sentTo = calls => calls.filter(c => c[0] === 'request').map(c => c[3].session_id)
const job = (extra = {}) => ({ addr: 'rA', stored: 'sA', owner: ownerA, extra: [], mustInclude: 'hello there', ...extra })

// ── the countdown at 0 ──
eq('focused chat → send here (sendNow, unchanged)', fireAction(A, A), 'here')
eq('switched away → send to its own chat', fireAction(A, B), 'away')
eq('never "here" for the newly focused chat', fireAction(A, B) !== 'here', true)
eq('recording in the same chat area holds the send', fireAction(A, A, { recording: true }), 'hold')
eq('recording in the NEW chat does not delay the away send (on schedule)', fireAction(A, B, { recording: true }), 'away')
eq('a later take for the away chat still transcribing → wait for it', fireAction(A, B, { pending: 1 }), 'wait')
eq('fresh-draft countdown vs a chat → away (checkChat cancels it first: no session to address)', fireAction({ stored: null, addr: null }, B), 'away')

// schedule: a 3 s countdown, switch after 1 tick — it still fires after 3 ticks + 1, to chat A
{
  const delay = 3
  let left = delay
  let focused = A
  const fired = []
  for (let tick = 0; tick <= delay + 1; tick++) {
    if (tick === 1) focused = B // Tyler switches chats mid-countdown
    if (left <= 0) {
      fired.push([tick, fireAction(A, focused)])
      break
    }
    left--
  }
  eq('switch during countdown: fires on the original schedule, as an away send', fired, [[3, 'away']])
}

// ── delivery paths ──
{
  const { io, calls } = fakeIo({ visible: ['sA'] })
  const r = await deliverAway(job(), io)
  eq('visible surface (tile side by side) → composer.submit to that chat', [r.how, calls.find(c => c[0] === 'submit')], ['visible', ['submit', 'sA', 'hello there']])
  eq('visible path clears that chat\'s draft (submit leaves it)', calls.some(c => c[0] === 'setDraft' && c[1] === 'sA'), true)
  eq('visible path makes no gateway request', sentTo(calls), [])
}
{
  const { io, calls } = fakeIo()
  const r = await deliverAway(job(), io)
  const req = calls.find(c => c[0] === 'request')
  eq('not on screen → prompt.submit on its own backend', [r.how, req?.[1], req?.[2]], ['gateway', 'default', 'prompt.submit'])
  eq('gateway send is addressed to the original runtime session, queued (never interrupts a reply)', req?.[3], { session_id: 'rA', text: 'hello there', queued: true })
  eq('gateway result carries the draft text to clear on return', r.base, 'hello there')
  eq('never addresses the newly focused chat (any verb)', [...ids(calls), ...sentTo(calls)].every(x => x === 'sA' || x === 'rA'), true)
}
{
  const { io, calls } = fakeIo({ drafts: { sA: 'first part' } })
  const r = await deliverAway(job({ extra: ['landed while away'], mustInclude: 'landed while away' }), io)
  eq('dictation that landed while away is sent with the draft', [r.how, calls.find(c => c[0] === 'request')?.[3].text], ['gateway', 'first part\n\nlanded while away'])
}

// ── busy: the agent is still replying ──
{
  const clock = { t: 0 }
  const { io, calls } = fakeIo({ clock, gateway: [new Error('session busy'), new Error('4009: session busy'), { status: 'queued' }] })
  const r = await deliverAway(job(), io)
  eq('busy (settle race) → retried until taken; the text is never dropped', [r.how, sentTo(calls).length, calls.filter(c => c[0] === 'sleep').length], ['gateway', 3, 2])
}
{
  const clock = { t: 0 }
  const gw = Array.from({ length: 500 }, () => new Error('session busy'))
  const { io } = fakeIo({ clock, gateway: gw })
  const r = await deliverAway(job({ busyMs: 5000 }), io)
  eq('busy past the deadline → fallback (stays in the draft)', r.how, 'fallback')
}
eq('busy matcher', ['session busy', 'session_busy', '4009', 'Session not found'].map(s => SESSION_BUSY.test(s)), [true, true, true, false])

// ── failures → fallback (text in that chat's draft + one row) ──
{
  const { io, calls } = fakeIo({ gateway: [new Error('4001: Session not found')] })
  const r = await deliverAway(job(), io)
  eq('runtime session reaped → fallback, one attempt', [r.how, sentTo(calls).length], ['fallback', 1])
}
{
  const { io, calls } = fakeIo({ routes: [] })
  eq('no route for its owner → fallback, nothing sent', [(await deliverAway(job(), io)).how, sentTo(calls)], ['fallback', []])
}
{
  const { io, calls } = fakeIo()
  eq('no runtime id (only a stored id) and not on screen → fallback', [(await deliverAway(job({ addr: null }), io)).how, sentTo(calls)], ['fallback', []])
}
{
  const { io, calls } = fakeIo({ gateway: [new Error('request timed out after 30000ms')] })
  const r = await deliverAway(job(), io)
  eq('no answer in time → "unknown", never resent (no duplicate turn)', [r.how, sentTo(calls).length], ['unknown', 1])
}
{
  const { io, calls } = fakeIo({ drafts: { sA: 'old text' } })
  const r = await deliverAway(job({ mustInclude: 'hello there' }), io)
  eq('stash lags the editor (dictated text missing) → fallback, nothing sent', [r.how, sentTo(calls)], ['fallback', []])
}
{
  const { io, calls } = fakeIo({ drafts: { sA: '   ' } })
  eq('empty draft → nothing sent', [(await deliverAway(job({ mustInclude: '' }), io)).how, sentTo(calls)], ['empty', []])
}
{
  const { io } = fakeIo()
  eq('fresh draft (no ids) → fallback', (await deliverAway(job({ addr: null, stored: null }), io)).how, 'fallback')
}

// ── helpers ──
eq('routeFor picks the owner\'s route', routeFor([routeA, { ...routeA, profile: 'near-bot' }], ownerA), routeA)
eq('routeFor: ambiguous → null (never guess a backend)', routeFor([routeA, { ...routeA }], ownerA), null)
eq('routeFor: no owner → null', routeFor([routeA], null), null)
eq('joinDraft', [joinDraft('a  \n', ['b ', '']), joinDraft('', ['x']), joinDraft('only', [])], ['a\n\nb', 'x', 'only'])
eq('fallback row text', awayMissText('Trip plans'), "Your message to Trip plans wasn't sent — it's in that chat's draft")
eq('fallback row text without a title', awayMissText(''), "Your message to that chat wasn't sent — it's in that chat's draft")

// ── wiring lint ──
const has = (name, re) => eq(`wiring: ${name}`, re.test(orig), true)
has('countdown at 0 asks fireAction, away → sendAway', /fireAction\(cd, chatNow\(\)[\s\S]{0,1200}if \(act === 'away'\) return sendAway\(cd\)/)
has('chat switch no longer cancels countdowns of the old chat', /otherwise it keeps its schedule and is sent to its own chat/)
eq('wiring: no countdown cancel on !maySend', /if \(!maySend\(cd, now\)\) cancelCountdown/.test(orig), false)
has('switch keeps a transcribing take armed only when auto-send is on', /t\.away = autoOn\(t\) && !t\.restored && !t\.edited/)
// (hands-free) push-to-talk takes still follow the Auto-send setting; hands-free takes their own pause
has('autoOn: push-to-talk = Auto-send', /const autoOn = t => \(t\.hf \? [^:]+: !!P\(\)\.autoSend \|\| !!t\.hfCarry\)/)
has('armed away takes are auto-sent when they land', /t\.restored \|\| t\.edited \|\| \(t\.detached && !t\.away\)\) continue/)
has('unmounted away take parks on its countdown', /if \(t\.away && autoOn\(t\) && !sameChat\(t, chatNow\(\)\)\) \{[\s\S]{0,300}parkAway\(t\)/)
has('cancel while away: ✕ cancels the countdown', /awayRow\('away-' \+ cd\.key, cd, [\s\S]{0,80}\(\) => cancelCountdown\(cd\.key\)\)/)
has('cancel puts parked dictation back into its draft (unsent)', /const cancelCountdown = key => \{[\s\S]{0,200}unpark\(cd\.extra\.splice\(0\), false\)/)
has('failed away send: text back to the draft + one row', /unpark\(extra, false\)[\s\S]{0,120}awayMiss = \{ text: awayMissText/)
has('gateway path uses host.requestProfile', /request: \(route, method, params\) => host\.requestProfile\(route, method, params\)/)
has('visible path uses host.composer.submit', /submitVisible: \(id, text\) => host\.composer\.submit\(id, text\)/)
has('away chat backend retained while pending', /host\.retainProfile\(r\)/)
has('Open chat only when host.openSession exists', /typeof host\.openSession === 'function'/)
has('sendNow still refuses a chat that is not focused', /maySend\(\{ stored, addr \}, chatNow\(\)\)\) return/)
has('a still-recording take is still discarded on switch', /if \(fate === 'discard'\) \{\s*endTake\(t, 'switch'\)/)
eq('wiring: no toast for away sends', /toast\([^)]*(another chat|wasn't sent)/.test(orig), false)

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
