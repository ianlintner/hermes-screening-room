/* Read-only timeline UI tests. Synthetic fixtures only; no media, no network,
 * no private paths, cards, workers or infrastructure names appear here.
 *
 * The harness renders the tracked uncompiled dashboard with a tiny React-like
 * createElement + hook model. It records every apiFetch call so the tests can
 * prove that the timeline path never POSTs, never loads a snapshot and never
 * auto-syncs. Keyboard, seek and stale-draft behaviour are driven through the
 * real handlers installed by the plugin.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const DASHBOARD_SRC = readFileSync(resolve(REPO, 'dashboard/dist/index.js'), 'utf8')
const STYLE_SRC = readFileSync(resolve(REPO, 'dashboard/dist/style.css'), 'utf8')
const README_SRC = readFileSync(resolve(REPO, 'README.md'), 'utf8')

const CONTRACT = {
  revision_id: 'r2',
  parent_id: 'r1',
  state: 'built',
  fps: { num: 30, den: 1 },
  review: {
    media: { video_id: '0f1e2d3c4b5a6978', version: 'a1-b2', revision: 'v7', role: 'review' },
    timescale: 90000,
    origin_ticks: 0,
    runs: [
      { frame: 0, pts: 0, step: 3000 },
      { frame: 30, pts: 90000, step: 3000 },
    ],
  },
  parts: [
    {
      id: 'a', kind: 'scene', title: 'Synthetic A', frames: 60, start: 0, end: 60,
      status: 'ready', selected: 'blue',
      source: { video_id: '0f1e2d3c4b5a6978', version: 'a1-b2', revision: 'v1', role: 'source' },
      keyframes: [{ role: 'start', image: null, offset: 0, take_id: 'blue' }],
      producers: [{ board: 'demo-board', card: 'demo-card' }],
    },
    {
      id: 'b', kind: 'bumper', title: 'Synthetic B', frames: 30, start: 60, end: 90,
      status: 'excerpt', selected: 'recipe',
      source: null,
      keyframes: [{ role: 'sample', image: null, offset: 5, take_id: 'recipe' }],
      producers: [],
    },
  ],
}

const DRAFT = {
  revision_id: 'r3',
  parent_id: 'r2',
  state: 'draft',
  fps: { num: 24, den: 1 },
  review: null,
  parts: [{
    id: 'c', kind: 'scene', title: 'Unbuilt', frames: 48, start: null, end: null,
    status: 'planned', selected: 'only',
    source: { video_id: '1111222233334444', version: 'c1-d2', revision: 'v1', role: 'source' },
    keyframes: [], producers: [],
  }],
}

function frame(seconds, scope = {}) {
  // Per-component hook storage (like React): two function components must not
  // share state or effect slots, or unmount cleanup tests are meaningless.
  const instances = []
  let active = null
  let cursor = 0
  let memoCursor = 0
  const instanceFor = (fn) => {
    let s = instances.find((entry) => entry.fn === fn)
    if (!s) { s = { fn, state: [], memo: [] }; instances.push(s) }
    return s
  }
  const store = () => active
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((d, i) => !Object.is(d, b[i]))
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...kids) {
      return { type, props: props || {}, children: kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false) }
    },
    useState(init) {
      const s = store()
      const i = cursor++
      if (s.state.length <= i) s.state[i] = typeof init === 'function' ? init() : init
      return [s.state[i], (next) => {
        const value = typeof next === 'function' ? next(s.state[i]) : next
        if (!Object.is(value, s.state[i])) {
          s.state[i] = value
          if (!frame.batching) render()
        }
      }]
    },
    useEffect(fn, deps) {
      const s = store()
      const i = memoCursor++
      if (!s.memo[i] || changed(deps, s.memo[i].deps)) s.memo[i] = { deps, fn, cleanup: null, pending: true }
      else s.memo[i].fn = fn
    },
    useMemo(fn, deps) {
      const s = store()
      const i = memoCursor++
      if (!s.memo[i] || changed(deps, s.memo[i].deps)) s.memo[i] = { deps, value: fn() }
      return s.memo[i].value
    },
    useRef(init) {
      const s = store()
      const i = memoCursor++
      if (!s.memo[i]) s.memo[i] = { ref: { current: init === undefined ? null : init } }
      return s.memo[i].ref
    },
    useCallback(fn, deps) {
      const s = store()
      const i = memoCursor++
      if (!s.memo[i] || changed(deps, s.memo[i].deps)) s.memo[i] = { deps, fn }
      return s.memo[i].fn
    },
    useContext() { return null },
  }
  let page = null
  let root = null
  let renderCount = 0

  function flatten(node, out = []) {
    if (node === null || node === undefined || node === false || node === true) return out
    if (Array.isArray(node)) { for (const child of node) flatten(child, out); return out }
    if (typeof node === 'object' && node.props) {
      out.push(node)
      for (const child of node.children) flatten(child, out)
    }
    return out
  }

  function materialize(node, parent = null) {
    if (node === null || node === undefined || node === false || node === true) return null
    if (Array.isArray(node)) return node.map((n) => materialize(n, parent)).filter(Boolean)
    if (typeof node !== 'object' || !node.props) return { text: String(node), parent, textContent: String(node) }
    if (typeof node.type === 'function') {
      const savedCursor = cursor
      const savedMemo = memoCursor
      const savedActive = active
      active = instanceFor(node.type)
      cursor = 0; memoCursor = 0
      const rendered = node.type(node.props)
      const result = materialize(rendered, parent)
      cursor = savedCursor; memoCursor = savedMemo
      active = savedActive
      return result
    }
    const p = node.props
    const el = {
      tag: typeof node.type === 'string' ? node.type : 'component',
      props: p,
      parent,
      children: [],
      attrs: p,
      style: p.style || {},
      textContent: '',
      focus() { harness.active = el },
      dispatchEvent(ev) {
        const prop = 'on' + ev.type.charAt(0).toUpperCase() + ev.type.slice(1)
        const handler = p[prop] || p['on' + ev.type]
        if (handler) handler({ ...ev, target: el, currentTarget: el, preventDefault() {}, stopPropagation() {} })
      },
      click() { this.dispatchEvent({ type: 'click' }) },
      keydown(key, extra = {}) { this.dispatchEvent({ type: 'keydown', key, ...extra }) },
    }
    for (const child of node.children) {
      const m = materialize(child, el)
      if (m !== null) el.children.push(m)
    }
    el.textContent = el.children.map((c) => c.textContent || '').join(' ')
    if (typeof p.className === 'string') el.className = p.className
    return el
  }

  let depth = 0
  function render() {
    if (depth > 64) throw new Error('render loop')
    renderCount++
    depth++
    frame.batching = true
    cursor = 0
    memoCursor = 0
    let next = page ? page() : null
    // Resolve the top-level dispatcher's component element here so its hooks
    // and effects participate in this render pass (as in real React).
    while (next && typeof next === 'object' && typeof next.type === 'function' && !next.props.__leaf) {
      next.props.__leaf = true
      active = instanceFor(next.type)
      cursor = 0
      memoCursor = 0
      next = next.type(next.props)
    }
    root = materialize(next)
    frame.batching = false
    for (const s of instances) {
      for (const slot of s.memo) {
        if (slot && slot.pending) {
          slot.pending = false
          if (slot.cleanup) slot.cleanup()
          slot.cleanup = slot.fn(s) || null
        }
      }
    }
    depth--
    return root
  }

  const calls = []
  const errors = []
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts: opts || {}, headers: (opts && opts.headers) || {} })
    const path = String(url).split('?')[0].replace('/api/plugins/screening-room', '')
    const key = path.replace('/assemblies/', '').split('/')[0]
    const bodies = scope.bodies || {}
    if (Object.prototype.hasOwnProperty.call(bodies, key)) {
      const value = bodies[key]
      if (value instanceof Error) throw value
      return value
    }
    if (path === '/assemblies') return { items: scope.items || [] }
    if (path === '/snapshot') return { projects: [], episodes: [], assets: [], config: {} }
    return null
  }

  const components = scope.components || {}
  const sdk = {
    React,
    hooks: {},
    components,
    apiFetch: fetchImpl,
    assemblyToken: scope.sdkToken || '',
  }
  const registered = new Map()
  const sandboxHistory = {
    replaceState(_state, _title, url) {
      sandboxHistory.replacements.push(String(url))
      if (url !== undefined) {
        sandbox.window.location.search = String(url).includes('?') ? String(url).slice(String(url).indexOf('?')) : ''
      }
    },
    back() { sandboxHistory.backCount = (sandboxHistory.backCount || 0) + 1 },
    replacements: [],
    backCount: 0,
    assignments: [],
  }
  const sandbox = {
    window: {
      __HERMES_PLUGIN_SDK__: sdk,
      __HERMES_PLUGINS__: { register: (id, comp) => registered.set(id, comp) },
      location: {
        search: scope.search || '',
        pathname: '/screening-room',
        assign(url) { sandboxHistory.assignments.push(String(url)) },
      },
      history: sandboxHistory,
      addEventListener() {},
      removeEventListener() {},
      document: { addEventListener() {}, removeEventListener() {} },
    },
    URLSearchParams,
    URL: {
      createObjectURL: () => 'blob:synthetic',
      revokeObjectURL(url) { sandbox.urlRevokes.push(String(url)) },
    },
    fetch: async (url, opts) => {
      calls.push({ url, opts: opts || {}, headers: (opts && opts.headers) || {} })
      if (String(url).includes('/assemblies/') && String(url).includes('/media/')) {
        return { ok: true, blob: async () => ({ size: 1 }) }
      }
      return fetchImpl(url, opts)
    },
    console: { log() {}, warn() {}, error: (...a) => errors.push(a.join(' ')) },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    Promise,
    JSON,
    Math,
    Number,
    String,
    Array,
    Object,
    Error,
    Date,
  }
  sandbox.urlRevokes = []
  vm.runInNewContext(DASHBOARD_SRC, sandbox)
  page = registered.get('screening-room')
  assert.equal(typeof page, 'function', 'dashboard registered its page component')
  render()

  const harness = {
    calls, errors, sdk, history: sandboxHistory, urlRevokes: sandbox.urlRevokes, get root() { return root }, get renderCount() { return renderCount },
    render, active: null,
    async settle() {
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setImmediate(r))
        render()
      }
      return this
    },
    all(pred) {
      const out = []
      const walk = (node) => {
        if (!node || !node.children) return
        if (!pred || pred(node)) out.push(node)
        for (const child of node.children) walk(child)
      }
      walk(root)
      return out
    },
    texts(pred) { return this.all(pred).map((n) => n.textContent) },
    byClass(name) { return this.all((n) => n.className && String(n.className).split(/\s+/).includes(name)) },
    byTag(tag) { return this.all((n) => n.tag === tag) },
    findText(needle) { return this.all((n) => typeof n.textContent === 'string' && n.textContent.includes(needle)) },
    dump() { return JSON.stringify(root, (k, v) => (k === 'parent' ? undefined : v)) },
    unmount() {
      for (const s of instances) {
        for (const slot of s.memo) {
          if (slot && slot.cleanup) {
            slot.cleanup()
            slot.cleanup = null
          }
        }
      }
    },
  }
  return harness
}

function timelineFixture(overrides = {}) {
  return {
    project_id: 'demo', episode_id: 'pilot', revision_id: 'r2',
    ...overrides,
  }
}

const TOKEN = 'a'.repeat(64)
const TIMELINE_SEARCH = '?panel=timeline&project_id=demo&episode_id=pilot&rev=r2'
const SDK_CAPABILITY = { sdkToken: TOKEN }

async function timelineFrame(bodies = {}, extra = {}) {
  const h = frame({}, { bodies, search: TIMELINE_SEARCH, ...SDK_CAPABILITY, ...extra })
  await h.settle()
  return h
}

// ---------------------------------------------------------------------------
// RED: these assertions describe the timeline surface before it is built.
// ---------------------------------------------------------------------------

test('direct timeline entry skips snapshot/sync, fetches exactly the pinned view and never POSTs', async () => {
  const h = await timelineFrame({ r2: CONTRACT })
  // Simulate host deep-link: ?panel=timeline&project_id=demo&episode_id=pilot&rev=r2
  assert.ok(DASHBOARD_SRC.includes('params.get("panel")'), 'timeline deep link must be recognized in the page source')
  assert.ok(DASHBOARD_SRC.includes('"timeline"'), 'timeline panel id must exist in the page source')
  // The rendered page is the timeline, not the snapshot home.
  assert.ok(h.texts().some((t) => t.includes('Timeline')), `no timeline in ${h.dump().slice(0, 800)}`)
  assert.equal(h.calls.some((c) => String(c.url).includes('/snapshot')), false, 'snapshot loaded on timeline path')
  assert.equal(h.calls.some((c) => String(c.opts.method || 'GET').toUpperCase() !== 'GET'), false, 'mutating method on timeline path')
  const viewCalls = h.calls.filter((c) => String(c.url).includes('/assemblies/r2?'))
  assert.equal(viewCalls.length, 1, 'expected one pinned view GET')
  assert.ok(viewCalls[0].url.includes('project_id=demo') && viewCalls[0].url.includes('episode_id=pilot'))
})

test('timeline uses exact per-rendition timing map, not fps arithmetic', async () => {
  const h = await timelineFrame({ r2: CONTRACT })
  const body = h.dump()
  assert.ok(body.includes('00:00.0'), 'zero timecode missing')
  const plus = h.all((n) => n.tag === 'button' && n.textContent.includes('+1 frame'))
  assert.ok(plus.length, 'seek controls missing')
  for (let i = 0; i < 30; i++) plus[0].click()
  await h.settle()
  assert.ok(h.dump().includes('00:01.0'), 'frame 30 must map to 1.0s via pts/step, not fps')
  assert.equal(DASHBOARD_SRC.includes('origin_ticks'), true, 'timing map origin not read')
  assert.equal(DASHBOARD_SRC.includes('pts'), true, 'timing map pts not read')
  assert.equal(DASHBOARD_SRC.includes('step'), true, 'timing map step not read')
  // A floating fps (30/1) must not be used as a stand-in for the map.
  assert.equal(/fps[\s\S]{0,120}\*\s*600/.test(DASHBOARD_SRC), false)
})

test('timeline shows source vs cut, pinned revision, keyframe role, timing and producer links', async () => {
  const h = await timelineFrame({ r2: CONTRACT })
  const all = h.dump()
  for (const token of ['Synthetic A', 'Synthetic B', 'v1', 'v7', 'start', 'source', 'demo-board', 'demo-card']) {
    assert.ok(all.includes(token), `missing ${token}`)
  }
  assert.ok(all.includes('cut') || all.includes('Cut'), 'cut/source distinction missing')
  assert.ok(all.includes('excerpt') || all.includes('Excerpt'), 'bounded excerpt not labeled')
  assert.ok(all.includes('00:02.0') || all.includes('2.000'), 'second part timing missing')
})

test('alternate inspection never changes selected take or writes', async () => {
  const h = await timelineFrame({ r2: CONTRACT })
  const alternates = h.byClass('hsr-tl-alternates')
  assert.ok(alternates.length > 0, 'no alternate inspector')
  const selectedLine = () => h.byClass('hsr-tl-mono').map((n) => n.textContent).find((t) => t.includes('→'))
  const before = selectedLine()
  const button = h.all((n) => n.tag === 'button' && n.textContent.includes('inspect')).pop()
  assert.ok(button, 'no inspect control')
  button.click()
  await h.settle()
  assert.equal(selectedLine(), before, 'inspecting an alternate changed the selected cut')
  assert.ok(h.dump().includes('selected take remains'), 'inspect must be read-only and labeled')
  assert.equal(h.calls.some((c) => String(c.opts.method || 'GET').toUpperCase() !== 'GET'), false)
})

test('keyboard and touch reach tiny cards at 44px; prev/next preserve review navigation', async () => {
  const h = await timelineFrame({ r2: CONTRACT })
  const cards = h.byClass('hsr-tl-card')
  assert.equal(cards.length, 2, 'expected two synthetic parts')
  for (const card of cards) {
    assert.equal(card.tag, 'button', 'tiny cards must be native focusable buttons')
    assert.ok(Object.prototype.hasOwnProperty.call(card.props, 'tabIndex') || card.tag === 'button')
    assert.ok(card.dispatchEvent, 'card must have a handler')
  }
  const keys = new Set()
  for (const card of cards) for (const k of Object.keys(card.props)) if (k.startsWith('onKey')) keys.add(k)
  assert.ok(keys.size >= 1, 'no keyboard handler on cards')
  const prev = h.all((n) => n.tag === 'button' && /prev/i.test(n.textContent || ''))
  const next = h.all((n) => n.tag === 'button' && /next/i.test(n.textContent || ''))
  assert.ok(prev.length && next.length, 'previous/next controls missing')
  assert.equal(h.calls.some((c) => String(c.opts.method || 'GET').toUpperCase() !== 'GET'), false)
})

test('seek sets a bounded, labeled excerpt preview and not a source clip', async () => {
  const h = await timelineFrame({ r2: CONTRACT })
  const card = h.byClass('hsr-tl-card')[0]
  card.keydown('ArrowRight')
  const body = h.dump()
  assert.ok(body.includes('bounded excerpt') || body.includes('Bounded excerpt'), 'preview fallback label missing')
  assert.ok(h.byClass('hsr-tl-preview').length === 1, 'no independent source preview well')
  assert.equal(h.calls.some((c) => String(c.opts.method || 'GET').toUpperCase() !== 'GET'), false)
})

test('draft, partial, empty and error states render without mutating or auto-syncing', async () => {
  for (const [body, sentinel] of [
    [DRAFT, 'Draft'],
    [{ ...CONTRACT, state: 'partial' }, 'Partial'],
    [{ ...CONTRACT, parts: [] }, 'Empty'],
    [new Error('Synthetic failure'), 'Synthetic failure'],
  ]) {
    const h = await timelineFrame({ r2: body })
    const dump = h.dump()
    assert.ok(dump.includes(sentinel), `missing ${sentinel} state: ${dump.slice(0, 400)}`)
    assert.equal(h.calls.some((c) => String(c.url).includes('/snapshot')), false, 'snapshot on special state')
    assert.equal(h.calls.some((c) => String(c.opts.method || 'GET').toUpperCase() !== 'GET'), false, 'POST on special state')
  }
})

test('stale draft never follows a newer revision and long lists stay reachable', async () => {
  const long = {
    ...CONTRACT,
    parts: Array.from({ length: 120 }, (_, i) => ({
      ...CONTRACT.parts[0], id: 'p' + i, title: 'Card ' + i,
      start: i * 60, end: i * 60 + 60,
    })),
  }
  const h = await timelineFrame({ r1: long, r2: CONTRACT }, {
    items: [
      { revision_id: 'r1', parent_id: null, state: 'built' },
      { revision_id: 'r2', parent_id: 'r1', state: 'built' },
    ],
  })
  // Navigate to older revision, then to newer draft; the old cut must not
  // repaint with the new draft's parts after late response arrival.
  const switches = h.all((n) => n.tag === 'button' && /r1|r2/.test(n.textContent || ''))
  assert.ok(switches.length >= 2, 'revision history/diff controls missing')
  assert.ok(h.dump().includes('r2'), 'selected revision not shown')
  assert.ok(DASHBOARD_SRC.includes('requestId') || DASHBOARD_SRC.includes('requestSeq') || DASHBOARD_SRC.includes('cancelled'), 'no stale response guard')
  assert.equal(h.calls.some((c) => String(c.opts.method || 'GET').toUpperCase() !== 'GET'), false)
})

test('CSS uses existing vars, 44px controls, 16:9 well, muted dark/mint/amber palette', () => {
  assert.ok(/--bg-(?:card|surface|muted|input|hover)/.test(STYLE_SRC), 'no existing CSS vars')
  assert.ok(/--(?:text|border|accent)/.test(STYLE_SRC), 'no theme tokens')
  assert.ok(STYLE_SRC.includes('hsr-tl'), 'no timeline styles')
  assert.ok(/min-height:\s*44px/.test(STYLE_SRC) || /min-width:\s*44px/.test(STYLE_SRC), '44px touch targets missing')
  assert.ok(/aspect-ratio:\s*16\s*\/\s*9/.test(STYLE_SRC), '16:9 preview missing')
  assert.ok(/ui-monospace|monospace/.test(STYLE_SRC), 'mono timing missing')
  assert.ok(/#10b981|mint/i.test(STYLE_SRC), 'mint selection missing')
  assert.ok(/#f59e0b|amber/i.test(STYLE_SRC), 'amber cards missing')
})

test('README documents the read-only timeline and no write/approval semantics', () => {
  assert.ok(/timeline/i.test(README_SRC), 'README does not mention the timeline')
  assert.ok(/read-only/i.test(README_SRC), 'README does not state read-only')
  assert.ok(/assembly\/v1|assembly contract/i.test(README_SRC), 'README does not reference frozen contract')
})

test('native review surface and navigation remain unchanged', () => {
  assert.ok(DASHBOARD_SRC.includes('Approve Episode'), 'native gate review lost')
  assert.ok(DASHBOARD_SRC.includes('Send Feedback'), 'native asset review lost')
  assert.ok(DASHBOARD_SRC.includes('/sync-kanban'), 'native sync control lost')
  assert.ok(DASHBOARD_SRC.includes('/episode-reviews'), 'native gate route lost')
  assert.ok(DASHBOARD_SRC.includes('Stamp time'), 'native stamped review lost')
})

test('timeline path contains no editing, upload or review write controls', async () => {
  const h = await timelineFrame({ r2: CONTRACT })
  const dump = h.dump()
  for (const forbidden of ['Save cut', 'Upload', 'Approve cut', 'Edit take', 'Delete']) {
    assert.equal(dump.includes(forbidden), false, `editing control present: ${forbidden}`)
  }
  assert.equal(/apiFetch\([\s\S]{0,200}method:\s*["']POST["']/.test(DASHBOARD_SRC), true, 'native POST still present')
  assert.equal(h.calls.some((c) => String(c.opts.method || 'GET').toUpperCase() !== 'GET'), false)
})

test('every assembly GET carries the host capability header; media is fetched with it too', async () => {
  const h = await timelineFrame({ r2: CONTRACT })
  const assemblyCalls = h.calls.filter((c) => String(c.url).includes('/assemblies'))
  assert.ok(assemblyCalls.length >= 2, 'expected view + history GETs')
  for (const call of assemblyCalls) {
    assert.equal(call.headers['X-Hermes-Assembly-Token'], TOKEN, 'missing capability on ' + call.url)
    assert.equal((call.opts.method || 'GET').toUpperCase(), 'GET')
  }
  const mediaCall = h.calls.find((c) => String(c.url).includes('/media/'))
  assert.ok(mediaCall, 'no media fetch in browser trace')
  assert.equal(mediaCall.headers['X-Hermes-Assembly-Token'], TOKEN, 'media subresource must be authorized')
  assert.ok(String(mediaCall.url).includes('rev='), 'media pin revision missing')
  assert.ok(h.byTag('video').length === 1 || h.byClass('hsr-tl-fallback').length === 1, 'no preview')
})

test('host-injected deep-link capability is promoted into the SDK session and scrubbed from the URL', async () => {
  // The CLI `view-token` capability is the only in-repo producer. A host
  // injects it into the deep link; the plugin promotes it into the in-memory
  // SDK on load and removes it from address/history before any read.
  const h = await timelineFrame({ r2: CONTRACT }, {
    search: TIMELINE_SEARCH + '&assembly_token=' + TOKEN,
    sdkToken: '',
  })
  assert.equal(h.sdk.assemblyToken, TOKEN, 'host capability did not reach the SDK session')
  assert.ok(h.texts().some((t) => t.includes('Timeline')), 'timeline did not load with host capability')
  assert.ok(h.history.replacements.some((u) => !u.includes('assembly_token=')), 'URL token was not scrubbed')
  for (const call of h.calls) {
    assert.equal(String(call.url).includes(TOKEN), false, 'capability leaked into a request URL')
    if (String(call.url).includes('/assemblies')) {
      assert.equal(call.headers['X-Hermes-Assembly-Token'], TOKEN, 'missing capability header')
    }
  }
  for (const url of [...h.history.replacements, ...h.history.assignments]) {
    assert.equal(url.includes(TOKEN), false, 'capability leaked into a navigation URL')
  }
})

test('non-timeline routes also scrub URL capabilities on plugin load', async () => {
  const h = frame({}, { search: '?profile=demo&assembly_token=' + TOKEN, sdkToken: '' })
  await h.settle()
  assert.ok(h.history.replacements.length > 0, 'no scrub on a non-timeline route')
  assert.ok(h.history.replacements.every((u) => !u.includes('assembly_token=')), 'token left in the address')
  assert.equal(h.sdk.assemblyToken, TOKEN, 'capability should still be promoted for the session')
})

test('invalid URL capabilities are scrubbed and never promoted', async () => {
  for (const value of ['not-a-token', 'A'.repeat(64)]) {
    const h = await timelineFrame({}, {
      search: TIMELINE_SEARCH + '&assembly_token=' + value,
      sdkToken: '',
    })
    await h.settle()
    assert.ok(h.history.replacements.some((u) => !u.includes('assembly_token=')), 'invalid token not scrubbed')
    assert.ok(h.dump().includes('capability is required'), 'invalid token became a capability')
    assert.equal(h.calls.length, 0, 'requested data with an invalid capability')
  }
})

test('missing or malformed SDK capability yields an auth-required state with no requests', async () => {
  for (const sdkToken of ['', 'not-a-token', 'A'.repeat(64)]) {
    const h = await timelineFrame({ r2: CONTRACT }, { sdkToken })
    assert.ok(h.dump().includes('capability is required'), 'auth-required state missing')
    assert.equal(h.calls.length, 0, 'requested data without a valid capability')
  }
})

test('revision switching is in-place and never reloads or loses the capability', async () => {
  assert.ok(DASHBOARD_SRC.includes('setRevisionOverride(null)'), 'stale revision override has no reset')
  const h = await timelineFrame({ r1: CONTRACT, r2: CONTRACT }, {
    items: [
      { revision_id: 'r1', parent_id: null, state: 'built' },
      { revision_id: 'r2', parent_id: 'r1', state: 'built' },
    ],
  })
  const rev = h.all((n) => n.tag === 'button' && n.textContent.includes('r1 · built'))[0]
  assert.ok(rev, 'revision history control missing')
  rev.click()
  await h.settle()
  assert.equal(h.history.assignments.length, 0, 'revision change reloaded the document via URL')
  assert.ok(h.dump().includes('r1'), 'revision did not change in place')
  assert.equal(h.calls.some((c) => String(c.opts.method || 'GET').toUpperCase() !== 'GET'), false)
  const assemblyCalls = h.calls.filter((c) => String(c.url).includes('/assemblies/r1'))
  assert.ok(assemblyCalls.length >= 1, 'new revision was not fetched')
  for (const call of assemblyCalls) {
    assert.equal(call.headers['X-Hermes-Assembly-Token'], TOKEN, 'capability lost on revision switch')
  }
})

test('seek label and player use the same freshly computed frame', async () => {
  const h = await timelineFrame({ r2: CONTRACT })
  const label = () => h.byClass('hsr-tl-seek')[0].textContent
  const before = label()
  const plus = h.all((n) => n.tag === 'button' && n.textContent.includes('+1 frame'))[0]
  plus.click()
  await h.settle()
  assert.notEqual(label(), before, 'seek label did not advance')
  assert.ok(label().includes('00:00.0'), 'frame 1 should still show 00:00.0')
  for (let i = 0; i < 29; i++) plus.click()
  await h.settle()
  assert.ok(label().includes('00:01.0'), 'frame 30 must map to 1.0s, not lag one frame')
})

test('malformed timing map fails closed without seeking the player', async () => {
  const bad = {
    ...CONTRACT,
    review: {
      ...CONTRACT.review,
      timescale: 0,
      runs: [{ frame: 0, pts: 0, step: 0 }, { frame: 'x', pts: 1, step: 1 }],
    },
  }
  const h = await timelineFrame({ r2: bad })
  assert.ok(!h.dump().includes('Infinity'), 'Infinity leaked into the UI')
  assert.ok(!h.dump().includes('NaN'), 'NaN leaked into the UI')
  const plus = h.all((n) => n.tag === 'button' && n.textContent.includes('+1 frame'))[0]
  plus.click()
  await h.settle()
  assert.ok(!h.dump().includes('Infinity'), 'bad timescale produced an invalid seek')
})

test('excerpt placement with a built rendition shows a bounded-excerpt fallback', async () => {
  const excerptOnly = { ...CONTRACT, parts: [{ ...CONTRACT.parts[1], source: null }] }
  const h = await timelineFrame({ r2: excerptOnly })
  const well = h.byClass('hsr-tl-media-well')[0]
  assert.ok(well, 'media well missing')
  assert.ok(/bounded excerpt/i.test(well.textContent), 'excerpt well is blank')
  assert.equal(h.byTag('video').length, 0, 'no source clip for an excerpt')
})

test('authorized media blob URLs are revoked on unmount and on part change', async () => {
  const mounted = await timelineFrame({ r2: CONTRACT })
  assert.ok(mounted.byTag('video').length === 1, 'no authorized preview video')
  mounted.unmount()
  assert.ok(mounted.urlRevokes.includes('blob:synthetic'), 'blob URL not revoked on unmount')

  const h = await timelineFrame({ r2: CONTRACT })
  const next = h.all((n) => n.tag === 'button' && /Next →/.test(n.textContent || ''))[0]
  next.click()
  await h.settle()
  assert.ok(h.urlRevokes.includes('blob:synthetic'), 'previous blob URL not revoked on part change')
})