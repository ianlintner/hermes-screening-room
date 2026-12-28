import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

// The dashboard's read-only timeline assertions live in their own file so the
// targeted lane command can run them alone. Importing them here also makes the
// existing CI dashboard step execute the whole surface test set.
import './test_assembly_ui.mjs'
// Mounted React behavior tests for the Desktop player, the episode timeline and
// the dashboard page (needs `npm ci`).
import './test_desktop_player.mjs'
import './test_desktop_timeline.mjs'
import './test_dashboard_page.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const DESKTOP_SRC = readFileSync(resolve(REPO, 'desktop/plugin.js'), 'utf8')
const DASHBOARD_SRC = readFileSync(resolve(REPO, 'dashboard/dist/index.js'), 'utf8')

test('desktop/plugin.js only imports from @hermes/plugin-sdk, react, and react/jsx-runtime', () => {
  const allowed = new Set(['@hermes/plugin-sdk', 'react', 'react/jsx-runtime'])
  const importRe = /^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm
  const found = []
  let m
  while ((m = importRe.exec(DESKTOP_SRC)) !== null) {
    found.push(m[1])
    assert.ok(allowed.has(m[1]), `Disallowed import specifier: ${m[1]}`)
  }
  assert.ok(found.includes('@hermes/plugin-sdk'))
  assert.ok(found.includes('react'))
  assert.ok(found.includes('react/jsx-runtime'))
})

test('desktop/plugin.js stays strictly inside the Hermes Desktop plugin SDK surface', () => {
  const forbidden = [
    [/\bwindow\.hermesDesktop\b/, 'raw window.hermesDesktop bridge'],
    [/(?<![\w$.])eval\(/, 'eval()'],
    [/\bnew\s+Function\(/, 'new Function()'],
    [/<script\b/i, 'script tag'],
    [/createElement\(\s*['"]script['"]\s*\)/, 'script injection'],
    [/\[data-(?:slot|tour|sidebar|testid)\b/, 'app internal data-attribute reach'],
    [/\bwebview\b/, 'webview reach'],
  ]
  for (const [re, label] of forbidden) {
    assert.equal(re.test(DESKTOP_SRC), false, `Forbidden pattern found: ${label}`)
  }
})

test('desktop/plugin.js uses fmtDateTime as an Intl.DateTimeFormat instance and parses created_utc before relativeTime', () => {
  assert.equal(/\bfmtDateTime\s*\(/.test(DESKTOP_SRC), false, 'fmtDateTime is an Intl.DateTimeFormat instance; use fmtDateTime.format(...)')
  assert.equal(/\brelativeTime\([^)]*created_utc/.test(DESKTOP_SRC), false, 'created_utc is an ISO string; parse to epoch ms before calling relativeTime()')
  assert.ok(/\bfmtDateTime\.format\(/.test(DESKTOP_SRC), 'Expected fmtDateTime.format(...) call')
})

test('dashboard/dist/index.js registers screening-room on window.__HERMES_PLUGINS__', () => {
  const registered = new Map()
  const sandbox = {
    window: {
      location: { search: '' },
      __HERMES_PLUGIN_SDK__: {
        React: {
          createElement: () => null,
          Fragment: Symbol('Fragment'),
          useState: () => [null, () => {}],
          useEffect: () => {},
          useMemo: (fn) => fn(),
          useRef: () => ({ current: null }),
          useCallback: (fn) => fn,
        },
        hooks: {},
        components: {},
      },
      __HERMES_PLUGINS__: {
        register: (id, comp) => registered.set(id, comp),
      },
    },
    URLSearchParams,
  }
  vm.runInNewContext(DASHBOARD_SRC, sandbox)
  assert.equal(typeof registered.get('screening-room'), 'function')
})

test('dashboard Projects view filters episodes by Closed status', () => {
  const start = DASHBOARD_SRC.indexOf('function episodeMatchesFilter(')
  const end = DASHBOARD_SRC.indexOf('\n  function ', start + 10)
  assert.ok(start > 0 && end > start, 'Expected episodeMatchesFilter helper in dashboard bundle')
  const body = DASHBOARD_SRC.slice(start, end) + '\n;globalThis.__filter = episodeMatchesFilter'
  let gateOpen = false
  const sandbox = { gateFeedbackOpen: () => gateOpen }
  vm.runInNewContext(body, sandbox)
  const fn = sandbox.__filter
  assert.equal(fn({ closed_assets: 2, unreviewed_assets: 0 }, 'closed'), true)
  assert.equal(fn({ closed_assets: 0, unreviewed_assets: 3 }, 'closed'), false)
  assert.equal(fn({ closed_assets: 0, unreviewed_assets: 3 }, 'open'), true)
  const rich = { closed_assets: 1, unreviewed_assets: 2, feedback_assets: 3, approved_assets: 4, gate_decision: 'approved' }
  assert.equal(fn(rich, 'all'), true)
  assert.equal(fn(rich, 'open'), true) // late cut stays in Open despite gate approval
  assert.equal(fn({ ...rich, gate_decision: null, release: null }, 'open'), true)
  assert.equal(fn({ ...rich, unreviewed_assets: 0, gate_decision: 'approved' }, 'open'), false)
  assert.equal(fn({ ...rich, unreviewed_assets: 0, release: { date: '2026-01-06' } }, 'open'), false)
  assert.equal(fn(rich, 'feedback'), true)
  assert.equal(fn({ ...rich, feedback_assets: 0 }, 'feedback'), false)
  assert.equal(fn(rich, 'approved'), true)
  assert.equal(fn({ ...rich, approved_assets: 0, gate_decision: null }, 'approved'), false)
  gateOpen = true
  assert.equal(fn({ ...rich, feedback_assets: 0 }, 'feedback'), true)
})

test('desktop Projects Open filter mirrors the dashboard late-cut rule', () => {
  // Extract the real predicates from both checked-in bundles and compare them
  // on the same episodes, so parity is verified rather than asserted.
  const dashStart = DASHBOARD_SRC.indexOf('function episodeMatchesFilter(')
  const dashEnd = DASHBOARD_SRC.indexOf('\n  function ', dashStart + 10)
  assert.ok(dashStart > 0 && dashEnd > dashStart, 'episodeMatchesFilter not found')
  const dashScript = new vm.Script(
    DASHBOARD_SRC.slice(dashStart, dashEnd) + '\n;__dashFilter = episodeMatchesFilter'
  )
  const dashSandbox = { gateFeedbackOpen: () => false }
  dashScript.runInNewContext(dashSandbox)

  const start = DESKTOP_SRC.indexOf('const filteredProjects = useMemo(')
  assert.ok(start > 0, 'filteredProjects not found')
  const openLine = DESKTOP_SRC.slice(start, DESKTOP_SRC.indexOf('}, [projects, filter, q])', start))
    .split('\n').find((line) => line.includes("filter === 'open'"))
  assert.ok(openLine, 'Desktop open filter line not found')
  assert.match(openLine, /e\.unreviewed_assets === 0/, 'Open must depend only on unreviewed assets')
  assert.doesNotMatch(openLine, /gate_decision|release/, 'A late cut stays Open despite gate/release')
  // The source line uses `return false`; wrap it in a function declaration
  // inside the sandbox so the real statement is exercised unchanged.
  const desktopScript = new vm.Script(`function check() { ${openLine.trim()}\n return true }\n    result = check()`)
  const desktopSandbox = { filter: 'open', e: undefined, result: undefined }
  const open = (ep) => {
    desktopSandbox.e = ep
    desktopScript.runInNewContext(desktopSandbox)
    return desktopSandbox.result
  }
  const episodes = [
    { unreviewed_assets: 2, gate_decision: 'approved', release: { date: '2026-01-06' } },
    { unreviewed_assets: 2, gate_decision: null, release: null },
    { unreviewed_assets: 0, gate_decision: 'approved' },
    { unreviewed_assets: 0, release: { date: '2026-01-06' } },
  ]
  for (const ep of episodes) {
    assert.equal(open(ep), dashSandbox.__dashFilter(ep, 'open'), JSON.stringify(ep))
  }
  assert.equal(open(episodes[0]), true)
  assert.equal(open(episodes[1]), true)
  assert.equal(open(episodes[2]), false)
  assert.equal(open(episodes[3]), false)
})

test('desktop Kanban badge never reports OUT or OK while review is outstanding', () => {
  // The function body is a literal slice of our own checked-in plugin source;
  // no untrusted input is interpolated.
  const src = readFileSync(resolve(REPO, 'desktop/plugin.js'), 'utf8')
  const start = src.indexOf('decorate(card) {', src.indexOf("id: 'kanban-badges'"))
  assert.ok(start > 0, 'kanban-badges decorate() not found')
  const body = src.slice(start + 'decorate(card) {'.length, src.indexOf('\n          },', start))
  let info = {}
  const decorate = new Function('$kanbanBadges', 'gateFeedbackOpen', 'publishedLabel',
    `return (card) => { ${body} }`)(
    { get: () => ({ ep1: info }) },
    (i) => i.gate_decision === 'feedback' && !!i.gate_note,
    (r) => r,
  )
  const badge = (overrides = {}) => {
    info = { code: 'EP1', asset_count: 2, approved_assets: 2, unreviewed_assets: 0,
      feedback_assets: 0, gate_decision: 'approved', release: null, ...overrides }
    return decorate({ id: 'ep1' })
  }
  assert.match(badge().label, /OUT|OK/)
  assert.match(badge({ unreviewed_assets: 1 }).label, /rev/)
  assert.match(badge({ feedback_assets: 1 }).label, /FB/)
  assert.match(badge({ gate_decision: 'feedback', gate_note: 'fix' }).label, /FB/)
  assert.match(badge({ release: '2026-01-06' }).label, /OUT/)
})

test('desktop/plugin.js guards latest_modified before relativeTime', () => {
  assert.equal(/relativeTime\([^)]*latest_modified\s*\*/.test(DESKTOP_SRC), false, 'Guard latest_modified before relativeTime via formatRelative')
})

test('desktop/plugin.js registers all expected desktop areas and cleans up on dispose', async () => {
  const mkAtom = (init) => {
    let val = init
    const listeners = new Set()
    return {
      get: () => val,
      set: (next) => {
        val = next
        for (const fn of listeners) fn(val)
      },
      listen: (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    }
  }
  const sdkShim = `
    export const atom = ${mkAtom.toString()};
    export const Badge = () => null;
    export const Button = () => null;
    export const captureGatewayFileDownload = () => () => {};
    export const cn = (...a) => a.filter(Boolean).join(' ');
    export const Codicon = () => null;
    export const CopyButton = () => null;
    export const Dialog = () => null;
    export const DialogContent = () => null;
    export const DialogDescription = () => null;
    export const DialogFooter = () => null;
    export const DialogHeader = () => null;
    export const DialogTitle = () => null;
    export const EmptyState = () => null;
    export const ErrorState = () => null;
    export const fmtDateTime = new Intl.DateTimeFormat('en-US');
    export const GlyphSpinner = () => null;
    export const haptic = () => {};
    export const host = { navigate: () => {}, notify: () => {}, state: { connectionId: atom('local'), profile: atom('default') } };
    export const Input = () => null;
    export const KANBAN_CARD_AREAS = { badges: 'kanban.card.badges' };
    export const KEYBINDS_AREA = 'keybinds';
    export const PALETTE_AREA = 'palette';
    export const queryClient = { invalidateQueries: () => {} };
    export const relativeTime = (ms) => String(ms);
    export const ROUTES_AREA = 'routes';
    export const ScrollArea = () => null;
    export const SearchField = () => null;
    export const SegmentedControl = () => null;
    export const Separator = () => null;
    export const SIDEBAR_NAV_AREA = 'sidebar.nav';
    export const Skeleton = () => null;
    export const StatusDot = () => null;
    export const STATUSBAR_AREAS = { left: 'statusBar.left', right: 'statusBar.right' };
    export const Textarea = () => null;
    export const Tip = () => null;
    export const TRANSCRIPT_DIRECTIVE_AREA = 'transcript.directive';
    export const useMutation = () => ({ mutate: () => {}, isPending: false });
    export const useQuery = () => ({ data: undefined, isLoading: false, isError: false, refetch: () => {} });
    export const useQueryClient = () => queryClient;
    export const useValue = (a) => a.get();
  `
  const reactShim = `
    export const memo = (component) => component;
    export const useCallback = (fn) => fn;
    export const useEffect = () => {};
    export const useLayoutEffect = () => {};
    export const useMemo = (fn) => fn();
    export const useRef = (v) => ({ current: v });
    export const useState = (v) => [typeof v === 'function' ? v() : v, () => {}];
  `
  const jsxShim = `
    export const Fragment = Symbol('Fragment');
    export const jsx = (type, props) => ({ type, props });
    export const jsxs = (type, props) => ({ type, props });
  `
  const toDataUrl = (code) => 'data:text/javascript;base64,' + Buffer.from(code, 'utf8').toString('base64')
  const rewritten = DESKTOP_SRC
    .replace(/from\s*['"]@hermes\/plugin-sdk['"]/g, `from '${toDataUrl(sdkShim)}'`)
    .replace(/from\s*['"]react['"]/g, `from '${toDataUrl(reactShim)}'`)
    .replace(/from\s*['"]react\/jsx-runtime['"]/g, `from '${toDataUrl(jsxShim)}'`)

  const mod = await import(toDataUrl(rewritten))
  const plugin = mod.default
  assert.equal(plugin.id, 'screening-room')
  assert.equal(typeof plugin.register, 'function')

  const registered = []
  const sockets = []
  const events = []
  const settingsPages = []
  const disposers = []
  const ctx = {
    i18n: {
      register: () => {},
      t: (k) => k,
      onLocaleChange: () => () => {},
    },
    onDispose: (fn) => disposers.push(fn),
    socket: (path, fn) => { sockets.push(path); return () => {} },
    onEvent: (name, fn) => { events.push(name); return () => {} },
    registerMany: (items) => {
      registered.push(...items)
      return () => {}
    },
    registerSettingsPage: (page) => settingsPages.push(page),
    rest: async () => ({}),
    storage: { get: (_k, d) => d, set: () => {} },
    setTimeout: () => () => {},
    addEventListener: () => () => {},
  }

  plugin.register(ctx)
  const ids = new Set(registered.map((r) => r.id))
  for (const expected of ['page', 'statusbar', 'directive', 'kanban-badges', 'nav', 'open', 'open-keybind', 'new-episode', 'sync-kanban']) {
    assert.ok(ids.has(expected), `Missing registered contribution: ${expected}`)
  }
  assert.deepEqual(sockets, ['/events'])
  assert.equal(settingsPages.length, 1)
  assert.ok(events.includes('plugin:screening-room:review.created'))

  // Smoke-invoke directive + statusbar + settings + page renderers to ensure no runtime ReferenceError
  for (const item of registered) {
    if (typeof item.render === 'function') item.render()
  }
  const directive = registered.find((r) => r.id === 'directive')
  assert.ok(directive.data.render({ attrs: { project: 'ai-data-slate', episode: 'v111-bakeoff' } }))
  settingsPages[0].render()

  // Cleanly dispose
  for (const d of disposers) d()
})

// revisionState / isClosed / reviewState hold the same closure-only-on-latest
// rule in both bundles. Extract the real helper bodies and exercise them.
test('revisionState closure-only-on-latest holds in both desktop and dashboard bundles', () => {
  const read = (file, start, end) => {
    const src = readFileSync(resolve(REPO, file), 'utf8')
    const from = src.indexOf(start)
    const to = src.indexOf(end, from)
    assert.ok(from > 0 && to > from, `${file}: ${start} not found`)
    return src.slice(from, to)
  }
  const desktopBody =
    read('desktop/plugin.js', 'function reviewState(asset)', 'function closedNote(') +
    '\nglobalThis.__rs = { reviewState, isClosed, revisionState }'
  const dashBody =
    read('dashboard/dist/index.js', 'function reviewState(asset)', 'function gateFeedbackOpen(') +
    '\n;globalThis.__rs = { reviewState, isClosed, revisionState }'
  for (const [name, body] of [['desktop', desktopBody], ['dashboard', dashBody]]) {
    const box = {}
    vm.runInNewContext(body, box)
    const { reviewState, isClosed, revisionState } = box.__rs
    const closed = { latest_id: 'v2', review_state: 'published', latest_review: 'feedback' }
    assert.equal(reviewState(closed), 'published', name)
    assert.equal(isClosed(closed), true, name)
    // Closure lands only on the latest revision.
    assert.equal(revisionState(closed, { id: 'v2', is_latest: true, review: 'feedback' }), 'published', name)
    // An older revision with its own verdict keeps that verdict.
    assert.equal(revisionState(closed, { id: 'v1', is_latest: false, review: 'feedback' }), 'feedback', name)
    assert.equal(revisionState(closed, { id: 'v1', is_latest: false, review: null }), 'open', name)
    // An unreviewed alternate is open, never inheriting the latest closure.
    const alt = { latest_id: 'a2', review_state: 'open', latest_review: null }
    assert.equal(revisionState(alt, { id: 'a2', is_latest: true, review: null }), 'open', name)
    assert.equal(isClosed(alt), false, name)
    assert.equal(revisionState(closed, { id: 'v9', review_state: 'approved' }), 'approved', name)
    // Legacy payload with no review_state falls back to its raw verdict.
    assert.equal(reviewState({ latest_review: 'approved' }), 'approved', name)
  }
})
