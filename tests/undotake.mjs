// ⌘Z (Ctrl+Z off-Mac) right after a take lands removes that whole take (fix-undotake).
// Runs the real ⌘Z block and insert() (cut out of desktop/plugin.js) against a fake composer whose draft behaves
// like Hermes's (host.composer.insertText = appendExternalText: 'inline' joins with a space, 'block' with a blank
// line, value trimmed; setDraft repaints), plus the pure createTakeUndo / takeEntry / takeDelta / undoKeyKind.
// Usage: node tests/undotake.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const orig = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
const strip = s =>
  s
    .replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
    .replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
    .replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
const dir = mkdtempSync(join(tmpdir(), 'bv-undotake-'))
writeFileSync(join(dir, 'plugin.mjs'), strip(orig))
const m = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)
const { createTakeUndo, takeEntry, takeDelta, takeUndoPlan, undoKeyKind, TAKE_UNDO_MAX } = m

let ok = true
const eq = (name, got, want) => {
  const pass = JSON.stringify(got) === JSON.stringify(want)
  ok &&= pass
  console.log(pass ? 'PASS' : 'FAIL', name, pass ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
}
const has = (name, re) => eq(`wiring: ${name}`, re.test(orig), true)
const cut = (re, name) => {
  const hit = re.exec(orig)
  if (!hit) throw new Error(`cannot find ${name}`)
  return hit[0]
}

// ── pure parts ──
eq('undoKeyKind: ⌘Z', undoKeyKind({ key: 'z', metaKey: true }), 'undo')
eq('undoKeyKind: Ctrl+Z (off-Mac; Hermes accepts either)', undoKeyKind({ key: 'z', ctrlKey: true }), 'undo')
eq('undoKeyKind: ⇧⌘Z = redo (key is "Z" with Shift)', undoKeyKind({ key: 'Z', metaKey: true, shiftKey: true }), 'redo')
eq('undoKeyKind: Ctrl+Y = redo', undoKeyKind({ key: 'y', ctrlKey: true }), 'redo')
eq('undoKeyKind: plain z / ⌥⌘Z / composing → null', [undoKeyKind({ key: 'z' }), undoKeyKind({ key: 'z', metaKey: true, altKey: true }), undoKeyKind({ key: 'z', metaKey: true, isComposing: true })], [null, null, null])
eq('takeDelta: an append (with the separator)', takeDelta('Hi.', 'Hi. There.'), { start: 3, added: ' There.' })
eq('takeDelta: a middle insert (greedy prefix; same text either split)', takeDelta('ab cd', 'ab XY cd'), { start: 3, added: 'XY ' })
eq('takeDelta: not one insertion → null', [takeDelta('abc', 'xbcd'), takeDelta('abc', 'ab')], [null, null])
eq('takeEntry: append whose added text is the take', takeEntry('Hi.', 'Hi.\n\nThere.', ' There. ')?.added, '\n\nThere.')
eq('takeEntry: user typed during the insert → no entry', takeEntry('Hi.', 'Hi.x There.', 'There.'), null)
eq('takeEntry: in-place insert matches the typed string', takeEntry('a  b', 'a fix b', 'Fix.', 'fix ')?.start, 2)
eq('takeEntry: in-place split slides to the typed string (caret exact)', takeEntry('ab cd', 'ab XY cd', 'XY', ' XY'), { before: 'ab cd', after: 'ab XY cd', start: 2, added: ' XY' })
const e0 = takeEntry('A', 'A B', 'B')
eq('takeUndoPlan: undo only from the state it left', [takeUndoPlan(e0, 'A B'), takeUndoPlan(e0, 'A Bx')], [{ text: 'A', caret: 1 }, null])
eq('takeUndoPlan: redo only from the state undo left', [takeUndoPlan(e0, 'A', 'redo'), takeUndoPlan(e0, 'Ax', 'redo')], [{ text: 'A B', caret: 3 }, null])
{
  const u = createTakeUndo(3)
  for (const n of [1, 2, 3, 4]) u.push('k', { n })
  eq('createTakeUndo: keeps the newest max', [u.size('k'), u.top('k').n], [3, 4])
  const t = u.top('k')
  u.undone('k', t)
  eq('createTakeUndo: undone moves it to redo', [u.top('k').n, u.topRedo('k').n], [3, 4])
  u.push('k', { n: 5 })
  eq('createTakeUndo: a new take clears redo', u.topRedo('k'), null)
  u.drop('k')
  eq('createTakeUndo: drop', [u.has('k'), u.top('k')], [false, null])
}
eq('default depth', TAKE_UNDO_MAX, 5)

// ── the real wiring against a fake composer ──
const undoBlock = cut(/\n {4}\/\/ ── ⌘Z \/ Ctrl\+Z: the whole last take[\s\S]*?(?=\n {4}\/\/ ── ordered insertion ──)/, 'take undo block')
const insertSrc = cut(/\n {4}const insert = async t => \{[\s\S]*?\n {4}\}\n/, 'insert')

class FakeEl {
  constructor(o = {}) {
    Object.assign(this, { isContentEditable: false, isConnected: true, inComposer: false, events: [] }, o)
  }
  closest(sel) {
    return this.inComposer && sel === '[data-composer-target]' ? { dataset: { composerTarget: this.target || 'main' } } : null
  }
  dispatchEvent(ev) {
    this.events.push(ev)
    return true
  }
}

function world({ mode = 'inline', focused = 'rA', draft = '' } = {}) {
  const w = { drafts: { rA: draft, rB: '' }, mode, focused, inserts: [], cancelled: [], caret: null, frames: [] }
  const box = {
    get textContent() {
      return w.drafts[w.focused].replace(/\n/g, '') // <br>s are not text (the plugin's own checks use textContent)
    },
    get childNodes() {
      return [{ nodeType: 3, nodeValue: w.drafts[w.focused] }]
    },
    nodeType: 1,
    tagName: 'DIV',
    dataset: {}
  }
  w.box = box
  w.editor = new FakeEl({ isContentEditable: true, inComposer: true })
  const append = (sid, text, how) => {
    const value = text.trim()
    if (!value) return false
    const base = how === 'inline' ? w.drafts[sid].trimEnd() : w.drafts[sid]
    const sep = how === 'inline' ? (base ? ' ' : '') : base && !base.endsWith('\n') ? '\n\n' : ''
    w.drafts[sid] = `${base}${sep}${value}`
    return true
  }
  const env = {
    createTakeUndo,
    takeEntry,
    takeDelta,
    takeUndoPlan,
    undoKeyKind,
    IS_MAC: true,
    COMPOSER: '[data-composer-target]',
    HTMLElement: FakeEl,
    KeyboardEvent: class {
      constructor(type, o) {
        Object.assign(this, { type }, o)
      }
    },
    disposed: false,
    host: {
      composer: {
        getDraft: async sid => (sid in w.drafts ? w.drafts[sid] : null),
        setDraft: async (sid, text) => {
          if (!(sid in w.drafts)) return false
          w.drafts[sid] = text
          return true
        },
        insertText: async (sid, text, o) => {
          w.inserts.push(text)
          return append(sid, text, o.mode)
        }
      }
    },
    sendKey: (t, a) => `${t}|${a ?? ''}`,
    sidOf: a => a ?? 'new',
    focusedSid: () => w.focused,
    targetOf: el => el?.closest?.('[data-composer-target]')?.dataset?.composerTarget || 'main',
    composerBox: () => box,
    cancelCountdown: key => w.cancelled.push(key),
    hf: { lastTake: null },
    hfUnsent: new Set(),
    consume: e => {
      e.eaten = true
    },
    requestAnimationFrame: f => {
      f()
      return 0
    },
    document: {
      createRange: () => ({
        setStart: (n, off) => (w.caret = off),
        setStartBefore: () => {},
        selectNodeContents: () => (w.caret = w.drafts[w.focused].length),
        collapse: () => {}
      }),
      get activeElement() {
        return w.editor
      }
    },
    window: { getSelection: () => ({ removeAllRanges: () => {}, addRange: () => {} }) },
    // insert()'s other collaborators
    animOn: () => false,
    canHighlight: () => false,
    placeAtSelection: t => !!t.placeHere && t.placeHere(w, t),
    P: () => ({ insertStyle: w.mode }),
    land: () => {},
    justInserted: [],
    forScope: () => {},
    api: async () => ({}),
    autoOn: () => false,
    sameChat: () => true,
    chatNow: () => ({}),
    parkAway: () => {},
    ctx: { os: { writeClipboard: async () => {} } },
    toast: () => {}
  }
  // eslint-disable-next-line no-new-func
  const f = new Function('env', `with (env) { ${undoBlock}\n${insertSrc}\n return { takeUndo, undoReady, onUndoKeys, onUndoInput, insert, chain: () => undoChain } }`)
  const scope = new Proxy(env, { has: () => true, get: (o, k) => (k in o ? o[k] : k === Symbol.unscopables ? undefined : globalThis[k]) })
  Object.assign(w, f(scope), { env })
  let seq = 0
  w.land = async (text, o = {}) => {
    const t = { id: 't' + ++seq, seq, target: 'main', addr: w.focused, stored: 's' + w.focused, text, state: 'ready', tries: 0, ...o }
    await w.insert(t)
    return t
  }
  w.key = async (o = {}) => {
    const e = { key: 'z', metaKey: true, target: w.editor, ...o }
    w.onUndoKeys(e)
    await w.chain()
    return { eaten: !!e.eaten, replayed: w.editor.events.length }
  }
  w.type = s => (w.drafts[w.focused] += s)
  return w
}

{
  const w = world({ draft: 'Dear team,' })
  await w.land('please ship it.')
  eq('lands as one append', w.drafts.rA, 'Dear team, please ship it.')
  const r = await w.key()
  eq('⌘Z: removes exactly that take, separator included, in one step', [w.drafts.rA, r.eaten, r.replayed], ['Dear team,', true, 0])
  eq('⌘Z: caret back where the take started', w.caret, 'Dear team,'.length)
  const r2 = await w.key()
  eq('⌘Z with no take left: not swallowed, Hermes gets it', [r2.eaten, r2.replayed, w.drafts.rA], [false, 0, 'Dear team,'])
}
{
  const w = world({ mode: 'block', draft: 'Notes' })
  await w.land('First line.')
  await w.key()
  eq('block insert: the blank line it added goes too', w.drafts.rA, 'Notes')
}
{
  const w = world()
  const r = await w.key()
  eq('no take at all: ⌘Z not swallowed', [r.eaten, r.replayed], [false, 0])
  const outside = { key: 'z', metaKey: true, target: new FakeEl() }
  w.onUndoKeys(outside)
  eq('⌘Z outside a composer: untouched', !!outside.eaten, false)
}
{
  const w = world({ draft: 'Start.' })
  for (let i = 1; i <= 7; i++) await w.land(`Take ${i}.`)
  const out = []
  for (let i = 0; i < 6; i++) out.push((await w.key()).eaten)
  eq('stack: five takes walk back, the sixth ⌘Z falls through', out, [true, true, true, true, true, false])
  eq('stack: what is left after five', w.drafts.rA, 'Start. Take 1. Take 2.')
}
{
  const w = world({ draft: 'Hi.' })
  await w.land('One.')
  await w.land('Two.')
  w.type('x') // the user typed after the take
  const r = await w.key()
  eq('edit after a take: ⌘Z not swallowed, the stack is dropped', [r.eaten, w.drafts.rA, w.takeUndo.has('main|rA')], [false, 'Hi. One. Two.x', false])
  w.drafts.rA = 'Hi. One. Two.' // typed it away again: the takes stay dropped
  eq('…and stays dropped', (await w.key()).eaten, false)
}
{
  const w = world({ draft: 'Hi.' })
  await w.land('One.')
  w.drafts.rA = 'Oh hi. One.' // an edit before the take shifts it
  eq('edit before (shifting) the take: falls through', (await w.key()).eaten, false)
}
{
  const w = world({ draft: 'Hi.' })
  await w.land('One.')
  w.drafts.rA = 'Hi. One. ' // a space typed after: the editor text differs
  eq('a trailing space typed after the take: falls through', (await w.key()).eaten, false)
}
{
  const w = world({ draft: 'Hi.' })
  await w.land('One.')
  w.focused = 'rB' // switched chat
  const r = await w.key()
  eq('chat switch: ⌘Z in the other chat is not swallowed', [r.eaten, w.drafts.rA], [false, 'Hi. One.'])
  has('a chat switch clears every stack', /if \(moved\) \{\n\s+disarmHold\(\)\n\s+takeUndo\.clear\(\)/)
}
{
  const w = world({ draft: 'Hi.' })
  await w.land('One.')
  w.env.countdowns = new Map([['main|rA', {}]])
  eq('countdown hint: shown while ⌘Z would work', w.undoReady('main|rA'), true)
  w.type('!')
  eq('countdown hint: gone once the text was edited', w.undoReady('main|rA'), false)
  w.drafts.rA = 'Hi. One.'
  await w.key()
  eq('countdown: ⌘Z removes the take and cancels that send', [w.drafts.rA, w.cancelled], ['Hi.', ['main|rA']])
}
{
  const w = world({ draft: '' })
  await w.land('Send this.', { hf: true })
  w.drafts.rA = '' // sent (hands-free / Enter / Send button clears the draft)
  const r = await w.key()
  eq('sent take: ⌘Z falls through untouched', [r.eaten, r.replayed], [false, 0])
  has('a send by the Send button drops the stack', /btn instanceof HTMLButtonElement\) \{\n\s+takeUndo\.drop\(key\)/)
  has('a send by submit() drops the stack', /if \(ok\) \{\n\s+markSent\(addr, stored\)\n\s+takeUndo\.drop\(key\)\n\s+\/\/ submit\(\) sends the text/)
has('Enter by hand drops the stack', /if \(!pend\.length\) return userSent\(target\)/)
has('...as does the Send button', /const userSent = target => \{[\s\S]{0,200}takeUndo\.drop\(key\)/)
  has('a countdown firing (incl. send away) drops the stack', /hfUnsent\.delete\(key\) \/\/ this send takes the draft as it is\n\s+takeUndo\.drop\(key\)/)
}
{
  const w = world({ draft: 'Q:' })
  const t = await w.land('Hello world.', { partial: 'hello wold', confirmed: 'Hello' }) // the row showed the preview
  eq('preview→final: only the final text ever reaches the composer', w.inserts, ['Hello world.'])
  await w.key()
  eq('preview→final: ⌘Z removes the whole final text in one step', w.drafts.rA, 'Q:')
  await w.land('hello wold') // final pass failed: the preview text lands (one insert all the same)
  await w.key()
  eq('preview fallback: also one step', [w.drafts.rA, t.state], ['Q:', 'inserted'])
}
{
  const w = world({ draft: 'Hi.' })
  w.hfLast = null
  await w.land('Scratch me.', { hf: true })
  w.env.hf.lastTake = { text: 'Scratch me.', addr: 'rA' }
  await w.key()
  eq('hands-free: undone take is no longer what "scratch that" removes', w.env.hf.lastTake, null)
}
{
  const w = world({ draft: 'Hi.' })
  await w.land('One.')
  await w.key()
  const r = await w.key({ key: 'Z', shiftKey: true })
  eq('⇧⌘Z after a take undo: re-inserts it', [w.drafts.rA, r.eaten, w.caret], ['Hi. One.', true, 'Hi. One.'.length])
  await w.key()
  eq('…and ⌘Z takes it out again', w.drafts.rA, 'Hi.')
  w.type(' typed')
  eq('⇧⌘Z after an edit: falls through to native redo', (await w.key({ key: 'Z', shiftKey: true })).eaten, false)
}
{
  const w = world({ draft: 'Hi.' })
  await w.land('One.')
  // the editor text still matches but the draft was changed some way the editor text does not show (a newline)
  w.drafts.rA = 'Hi. One.\n'
  const r = await w.key()
  eq('draft mismatch found after claiming: replayed to Hermes, nothing removed', [r.eaten, r.replayed, w.drafts.rA], [true, 1, 'Hi. One.\n'])
  eq('replayed event is ignored by our own handler', (w.onUndoKeys(w.editor.events[0]), w.editor.events[0].eaten), undefined)
}
{
  const w = world({ draft: 'Hi.' })
  await w.land('One.')
  const ev = { inputType: 'historyUndo', preventDefault() { this.p = true }, stopImmediatePropagation() {} }
  w.onUndoInput(ev)
  await w.chain()
  eq('Edit menu (beforeinput historyUndo): also takes the take out', [w.drafts.rA, !!ev.p], ['Hi.', true])
  const ev2 = { inputType: 'historyUndo', preventDefault() { this.p = true }, stopImmediatePropagation() {} }
  w.onUndoInput(ev2)
  eq('…and with no take left it is not prevented', !!ev2.p, false)
}
{
  // placeAtSelection (insert at the caret) types its own string; it records it in t.landAt.text
  const w = world({ draft: 'a  b' })
  await w.land('Fix.', {
    placeHere: (ww, t) => {
      ww.drafts.rA = 'a fix b'
      t.landAt = { start: 2, length: 4, text: 'fix ' }
      return true
    }
  })
  const r = await w.key()
  eq('in-place insert: ⌘Z removes the typed string, caret where it went', [w.drafts.rA, r.eaten, w.caret], ['a  b', true, 2])
}
has('placeAtSelection records the exact typed string', /t\.landAt = \{ start: sel\.start, length: text\.length, text \}/)
has('listeners: keydown + beforeinput, before the send keys', /'keydown', onUndoKeys, opts\)[^\n]*\n\s+ctx\.addEventListener\(window, 'beforeinput', onUndoInput, opts\)\n\s+ctx\.addEventListener\(window, 'keydown', onSendKeys/)
has('countdown row hint mentions the undo key only when ⌘Z would work', /undoReady\(cd\.key\) \? ` · \$\{UNDO_KEY\} undoes it` : ''/)

console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
