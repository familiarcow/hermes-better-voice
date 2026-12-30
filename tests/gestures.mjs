// Holds, taps, Escape and the mic's lifetime, against the real plugin.js (tests/lib/live.mjs).
// Usage: node tests/gestures.mjs
import { env, eq, done, run, sleep, key, fire, tapMic, speak, quiet, dictate, state, until, goChat, takesStarted, setText, box, micB, page, text, WARM } from './lib/live.mjs'

const tapSpace = async ms => {
  key('keydown', 'Space')
  await sleep(ms)
  key('keyup', 'Space')
}

// ── the mic always closes (G1, G2, G7) ──
await run('warm timer during a hold', {}, async () => {
  await dictate(600)
  await sleep(WARM - 40)
  await tapSpace(80) // the close timer runs while Space is down
  await sleep(2 * WARM + 300)
  eq('a space typed as the warm mic is due to close does not keep it open', env.mics.size, 0)
})
await run('slow mic', {}, async () => {
  env.gumDelay = 2600
  await tapSpace(200)
  await sleep(2800)
  eq('(the slow mic did open)', env.mics.size, 1)
  await sleep(2300)
  eq('a mic that opens after its close timer ran is closed', env.mics.size, 0)
})
await run('unload while opening', {}, async p => {
  env.gumDelay = 300
  key('keydown', 'Space')
  await sleep(200)
  p.dispose()
  await sleep(500)
  eq('a mic that opens after the plugin was unloaded is released, no toast', [env.mics.size, env.toasts], [0, []])
})
await run('no AudioContext', {}, async () => {
  env.acFails = true
  await tapSpace(400)
  await sleep(100)
  eq('no audio context: the stream is released', env.mics.size, 0)
})

done()
