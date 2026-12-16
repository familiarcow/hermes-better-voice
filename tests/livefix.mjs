// Live-correction helpers from desktop/plugin.js: liveSplit (confirmed final-engine text vs the preview's unconfirmed
// tail), liveText (what is shown / the fallback text) and correctedWords (which words keep their element = no fade).
// Usage: node tests/livefix.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let src = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
src = src.replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
src = src.replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
src = src.replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
const dir = mkdtempSync(join(tmpdir(), 'bv-livefix-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const { liveSplit, liveText, correctedWords } = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)

let ok = true
const eq = (name, got, want) => {
  const pass = JSON.stringify(got) === JSON.stringify(want)
  ok &&= pass
  console.log(pass ? 'PASS' : 'FAIL', name, pass ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
}
const split = (c, p) => {
  const s = liveSplit(c, p)
  return [s.confirmed.join(' '), s.tail.join(' ')]
}

// liveSplit
eq('no confirmed: everything is tail', split('', 'hello there general'), ['', 'hello there general'])
eq('exact prefix', split('Hello there.', 'hello there general kenobi'), ['Hello there.', 'general kenobi'])
eq('corrected word inside the confirmed part', split('We went to the shop.', 'we want to the shop and bought'),
  ['We went to the shop.', 'and bought'])
eq('preview dropped a word', split('I really like it', 'i like it a lot'), ['I really like it', 'a lot'])
eq('preview added a word', split('the big dog', 'the big big dog ran off'), ['the big dog', 'ran off'])
eq('preview behind the confirmed text: no tail', split('one two three four', 'one two'), ['one two three four', ''])
eq('empty preview', split('Done.', ''), ['Done.', ''])
eq('repeated phrase: anchored at the start, the repeat stays in the tail',
  split('the cat sat down', 'the cat sat down the cat sat down the'), ['the cat sat down', 'the cat sat down the'])
eq('punctuation and case ignored for the cut', split('Okay, so, yes.', 'okay so yes maybe'), ['Okay, so, yes.', 'maybe'])
eq('liveText joins confirmed + tail', liveText('We went to the shop.', 'we want to the shop and bought'), 'We went to the shop. and bought')
eq('liveText without confirmed = preview', liveText('', '  hi   there '), 'hi there')
eq('liveText nothing', liveText('', ''), '')

// correctedWords
let a = correctedWords(null, ['we', 'want', 'to', 'the', 'shop'])
eq('first render: all new', [a.keys, a.fresh], [[0, 1, 2, 3, 4], [0, 1, 2, 3, 4]])
let b = correctedWords(a, ['We', 'went', 'to', 'the', 'shop.', 'and'])
eq('correction mid-text: only changed + new words re-keyed', [b.keys, b.fresh], [[5, 6, 2, 3, 7, 8], [0, 1, 4, 5]])
let c = correctedWords(b, ['We', 'went', 'to', 'the', 'shop.', 'and', 'bought'])
eq('tail grows: only the new word', [c.keys, c.fresh], [[5, 6, 2, 3, 7, 8, 9], [6]])
let d = correctedWords(c, ['We', 'went', 'to', 'the', 'shop.', 'and', 'bought'])
eq('unchanged: nothing fresh', [d.keys, d.fresh, d.next], [[5, 6, 2, 3, 7, 8, 9], [], 10])
let e = correctedWords(d, ['We', 'went', 'to', 'the', 'shop.', 'and', 'brought', 'milk'])
eq('tail word revised + new', [e.keys, e.fresh], [[5, 6, 2, 3, 7, 8, 10, 11], [6, 7]])
let f = correctedWords(e, ['We', 'went'])
eq('shrink keeps survivors', [f.keys, f.fresh], [[5, 6], []])
eq('repeated words keep distinct keys', correctedWords(correctedWords(null, ['a', 'a']), ['a', 'b', 'a']).keys, [0, 2, 1])
// long take: stays fast (alignment is O(n*m) on ~1000 words)
const long = Array.from({ length: 1000 }, (_, i) => `w${i % 37}`)
const t0 = Date.now()
const L = liveSplit(long.slice(0, 900).join(' '), long.join(' '))
eq('long take: cut at the right word', L.tail.length, 100)
const ms = Date.now() - t0
eq(`long take aligned quickly (${ms} ms)`, ms < 250, true)

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
