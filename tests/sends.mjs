// When a message is sent, and to which chat, against the real plugin.js (tests/lib/live.mjs).
// Usage: node tests/sends.mjs
import { env, eq, done, run, sleep, key, fire, speak, quiet, dictate, state, until, goChat, setText, setCaret, input, box, sendB, page, text } from './lib/live.mjs'

const HF = { handsFree: true, hfTrigger: { kind: 'key', code: 'F13' }, hfPauseSend: false }
const hfKey = async () => {
  key('keydown', 'F13', {}, page)
  key('keyup', 'F13', {}, page)
  await sleep(30)
}
const acks = () => env.calls.filter(c => /\/ack$/.test(c)).length
// one hands-free sentence, heard as `heard`, until it landed
const say = async heard => {
  const n = acks()
  env.texts.push(heard)
  await speak(900)
  await quiet(1500)
  await until(() => acks() > n)
  await sleep(20)
}
const begin = async () => {
  setText('', 0)
  await hfKey()
  await quiet(700)
}

// ── "send it" survives the next sound (T1) ──
await run('send it, then a cough', HF, async () => {
  await begin()
  await say('Fix the login bug')
  await say('send it')
  env.texts = ['']
  key('keydown', 'Space')
  await sleep(400) // a hold in which nothing was said
  eq('(it was one)', document.documentElement.dataset.lw, 'recording')
  key('keyup', 'Space')
  await until(() => env.sent.length, 2500)
  eq('"send it" still sends after a take that came to nothing', env.sent, [['rA', 'Fix the login bug']])
})
await run('send it, then more words', HF, async () => {
  await begin()
  await say('Fix the login bug')
  await say('send it')
  await say('and add a test')
  await until(() => env.sent.length, 2500)
  eq('"send it" sends once the next sentence has landed too', env.sent, [['rA', 'Fix the login bug and add a test']])
})
await run('plain sentences', HF, async () => {
  await begin()
  await say('Fix the login bug')
  await say('and add a test')
  await sleep(1500)
  eq('without "send it" nothing sends by itself', env.sent, [])
})
await run('send it, more words, Escape', HF, async () => {
  await begin()
  await say('Fix the login bug')
  await say('send it')
  await dictate(500)
  key('keydown', 'Escape', { key: 'Escape' })
  await sleep(1500)
  eq('Escape still cancels it', [env.sent, text()], [[], 'Fix the login bug'])
})

// ── turning "Send after a pause" off (T11) ──
await run('pause-send off mid-countdown', { ...HF, hfPauseSend: true, hfPauseSec: 1.5 }, async p => {
  await begin()
  await say('Fix the login bug')
  p.setPrefs({ hfPauseSend: false })
  await sleep(2000)
  eq('turning "Send after a pause" off stops a running pause countdown', env.sent, [])
})
await run('send it, pause-send off', { ...HF, hfPauseSend: true, hfPauseSec: 5 }, async p => {
  await begin()
  await say('Fix the login bug')
  await say('send it')
  p.setPrefs({ hfPauseSend: false })
  await until(() => env.sent.length, 2500)
  eq('...but not a "send it" one', env.sent, [['rA', 'Fix the login bug']])
})

// ── typing while a message waits for Hermes to finish (T7) ──
await run('typing while waiting', HF, async () => {
  await begin()
  env.busy = { rA: true }
  await say('Fix the login bug')
  await hfKey() // stopping sends: waits for the reply in progress
  await sleep(200)
  setText('Fix the login bug on', 20)
  input()
  env.busy = {}
  await sleep(1000)
  eq('a waiting message is not sent mid-edit', env.sent, [])
  setText('Fix the login bug on Safari', 27)
  input()
  await until(() => env.sent.length, 4000)
  eq('...it goes once you stop typing', env.sent, [['rA', 'Fix the login bug on Safari']])
})

// ── a scheduled send after a chat switch (T8) ──
const PTT = { autoSend: true, autoSendDelaySec: 3 }
await run('mid-text take, then another chat', PTT, async () => {
  env.texts = ['Yes.']
  setText('start end', 6)
  await dictate()
  await until(() => acks())
  await goChat('rB', 'sB')
  await until(() => env.sent.length, 5000)
  eq('a take fitted into a sentence is still sent to its chat after a switch', env.sent, [['rA', 'start Yes end']])
})
await run('edited, then another chat', PTT, async () => {
  env.texts = ['Fix the login bug today']
  setText('', 0)
  await dictate()
  await until(() => acks())
  setText('Fix the logout bug today', 24)
  input()
  await goChat('rB', 'sB')
  await until(() => env.sent.length, 5000)
  eq('...so is one you corrected by hand', env.sent, [['rA', 'Fix the logout bug today']])
})

// ── sending by hand, or clearing the message, is the end of it (T5) ──
const clear = () => {
  setText('', 0)
  input()
}
await run('Send button during a countdown', PTT, async () => {
  env.texts = ['Fix the login bug today']
  setText('', 0)
  await dictate()
  await until(() => acks())
  fire(sendB, 'click')
  clear() // Hermes sent it and cleared the composer
  setText('a new half-written', 18)
  await sleep(4600)
  eq('clicking Send ends the countdown: what you type next is not sent', env.sent, [])
})
for (const [name, act] of [
  ['clicking Send', () => (fire(sendB, 'click'), setText('', 0))],
  ['clearing the box', clear],
  ['"scratch that"', () => say('scratch that')]
])
  await run(name, HF, async () => {
    await begin()
    await say('Fix the login bug today')
    await act()
    await sleep(50)
    eq(`(${name}: the box is empty)`, text(), '')
    setText('typed by hand', 13)
    input()
    await hfKey() // stop hands-free
    await sleep(600)
    eq(`after ${name}, stopping hands-free does not send what you typed`, env.sent, [])
  })

done()
