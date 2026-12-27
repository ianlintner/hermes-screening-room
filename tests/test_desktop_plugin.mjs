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
// Mounted React behavior tests for the Desktop player (needs `npm ci`).
import './test_desktop_player.mjs'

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
  const sandbox = { gateFeedbackOpen: () => false }
  vm.runInNewContext(body, sandbox)
  const fn = sandbox.__filter
  assert.equal(fn({ closed_assets: 2, unreviewed_assets: 0 }, 'closed'), true)
  assert.equal(fn({ closed_assets: 0, unreviewed_assets: 3 }, 'closed'), false)
  assert.equal(fn({ closed_assets: 0, unreviewed_assets: 3 }, 'open'), true)
})

test('desktop Kanban badge never reports OUT or OK while review is outstanding', () => {
  const src = readFileSync(resolve(REPO, 'desktop/plugin.js'), 'utf8')
  const start = src.indexOf("decorate(card) {")
  const block = src.slice(start, src.indexOf("},\n        },", start))
  assert.match(block, /if \(info\.unreviewed_assets > 0\)[\s\S]*if \(info\.release\)/, 'Unreviewed assets must precede OUT')
  assert.match(block, /if \(info\.feedback_assets > 0 \|\| gateOpen\)[\s\S]*if \(info\.gate_decision/, 'Feedback must precede OK')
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
    export const useCallback = (fn) => fn;
    export const useEffect = () => {};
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
