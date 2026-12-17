// Settings cleanup: the real classifyGateway() / duckRowKind() / createDucker().resolve() (where the gateway runs, so
// the audio-helper row only appears for a split setup), streamView() (Transcribe while recording) and engineView()'s
// same-computer wording, all from desktop/plugin.js.
// Usage: node tests/settings2.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let src = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
src = src.replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
src = src.replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
src = src.replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
const dir = mkdtempSync(join(tmpdir(), 'bv-settings2-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const { classifyGateway, duckRowKind, createDucker, streamView, STREAM_CHOICES, engineView, isDictationItemLike, isHudSearch, isSettingsStorageKey } = await import(
  pathToFileURL(join(dir, 'plugin.mjs')).href
)

let ok = true
const check = (name, cond, extra = '') => {
  ok &&= !!cond
  console.log(cond ? 'PASS' : 'FAIL', name, extra)
}

// ── 1. where the gateway runs ──
const rows = [
  { id: 'a', kind: 'url', url: 'http://127.0.0.1:8642', primary: true },
  { id: 'b', kind: 'url', url: 'https://hermes.tail1234.ts.net' },
  { id: 'c', kind: 'ssh', host: 'studio.local' },
  { id: 'd', kind: 'ssh', host: 'localhost' },
  { id: 'e', kind: 'local' },
  { id: 'f', kind: 'url', url: 'not a url' },
  { id: 'g', kind: 'weird' },
  { id: 'h', kind: 'url', url: 'http://[::1]:9000' }
]
for (const [id, rs, want] of [
  ['local', null, 'local'],
  ['a', rows, 'local'],
  ['b', rows, 'remote'],
  ['c', rows, 'remote'],
  ['d', rows, 'local'],
  ['e', rows, 'local'],
  ['f', rows, 'unknown'],
  ['g', rows, 'unknown'],
  ['h', rows, 'local'],
  [null, rows, 'local'], // no active id: the primary row
  ['zzz', rows, 'unknown'], // active id not in the list
  ['b', null, 'unknown'], // host has no connections()
  [null, [], 'unknown']
])
  check(`classifyGateway(${id}) = ${want}`, classifyGateway(id, rs) === want, classifyGateway(id, rs))

// ── 2. which row sits under "Lower other audio" ──
const helper = ok => ({ version: '1.0', token_ok: ok })
for (const [name, info, want] of [
  ['still checking', null, null],
  ['same computer, works', { where: 'local', mode: 'gateway', gateway: { supported: true }, helper: null }, null],
  ['same computer, old helper still installed', { where: 'local', mode: 'helper', gateway: { supported: true }, helper: helper(true) }, null],
  ['same computer, routes missing (not restarted)', { where: 'local', mode: 'none', gateway: null, helper: null }, 'restart'],
  ['same computer via helper, routes missing', { where: 'local', mode: 'helper', gateway: null, helper: helper(true) }, null],
  ['unknown, nothing', { where: 'unknown', mode: 'none', gateway: null, helper: null }, null],
  ['unknown, helper connected', { where: 'unknown', mode: 'helper', gateway: null, helper: helper(true) }, null],
  ['another computer, helper missing', { where: 'remote', mode: 'none', gateway: null, helper: null }, 'helper'],
  ['another computer, helper connected', { where: 'remote', mode: 'helper', gateway: null, helper: helper(true) }, 'helper']
])
  check(`duckRowKind: ${name}`, duckRowKind(info) === want, duckRowKind(info))

// createDucker().resolve() maps isLocalGateway() true/false/null(or throw) to where
const ducker = local =>
  createDucker({
    helper: async () => {
      throw new TypeError('Failed to fetch')
    },
    gateway: async () => ({ supported: true }),
    isLocalGateway: local,
    enabled: () => true,
    level: () => 15,
    startDelayMs: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    now: () => 0
  })
for (const [name, fn, where, mode] of [
  ['true', async () => true, 'local', 'gateway'],
  ['false', async () => false, 'remote', 'none'],
  ['null', async () => null, 'unknown', 'none'],
  ['throws', async () => {
    throw new Error('x')
  }, 'unknown', 'none']
]) {
  const i = await ducker(fn).resolve(true)
  check(`resolve: isLocalGateway ${name} -> where ${where}, mode ${mode}`, i.where === where && i.mode === mode && i.local === (where === 'local'), JSON.stringify(i))
}

// ── 3. Transcribe while recording ──
check('choices: Automatic / On / Off', STREAM_CHOICES.map(c => c.label).join('/') === 'Automatic/On/Off')
check('no stream block (older gateway): no row', streamView({ kinds: {} }) === null && streamView(null) === null)
let v = streamView({ stream: { saved: 'auto', effective: true, auto: true, final_engine: 'mlx-whisper', from_config: [] } })
check('auto + mlx: Automatic, says on and why', v.value === 'auto' && v.effective && v.note === 'Automatic: on now, because the final engine is Whisper on the Apple GPU (mlx).', v.note)
v = streamView({ stream: { saved: 'auto', effective: false, auto: false, final_engine: 'faster-whisper', from_config: [] } })
check('auto + faster-whisper: says off', v.note.startsWith('Automatic: off now') && v.note.includes('faster-whisper'), v.note)
v = streamView({ stream: { saved: 'on', effective: true, auto: false, final_engine: 'faster-whisper', from_config: [] } })
check('On: no note', v.value === 'on' && v.note === '')
v = streamView({ stream: { saved: 'auto', effective: true, auto: true, final_engine: 'mlx-whisper', from_config: ['transcribe_while_recording=true'] } })
check('config default (nothing saved): informational note, nothing selected so any pick saves', v.value === '' &&
  v.note === 'Using stt.better_voice.transcribe_while_recording=true from your Hermes config (on) until you pick here.', v.note)
v = streamView({ stream: { saved: 'off', effective: false, auto: true, final_engine: 'mlx-whisper', from_config: [], config_ignored: ['transcribe_while_recording=true'] } })
check('saved Off beats config: Off selected, no config note', v.value === 'off' && v.note === '', JSON.stringify(v))
check('garbage saved value shows Automatic', streamView({ stream: { saved: 'x', from_config: [] } }).value === 'auto')

// ── 4. engine "add" wording: no "computer Hermes runs on" when it runs here ──
const rep = { kinds: { final: { options: [{ id: 'mlx-whisper:large-v3-turbo-q4', installed: false, supported: true, size: 4.6e8, command: 'python3 x --add final=mlx-whisper:large-v3-turbo-q4' }, { id: 'faster-whisper:large-v3-turbo', installed: true, supported: true }], recommended: 'faster-whisper:large-v3-turbo', saved: '', effective: 'faster-whisper:large-v3-turbo', from_config: [] } } }
check('same computer: "in Terminal"', engineView('final', rep, 'local').add.text.endsWith('Add it by running this in Terminal:'), engineView('final', rep, 'local').add.text)
check('another computer: says which computer', engineView('final', rep, 'remote').add.text.includes('on the computer Hermes runs on'))
check('unknown: says which computer', engineView('final', rep, 'unknown').add.text.includes('on the computer Hermes runs on'))
check('no where (old callers): says which computer', engineView('final', rep).add.text.includes('on the computer Hermes runs on'))

// ── 5. source checks: no split-setup wording outside the helper row ──
const full = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
const settings = full.slice(full.indexOf('// ── "Lower other audio" settings'), full.indexOf('// the settings registry is keyed'))
const helperRow = settings.slice(settings.indexOf('function DuckAudioRow()'), settings.indexOf('function DuckLevel()'))
const rest = settings.replace(helperRow, '').replace(/^\s*\/\/.*$/gm, '')
const visible = [...rest.matchAll(/(['"`])((?:(?!\1)[^\\]|\\.)*)\1/g)].map(m => m[2]).filter(t => / /.test(t))
const jargon = visible.filter(t => /gateway|server|helper|Hermes computer|another computer/i.test(t) && !/^(Set up|Update|Repair|Remove) the Better Voice audio helper/.test(t) && !/not the Hermes server|better-voice-helper skill/.test(t)) // the setup chat request: only sent for a split setup
check('no gateway/server/helper wording in settings text outside the helper row', jargon.length === 0, JSON.stringify(jargon))
check('helper row only rendered via DuckAudioRow', (settings.match(/jsx\(DuckStatus/g) || []).length === 1 && helperRow.includes("kind !== 'helper') return null"))
check('Engines picks up the gateway location', /gatewayWhere\(\)\.then\(w => alive && setWhere\(w\)\)/.test(settings))
check('stream row posts transcribe_while_recording', /onPick\('transcribe_while_recording', v\)/.test(settings))

// ── 6. HUD mode ──
for (const [role, text, want] of [
  ['menuitemcheckbox', 'Voice dictation', true],
  ['menuitemcheckbox', ' Stop dictation ', true],
  ['menuitemcheckbox', 'Transcribing dictation', true],
  ['menuitem', 'Voice dictation', true],
  ['menuitemcheckbox', 'Speak replies', false],
  ['menuitemcheckbox', 'Turn off dictation', false],
  ['button', 'Voice dictation', false],
  [null, null, false]
])
  check(`dictation menu row: ${role} "${text}" -> ${want}`, isDictationItemLike(role, text) === want)
check('HUD window detected from ?win=hud', isHudSearch('?win=hud') && isHudSearch('?shell=redesign&win=hud'))
check('other windows are not the HUD', !isHudSearch('') && !isHudSearch('?win=main') && !isHudSearch(undefined) && !isHudSearch('?win=hudx'))
check('own settings key recognised', isSettingsStorageKey('hermes.plugin.better-voice.settings') && isSettingsStorageKey('hermes.plugin.bv2.settings'))
check('other keys ignored', !isSettingsStorageKey('hermes.plugin.better-voice.clientId') && !isSettingsStorageKey('hermes.plugin.a.b.settings') &&
  !isSettingsStorageKey('settings') && !isSettingsStorageKey(null))
const onClickSrc = full.slice(full.indexOf('const onClick = e => {'), full.indexOf('const onBlur = () =>'))
check('menu row handled before the mic button, and eaten', onClickSrc.indexOf('dictItem(e)') > 0 && onClickSrc.indexOf('dictItem(e)') < onClickSrc.indexOf('micBtn(e)') && /if \(di\) \{\s*eat\(e\)/.test(onClickSrc))
check('menu row only when its menu was opened from a composer', /trig && trig\.closest\(COMPOSER\) \? \{ it, trig \} : null/.test(full))
check('Space in an open menu never starts a hold', /\[role="menu"\], \[role="listbox"\]'\)\) return/.test(full))
check('HUD skips the "from your last session" notice', /if \(!IS_HUD\) announceOrphans\(\)/.test(full))
check('settings from another window apply live', /ctx\.addEventListener\(window, 'storage'/.test(full) && /applyPrefs\(next\)/.test(full))
check('recording colour on the menu row', /html\[data-lw="recording"\] \[data-lw-dict\]\{color:#ef4444/.test(full))

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
