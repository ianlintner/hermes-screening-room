// Shared setup for the Desktop behaviour tests: the real plugin source mounted
// with React into jsdom. Only the Hermes SDK and the media element internals
// are faked. Imported by every test_desktop_*.mjs file, so they share one
// document and one copy of the plugin.
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
export const { window } = dom
for (const key of ['window', 'document', 'HTMLElement', 'Node']) globalThis[key] = window[key]
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// --- controllable media element (jsdom implements no playback) ---
const media = new WeakMap()
export const stateOf = (el) => {
  if (!media.has(el)) {
    media.set(el, { currentTime: 0, duration: NaN, paused: true, readyState: 0, buffered: [], frame: null })
  }
  return media.get(el)
}
const proto = window.HTMLMediaElement.prototype
for (const prop of ['currentTime', 'duration', 'paused', 'readyState']) {
  Object.defineProperty(proto, prop, {
    configurable: true,
    get() {
      return stateOf(this)[prop]
    },
    set(value) {
      stateOf(this)[prop] = value
    },
  })
}
Object.defineProperty(proto, 'buffered', {
  configurable: true,
  get() {
    const ranges = stateOf(this).buffered
    return { length: ranges.length, start: (i) => ranges[i][0], end: (i) => ranges[i][1] }
  },
})
proto.play = function () {
  stateOf(this).paused = false
  this.dispatchEvent(new window.Event('play'))
  return Promise.resolve()
}
proto.pause = function () {
  stateOf(this).paused = true
  this.dispatchEvent(new window.Event('pause'))
}
window.HTMLVideoElement.prototype.requestVideoFrameCallback = function (cb) {
  stateOf(this).frame = cb
  return 1
}
window.HTMLVideoElement.prototype.cancelVideoFrameCallback = function () {}

export const React = (await import('react')).default
export const { createRoot } = await import('react-dom/client')
export const { act } = React

// --- Hermes SDK shim ---
export const sdk = (globalThis.__sr = { reviews: [], React })
const sdkShim = `
  const React = globalThis.__sr.React;
  const h = React.createElement;
  export const atom = (value) => {
    const listeners = new Set();
    return {
      get: () => value,
      set: (next) => { value = next; listeners.forEach((fn) => fn(value)); },
      listen: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    };
  };
  export const useValue = (a) => React.useSyncExternalStore(a.listen, a.get);
  const box = (tag) => ({ children }) => h(tag, null, children);
  export const Button = ({ children, onClick, title, disabled }) => h('button', { type: 'button', onClick, title, disabled }, children);
  export const Badge = box('span'), ScrollArea = box('div'), Dialog = box('div'), DialogContent = box('div'),
    DialogDescription = box('p'), DialogFooter = box('div'), DialogHeader = box('div'), DialogTitle = box('h2');
  const none = () => null;
  export const Codicon = none, CopyButton = none, GlyphSpinner = none,
    Input = none, SearchField = none, Separator = none, Skeleton = none, StatusDot = none, Tip = none;
  export const EmptyState = ({ title, description, children }) => h('div', { 'data-empty': true }, title, description, children);
  export const ErrorState = EmptyState;
  export const SegmentedControl = ({ options, value, onChange }) =>
    h('div', { 'data-segmented': true }, options.map((o) =>
      h('button', { key: o.id, type: 'button', 'data-seg': o.id, 'aria-pressed': value === o.id, onClick: () => onChange(o.id) }, o.label)));
  export const Textarea = ({ value, onChange, ...rest }) => h('textarea', { value, onChange, ...rest });
  export const captureGatewayFileDownload = () => () => {};
  export const cn = (...a) => a.filter(Boolean).join(' ');
  export const fmtDateTime = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' });
  export const relativeTime = (ms) => 'rel:' + ms;
  export const haptic = () => {};
  export const host = {
    navigate: (path) => { globalThis.__sr.navigated = path; },
    notify: () => {},
    state: { connectionId: atom('local'), profile: atom('default') },
  };
  export const queryClient = { invalidateQueries: () => {}, getQueryData: () => globalThis.__sr.snapshot };
  export const useQueryClient = () => queryClient;
  // One canned answer per query family; a test sets the ones it needs.
  export const useQuery = ({ queryKey }) => {
    const family = queryKey[2];
    // Cache reviews by full key (incl. revision set) like the real client:
    // a new key fetches fresh, an old key returns its cached rows.
    if (family === 'reviews') {
      const cache = globalThis.__sr.reviewCache ??= new Map();
      const key = JSON.stringify(queryKey);
      if (!cache.has(key)) cache.set(key, globalThis.__sr.reviews);
      const data = cache.get(key);
      if (globalThis.__sr.loading === family) return { data: undefined, isLoading: true, isFetching: true, isError: false, refetch: () => {} };
      return { data, isLoading: false, isFetching: false, isError: globalThis.__sr.failing === family, refetch: () => {} };
    }
    const timeline = globalThis.__sr.timeline;
    const data = family === 'timeline' ? (typeof timeline === 'function' ? timeline(queryKey) : timeline)
      : family === 'snapshot' && globalThis.__sr.snapshot ? globalThis.__sr.snapshot
      : globalThis.__sr.reviews;
    if (globalThis.__sr.loading === family) return { data: undefined, isLoading: true, isFetching: true, isError: false, refetch: () => {} };
    return { data, isLoading: false, isFetching: false, isError: globalThis.__sr.failing === family, refetch: () => {} };
  };
  export const useMutation = (options) => {
    globalThis.__sr.mutationOptions = options;
    return globalThis.__sr.mutation?.(options) ?? { mutate: () => {}, isPending: false };
  };
  export const KANBAN_CARD_AREAS = { badges: 'b' }, KEYBINDS_AREA = 'k', PALETTE_AREA = 'p', ROUTES_AREA = 'r',
    SIDEBAR_NAV_AREA = 'n', STATUSBAR_AREAS = { right: 's' }, TRANSCRIPT_DIRECTIVE_AREA = 't';
`
const toDataUrl = (code) => 'data:text/javascript;base64,' + Buffer.from(code, 'utf8').toString('base64')
let source = readFileSync(new URL('../desktop/plugin.js', import.meta.url), 'utf8')
for (const [name, url] of [
  ['@hermes/plugin-sdk', toDataUrl(sdkShim)],
  ['react/jsx-runtime', import.meta.resolve('react/jsx-runtime')],
  ['react', import.meta.resolve('react')],
]) {
  source = source.replaceAll(`from '${name}'`, `from '${url}'`)
}
source += `
export const internals = {
  AssetReviewViewer, ScreeningRoomPage, toEpochMs, formatUpdatedAt, $selectedVideoId, $view, $kanbanBadges,
  TimelineWorkspace, FilmTiles, EpisodeDetailView, ScreeningDirectiveCard, EpisodeCard, CutStrip,
  $drafts, $episodeTab, $timelineSeek, $selectedProject, $selectedEpisode, $selectedAssetId,
  tlTicks, tlPartIndexAt, tlSnap, tlZoomToPps, tlSampleStep, fmtTimecode, fmtDuration, fmtRulerLabel, TL_PAD,
}
`
export const { default: plugin, internals } = await import(toDataUrl(source))
