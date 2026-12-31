// Settings → Version: the real updateView() from desktop/plugin.js. Usage: node tests/updates.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let src = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
src = src.replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
src = src.replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
src = src.replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
const dir = mkdtempSync(join(tmpdir(), 'bv-updates-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const { updateView } = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)

let ok = true
const check = (name, cond, extra = '') => {
  ok &&= !!cond
  console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : extra)
}
const h = (version, installed = version, available = null) => ({ version, update: { installed, available } })
const view = (health, where) => updateView(health, where, '1.2.0')
const yaml = readFileSync(join(root, 'plugin.yaml'), 'utf8').match(/^version:\s*["']?([\d.]+)/m)[1]
check('APP_VERSION matches plugin.yaml', src.includes(`const APP_VERSION = '${yaml}'`), yaml)
for (const [name, x] of [['no reply', null], ['reply without a version', { ok: true }], ['older gateway, same version', { version: '1.2.0' }], ['not checked yet', h('1.2.0')]])
  check(`${name}: nothing to do, no "up to date" claim`, !view(x).attn && !/up to date/.test(view(x).text), JSON.stringify(view(x)))
check('checked and current', /up to date/.test(view(h('1.2.0', '1.2.0', false)).text) && !view(h('1.2.0', '1.2.0', false)).attn)
let v = view(h('1.2.0', '1.2.0', true))
check('update available', v.attn && v.command === 'hermes plugins update better-voice', JSON.stringify(v))
v = view(h('1.1.0', '1.2.0', false))
check('files updated, old code running: restart', v.attn && /Restart/.test(v.hint), JSON.stringify(v))
v = view(h('1.1.0'))
check('Hermes half older than the app', v.attn && /Hermes has v1\.1\.0/.test(v.text) && v.command, JSON.stringify(v))
v = view(h('1.10.0'), 'local')
check('app half older, same computer: reload', v.attn && /Reload/.test(v.hint) && !/Install from Git/.test(v.hint), JSON.stringify(v))
v = view(h('1.10.0'), 'remote')
check('app half older, other computer: reinstall', v.attn && /Force reinstall/.test(v.hint) && !v.command, JSON.stringify(v))
process.exit(ok ? 0 : 1)
