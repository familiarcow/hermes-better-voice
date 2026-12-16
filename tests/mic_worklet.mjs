// Mic capture tests: the AudioWorklet processor source, toInt16 and createMicNode() from desktop/plugin.js,
// run under plain Node with fakes. Asserts the worklet delivers the same 2048-frame blocks the old
// ScriptProcessor did (no samples lost or reordered across 128-frame quanta), that toInt16 is unchanged
// against the pre-worklet implementation, and that createMicNode falls back to ScriptProcessor and cleans up.
// Usage: node tests/mic_worklet.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let src = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
src = src.replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
src = src.replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
src = src.replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
const dir = mkdtempSync(join(tmpdir(), 'bv-mic-worklet-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const P = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)

let ok = true
const check = (name, cond, extra = '') => {
  ok &&= !!cond
  console.log(cond ? 'PASS' : 'FAIL', name, extra)
}

// ── 1. the worklet processor, evaluated with a fake AudioWorkletGlobalScope ──
let Proc = null
let regName = ''
class FakeAWP {
  constructor() {
    this.posted = []
    this.port = { postMessage: (d, transfer) => this.posted.push({ d, transfer }), onmessage: null }
  }
}
new Function('AudioWorkletProcessor', 'registerProcessor', P.MIC_WORKLET_SOURCE)(FakeAWP, (n, c) => {
  regName = n
  Proc = c
})
check('worklet registers under MIC_WORKLET', regName === P.MIC_WORKLET && typeof Proc === 'function')
const p = new Proc()
const QUANTUM = 128
const TOTAL = P.MIC_CHUNK * 3 + 300 // three full blocks plus a partial tail
const ramp = Float32Array.from({ length: TOTAL }, (_, i) => ((i % 2000) - 1000) / 1000)
let alive = true
for (let i = 0; i < TOTAL; i += QUANTUM) alive = p.process([[ramp.subarray(i, Math.min(TOTAL, i + QUANTUM))]]) && alive
check('process keeps running', alive)
check('posts 3 full blocks (tail held, like ScriptProcessor)', p.posted.length === 3, `got ${p.posted.length}`)
check('every block is MIC_CHUNK = 2048 frames', p.posted.every(x => x.d instanceof Float32Array && x.d.length === 2048))
check('block buffers are transferred', p.posted.every(x => x.transfer && x.transfer[0] === x.d.buffer))
const joined = new Float32Array(p.posted.length * P.MIC_CHUNK)
p.posted.forEach((x, k) => joined.set(x.d, k * P.MIC_CHUNK))
check('samples contiguous and in order', joined.every((v, i) => v === ramp[i]))
check('blocks are distinct buffers', new Set(p.posted.map(x => x.d.buffer)).size === 3)
check('no input -> keeps running, posts nothing', p.process([[]]) === true && p.process([]) === true && p.posted.length === 3)
// an odd quantum size still chunks correctly
const q = new Proc()
const odd = Float32Array.from({ length: 5000 }, (_, i) => i / 5000)
for (let i = 0; i < 5000; i += 100) q.process([[odd.subarray(i, i + 100)]])
check('non-128 quanta: 2 blocks, contiguous', q.posted.length === 2 && q.posted[1].d[0] === odd[2048] && q.posted[0].d[2047] === odd[2047])
p.port.onmessage({ data: 'stop' })
check("'stop' message ends the processor", p.process([[ramp.subarray(0, 128)]]) === false)

// ── 2. toInt16 is byte-identical to the pre-worklet implementation ──
const oldToInt16 = (f32, inRate) => {
  let s = f32
  if (inRate !== 16000) {
    const ratio = inRate / 16000
    const n = Math.floor(f32.length / ratio)
    s = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const pp = i * ratio
      const j = Math.floor(pp)
      const frac = pp - j
      s[i] = f32[j] * (1 - frac) + (f32[j + 1] ?? f32[j]) * frac
    }
  }
  const out = new Int16Array(s.length)
  for (let i = 0; i < s.length; i++) {
    const v = Math.max(-1, Math.min(1, s[i]))
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff
  }
  return out
}
const noise = Float32Array.from({ length: 2048 }, (_, i) => Math.sin(i * 0.37) * 1.2) // includes clipping
for (const rate of [16000, 44100, 48000]) {
  const a = P.toInt16(noise, rate)
  const b = oldToInt16(noise, rate)
  check(`toInt16 identical @ ${rate}`, a.length === b.length && a.every((v, i) => v === b[i]), `len ${a.length}`)
}
check('toInt16 clips to int16 range', P.toInt16(Float32Array.of(-2, 2, 0), 16000).join() === '-32768,32767,0')

// ── 3. createMicNode: worklet path, fallback paths, cleanup ──
const log = []
globalThis.URL.createObjectURL = () => (log.push('createURL'), 'blob:fake')
globalThis.URL.revokeObjectURL = u => log.push('revoke ' + u)
class FakeAWN {
  constructor(ac, name, opts) {
    this.name = name
    this.opts = opts
    this.port = { onmessage: null, postMessage: m => log.push('post ' + m), close: () => log.push('port.close') }
  }
  disconnect() {
    log.push('worklet.disconnect')
  }
}
const fakeScript = () => ({
  onaudioprocess: null,
  disconnect() {
    log.push('script.disconnect')
  }
})
const acWith = addModule => ({
  audioWorklet: addModule ? { addModule } : undefined,
  createScriptProcessor: (n, i, o) => (log.push(`createScriptProcessor ${n} ${i} ${o}`), fakeScript())
})

globalThis.AudioWorkletNode = FakeAWN
const got = []
let mod = ''
const w = await P.createMicNode(acWith(async u => (mod = u)), f => got.push(f))
check('worklet path chosen', w.kind === 'worklet' && w.node instanceof FakeAWN && w.node.name === P.MIC_WORKLET)
check('module loaded from the blob URL, URL revoked', mod === 'blob:fake' && log.includes('revoke blob:fake'))
check('mono in, mono out', w.node.opts.channelCount === 1 && w.node.opts.outputChannelCount[0] === 1)
w.node.port.onmessage({ data: new Float32Array(2048) })
w.node.port.onmessage({ data: 'junk' })
check('Float32Array blocks reach onBlock, other messages ignored', got.length === 1 && got[0].length === 2048)
log.length = 0
w.stop()
check('stop: tells worklet to end, closes port, disconnects', ['post stop', 'port.close', 'worklet.disconnect'].every(x => log.includes(x)) && w.node.port.onmessage === null)

log.length = 0
const f1 = await P.createMicNode(acWith(async () => {
  throw new Error('blocked')
}), () => {})
check('addModule rejects -> ScriptProcessor 2048/1/1, URL still revoked', f1.kind === 'script' && log.includes('createScriptProcessor 2048 1 1') && log.includes('revoke blob:fake'))
const got2 = []
const f2 = await P.createMicNode(acWith(null), f => got2.push(f))
check('no audioWorklet -> ScriptProcessor', f2.kind === 'script')
const block = new Float32Array(2048).fill(0.5)
f2.node.onaudioprocess({ inputBuffer: { getChannelData: c => (c === 0 ? block : null) } })
check('ScriptProcessor channel 0 reaches onBlock', got2[0] === block)
log.length = 0
f2.stop()
check('ScriptProcessor stop: handler cleared, disconnected', f2.node.onaudioprocess === null && log.includes('script.disconnect'))
delete globalThis.AudioWorkletNode
const f3 = await P.createMicNode(acWith(async () => {}), () => {})
check('no AudioWorkletNode global -> ScriptProcessor', f3.kind === 'script')

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
