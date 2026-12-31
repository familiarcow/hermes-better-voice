// Chat switching + per-agent readiness (desktop/plugin.js): scopeHealth (readiness cached per (connection, profile)),
// sameChat / takeFate / maySend (what a chat change does to each take state), missingText (the inline row), plus a
// wiring lint so the guards that use them stay in place.
// Usage: node tests/chatswitch.mjs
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
const dir = mkdtempSync(join(tmpdir(), 'bv-chatswitch-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const { scopeHealth, scopeKeyOf, sameChat, takeFate, maySend, missingText } = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)

let ok = true
const eq = (name, got, want) => {
  const pass = JSON.stringify(got) === JSON.stringify(want)
  ok &&= pass
  console.log(pass ? 'PASS' : 'FAIL', name, pass ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
}

// ── per-scope readiness ──
const main = scopeKeyOf('local', 'default')
const near = scopeKeyOf('local', 'near-bot')
const remote = scopeKeyOf('tailnet-1', 'default')
const h = scopeHealth()
eq('never-checked scope is not ready (fail closed)', [h.ready(main), h.known(main)], [false, false])
h.record(main, { ok: true })
eq('main ready after ok', h.ready(main), true)
eq('another profile is NOT ready just because main is', h.ready(near), false)
eq('same profile on another connection is a different scope', [h.ready(remote), h.known(remote)], [false, false])
h.record(near, null, new Error('404: Not Found'))
eq('404 marks the scope missing + not ready', [h.ready(near), h.get(near).missing], [false, true])
eq('main unaffected by near-bot 404', h.ready(main), true)
h.record(main, null, new Error('fetch failed'))
eq('one transient error keeps a ready scope', h.ready(main), true)
h.record(main, null, new Error('ECONNREFUSED'))
eq('two transient errors in a row: not ready', h.ready(main), false)
h.record(main, { ok: true })
eq('recovers on the next ok', [h.ready(main), h.get(main).fails], [true, 0])
h.record(main, null, 'Plugin not found')
eq('a "not found" string is definitive at once', [h.ready(main), h.get(main).missing], [false, true])
h.record(near, { ok: true })
eq('plugin installed later for near-bot: ready, no longer missing', [h.ready(near), h.get(near).missing], [true, false])
eq('/health ok:false = reachable but not ready', h.record(remote, { ok: false }), { healthy: false, missing: false, fails: 1 })

// ── chat identity ──
const A = { stored: 'sA', addr: 'rA' }
const B = { stored: 'sB', addr: 'rB' }
const fresh = { stored: null, addr: null }
eq('same stored id = same chat', sameChat(A, { stored: 'sA', addr: 'rA2' }), true)
eq('runtime id appearing later is not a switch', sameChat({ stored: 'sA', addr: null }, A), true)
eq('different chats', sameChat(A, B), false)
eq('fresh draft vs fresh draft', sameChat(fresh, fresh), true)
eq('fresh draft vs a chat', sameChat(fresh, A), false)
eq('runtime-only ids compare by runtime id', sameChat({ addr: 'r1' }, { addr: 'r1' }), true)

// ── chat switch during each state ──
const take = (state, chat = A) => ({ ...chat, state, aborted: false })
eq('recording, chat switched → discard', takeFate(take('recording'), B), 'discard')
eq('transcribing, chat switched → detach (no send)', takeFate(take('processing'), B), 'detach')
eq('ready/landing, chat switched → detach', [takeFate(take('ready'), B), takeFate(take('inserting'), B)], ['detach', 'detach'])
eq('same chat → keep', [takeFate(take('recording'), A), takeFate(take('processing'), A)], ['keep', 'keep'])
eq('tile closed while recording → discard even if ids match', takeFate(take('recording'), A, true), 'discard')
eq('already aborted take untouched', takeFate({ ...take('recording'), aborted: true }, B), 'keep')
eq('finished/failed takes untouched', [takeFate(take('inserted'), B), takeFate(take('failed'), B)], ['keep', 'keep'])
eq('fresh-draft recording, user opens a chat → discard', takeFate(take('recording', fresh), A), 'discard')

// ── sends ──
eq('auto-send into its own focused chat', maySend(A, A), true)
eq('never send into the newly focused chat', maySend(A, B), false)
eq('a detached take never sends, even back in its chat', maySend(A, A, true), false)

// ── inline row ──
eq('names the profile and the fix', missingText('near-bot'),
  "Better Voice isn't on for the near-bot profile. Turn it on for that profile in Capabilities → Plugins, or where Hermes runs: hermes -p near-bot plugins enable better-voice (not installed there yet: hermes -p near-bot plugins install FamiliarCow/hermes-better-voice --enable)")
eq('unknown profile: no name, no -p', [missingText('').startsWith("Better Voice isn't on for this profile."), missingText('').includes('-p')], [true, false])

// ── wiring lint: the guards that keep a failed/switched take from sending or landing in the wrong chat ──
const has = (name, re) => eq(`wiring: ${name}`, re.test(orig), true)
has('first /takes failure goes through startFailed', /catch \(e\) \{[\s\S]{0,200}startFailed\(t, e\)/)
has('404 at start ends the take as missing (no insert/no send)', /NOT_FOUND\.test[\s\S]{0,240}endTake\(t, 'missing'\)/)
has('pump pauses while another agent is focused', /const pump = async t => \{[\s\S]{0,200}t\.scope !== scopeNow\(\)\.key/)
has('poll pauses while another agent is focused', /if \(t\.scope !== scopeNow\(\)\.key\) continue/)
has('sendNow refuses a chat that is not focused', /maySend\(\{ stored, addr \}, chatNow\(\)\)\) return/)
// (send-after-switch: a detached take is auto-sent only when its send was armed at the switch; tests/sendaway.mjs)
has('auto-send skips detached takes not armed at the switch', /t\.restored \|\| t\.edited \|\| \(t\.detached && !t\.away\)\) continue/)
has('detached insert is addressed (never the active composer)', /t\.detached \? sidOf\(t\.addr\) : t\.addr/)
has('readiness is per scope (no global health flag writes)', /S\.healthy = !!h\?\.healthy/)
eq('wiring: S.healthy is only written by syncScope + dispose', (orig.match(/S\.healthy = /g) || []).length, 2)
has('focus atoms are listened to', /a\.listen\(onFocusChange\)/)
has('listeners removed on dispose', /for \(const off of unlisten\.splice\(0\)\) off\?\.\(\)/)
has('no toast for the not-set-up case (inline row)', /missingText\(sc\.profile/)

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
