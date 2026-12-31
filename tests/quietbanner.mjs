// A chat whose Hermes profile has no Better Voice shows nothing until you try to dictate there; then the row in the
// composer says what is wrong and how to fix it. Against the real plugin.js (tests/lib/live.mjs).
// Usage: node tests/quietbanner.mjs   (PLUGIN_JS=<old plugin.js> shows the passive checks fail without the fix)
import { env, eq, done, run, sleep, key, fire, tapMic, speak, goChat, setText, setCaret, box, micB, page, text, takesStarted, barNodes } from './lib/live.mjs'

const MSG = p =>
  `Better Voice isn't on for the ${p} profile. Turn it on for that profile in Capabilities → Plugins, or where Hermes runs: ` +
  `hermes -p ${p} plugins enable better-voice (not installed there yet: hermes -p ${p} plugins install FamiliarCow/hermes-better-voice --enable)`
const shown = () => barNodes().filter(n => typeof n.props.children === 'string').map(n => n.props.children).join(' | ')
const nodes = () => barNodes().length
const dismiss = () => barNodes().find(n => n.props['aria-label'] === 'Dismiss')?.props.onClick({ preventDefault() {}, stopPropagation() {} })

const health = {} // profile -> 'missing' | 'down' | absent = fine
let opened = 0
const real = navigator.mediaDevices.getUserMedia
navigator.mediaDevices.getUserMedia = (...a) => (opened++, real(...a))
const go = async (profile, a) => {
  env.owner = { connectionId: 'local', profile }
  await goChat(a, 's' + a.slice(1))
}
const world = (name, prefs, fn, state = 'missing') =>
  run(name, prefs, async p => {
    for (const k of Object.keys(health)) delete health[k]
    health.glimmer = state
    env.rest = () => {
      const h = health[env.owner.profile]
      if (h === 'missing') throw new Error('404: {"detail":"Not Found"}')
      if (h === 'down') throw new Error('fetch failed')
    }
    opened = 0
    await go('glimmer', 'rG')
    await fn(p)
    eq(`${name}: no take, no toast`, [takesStarted(), env.toasts], [0, []])
  })
// a key the way a browser does it: unless it was eaten, Space types a space (and repeats while held)
const press = (code, el = box, o = {}) => {
  const e = key('keydown', code, o, el)
  if (code === 'Space' && !e.defaultPrevented) document.execCommand('insertText', false, ' ')
  return e
}
const holdKey = async (code, ms, el = box) => {
  press(code, el)
  const end = Date.now() + ms
  while (Date.now() < end) {
    await sleep(40)
    press(code, el, { repeat: true })
  }
  key('keyup', code, {}, el)
  await sleep(30)
}
const shortcut = async () => window.dispatchEvent(new window.CustomEvent('hermes:composer-dictation', { cancelable: true, detail: { target: 'main' } }))
const F13 = { kind: 'key', code: 'F13' }

await world('passive', {}, async () => {
  eq('opening the chat shows nothing and takes no space', [shown(), nodes()], ['', 0])
  setText('hello', 5)
  for (let i = 0; i < 4; i++) {
    press('Space')
    await sleep(60)
    key('keyup', 'Space')
    await sleep(30)
  }
  eq('typed spaces are all there', text(), 'hello    ')
  setText('')
  setCaret(0)
  press('Space')
  await sleep(120)
  key('keyup', 'Space')
  await sleep(300)
  eq('a slow tap in an empty composer types its space', text(), ' ')
  await go('default', 'rA')
  await go('glimmer', 'rH')
  eq('typing and switching back show nothing', [shown(), nodes()], ['', 0])
  eq('mic never opened', opened, 0)
})

const attempts = [
  ['Space hold, text', {}, async () => (setText('hello', 5), holdKey('Space', 500)), 'hello'],
  ['Space hold, mid-text', {}, async () => (setText('hello', 2), holdKey('Space', 500)), 'hello'],
  ['Space hold, empty composer', {}, async () => (setCaret(0), holdKey('Space', 450)), ''],
  ['Space hold, highlighted text', {}, async () => (setText('hello'), setCaret(0, 5), holdKey('Space', 450)), 'hello'],
  ['F13 hold', { trigger: F13 }, () => holdKey('F13', 450)],
  ['F13 hold from the page', { trigger: F13 }, () => holdKey('F13', 450, page)],
  ['mouse-button hold', { trigger: { kind: 'mouse', button: 4 } }, async () => {
    fire(box, 'mousedown', { button: 4 })
    await sleep(400)
    fire(box, 'mouseup', { button: 4 })
  }],
  ['mic tap', {}, tapMic],
  ['mic hold', {}, async () => {
    fire(micB, 'pointerdown')
    await sleep(400)
    fire(micB, 'pointerup')
    fire(micB, 'click')
  }],
  ['mic by keyboard', {}, async () => fire(micB, 'click', { detail: 0 })],
  ['mic tap, hands-free on', { handsFree: true }, tapMic],
  ['hands-free key', { handsFree: true, hfTrigger: F13 }, () => holdKey('F13', 40)],
  ["Hermes's dictation shortcut", {}, shortcut]
]
for (const [name, prefs, act, want = 'draft'] of attempts)
  await world(name, prefs, async () => {
    if (want === 'draft') setText('draft', 5)
    await act()
    await sleep(40)
    eq(`${name}: says what is wrong and the fix`, shown(), MSG('glimmer'))
    eq(`${name}: mic stays closed, text unchanged`, [opened, text()], [0, want])
  })

for (const [name, prefs, act] of [
  ['F13 tap', { trigger: F13 }, () => holdKey('F13', 60)],
  ['mouse-button click', { trigger: { kind: 'mouse', button: 4 } }, async () => {
    eq('a click there keeps its stock action', [fire(box, 'mousedown', { button: 4 }).defaultPrevented, fire(box, 'mouseup', { button: 4 }).defaultPrevented], [false, false])
  }]
])
  await world(name, prefs, async () => {
    await act()
    await sleep(400)
    eq(`${name}: not an attempt`, [shown(), opened], ['', 0])
  })

await world('lifetime', {}, async () => {
  await tapMic()
  dismiss()
  eq('✕ dismisses it', nodes(), 0)
  await tapMic()
  eq('trying again shows it again', shown(), MSG('glimmer'))
  await go('glimmer', 'rH')
  eq('another chat of the same profile: gone', nodes(), 0)
  await go('glimmer', 'rG')
  eq('and still gone on return', nodes(), 0)
  await tapMic()
  await go('default', 'rA')
  eq('a chat of a profile that has it: gone', nodes(), 0)
  await go('glimmer', 'rG')
  eq('back again: still gone', nodes(), 0)
  await tapMic()
  eq('(shown before it is turned on)', shown(), MSG('glimmer'))
  delete health.glimmer // turned on there
  await tapMic() // this attempt re-checks
  await sleep(40)
  eq('Better Voice turned on there: gone', nodes(), 0)
})

await world('attempt before the first check answers', {}, async () => {
  let answer
  env.rest = path => path === '/health' && new Promise((_, no) => (answer = () => no(new Error('404'))))
  await go('near-bot', 'rN')
  await tapMic()
  eq('nothing claimed while unknown', nodes(), 0)
  answer()
  await sleep(30)
  eq('shown once the check says it is missing', shown(), MSG('near-bot'))
})

await world('backend unreachable', { trigger2: F13 }, async () => {
  setText('draft', 5)
  eq('passive: nothing', nodes(), 0)
  await tapMic()
  await holdKey('F13', 450)
  await shortcut()
  await sleep(40)
  eq('attempts do nothing, as before: never "not on for this profile"', [nodes(), opened, text()], [0, 0, 'draft'])
  const e = key('keydown', 'Space')
  await sleep(450)
  key('keyup', 'Space')
  eq('Space is left alone', [e.defaultPrevented, nodes()], [false, 0])
}, 'down')

// a take that was really started still reports its failure
for (const [name, rest, want] of [
  ['routes gone as a take starts', () => { throw new Error('404') }, /^Better Voice isn't on for the default profile\./],
  ['backend lost as a take starts', path => { if (path === '/health') return { ok: false }; throw new Error('fetch failed') }, /could not reach its backend, so that dictation stopped/]
])
  await run(name, {}, async () => {
    env.rest = rest
    key('keydown', 'Space')
    await sleep(350)
    await speak(800)
    await sleep(100)
    key('keyup', 'Space')
    eq(`${name}: the row says so`, want.test(shown()), true)
    dismiss()
    eq(`${name}: ✕ dismisses it`, nodes(), 0)
  })
done()
