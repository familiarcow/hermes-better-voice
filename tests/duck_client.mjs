// Duck client tests: the real createDucker() from desktop/plugin.js against a fake helper, a fake gateway and fake
// timers. Asserts the call sequence: hold just after the start beep -> renew every second -> release on stop;
// nothing when off; mode choice (helper / same-computer gateway / none); fail-open.
// Usage: node tests/duck_client.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let src = readFileSync(join(root, 'desktop', 'plugin.js'), 'utf8')
// the SDK/React imports aren't needed by createDucker: swap them for stubs so the module loads under plain Node
src = src.replace(/^import \{[\s\S]*?\} from '@hermes\/plugin-sdk'\n/m, 'const atom=()=>{},Button=0,host={},ListRow=0,PALETTE_AREA=0,pluginSettingsHref=0,SegmentedControl=0,SETTINGS_PLUGINS_AREA=0,ToggleRow=0,useValue=0\n')
src = src.replace(/^import \{[^}]*\} from 'react'\n/m, 'const useEffect=0,useRef=0,useState=0\n')
src = src.replace(/^import \{[^}]*\} from 'react\/jsx-runtime'\n/m, 'const jsx=0,jsxs=0\n')
const dir = mkdtempSync(join(tmpdir(), 'bv-duck-client-'))
writeFileSync(join(dir, 'plugin.mjs'), src)
const { createDucker } = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)

let ok = true
const check = (name, cond, extra = '') => {
  ok &&= !!cond
  console.log(cond ? 'PASS' : 'FAIL', name, extra)
}
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
}

function rig({ helper = 'ok', local = false, gatewaySupported = true, enabled = true, delay = 260 } = {}) {
  let now = 0
  let seq = 0
  const timers = new Map()
  const calls = []
  const setHelper = m => (helper = m)
  const deps = {
    helper: async (path, opts) => {
      calls.push(`helper ${opts.method} ${path}`)
      if (helper === 'down') throw new TypeError('Failed to fetch')
      if (path === '/status') return { status: 200, json: { version: '1.0', holding: false, token_ok: helper === 'ok' ? true : false } }
      if (helper === 'badkey') return { status: 401, json: { error: 'token' } }
      return { status: 200, json: { ok: true, holding: path === '/hold' } }
    },
    gateway: async (path, opts) => {
      calls.push(`gateway ${opts.method} ${path}`)
      if (path === '/duck/status') {
        if (gatewaySupported === 'old') throw new Error('404')
        return { supported: gatewaySupported, holding: false }
      }
      return { ok: true }
    },
    isLocalGateway: async () => local,
    enabled: () => enabled,
    level: () => 15,
    startDelayMs: () => delay,
    setTimeout: (fn, ms) => (timers.set(++seq, { at: now + ms, fn, every: 0 }), seq),
    clearTimeout: id => timers.delete(id),
    setInterval: (fn, ms) => (timers.set(++seq, { at: now + ms, fn, every: ms }), seq),
    clearInterval: id => timers.delete(id),
    now: () => now
  }
  const advance = async ms => {
    const end = now + ms
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      const [id, t] = due
      now = t.at
      if (t.every) t.at += t.every
      else timers.delete(id)
      t.fn()
      await flush()
    }
    now = end
    await flush()
  }
  return { d: createDucker(deps), calls, advance, timers, setHelper }
}

// 1. helper mode: full take
{
  const { d, calls, advance } = rig()
  d.start()
  await advance(200)
  check('no hold before the start beep has played (260 ms)', !calls.some(c => c.includes('/hold')), calls)
  await advance(100)
  check('hold after the beep, via the helper', calls.filter(c => c === 'helper POST /hold').length === 1, calls)
  await advance(3000)
  const holds = calls.filter(c => c === 'helper POST /hold').length
  check('renewed every second while recording', holds === 4, `${holds} holds`)
  const r = d.stop()
  check('stop reports held', r.held === true)
  await r.done
  check('stop releases via the helper, last', calls.at(-1) === 'helper POST /release', calls.at(-1))
  await advance(5000)
  check('no renewals after stop', calls.filter(c => c === 'helper POST /hold').length === holds)
}
// 2. stopped before the beep finished: nothing sent
{
  const { d, calls, advance } = rig()
  d.start()
  await advance(100)
  const r = d.stop()
  await advance(2000)
  check('tap shorter than the beep: no hold, no release', !r.held && !calls.some(c => c.includes('/hold') || c.includes('/release')), calls)
}
// 3. disabled
{
  const { d, calls, advance } = rig({ enabled: false })
  d.start()
  await advance(3000)
  d.stop()
  check('toggle off: no calls at all', calls.length === 0, calls)
}
// 4. no helper, gateway on this computer -> gateway routes
{
  const { d, calls, advance } = rig({ helper: 'down', local: true })
  d.start()
  await advance(1300)
  await d.stop().done
  check('same computer: hold/renew/release go to the gateway', calls.includes('gateway POST /duck/hold') && calls.at(-1) === 'gateway POST /duck/release', calls)
  check('same computer: no helper hold attempted', !calls.includes('helper POST /hold'))
}
// 5. no helper, remote gateway -> nothing (never ducks the wrong machine)
{
  const { d, calls, advance } = rig({ helper: 'down', local: false })
  d.start()
  await advance(2000)
  const r = d.stop()
  check('split setup without helper: gateway never asked to lower', !calls.some(c => c.startsWith('gateway')) && !r.held, calls)
}
// 6. helper with the wrong key, remote gateway -> nothing
{
  const { d, calls, advance } = rig({ helper: 'wrongkey', local: false })
  d.start()
  await advance(2000)
  check('helper with another key: not used', !calls.includes('helper POST /hold'), calls)
  const info = await d.resolve(true)
  check('resolve: mode none, helper present with token_ok false', info.mode === 'none' && info.helper && info.helper.token_ok === false)
}
// 7. local gateway not restarted yet (routes missing) -> nothing, no throw
{
  const { d, calls, advance } = rig({ helper: 'down', local: true, gatewaySupported: 'old' })
  d.start()
  await advance(2000)
  await d.stop().done
  const info = await d.resolve(true)
  check('old gateway without /duck routes: fails open', info.mode === 'none' && info.local && !calls.includes('gateway POST /duck/hold'))
}
// 8. back-to-back takes: the release goes out before the next hold
{
  const { d, calls, advance } = rig()
  d.start()
  await advance(500)
  d.stop()
  d.start()
  await advance(500)
  await d.stop().done
  const seqd = calls.filter(c => c.includes('/hold') || c.includes('/release'))
  check('take, release, take, release in order', JSON.stringify(seqd) === JSON.stringify(['helper POST /hold', 'helper POST /release', 'helper POST /hold', 'helper POST /release']), seqd)
}
// 9. helper goes away mid-take (killed, uninstalled): renewals fail quietly, stop still resolves
{
  const { d, calls, advance, setHelper } = rig()
  d.start()
  await advance(400)
  setHelper('down')
  let threw = false
  let r
  try {
    await advance(2500)
    r = d.stop()
    await r.done
  } catch {
    threw = true
  }
  const failedRenewals = calls.filter(c => c === 'helper POST /hold').length
  check('helper gone mid-take: renewals keep trying, nothing throws, release still attempted',
    !threw && failedRenewals >= 3 && r.held && calls.at(-1) === 'helper POST /release', `${failedRenewals} holds`)
}
// 10. no beeps -> lower immediately
{
  const { d, calls, advance } = rig({ delay: 0 })
  d.start()
  await advance(1)
  check('beeps off: lowered right away', calls.includes('helper POST /hold'), calls)
  await d.stop().done
}
// 11. helper down entirely + not local: start/stop never throw, no lingering timers
{
  const { d, advance, timers } = rig({ helper: 'down' })
  d.start()
  await advance(3000)
  await d.stop().done
  check('fail-open: no timers left after stop', timers.size === 0, timers.size)
}
console.log(ok ? 'ALL PASS' : 'SOME FAILED')
process.exit(ok ? 0 : 1)
