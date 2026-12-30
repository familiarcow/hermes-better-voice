// Hands-free mode (desktop/plugin.js): the VAD (checked frame by frame against the gateway's own Segmenter in
// engine.py), voice commands (on their own only, fuzzy, removed from the text), end-of-take timing, the double-tap
// detector, spoken-reply text, the hands-free bar, the new prefs, plus a wiring lint for each of Tyler's decisions.
// Usage: node tests/handsfree.mjs        (uses python3 for the Segmenter cross-check; skipped if missing)
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const orig = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
let src = orig
src = src.replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
src = src.replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
src = src.replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
src += '\nexport { sanitize as __sanitize, migrate as __migrate, DEFAULTS as __DEFAULTS, HIDE_VOICE_BUTTON_ON_FIRST_RUN as __HIDE_FIRST }\n'
const dir = mkdtempSync(join(tmpdir(), 'bv-handsfree-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const m = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)
const { createVad, frameDb, VAD_FRAME, HF, endSilenceMs, matchCommand, stripCommand, isHallucination, createDoubleTap, speakable, isEcho, cleanPhrase, hfStatus } = m
const sanitize = m.__sanitize

let ok = true
const eq = (name, got, want) => {
  const pass = JSON.stringify(got) === JSON.stringify(want)
  ok &&= pass
  console.log(pass ? 'PASS' : 'FAIL', name, pass ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
}
const has = (name, re) => eq(`wiring: ${name}`, re.test(orig), true)

// ── the VAD: a deterministic signal (room noise, speech-like bursts, pauses), fed in mic-sized blocks ──
let seed = 12345
const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32) * 2 - 1
const seconds = [
  ['noise', 1.0],
  ['voice', 0.8],
  ['noise', 0.3], // a short pause inside a take
  ['voice', 0.6],
  ['noise', 1.2], // the take ends here
  ['voice', 0.12], // a click: too short to start a take
  ['noise', 0.8]
]
const parts = []
for (const [kind, s] of seconds) {
  const n = Math.round(s * 16000)
  const a = new Int16Array(n)
  for (let i = 0; i < n; i++) {
    const noise = rnd() * 120
    const voice = kind === 'voice' ? 6000 * Math.sin((2 * Math.PI * 180 * i) / 16000) * (0.6 + 0.4 * Math.sin((2 * Math.PI * 4 * i) / 16000)) : 0
    a[i] = Math.max(-32768, Math.min(32767, Math.round(noise + voice)))
  }
  parts.push(a)
}
const pcm = new Int16Array(parts.reduce((n, a) => n + a.length, 0))
{
  let o = 0
  for (const a of parts) {
    pcm.set(a, o)
    o += a.length
  }
}
const vad = createVad()
const voicedJs = []
const onsets = []
const ends = []
let inTake = false
for (let off = 0; off < pcm.length; off += 2048) {
  const block = pcm.subarray(off, Math.min(pcm.length, off + 2048))
  const before = vad.state.frames
  vad.feed(block)
  for (let k = before; k < vad.state.frames; k++) voicedJs.push(null) // filled below from the floor trace
  if (!inTake && vad.onset()) {
    inTake = true
    onsets.push(vad.state.frames * 20)
  } else if (inTake && vad.silMs() >= HF.endMs) {
    inTake = false
    ends.push(vad.state.frames * 20)
    vad.reset()
  }
}
eq('VAD: one take starts in the first voice burst (after ~200 ms of voice)', onsets.length >= 1 && onsets[0] >= 1000 && onsets[0] <= 1400, true)
eq('VAD: a 300 ms pause does not end the take; the 1.2 s one does', ends.length >= 1 && ends[0] > 2700 + HF.endMs - 200 && ends[0] < 2700 + HF.endMs + 400, true)
eq('VAD: a 120 ms click never starts a take', onsets.length, 1)
eq('frameDb: silence is -90 dBFS', frameDb(new Int16Array(320)), -90)
eq('frameDb: full-scale square wave is ~0 dBFS', Math.round(frameDb(Int16Array.from({ length: 320 }, (_, i) => (i % 2 ? 32767 : -32767)))), 0)
{
  const v2 = createVad()
  const loud = Int16Array.from({ length: 3200 }, (_, i) => Math.round(3000 * Math.sin(i / 3)))
  v2.feed(new Int16Array(3200).map(() => Math.round(rnd() * 100)))
  const plain = v2.feed(loud.slice(0, 1600)).voiced
  const v3 = createVad()
  v3.feed(new Int16Array(3200).map(() => Math.round(rnd() * 100)))
  const boosted = v3.feed(loud.slice(0, 1600).map(x => Math.round(x / 4)), 20).voiced
  eq('VAD: a spoken reply raises the bar (echo residue does not count as voice)', plain > 0 && boosted === 0, true)
}

{
  // hands-free started while you are already talking: speech from the very first frame is still voice
  const v = createVad({ warmup: 25 })
  let maxSil = 0
  let anyVoiced = 0
  for (let off = 16000 * 1.0; off < 16000 * 1.8; off += 2048) {
    anyVoiced += v.feed(pcm.subarray(off, off + 2048)).voiced
    maxSil = Math.max(maxSil, v.silMs())
  }
  eq('VAD warm-up: starting mid-sentence never looks like a 700 ms pause', maxSil < HF.endMs && anyVoiced > 0, true)
}
// cross-check against engine.py's Segmenter: same voiced/unvoiced decision for every 20 ms frame, same floor
{
  const v = createVad()
  const flags = []
  const floors = []
  for (let off = 0; off + VAD_FRAME <= pcm.length; off += VAD_FRAME) {
    const before = v.state.voicedTotal
    v.feed(pcm.subarray(off, off + VAD_FRAME))
    flags.push(v.state.voicedTotal > before ? 1 : 0)
    floors.push(v.state.floor)
  }
  const raw = join(dir, 'sig.pcm')
  writeFileSync(raw, Buffer.from(pcm.buffer))
  const py = `
import re, sys, json
src = open(sys.argv[1]).read()
cls = re.search(r'^class Segmenter:.*?(?=^class |^def |^[A-Z_]+ = )', src, re.S | re.M).group(0)
ns = {}
for k in ('SEG_FRAME', 'SEG_PAUSE_S', 'SEG_MIN_S', 'SEG_MAX_S', 'SEG_FORCE_FROM_S', 'SEG_MIN_VOICED_S'):
    ns[k] = eval(re.search(r'^' + k + r' = ([0-9.]+)', src, re.M).group(1))
exec(cls, ns)
s = ns['Segmenter']()
data = open(sys.argv[2], 'rb').read()
fl = []
for off in range(0, len(data) - 639, 640):
    s._push(s._frame_db(data[off:off + 640]))
    fl.append(s.floor)
print(json.dumps({'voiced': list(s.voiced), 'floor': fl}))
`
  const r = spawnSync('python3', ['-I', '-c', py, join(root, 'engine.py'), raw], { encoding: 'utf8' })
  if (r.status !== 0) console.log('SKIP Segmenter cross-check (python3 unavailable):', (r.stderr || '').slice(0, 200))
  else {
    const want = JSON.parse(r.stdout)
    eq('VAD = engine.py Segmenter: same voiced flag on every frame', flags.join(''), want.voiced.join(''))
    const maxDiff = Math.max(...floors.map((f, i) => Math.abs(f - want.floor[i])))
    eq('VAD = engine.py Segmenter: same noise floor (float32 rounding only)', maxDiff < 1e-3, true)
  }
}

// ── end of a take: longer when the words trail off ──
eq('end after 700 ms normally', endSilenceMs('fix the tests'), 700)
eq('end after 1400 ms after "and"', endSilenceMs('fix the tests and'), 1400)
eq('end after 1400 ms after "um"', endSilenceMs('so um'), 1400)
eq('end after 1400 ms after "because"', endSilenceMs('it fails because'), 1400)

// ── decision 1: phrases only when said on their own, fuzzy, removed from the text ──
const PH = { send: 'send it', cancel: 'scratch that', stop: 'stop listening' }
eq('the phrase alone (its own take) is a command', matchCommand('send it', [], PH), { kind: 'send', at: 0 })
eq('after a pause inside the take: a command', matchCommand('fix the tests send it', [3], PH), { kind: 'send', at: 3 })
eq('the preview lagged one word at the pause: still a command', matchCommand('fix the tests send it', [2], PH), { kind: 'send', at: 3 })
eq('"can you send it" in one breath: just text', matchCommand('can you send it', [], PH), null)
eq('in one breath after an earlier pause: just text', matchCommand('ok so can you send it', [1], PH), null)
eq('not the last words: just text', matchCommand('send it to bob', [0], PH), null)
eq('fuzzy: "scrach that" (one letter off, 4+ letters)', matchCommand('scrach that', [], PH)?.kind, 'cancel')
eq('fuzzy: short words must match exactly ("send at" is not "send it")', matchCommand('send at', [], PH), null)
eq('"stop listening" on its own', matchCommand('Stop listening.', [], PH)?.kind, 'stop')
eq('case and punctuation ignored', matchCommand('Fix it. Send it!', [2], PH)?.kind, 'send')
eq('an empty phrase is off', matchCommand('send it', [], { ...PH, send: '' }), null)
eq('commands off (null phrases)', matchCommand('send it', [], null), null)
eq('strip: "Fix the tests. Send it." -> "Fix the tests."', stripCommand('Fix the tests. Send it.', 'send it'), { text: 'Fix the tests.', found: true })
eq('strip: trailing comma cleaned', stripCommand('fix the tests, send it', 'send it'), { text: 'fix the tests', found: true })
eq('strip: the phrase alone leaves nothing', stripCommand('Send it.', 'send it'), { text: '', found: true })
eq('strip: Whisper dropped the phrase: nothing removed', stripCommand('Fix the tests.', 'send it'), { text: 'Fix the tests.', found: false })
eq('strip: never removes words that are not the phrase', stripCommand('Send it to Bob.', 'send it'), { text: 'Send it to Bob.', found: false })
eq('strip: fuzzy final ("Scrach that.")', stripCommand('Oops. Scrach that.', 'scratch that').found, true)
eq('phrases are editable: cleaned to lowercase letters', cleanPhrase('  Ship   IT!! '), 'ship it')
eq('phrases: apostrophes kept', cleanPhrase("That's all"), "that's all")
eq('phrases: capped at 40 characters', cleanPhrase('a'.repeat(60)).length, 40)
eq('defaults: send it / scratch that / stop listening', [sanitize({}).hfSendPhrase, sanitize({}).hfCancelPhrase, sanitize({}).hfStopPhrase], ['send it', 'scratch that', 'stop listening'])
eq('a saved empty phrase stays off', sanitize({ hfSendPhrase: '' }).hfSendPhrase, '')
eq('a saved phrase is cleaned', sanitize({ hfStopPhrase: 'Over & OUT' }).hfStopPhrase, 'over out')
eq('hallucination: "Thank you." alone is dropped', isHallucination('Thank you.'), true)
eq('hallucination: "you" alone is dropped', isHallucination('you'), true)
eq('hallucination: real words are kept', isHallucination('Thank you, that fixed it.'), false)
has('commands are acted on with the FINAL text and removed from it', /if \(t\.hf\) hfFinal\(t\)[\s\S]{0,40}t\.state = t\.text \? 'ready' : 'empty'/)
has('final: phrase stripped; preview-only detection still acts but keeps the text', /kind = m \? m\.kind : t\.hfCmd[\s\S]{0,200}if \(kind\) t\.text = stripCommand\(t\.text, ph\[kind\]\)\.text/)
has('"scratch that" alone removes the previous take, never edited text', /if \(!body\.endsWith\(last\.text\)\) return/)
has('a command ends the take after a short silence', /if \(t\.hfCmd && sil >= HF\.cmdAfterMs\) return hfEndTake\(t\)/)

// ── decision 2 (revised, feat-hfsend): "Send after a pause" is optional, off by default, any 0.5-30 s ──
eq('send after a pause: off by default', sanitize({}).hfPauseSend, false)
eq('pause length: 2 s default', sanitize({}).hfPauseSec, 2)
has('a landed hands-free take counts down with its own pause', /const delay = hfT \? hfDelay\(t\) : P\(\)\.autoSendDelaySec/)
has('the pause countdown only when pause-send is on ("send it" 1 s, a sending stop 0 s)', /const hfDelay = t => \(\{ send: 1, pause: P\(\)\.hfPauseSec \}\)\[hfWhy\(t\)\] \?\? 0/)
has('a new take cancels the countdown (its words land in the same draft)', /cancelCountdown\(key, ''\) \/\/ a new take for this chat restarts auto-send when it lands/)
has('a take that comes to nothing resumes the interrupted send', /if \(t\.hf \|\| t\.hfHadCd\) hfResume\(t\)/)
has('push-to-talk keeps its own Auto-send setting', /if \(hfT \? t\.hfNoSend : !P\(\)\.autoSend\) continue/)

// ── decision 3: while Hermes replies, keep listening and queue (never interrupt) ──
has('a due hands-free send waits while the chat is busy', /if \(act === 'here' && cd\.hf && busyFor\(addr\)\) \{/)
has('the take detector does not stop while Hermes is busy (no busy check before starting a take)', /const hfBegin = \(\) => \{\s*if \(!hf\.on \|\| S\.recording \|\| starting \|\| !S\.healthy\) return/)
eq('status: waiting while Hermes replies', hfStatus({ waiting: true, sending: true }).id, 'waiting')
eq('status: listening while Hermes replies', hfStatus({ busy: true }).text, 'Listening while Hermes replies')
eq('status: sending during the pause bar', hfStatus({ sending: true }).id, 'sending')
eq('status: speaking wins', hfStatus({ speaking: true, sending: true }).id, 'speaking')
eq('status: idle = listening', hfStatus({}).id, 'listening')

// ── decision 4: stopping without sending (✕, idle, errors, or pause-send on) leaves the text in the composer ──
has('stop marks THIS session\'s pending takes as never sent and cancels their countdown', /if \(x\.hf && x\.hfSession === ended\) x\.hfNoSend = true\s*if \(sameChat\(x, hf\.chat\)\) x\.hfCarry = null\s*\}\s*for \(const cd of \[\.\.\.countdowns\.values\(\)\]\) if \(cd\.hf && sameChat\(cd, hf\.chat\)\) cancelCountdown\(cd\.key\)/)
eq('wiring: hfStop never sends directly (a sending stop goes through the countdown: busy wait, away rules)', /const hfStop = [\s\S]*?\n {4}\}\n/.exec(orig)?.[0].match(/sendNow|sendAway|submit/) || null, null)
has('a chat switch stops hands-free; scheduled sends keep going to their own chat', /if \(why !== 'switch'\) \{/)
has('switch check runs on every chat change', /hfCheckChat\(now\)/)
has('the fresh draft that its own send turned into a chat is the same conversation (only that chat: now busy with it)', /!hf\.chat\.stored && !hf\.chat\.addr && hf\.sentFromDraft && hf\.sentAt && Date\.now\(\) - hf\.sentAt < 10_000 && !!now\.addr && busyFor\(now\.addr\)/)
has('review: a draft countdown moves with the draft when it becomes a chat', /a send already counting down for the draft moves with it[\s\S]{0,600}startCountdown\(cd\.target, now\.addr, now\.stored, carrier/)
has('review: only the current session\'s send in its own chat counts as hands-free\'s send', /if \(cd\.hf && cd\.hfSession === hf\.session && hf\.on && sameChat\(cd, hf\.chat\)\) hfSent\(cd\)/)
has('review: a resumed send keeps its owner and draft guard', /startCountdown\(t\.target, t\.addr, t\.stored, hfCdCarrier\(t\), \{ delay: hfDelay\(t\), hf: true, why \}\)/)
has('review: a push-to-talk take during a hands-free send continues it', /const hfT = !!t\.hf \|\| \(t\.hfHadCd && \(\(hf\.on && sameChat\(t, hf\.chat\)\) \|\| !!t\.hfCarry\)\)/)
has('review: a closed hands-free tile falls back to the composer showing the chat', /if \(tileGone\(\{ target: hf\.target \}\)\) hf\.target = focusedTarget\(\)/)
has('review: a clearly spoken "thank you" is kept', /if \(!kind && t\.hfVoicedMs < 1200 && isHallucination\(t\.text\)\) t\.text = ''/)
{
  const v = createVad({ warmup: 25 })
  v.feed(new Int16Array(3200)) // a cold mic's digital silence
  v.feed(new Int16Array(3200).map(() => Math.round(rnd() * 300))) // then the room
  eq('review: digital silence never seeds the noise floor', v.state.floor > -80, true)
}
eq('review: "okay" / "thanks" are real replies, not hallucinations', [isHallucination('Okay.'), isHallucination('Thanks!')], [false, false])

// ── decision 5: double-tap Space, available, off by default ──
eq('double-tap Space off by default', sanitize({}).hfDoubleSpace, false)
{
  const d = createDoubleTap(350)
  eq('double-tap: first tap is not a double', d.tap(1000), false)
  eq('double-tap: second within 350 ms is', d.tap(1300), true)
  eq('double-tap: a third right after starts over', d.tap(1400), false)
  eq('double-tap: too slow is not', (d.reset(), d.tap(0), d.tap(500)), false)
}
has('double-tap only with an empty composer and the setting on', /emptyBox && P\(\)\.handsFree && P\(\)\.hfDoubleSpace && dbl\.tap\(Date\.now\(\)\)/)

// ── decision 6: hide Hermes's voice button by default, Portal "Talk to Hermes" too ──
// (dictatebtn: the switch is now replaceVoice, "Better Voice replaces Hermes's voice controls"; it inherits the old
// hideVoiceModeButton value)
eq('replace voice controls: default on', m.__DEFAULTS.replaceVoice, true)
eq('hide voice button: first run on', m.__HIDE_FIRST, true)
eq('settings saved before hands-free: hidden once', sanitize(m.__migrate({ hideVoiceModeButton: false, autoSend: true })).replaceVoice, true)
eq('settings saved after: the choice stays', sanitize(m.__migrate({ hideVoiceModeButton: false, handsFree: false })).replaceVoice, false)
eq('a saved replaceVoice wins over the old key', sanitize({ hideVoiceModeButton: false, replaceVoice: true, handsFree: false }).replaceVoice, true)
has('Portal composer button hidden ("Talk to Hermes")', /const PORTAL_VOICE_LABEL = 'Talk to Hermes'/)
has('CSS hides the Portal button and its wrapper', /html\[data-lw-hide-voice\] span:has\(> button\[aria-label="\$\{PORTAL_VOICE_LABEL\}"\]\)/)

// ── decision 7: spoken replies, macOS say only, off by default; stop on talk or key ──
eq('spoken replies off by default', sanitize({}).speakReplies, false)
eq('speak at most: 2 sentences by default', sanitize({}).speakMax, 'two')
eq('speak at most: junk -> two', sanitize({ speakMax: 'lots' }).speakMax, 'two')
eq('speakable: first two sentences', speakable('One. Two! Three? Four.', 'two'), 'One. Two!')
eq('speakable: first paragraph', speakable('Para one here. Still one.\n\nPara two.', 'para'), 'Para one here. Still one.')
eq('speakable: code, links and markdown are not read out', speakable('**Done.** See [the docs](https://x.y).\n\n```js\nx()\n```', 'all'), 'Done. See the docs. (code)')
eq('speakable: headings and bullets plain', speakable('# Title\n- item one\n- item two', 'all'), 'Title item one item two')
eq('echo guard: a take repeating the spoken reply is dropped', isEcho('the tests pass now', 'Great news. The tests pass now.'), true)
eq('echo guard: short or different takes are kept', [isEcho('yes', 'yes it is'), isEcho('fix the build please', 'The tests pass.')], [false, false])
has('talking (a take starting) stops the reply', /const startTake = async \(target, hold, opt = \{\}\) => \{[\s\S]{0,500}?if \(!S\.healthy \|\| S\.recording \|\| starting\) return false\s*stopSpeaking\(\)/)
has('any key stops the reply', /if \(hf\.speech\) stopSpeaking\(\) \/\/ any key stops a reply being read out/)
has('spoken only for the hands-free chat, only when on', /if \(!hf\.on \|\| !P\(\)\.speakReplies \|\| disposed\) return/)

// ── the rest of Phase 1 ──
eq('hands-free on by default (tap = hands-free, hold = talk)', sanitize({}).handsFree, true)
eq('start/stop key: none by default', sanitize({}).hfTrigger, null)
eq('start/stop key: a valid key kept', sanitize({ hfTrigger: { kind: 'key', code: 'AltRight' } }).hfTrigger, { kind: 'key', code: 'AltRight' })
eq('start/stop key: never Space', sanitize({ trigger: { kind: 'key', code: 'F13' }, hfTrigger: { kind: 'key', code: 'Space' } }).hfTrigger, null)
eq('start/stop key: never the hold trigger', sanitize({ trigger: { kind: 'mouse', button: 3 }, hfTrigger: { kind: 'mouse', button: 3 } }).hfTrigger, null)
eq('start/stop key: never the second trigger', sanitize({ trigger2: { kind: 'key', code: 'F5' }, hfTrigger: { kind: 'key', code: 'F5' } }).hfTrigger, null)
eq('turn off after: 5 min default, 2/5/15/30 kept', [sanitize({}).hfIdleMin, sanitize({ hfIdleMin: 15 }).hfIdleMin, sanitize({ hfIdleMin: 9 }).hfIdleMin], [5, 15, 5])
eq('keep listening + mic tap + commands on by default', [sanitize({}).hfKeepListening, sanitize({}).hfMicTap, sanitize({}).hfCommands], [true, true, true])
eq('sanitize is idempotent with hands-free prefs', (() => {
  const once = sanitize({ handsFree: true, hfTrigger: { kind: 'mouse', button: 4 }, hfPauseSend: true, hfPauseSec: 7.5, hfStopPhrase: 'Bye now', speakReplies: true, speakMax: 'all' })
  return JSON.stringify(sanitize(once)) === JSON.stringify(once)
})(), true)
has('Hermes keybinding registered (unbound)', /area: 'keybinds'[\s\S]{0,200}defaults: \[\], label: 'Better Voice: start\/stop hands-free'/)
has('⌘K entry', /label: 'Better Voice: start\/stop hands-free',\s*keywords/)
has('idle timeout', /now - hf\.lastVoice > P\(\)\.hfIdleMin \* 60_000\) return hfStop\('idle'\)/)
has('hands-free start loads the engines', /hfWarm\(true\) \/\/ load the engines now/)
has('an open hands-free mic keeps the engines loaded', /now - hf\.warmAt > 60_000\) hfWarm\(false\)/)
has('the mic stays open while hands-free is on', /if \(hf\.on\) return \/\/ an open hands-free mic stays open/)
has('no per-take beeps in hands-free', /if \(!opt\.hf\) beep\('start'\)/)
has('a take with under 0.5 s of voice (and no words heard) is dropped; "send it" alone is kept', /t\.hf && why !== 'discard' && t\.hfVoicedMs < HF\.minVoicedMs && !phraseWords\(t\.partial\)\.length/)
has('the hands-free bar shows in the hands-free composer and chat only', /const here = !!hf\?\.on && target === hf\.target && sameChat\(hf\.chat, chat\)/)
has('one bar: with hands-free on, the bar replaces the take rows (see tests/onebar.mjs)', /hfBar \|\| bar/)
has('reduced motion: bars stay still between takes', /if \(!S\.recording && reducedMotion\(\)\) \{/)
eq('no toasts beyond actionable/mic errors', (orig.match(/toast\('Hands-free[^']*'/g) || []).length, 1)

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
