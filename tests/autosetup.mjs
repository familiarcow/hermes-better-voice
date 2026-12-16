// Auto-setup tests: the real duckStateFor() / autoSetupWanted() from desktop/plugin.js. Flipping "Lower other audio"
// ON opens the setup chat only when the helper is missing on a split setup; every state that needs the user is
// flagged attn with a one-line hint.
// Usage: node tests/autosetup.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let src = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
src = src.replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
src = src.replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
src = src.replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
const dir = mkdtempSync(join(tmpdir(), 'bv-autosetup-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const { duckStateFor, autoSetupWanted } = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)

let ok = true
const check = (name, cond, extra = '') => {
  ok &&= !!cond
  console.log(cond ? 'PASS' : 'FAIL', name, extra)
}
const helper = (version, token_ok) => ({ version, holding: false, token_ok })
const cases = [
  // name, info, seen, expected action, auto-open?, attn?
  ['split, helper missing', { mode: 'none', helper: null, local: false, where: 'remote' }, false, 'setup', true, true],
  ['split, helper seen before but silent', { mode: 'none', helper: null, local: false, where: 'remote' }, true, 'repair', false, true],
  ['split, wrong key', { mode: 'none', helper: helper('1.0', false), local: false, where: 'remote' }, false, 'repair', false, true],
  ['helper connected', { mode: 'helper', helper: helper('1.0', true), local: false, where: 'remote' }, true, 'remove', false, false],
  ['helper outdated', { mode: 'helper', helper: helper('0.9', true), local: false, where: 'remote' }, true, 'update', false, true],
  ['same computer', { mode: 'gateway', helper: null, local: true, where: 'local', gateway: { supported: true } }, false, null, false, false],
  ['same computer, gateway not restarted', { mode: 'none', helper: null, local: true, where: 'local', gateway: null }, false, null, false, false],
  // location unknown: the helper row is hidden, so flipping the toggle must never open a setup chat
  ['unknown location, helper missing', { mode: 'none', helper: null, local: false, where: 'unknown' }, false, 'setup', false, true]
]
for (const [name, info, seen, action, auto, attn] of cases) {
  const st = duckStateFor(info, seen)
  check(`${name}: action`, st.action === action, `(${st.action})`)
  check(`${name}: auto-open`, autoSetupWanted(info, seen) === auto)
  check(`${name}: attention`, !!st.attn === attn)
  if (attn) check(`${name}: one-line hint`, /^Click (Set up|Update|Repair), press Enter in the chat that opens, then approve$/.test(st.hint), st.hint)
}
check('setup hint text', duckStateFor({ mode: 'none', helper: null }, false).hint === 'Click Set up, press Enter in the chat that opens, then approve')

// the toggle wiring: auto-open lives in the toggle's onChange path only, never in DuckStatus's mount/poll
const full = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
check('toggle calls onDuckToggle', /onChange: on => onDuckToggle\(on\)/.test(full))
const status = full.slice(full.indexOf('function DuckAudioRow()'), full.indexOf('function DuckLevel()'))
check('found the DuckAudioRow/DuckStatus source', status.length > 500)
check('DuckStatus never auto-opens', !/autoSetupWanted|openSetupChat\('setup'\)/.test(status))
check('onDuckToggle only opens setup', /autoSetupWanted\(info, storageFlag\('duckHelperSeen'\)\)\) await openSetupChat\('setup'\)/.test(full))

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
