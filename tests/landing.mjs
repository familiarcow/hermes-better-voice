// Where dictated text lands, against the real plugin.js (tests/lib/live.mjs): the caret's line, order, spacing,
// "scratch that". Usage: node tests/landing.mjs
import { env, eq, done, run, sleep, key, speak, quiet, dictate, state, until, setText, setCaret, input, box, page, text } from './lib/live.mjs'

const landed = async n => (await until(() => env.calls.filter(c => /\/ack$/.test(c)).length >= n), await sleep(60))

// ── lines (T3) ──
await run('start of a line', {}, async () => {
  env.texts = ['Alpha beta gamma delta epsilon']
  setText('first line\nsecond line', 11)
  await dictate()
  await landed(1)
  eq('dictating at the start of line 2 stays on line 2', text(), 'first line\nAlpha beta gamma delta epsilon second line')
})
await run('empty line', {}, async () => {
  env.texts = ['Alpha beta gamma delta epsilon']
  setText('one\n\nthree', 4)
  await dictate()
  await landed(1)
  eq('dictating on an empty line fills that line', text(), 'one\nAlpha beta gamma delta epsilon\nthree')
})
await run('highlight', {}, async () => {
  env.texts = ['new']
  setText('first line\nsecond line')
  setCaret(11, 17)
  await dictate()
  await landed(1)
  eq('a highlighted word at the start of line 2 is what gets replaced', text(), 'first line\nnew line')
})

// ── order (T2) ──
await run('two takes, same spot', {}, async () => {
  env.hold = true
  env.texts = ['one one one one one', 'two two two two two']
  setText('start end', 6)
  await dictate()
  await dictate()
  env.hold = false
  await landed(2)
  eq('two takes at the same spot land in the order they were said', text(), 'start one one one one one two two two two two end')
})
await run('two takes, two spots', {}, async () => {
  env.hold = true
  env.texts = ['one one one one one', 'two two two two two']
  setText('aa bb cc', 3)
  await dictate()
  setCaret(6)
  await dictate()
  env.hold = false
  await landed(2)
  eq('a later spot moves with the text put in before it', text(), 'aa one one one one one bb two two two two two cc')
})

done()
