// Settings → Engines view logic: the real engineView()/lastTakeText() from desktop/plugin.js on sample /engines reports.
// Usage: node tests/engines_view.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let src = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
src = src.replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
src = src.replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
src = src.replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
const dir = mkdtempSync(join(tmpdir(), 'bv-engines-view-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const { engineView, lastTakeText } = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)

let ok = true
const check = (name, cond, extra = '') => {
  ok &&= !!cond
  console.log(cond ? 'PASS' : 'FAIL', name, extra)
}
const opt = (id, installed, supported = true, size = 1.6e9) => ({
  id, engine: id.split(':')[0], model: id.split(':')[1], installed, supported, size,
  command: installed || !supported ? '' : `python3 ~/.hermes/plugins/better-voice/setup_runtime.py --add final=${id}`
})
const report = (kinds, last = {}) => ({ kinds, last })

// 1. normal: final with mlx + fw installed, q4 missing, an unsupported engine hidden
let r = report({
  final: {
    options: [opt('faster-whisper:large-v3-turbo', true), opt('mlx-whisper:large-v3-turbo', true),
              opt('mlx-whisper:large-v3-turbo-q4', false, true, 4.6e8), opt('other:x', true, false)],
    recommended: 'mlx-whisper:large-v3-turbo', saved: 'mlx-whisper:large-v3-turbo', effective: 'mlx-whisper:large-v3-turbo',
    from_config: []
  }
})
let v = engineView('final', r)
check('only installed+supported engines offered', v.choices.map(c => c.id).join() === 'faster-whisper:large-v3-turbo,mlx-whisper:large-v3-turbo', JSON.stringify(v.choices))
check('recommended is labelled', v.choices.find(c => c.id === 'mlx-whisper:large-v3-turbo').label.endsWith('(recommended)'))
check('value = saved pick', v.value === 'mlx-whisper:large-v3-turbo')
check('no override / in-use note when they agree', !v.override && !v.inUse)
check('missing engine note has its command + size', v.add && v.add.command.includes('--add final=mlx-whisper:large-v3-turbo-q4') && v.add.text.includes('460 MB'), v.add && v.add.text)
check('preview kind absent -> null', engineView('preview', r) === null)

// 2. recommended not installed: it is the one the note names, even if listed later
r = report({
  final: {
    options: [opt('faster-whisper:small.en', false, true, 4.9e8), opt('faster-whisper:large-v3-turbo', true), opt('mlx-whisper:large-v3-turbo', false)],
    recommended: 'mlx-whisper:large-v3-turbo', saved: '', effective: 'faster-whisper:large-v3-turbo', from_config: ['final_backend=faster-whisper']
  }
})
v = engineView('final', r)
check('recommended-missing note first', v.add.text.startsWith('Recommended for this machine') && v.add.command.endsWith('mlx-whisper:large-v3-turbo') && v.add.text.includes('+1 more'), v.add.text)
check('config default in use -> nothing selected, so any pick (even the engine in use) saves', v.value === '')
check('config note is informational', v.override === 'Using stt.better_voice.final_backend=faster-whisper from your Hermes config until you pick here.', v.override)
check('never says config wins', !/wins/.test(v.override))
r.kinds.final.from_config = []
check('no saved pick, no config -> shows effective', engineView('final', r).value === 'faster-whisper:large-v3-turbo')

// 3. preview: Off choice; effective differs from saved (e.g. saved engine missing) -> in-use note; a config key that
// Settings replaced (config_ignored) shows no note
r = report({
  preview: {
    options: [opt('moonshine:small', true), opt('sherpa-fastconformer:80ms', true)],
    recommended: 'sherpa-fastconformer:80ms', saved: 'sherpa-fastconformer:80ms', effective: 'moonshine:medium', from_config: [], config_ignored: ['preview_model=medium']
  }
})
v = engineView('preview', r)
check('preview has Off', v.choices.at(-1).id === 'none')
check('saved choice beats a config key: no config note, saved pick selected', v.override === '' && v.value === 'sherpa-fastconformer:80ms', v.override)
check('in-use note when effective differs', v.inUse.includes('Moonshine · medium'), v.inUse)
check('nothing missing -> no add note', v.add === null)
r.kinds.preview.saved = 'none'
check('saved none selects Off', engineView('preview', r).value === 'none')

// 4. last take line
check('no take yet -> empty', lastTakeText({}) === '')
check('last take engines', lastTakeText({ at: 1, preview: 'sherpa-fastconformer:80ms', final: 'mlx-whisper:large-v3-turbo', source: 'turbo' }) ===
  'Preview: FastConformer (sherpa-onnx) · 80ms. Final: Whisper on the Apple GPU (mlx) · large-v3-turbo.')
check('fallback flagged', lastTakeText({ at: 1, preview: '', final: 'faster-whisper:large-v3-turbo', fallback: true }).includes('fallback'))
check('timeout kept preview', lastTakeText({ at: 1, preview: 'moonshine:small', final: '', source: 'preview', error: 'timeout' }).includes('kept the preview text (timeout)'))

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
