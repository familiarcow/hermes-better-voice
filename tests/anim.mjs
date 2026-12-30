// Text-animation helpers from desktop/plugin.js: previewWords (which live words get a fresh key = fade in),
// wordKinds (correction cross-fade vs append), unconfirmedFrom (shimmer), insertedSpan (landing glow), the motion
// tokens, plus the 'animations' pref.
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
const { previewWords, insertedSpan, casePreviewWord, removeFillers, wordKinds, unconfirmedFrom, parseMs, sendFill, MOTION, MOTION_TOKENS, motionCss, __sanitize: sanitize } = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)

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
eq('fillers: units, acronyms and real words kept', removeFillers('The ER said 5 mm, not to err. An HMM, ah, and UM.'), 'The ER said 5 mm, not to err. An HMM, ah, and UM.')
eq('fillers: drawn out', removeFillers('Ummm, we uhhh go uhm now hmmm.'), 'We go now.')
eq('fillers: sentence end kept', removeFillers('We should go, um.'), 'We should go.')

// glow only when the composer already had text
eq('land skips an empty composer', /if \(!String\(before \|\| ''\)\.trim\(\)\) return/.test(readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')), true)

// wordKinds: correction cross-fade vs append
eq('kinds: first partial all new', wordKinds(null, ['a', 'b']), ['new', 'new'])
eq('kinds: append', wordKinds(['hello', 'there'], ['hello', 'there', 'general']), ['same', 'same', 'new'])
eq('kinds: correction only flags the changed word', wordKinds(['hello', 'there', 'general'], ['hello', 'their', 'general', 'kenobi']), ['same', 'changed', 'same', 'new'])
eq('kinds: shrink', wordKinds(['a', 'b', 'c'], ['a', 'x']), ['same', 'changed'])
eq('kinds: empty', wordKinds(['a'], []), [])
// the re-keyed-but-unchanged word ('general' above) gets a fresh key from previewWords, but kind 'same' = no animation
{
  const p1 = previewWords(null, 'hello there general')
  const p2 = previewWords(p1, 'hello their general kenobi')
  const k = wordKinds(p1.words, p2.words)
  eq('kinds line up with previewWords fresh tail', k.slice(p2.fresh), ['changed', 'same', 'new'])
}

// unconfirmedFrom: shimmer on the newest 3 words while recording only
eq('unconfirmed: last 3 while recording', unconfirmedFrom(10, true), 7)
eq('unconfirmed: fewer than 3 words', unconfirmedFrom(2, true), 0)
eq('unconfirmed: none when not recording', unconfirmedFrom(10, false), 10)
eq('unconfirmed: custom n', unconfirmedFrom(10, true, 5), 5)

// motion tokens
eq('parseMs ms', parseMs('120ms', 0), 120)
eq('parseMs s', parseMs(' 1.6s ', 0), 1600)
eq('parseMs bare', parseMs('32', 0), 32)
eq('parseMs junk -> fallback', [parseMs('', 7), parseMs('fast', 7), parseMs(undefined, 7)], [7, 7, 7])
eq('tokens: Hermes fallbacks', [MOTION.fast, MOTION.base, MOTION.slow, MOTION.type, MOTION.stagger, MOTION.land], ['120ms', '180ms', '240ms', '260ms', '32ms', '650ms'])
eq('tokens: Hermes easing', MOTION.enter, 'cubic-bezier(.2,.8,.2,1)')
eq('tokens: all durations parse', MOTION_TOKENS.filter(([, , v]) => !v.startsWith('cubic')).every(([, , v]) => parseMs(v, -1) > 0), true)
const mc = motionCss()
eq('motionCss: Hermes var with fallback', mc.includes('--lw-fast:var(--portal-motion-fast,120ms)'), true)
eq('motionCss: constant when Hermes scopes its own', mc.includes('--lw-standard:cubic-bezier(.4,0,.2,1)'), true)
eq('motionCss: one var per token', (mc.match(/--lw-/g) || []).length, MOTION_TOKENS.length)

// sendFill: eases out, ends exactly at 0/1, monotonic
eq('sendFill ends', [sendFill(0), sendFill(1), sendFill(-1), sendFill(2)], [0, 1, 0, 1])
eq('sendFill halfway', sendFill(0.5), 0.625)
{
  let mono = true
  for (let i = 1; i <= 100; i++) mono &&= sendFill(i / 100) >= sendFill((i - 1) / 100)
  eq('sendFill monotonic', mono, true)
}

// every animation in the injected CSS runs on the tokens (no stray durations/easings outside MOTION_TOKENS)
{
  const plugin = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
  const css = plugin.slice(plugin.indexOf('style.textContent = `'), plugin.indexOf('document.head.appendChild(style)'))
  const decls = css.match(/(?:transition|animation)(?:-[a-z]+)?:[^;}]+/g) || []
  const stray = decls.filter(d => !/:none$/.test(d) && /(\d+m?s\b|cubic-bezier|\bease(-in|-out|-in-out)?\b)/.test(d.replace(/var\(--lw-[a-zA-Z]+\)/g, '')) && !/ 0s linear var\(--lw-slow\)/.test(d))
  eq('CSS: no hard-coded durations/easings', stray, [])
  eq('CSS: every animated rule found', decls.length > 15, true)
  eq('previewSpans uses wordKinds + lw-wc + lw-unconfirmed', /wordKinds\(t\.pv\?\.words/.test(plugin) && plugin.includes("'lw-w lw-wc'") && plugin.includes("' lw-unconfirmed'"), true)
  eq('Nested takes an open flag (smooth reveal)', (plugin.match(/Nested\('[a-zA-Z]+', p\.[a-zA-Z]+, \[/g) || []).length, 6) // duck, auto-send, hands-free, its pause, its voice commands, spoken replies
  eq('no LAND_MS / hard-coded row timeout left', /LAND_MS|\}, 160\)/.test(plugin), false)
}

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
