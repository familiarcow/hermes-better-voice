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
await run('typing', {}, async () => {
  let opened = 0
  for (const ms of [60, 130, 180, 230]) {
    setText('some words', 10)
    key('keydown', 'Space')
    await sleep(ms)
    opened = Math.max(opened, env.mics.size)
    key('keyup', 'Space')
    await sleep(120)
    opened = Math.max(opened, env.mics.size)
  }
  eq('a space typed at any speed under the hold delay never opens the mic', opened, 0)
})
const F13 = { trigger: { kind: 'key', code: 'F13' } }
await run('slow mic', F13, async () => {
  env.gumDelay = 2600
  key('keydown', 'F13')
  await sleep(200)
  key('keyup', 'F13')
  await sleep(2800)
  eq('(the slow mic did open)', env.mics.size, 1)
  await sleep(2300)
  eq('a mic that opens after its close timer ran is closed', env.mics.size, 0)
})
await run('unload while opening', {}, async p => {
  env.gumDelay = 300
  key('keydown', 'Space')
  await sleep(400)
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

// ── Escape and Enter ──
await run('Escape in another chat', {}, async p => {
  env.hold = true
  await dictate()
  await until(() => env.calls.some(c => /\/end$/.test(c)))
  await goChat('rB', 'sB')
  const e = key('keydown', 'Escape', { key: 'Escape' })
  await sleep(30)
  eq("Escape in chat B leaves chat A's transcribing take alone", [e.defaultPrevented, env.calls.some(c => /^DELETE/.test(c))], [false, false])
})
await run('Escape in the same chat', {}, async () => {
  env.hold = true
  await dictate()
  await until(() => env.calls.some(c => /\/end$/.test(c)))
  const e = key('keydown', 'Escape', { key: 'Escape' })
  await sleep(30)
  eq('Escape still discards a take transcribing for this chat', [e.defaultPrevented, env.calls.some(c => /^DELETE/.test(c))], [true, true])
})
for (const k of ['Enter', 'Escape'])
  await run(k + ' during an armed hold', {}, async () => {
    env.hold = true
    await dictate()
    await sleep(WARM + 300) // the mic closed; the take is still transcribing
    setText('x', 1)
    key('keydown', 'Space')
    await sleep(200) // armed, not started
    const open = env.mics.size
    key('keydown', k, { key: k })
    key('keyup', 'Space')
    await sleep(2300)
    eq(`${k} while a hold is only armed leaves the mic closed`, [open, env.mics.size], [0, 0])
  })

// ── pressing again while the mic opens (G4) ──
await run('second hold while the mic opens', {}, async () => {
  env.gumDelay = 1200
  key('keydown', 'Space')
  await sleep(400) // started, mic not open yet
  key('keyup', 'Space')
  key('keydown', 'Space')
  await sleep(1300)
  await speak(800)
  eq('a second hold while the mic is still opening records', state(), 'recording')
  key('keyup', 'Space')
  eq('...and lands', [await until(() => text()), text()], [true, 'hello there my friend again'])
})

// ── a modifier as the hands-free key (G5) ──
await run('Right ⌘', { handsFree: true, hfTrigger: { kind: 'key', code: 'MetaRight' } }, async () => {
  const down = () => key('keydown', 'MetaRight', { key: 'Meta', metaKey: true }, page)
  const up = () => (key('keyup', 'MetaRight', { key: 'Meta' }, page), sleep(30))
  down()
  key('keydown', 'KeyC', { key: 'c', metaKey: true }, page)
  await up()
  eq('⌘C does not start hands-free', state(), null)
  down()
  fire(page, 'pointerdown', { metaKey: true })
  await up()
  eq('⌘-click does not start hands-free', state(), null)
  down()
  window.dispatchEvent(new window.Event('blur')) // ⌘Tab
  await up()
  eq('⌘Tab does not start hands-free', state(), null)
  down()
  await up()
  eq('the key on its own starts hands-free', state(), 'hf')
  down()
  await up()
  eq('...and stops it', state(), null)
})

// ── push-to-talk inside hands-free (G8, G9) ──
const HF_KEY = { handsFree: true, hfTrigger: { kind: 'key', code: 'F13' } }
const hfKey = async () => {
  key('keydown', 'F13', {}, page)
  key('keyup', 'F13', {}, page)
  await sleep(30)
}
await run('PTT in hands-free', HF_KEY, async () => {
  await hfKey()
  await quiet(700)
  await dictate(1000)
  await quiet(1500)
  await sleep(100)
  eq('push-to-talk inside hands-free makes one take, not two', takesStarted(), 1)
  await speak(700)
  await quiet(1500)
  await sleep(100)
  eq('...and hands-free still hears the next sentence', takesStarted(), 2)
})
await run('Escape after a new PTT take', HF_KEY, async () => {
  env.hold = true
  await hfKey()
  await quiet(700)
  await dictate(600)
  await until(() => env.calls.some(c => /\/end$/.test(c)))
  key('keydown', 'Escape', { key: 'Escape' })
  await quiet(1500)
  await dictate(600)
  await sleep(50)
  key('keydown', 'Escape', { key: 'Escape' })
  await sleep(30)
  eq('Escape cancels the new push-to-talk take first and keeps listening', state(), 'hf')
  key('keydown', 'Escape', { key: 'Escape' })
  await sleep(30)
  eq('...the one after exits', state(), null)
})

// ── a hold or press that is taken away ──
await run('chat switch with Space down', {}, async () => {
  key('keydown', 'Space')
  await sleep(400)
  await goChat('rB', 'sB')
  const rep = key('keydown', 'Space', { repeat: true })
  const up = key('keyup', 'Space')
  const next = key('keydown', 'Space', { repeat: true })
  eq('switching chats while holding Space: its repeats never type into the new chat', [rep.defaultPrevented, up.defaultPrevented, next.defaultPrevented], [true, true, false])
})
for (const [name, cancel] of [['blur', () => window.dispatchEvent(new window.Event('blur'))], ['pointercancel', () => fire(micB, 'pointercancel')]])
  for (const handsFree of [true, false])
    await run(name, { handsFree }, async () => {
      fire(micB, 'pointerdown')
      await sleep(60)
      cancel()
      await sleep(60)
      eq(`${name} right after pressing the mic starts nothing (hands-free ${handsFree ? 'on' : 'off'})`, state(), null)
      await sleep(WARM + 200)
      eq('...and the mic closes', env.mics.size, 0)
    })
await run('blur during a mic hold', {}, async () => {
  fire(micB, 'pointerdown')
  await sleep(300)
  await speak(600)
  window.dispatchEvent(new window.Event('blur'))
  eq('a mic hold still ends as a take when the window loses focus', await until(() => text()), true)
})
await run('mic tap', { handsFree: true }, async () => {
  await tapMic()
  await quiet(1500) // the take the tap adopted ends: nobody spoke
  eq('a tap on the mic still starts hands-free', state(), 'hf')
})

done()
