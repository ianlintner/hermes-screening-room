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
