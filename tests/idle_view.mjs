// Settings → Engines → "Unload when idle": the real idleView()/IDLE_CHOICES from desktop/plugin.js on sample reports.
// Usage: node tests/idle_view.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let src = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
src = src.replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
src = src.replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
src = src.replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
const dir = mkdtempSync(join(tmpdir(), 'bv-idle-view-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const { idleView, IDLE_CHOICES } = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)

let ok = true
const check = (name, cond, extra = '') => {
  ok &&= !!cond
  console.log(cond ? 'PASS' : 'FAIL', name, extra)
}

check('choices: 5 / 10 / 30 min / Keep loaded (ids are what POST /engines takes)',
  JSON.stringify(IDLE_CHOICES.map(c => c.id)) === '["5","10","30","0"]' && IDLE_CHOICES[3].label === 'Keep loaded')
check('no report.idle (older gateway) -> no row', idleView({}) === null && idleView(null) === null)
let v = idleView({ idle: { saved: 10, effective: 10, from_config: [] } })
check('default 10 min, no note', v.value === '10' && v.note === '', JSON.stringify(v))
v = idleView({ idle: { saved: 0, effective: 0, from_config: [] } })
check('Keep loaded saved -> "0"', v.value === '0' && v.note === '', JSON.stringify(v))
v = idleView({ idle: { saved: 7, effective: 7, from_config: [] } })
check('an unknown saved value shows the default', v.value === '10')
v = idleView({ idle: { saved: 10, effective: 3, from_config: ['idle_unload_minutes=3'] } })
check('config default (nothing saved): informational note, nothing selected so any pick saves', v.value === '' &&
  v.note === 'Using stt.better_voice.idle_unload_minutes=3 from your Hermes config (they unload after 3 min) until you pick here.', v.note)
check('never says config wins', !/wins|Remove that line/.test(v.note))
v = idleView({ idle: { saved: 10, effective: 0, from_config: ['idle_unload_minutes=0'] } })
check('config default 0 -> "they stay loaded"', v.note.includes('they stay loaded'), v.note)
v = idleView({ idle: { saved: 30, effective: 30, from_config: [], config_ignored: ['idle_unload_minutes=3'] } })
check('saved 30 beats config: 30 selected, no note', v.value === '30' && v.note === '', JSON.stringify(v))
console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
