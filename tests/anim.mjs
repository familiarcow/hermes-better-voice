// Text-animation helpers from desktop/plugin.js: previewWords (which live words get a fresh key = fade in) and
// insertedSpan (which text in the composer gets the landing glow), plus the 'animations' pref.
// Usage: node tests/anim.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let src = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
src = src.replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
src = src.replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
src = src.replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
src += '\nexport { sanitize as __sanitize }\n'
const dir = mkdtempSync(join(tmpdir(), 'bv-anim-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const { previewWords, insertedSpan, casePreviewWord, removeFillers, __sanitize: sanitize } = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)

let ok = true
const eq = (name, got, want) => {
  const pass = JSON.stringify(got) === JSON.stringify(want)
  ok &&= pass
  console.log(pass ? 'PASS' : 'FAIL', name, pass ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
}

// previewWords
let a = previewWords(null, 'hello there')
eq('first partial: all words new', [a.keys, a.fresh], [[0, 1], 0])
let b = previewWords(a, 'hello there general')
eq('appended word: old keys kept, only tail new', [b.keys, b.fresh], [[0, 1, 2], 2])
let c = previewWords(b, 'hello their general kenobi')
eq('revised word: changed tail re-keyed from the first difference', [c.keys, c.fresh], [[0, 3, 4, 5], 1])
let d = previewWords(c, 'hello their general kenobi')
eq('same text: nothing new', [d.keys, d.fresh, d.next], [[0, 3, 4, 5], 4, 6])
let e = previewWords(d, '  hello   their ')
eq('shrink + whitespace: survivors keep keys', [e.words, e.keys, e.fresh], [['hello', 'their'], [0, 3], 2])
let f = previewWords(e, '')
eq('empty', [f.words, f.keys], [[], []])
eq('keys never reused', previewWords(f, 'x').keys, [6])

// insertedSpan
eq('append (host insert, inline)', insertedSpan('Hi there', 'Hi there and more words'), [9, 23])
eq('append (block, newline)', insertedSpan('Line one', 'Line one\nSecond para.'), [9, 21])
eq('into empty', insertedSpan('', 'Hello world.'), [0, 12])
eq('middle via prefix/suffix', insertedSpan('ab cd', 'ab XY cd'), [3, 5])
eq('known spot wins (replace "world" with "friend")', insertedSpan('hello world', 'hello friend', { start: 6, length: 6 }), [6, 12])
eq('known spot, leading space trimmed', insertedSpan('ab', 'ab cd', { start: 2, length: 3 }), [3, 5])
eq('bad hint falls back to diff', insertedSpan('ab', 'ab cd', { start: 9, length: 3 }), [3, 5])
eq('nothing added', insertedSpan('same', 'same'), null)
eq('whitespace only', insertedSpan('a', 'a  '), null)

// pref
eq('animations default on', sanitize({}).animations, true)
eq('animations off kept', sanitize({ animations: false }).animations, false)
eq('animations junk -> default', sanitize({ animations: 'no' }).animations, true)

// casePreviewWord: display-only casing for the lowercase live preview
const cased = 'i think i\'m going to test it i\'ll see'.split(' ').map((w, i) => casePreviewWord(w, i)).join(' ')
eq('preview casing: first word + I forms', cased, "I think I'm going to test it I'll see")
eq('preview casing: later words untouched', casePreviewWord('hello', 3), 'hello')
eq('preview casing: "it" is not "I"', casePreviewWord('it', 2), 'it')

// removeFillers
eq('fillers: mid-sentence', removeFillers('I think, um, we should go.'), 'I think, we should go.')
eq('fillers: sentence start recapitalised', removeFillers('Um, so we should go. Uh, maybe not.'), 'So we should go. Maybe not.')
eq('fillers: variants', removeFillers('umm uhh erm hmm okay'), 'Okay')
eq('fillers: meaning words kept', removeFillers('It was like, you know, umbrella and summer.'), 'It was like, you know, umbrella and summer.')
eq('fillers: sentence end kept', removeFillers('We should go, um.'), 'We should go.')

// glow only when the composer already had text
eq('land skips an empty composer', /if \(!String\(before \|\| ''\)\.trim\(\)\) return/.test(readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')), true)

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
