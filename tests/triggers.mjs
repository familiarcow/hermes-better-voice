// Second hold-to-talk trigger: pref validation (same rules as `trigger`, null by default, never a duplicate of
// `trigger`), which trigger a key/mouse event matches, and the Hold delay description.
// Pure functions from the real desktop/plugin.js, loaded under plain Node with the SDK/React imports stubbed.
// Usage: node tests/triggers.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let src = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
src = src.replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
src = src.replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
src = src.replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
src += '\nexport { sanitize as __sanitize, keyTriggerFor as __keyTriggerFor, mouseTriggerFor as __mouseTriggerFor, holdDelayDescription as __holdDesc }\n'
const dir = mkdtempSync(join(tmpdir(), 'bv-triggers-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const m = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)
const sanitize = m.__sanitize
const keyFor = m.__keyTriggerFor
const mouseFor = m.__mouseTriggerFor
const holdDesc = m.__holdDesc

let ok = true
const check = (name, cond, extra = '') => {
  ok &&= !!cond
  console.log(cond ? 'PASS' : 'FAIL', name, extra)
}
const J = JSON.stringify
const key = (code, mods = {}) => ({ code, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...mods })

// ── sanitize ──
check('default trigger2 is null', sanitize({}).trigger2 === null)
check('default trigger is Space', J(sanitize({}).trigger) === J({ kind: 'key', code: 'Space' }))
check('valid key trigger2 kept', J(sanitize({ trigger2: { kind: 'key', code: 'AltRight' } }).trigger2) === J({ kind: 'key', code: 'AltRight' }))
check('valid mouse trigger2 kept (string button normalized)', J(sanitize({ trigger2: { kind: 'mouse', button: '1' } }).trigger2) === J({ kind: 'mouse', button: 1 }))
for (const code of ['KeyA', 'Digit1', 'Enter', 'Tab', 'Backspace', 'Escape', 'ShiftLeft', 'CapsLock'])
  check(`trigger2 rejects ${code}`, sanitize({ trigger2: { kind: 'key', code } }).trigger2 === null)
for (const button of [0, 2, 16, -1, 1.5])
  check(`trigger2 rejects mouse button ${button}`, sanitize({ trigger2: { kind: 'mouse', button } }).trigger2 === null)
check('trigger2 rejects junk', sanitize({ trigger2: 'Space' }).trigger2 === null && sanitize({ trigger2: 42 }).trigger2 === null)
check('trigger2 equal to trigger is dropped', sanitize({ trigger2: { kind: 'key', code: 'Space' } }).trigger2 === null)
check(
  'trigger2 equal to a non-default trigger is dropped',
  sanitize({ trigger: { kind: 'mouse', button: 3 }, trigger2: { kind: 'mouse', button: 3 } }).trigger2 === null
)
check(
  'invalid trigger falls back to Space, so a Space trigger2 is dropped',
  sanitize({ trigger: { kind: 'key', code: 'KeyA' }, trigger2: { kind: 'key', code: 'Space' } }).trigger2 === null
)
check('sanitize is idempotent', (() => {
  const once = sanitize({ trigger2: { kind: 'mouse', button: 4 } })
  return J(sanitize(once)) === J(once)
})())

// ── which trigger an event matches ──
const p1 = sanitize({})
const p2 = sanitize({ trigger2: { kind: 'key', code: 'AltRight' } })
const pm = sanitize({ trigger: { kind: 'key', code: 'F13' }, trigger2: { kind: 'mouse', button: 1 } })
check('Space matches trigger', keyFor(p2, key('Space'))?.code === 'Space')
check('Right Option matches trigger2', keyFor(p2, key('AltRight', { altKey: true }))?.code === 'AltRight')
check('Right Option ignored when trigger2 unset', keyFor(p1, key('AltRight', { altKey: true })) === null)
check('Shift+Space is not a hold', keyFor(p2, key('Space', { shiftKey: true })) === null)
check('Cmd+Right Option is a shortcut, not a hold', keyFor(p2, key('AltRight', { altKey: true, metaKey: true })) === null)
check('other keys match nothing', keyFor(p2, key('KeyA')) === null)
check('middle button matches mouse trigger2', mouseFor(pm, 1)?.button === 1)
check('back button matches nothing', mouseFor(pm, 3) === null)
check('no mouse trigger: middle matches nothing', mouseFor(p2, 1) === null)
check('key trigger F13 still matches with a mouse trigger2', keyFor(pm, key('F13'))?.code === 'F13')

// ── Hold delay description ──
check('one trigger, Space: unchanged text', holdDesc(p1) === 'How long to hold Space or the mic before recording starts (+100 ms when the composer has text).')
check('one trigger, F13: unchanged text', holdDesc(sanitize({ trigger: { kind: 'key', code: 'F13' } })) === 'How long to hold F13 or the mic before recording starts.')
const d2 = holdDesc(sanitize({ trigger2: { kind: 'mouse', button: 1 } }))
check('two triggers incl. Space: names both + Space rule', d2 === 'How long to hold Space, Middle mouse button or the mic before recording starts (Space: +100 ms when the composer has text).', d2)
const d3 = holdDesc(pm)
check('two triggers, no Space: names both, no Space rule', d3 === 'How long to hold F13, Middle mouse button or the mic before recording starts.', d3)

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
