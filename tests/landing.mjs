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

// ── a gateway restart mid-dictation (GW1): the whole take is sent again, in pieces the gateway accepts ──
await run('gateway restart', {}, async () => {
  env.texts = ['A very long dictation']
  let restarted = false
  env.rest = (path, opts) => {
    if (/\/end$/.test(path) && !restarted) {
      restarted = true
      throw new Error('404 unknown_take')
    }
    if (/\/audio\?/.test(path) && opts.upload.bytes.byteLength > 2 * 1024 * 1024) throw new Error('400 chunk_too_large')
  }
  key('keydown', 'Space')
  await sleep(400)
  const f = new Float32Array(1024).fill(0.1)
  for (let i = 0; i < 1250; i++) {
    env.proc.onaudioprocess({ inputBuffer: { getChannelData: () => f } }) // 80 s = 2.5 MB
    if (i % 100 === 0) await sleep(60)
  }
  key('keyup', 'Space')
  await landed(1)
  eq('a take longer than one request survives a gateway restart', [restarted, text()], [true, 'A very long dictation'])
  eq('no request over 1 MiB', Math.max(...env.posts) <= 1024 * 1024, true)
})

// ── hold Space on the page, two chats open (T9) ──
await run('two composers', {}, async () => {
  const tile = box.closest('[data-composer-target]').cloneNode(true)
  tile.dataset.composerTarget = 'tile:sA' // the focused chat is open as a tile; the main composer is another chat's
  document.body.append(tile)
  const e = key('keydown', 'Space', {}, page)
  eq('hold Space on the page goes to the focused chat’s composer', [e.defaultPrevented, document.activeElement === tile.querySelector('[contenteditable]')], [true, true])
  key('keyup', 'Space', {}, page)
  tile.querySelector('[contenteditable]').remove()
  page.focus()
  const e2 = key('keydown', 'Space', {}, page)
  eq('...and does nothing when that has no text box', [e2.defaultPrevented, document.activeElement === page], [false, true])
  key('keyup', 'Space', {}, page)
  tile.remove()
})

// ── the space a hold types before it becomes a hold (T12) ──
for (const [name, before, caret, typed, want] of [
  ['mid-text', 'start end', 5, 'start  end', 'start alpha beta gamma delta epsilon end'],
  ['at the end', 'start', 5, 'start ', 'start alpha beta gamma delta epsilon']
])
  await run('typed space ' + name, {}, async () => {
    env.texts = ['alpha beta gamma delta epsilon']
    setText(before, caret)
    key('keydown', 'Space')
    document.execCommand('insertText', false, ' ') // the browser types it
    eq(`(${name}: the space was typed)`, text(), typed)
    await sleep(400)
    eq(`${name}: the space goes when the hold starts`, text(), before)
    await speak(700)
    key('keyup', 'Space')
    await landed(1)
    eq(`${name}: no extra space after dictating`, text(), want)
  })

// ── "scratch that" (T10) ──
const heard = async s => {
  const n = env.calls.filter(c => /\/ack$/.test(c)).length
  env.texts.push(s)
  await speak(900)
  await quiet(1500)
  await landed(n + 1)
}
await run('scratch that', { handsFree: true, hfTrigger: { kind: 'key', code: 'F13' } }, async () => {
  setText('start end', 6)
  key('keydown', 'F13')
  key('keyup', 'F13')
  await quiet(700)
  await heard('alpha beta gamma delta epsilon')
  eq('(it landed mid-text)', text(), 'start alpha beta gamma delta epsilon end')
  await heard('scratch that')
  eq('"scratch that" takes a sentence back out of the middle of the text', text(), 'start end')
})

done()
