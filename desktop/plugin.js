import {
  atom,
  Badge,
  Button,
  captureGatewayFileDownload,
  cn,
  Codicon,
  CopyButton,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  ErrorState,
  fmtDateTime,
  GlyphSpinner,
  haptic,
  host,
  Input,
  KANBAN_CARD_AREAS,
  KEYBINDS_AREA,
  PALETTE_AREA,
  queryClient,
  relativeTime,
  ROUTES_AREA,
  SearchField,
  SegmentedControl,
  Separator,
  SIDEBAR_NAV_AREA,
  Skeleton,
  StatusDot,
  STATUSBAR_AREAS,
  Textarea,
  Tip,
  TRANSCRIPT_DIRECTIVE_AREA,
  useMutation,
  useQuery,
  useQueryClient,
  useValue,
} from '@hermes/plugin-sdk'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'

const PLUGIN_ID = 'screening-room'
const ROUTE_PATH = '/screening-room'
const QUERY_KEY = ['plugin', PLUGIN_ID, 'snapshot']
const REVIEWS_KEY = (assetId) => ['plugin', PLUGIN_ID, 'reviews', assetId]
const IMAGE_DATA_KEY = (videoId, version) => ['plugin', PLUGIN_ID, 'image-data', videoId, version]

const LOCALES = {
  en: {
    nav: 'Screening Room',
    openCommand: 'Open Screening Room',
    syncCommand: 'Screening Room: Sync Kanban Boards',
    newEpisodeCommand: 'Screening Room: New Episode',
    settingsTitle: 'Screening Room',
    projects: 'Projects',
    allAssets: 'All Assets',
    needsReview: 'Needs review',
    feedback: 'Feedback',
    approved: 'Approved',
    published: 'Published, not approved',
    episodeApproved: 'Episode approved',
    closed: 'Closed',
    all: 'All',
    approve: 'Approve',
    sendFeedback: 'Send Feedback',
    approveEpisode: 'Approve Episode',
    requestChanges: 'Request Changes',
    syncKanban: 'Sync Kanban',
    refresh: 'Refresh',
    newEpisode: 'New Episode',
    stampTime: 'Stamp time',
    saveFile: 'Save file',
    revealFile: 'Reveal',
    copyDirective: 'Copy card',
    openKanban: 'Open Kanban',
    statusTip: (open, fb) =>
      `${open} asset${open === 1 ? '' : 's'} awaiting review${fb ? `, ${fb} with feedback` : ''}`,
  },
}

// Reactive navigation state inside the plugin route (so chat directives, keybinds,
// and statusbar clicks can jump straight to a project, episode, or asset).
const $view = atom('projects') // 'projects' | 'assets'
const $selectedProject = atom(null)
const $selectedEpisode = atom(null)
const $selectedAssetId = atom(null)
const $selectedVideoId = atom(null)
const $newEpisodeOpen = atom(false)
const $kanbanBadges = atom({})

// Module-level context binding cleared on dispose
let _ctx = null
let _downloadFile = null

function bindRuntime(ctx) {
  _ctx = ctx
  try {
    _downloadFile = captureGatewayFileDownload()
  } catch {
    _downloadFile = null
  }
  return () => {
    _ctx = null
    _downloadFile = null
    $view.set('projects')
    $selectedProject.set(null)
    $selectedEpisode.set(null)
    $selectedAssetId.set(null)
    $selectedVideoId.set(null)
    $newEpisodeOpen.set(false)
    $kanbanBadges.set({})
  }
}

function api(path, opts) {
  if (!_ctx) return Promise.reject(new Error('Screening Room plugin is not active'))
  return _ctx.rest(path, opts)
}

function t(key, ...args) {
  const fn = LOCALES.en[key]
  if (typeof fn === 'function') return fn(...args)
  if (_ctx?.i18n?.t) {
    try {
      const val = _ctx.i18n.t(key)
      if (val && val !== key) return val
    } catch {
      // fall through
    }
  }
  return fn || key
}

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

function fmtSeconds(s) {
  if (s === null || s === undefined || !Number.isFinite(Number(s))) return ''
  const total = Math.max(0, Number(s))
  const m = Math.floor(total / 60)
  const sec = Math.floor(total % 60)
  const tenths = Math.floor((total - Math.floor(total)) * 10)
  const base = `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
  return tenths ? `${base}.${tenths}` : base
}

const MAX_DATE_MS = 8.64e15

function toEpochMs(value) {
  let ms = null
  if (typeof value === 'number') ms = value
  else if (typeof value === 'string' && value.trim()) ms = Date.parse(value)
  // Intl.DateTimeFormat throws RangeError outside the ECMAScript Date range.
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS ? ms : null
}

function formatUpdatedAt(seconds) {
  if (seconds === null || seconds === undefined) return ''
  const ms = toEpochMs(Number(seconds) * 1000)
  return ms === null ? '' : fmtDateTime.format(ms)
}

function formatRelative(value) {
  const ms = toEpochMs(value)
  return ms === null ? '' : relativeTime(ms)
}

function mediaStreamSrc(rev, connectionId, profile, useHttpFallback) {
  if (!rev) return ''
  const httpUrl = `/api/plugins/${PLUGIN_ID}/media/${encodeURIComponent(rev.id)}?rev=${encodeURIComponent(rev.version || '')}`
  if (useHttpFallback) return httpUrl
  const filePath = rev.file_path || ''
  if (!filePath) return httpUrl
  const conn = (connectionId || '').trim()
  if (conn && conn !== 'local') {
    const params = new URLSearchParams()
    params.set('connectionId', conn)
    if (profile) params.set('profile', profile)
    return `hermes-media://remote/${encodeURIComponent(filePath)}?${params.toString()}`
  }
  return `hermes-media://stream/${encodeURIComponent(filePath)}`
}

function decisionVariant(decision) {
  if (decision === 'approved') return 'success'
  if (decision === 'feedback') return 'warn'
  return 'muted'
}

function decisionLabel(decision) {
  if (decision === 'approved') return t('approved')
  if (decision === 'feedback') return t('feedback')
  if (decision === 'published') return t('published')
  if (decision === 'episode_approved') return t('episodeApproved')
  return t('needsReview')
}

// An older backend sends no review_state.
function reviewState(asset) {
  return asset?.review_state || asset?.latest_review || 'open'
}

function isClosed(asset) {
  return ['published', 'episode_approved'].includes(reviewState(asset))
}

// Closure belongs to the asset's latest revision only. An older revision
// keeps its own verdict, and an unreviewed alternate is still open.
function revisionState(asset, rev) {
  if (!rev) return 'open'
  if (rev.is_latest !== false && asset && isClosed(asset) && rev.id === asset.latest_id) return reviewState(asset)
  const own = rev.review_state || rev.review
  if (own === 'approved' || own === 'feedback') return own
  return 'open'
}

function closedNote(asset, rev, release) {
  const why =
    reviewState(asset) === 'published'
      ? `The episode was published${release?.date ? ` on ${release.date}` : ''}, so no review is needed.`
      : 'The whole episode was approved, so no review is needed.'
  const verdict = rev.review === 'feedback' ? 'The last verdict here was feedback, not approval.' : 'This revision was never approved on its own.'
  return `${why} ${verdict}`
}

// Feedback a release already settled no longer counts; an older backend cannot tell.
function gateFeedbackOpen(ep) {
  return ep.gate_feedback_open ?? ep.gate_decision === 'feedback'
}

function publishedLabel(release) {
  return release.date ? `Published ${release.date}` : 'Published'
}

// A filter whose option disappeared (count reached zero) falls back to All.
function effectiveFilter(filter, hasClosed) {
  return filter === 'closed' && !hasClosed ? 'all' : filter
}

function kanbanStatusTone(status) {
  if (status === 'done') return 'success'
  if (status === 'running' || status === 'ready') return 'default'
  if (status === 'blocked') return 'destructive'
  if (status === 'review') return 'warn'
  return 'muted'
}

function openInScreeningRoom({ project, episode, asset, video } = {}) {
  if (project) $selectedProject.set(project)
  if (episode) $selectedEpisode.set(episode)
  if (asset) $selectedAssetId.set(asset)
  else if (episode && !video) $selectedAssetId.set(null)
  if (video) $selectedVideoId.set(video)
  else $selectedVideoId.set(null)
  $view.set('projects')
  host.navigate(ROUTE_PATH)
}

function useSnapshot() {
  return useQuery({
    queryKey: QUERY_KEY,
    queryFn: async () => {
      const snap = await api('/snapshot')
      if (snap && snap.kanban_badges) {
        $kanbanBadges.set(snap.kanban_badges)
      }
      return snap
    },
    refetchInterval: 60_000,
    staleTime: 10_000,
  })
}

function ProgressStrip({ approved, feedback, open, closed, total }) {
  if (!total) return null
  const aPct = Math.round((approved / total) * 100)
  const fPct = Math.round((feedback / total) * 100)
  return jsxs('div', {
    className: 'space-y-1',
    children: [
      jsxs('div', {
        className: 'flex h-1.5 w-full overflow-hidden rounded-full bg-(--ui-bg-tertiary)',
        children: [
          aPct > 0
            ? jsx('div', {
                className: 'h-full bg-emerald-500 transition-all',
                style: { width: `${aPct}%` },
              })
            : null,
          fPct > 0
            ? jsx('div', {
                className: 'h-full bg-amber-500 transition-all',
                style: { width: `${fPct}%` },
              })
            : null,
        ],
      }),
      jsxs('div', {
        className: 'flex items-center justify-between text-[0.6875rem] tabular-nums text-(--ui-text-tertiary)',
        children: [
          jsx('span', { children: `${approved}/${total} approved` }),
          jsxs('span', {
            className: 'flex items-center gap-2',
            children: [
              feedback > 0
                ? jsx('span', { className: 'text-amber-600 dark:text-amber-300', children: `${feedback} feedback` })
                : null,
              open > 0 ? jsx('span', { children: `${open} open` }) : null,
              closed > 0 ? jsx('span', { children: `${closed} closed` }) : null,
            ],
          }),
        ],
      }),
    ],
  })
}

function ImageAssetStage({ rev }) {
  const { data, isLoading, isError } = useQuery({
    queryKey: IMAGE_DATA_KEY(rev.id, rev.version),
    queryFn: () => api(`/media-data/${encodeURIComponent(rev.id)}?rev=${encodeURIComponent(rev.version || '')}`),
    staleTime: 60_000,
  })
  if (isLoading) {
    return jsx('div', {
      className: 'flex h-80 items-center justify-center rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-tertiary)',
      children: jsx(GlyphSpinner, {}),
    })
  }
  if (isError || !data?.data_url) {
    return jsx('div', {
      className: 'flex h-64 items-center justify-center rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-tertiary) text-xs text-(--ui-text-secondary)',
      children: 'Unable to load image preview.',
    })
  }
  return jsx('div', {
    className: 'sr-image overflow-hidden rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-tertiary)',
    children: jsx('img', {
      src: data.data_url,
      alt: rev.title || rev.filename,
      className: 'rounded',
    }),
  })
}

function NewEpisodeDialog({ open, onOpenChange, projects, defaultProject, onCreated }) {
  const [projectId, setProjectId] = useState(defaultProject || projects[0]?.project_id || '')
  const [episodeId, setEpisodeId] = useState('')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [kanbanBoard, setKanbanBoard] = useState('')
  const [err, setErr] = useState('')

  useEffect(() => {
    if (open && !projectId) {
      setProjectId(defaultProject || projects[0]?.project_id || '')
    }
  }, [open, defaultProject, projects, projectId])

  const createMut = useMutation({
    mutationFn: (payload) => api('/episodes', { method: 'POST', body: payload }),
    onSuccess: (res) => {
      haptic('success')
      setErr('')
      setEpisodeId('')
      setTitle('')
      setDescription('')
      onOpenChange(false)
      onCreated(res)
    },
    onError: (e) => {
      setErr(String(e?.message || e || 'Failed to create episode'))
    },
  })

  const submit = (e) => {
    e.preventDefault()
    const pid = projectId.trim().toLowerCase()
    const eid = episodeId.trim().toLowerCase()
    if (!pid || !eid) {
      setErr('Project slug and episode slug are required (lowercase letters, digits, hyphens).')
      return
    }
    createMut.mutate({
      project_id: pid,
      episode_id: eid,
      title: title.trim() || undefined,
      description: description.trim() || undefined,
      kanban_board: kanbanBoard.trim() || undefined,
    })
  }

  return jsx(Dialog, {
    open,
    onOpenChange,
    children: jsx(DialogContent, {
      className: 'max-w-md',
      children: jsxs('form', {
        onSubmit: submit,
        className: 'space-y-3',
        children: [
          jsxs(DialogHeader, {
            children: [
              jsx(DialogTitle, { children: 'New Screening Episode' }),
              jsx(DialogDescription, {
                children: 'Create a project/episode drop folder and episode.json manifest for media review.',
              }),
            ],
          }),
          jsxs('div', {
            className: 'space-y-2',
            children: [
              jsxs('label', {
                className: 'block space-y-1 text-xs',
                children: [
                  jsx('span', { className: 'font-medium text-(--ui-text-secondary)', children: 'Project slug' }),
                  jsx(Input, {
                    placeholder: 'e.g. product-launch',
                    value: projectId,
                    onChange: (ev) => setProjectId(ev.target.value),
                    required: true,
                  }),
                ],
              }),
              jsxs('label', {
                className: 'block space-y-1 text-xs',
                children: [
                  jsx('span', { className: 'font-medium text-(--ui-text-secondary)', children: 'Episode or gate slug' }),
                  jsx(Input, {
                    placeholder: 'e.g. ep01 or launch-trailer',
                    value: episodeId,
                    onChange: (ev) => setEpisodeId(ev.target.value),
                    required: true,
                  }),
                ],
              }),
              jsxs('label', {
                className: 'block space-y-1 text-xs',
                children: [
                  jsx('span', { className: 'font-medium text-(--ui-text-secondary)', children: 'Title (optional)' }),
                  jsx(Input, {
                    placeholder: 'e.g. EP01 · Launch Cut Review',
                    value: title,
                    onChange: (ev) => setTitle(ev.target.value),
                  }),
                ],
              }),
              jsxs('label', {
                className: 'block space-y-1 text-xs',
                children: [
                  jsx('span', { className: 'font-medium text-(--ui-text-secondary)', children: 'Linked Kanban board (optional)' }),
                  jsx(Input, {
                    placeholder: 'e.g. default',
                    value: kanbanBoard,
                    onChange: (ev) => setKanbanBoard(ev.target.value),
                  }),
                ],
              }),
              jsxs('label', {
                className: 'block space-y-1 text-xs',
                children: [
                  jsx('span', { className: 'font-medium text-(--ui-text-secondary)', children: 'Description / review brief' }),
                  jsx(Textarea, {
                    rows: 2,
                    placeholder: 'What should the reviewer look for in this gate?',
                    value: description,
                    onChange: (ev) => setDescription(ev.target.value),
                  }),
                ],
              }),
            ],
          }),
          err ? jsx('div', { className: 'text-xs text-destructive', children: err }) : null,
          jsxs(DialogFooter, {
            children: [
              jsx(Button, {
                type: 'button',
                variant: 'ghost',
                onClick: () => onOpenChange(false),
                children: 'Cancel',
              }),
              jsx(Button, {
                type: 'submit',
                disabled: createMut.isPending,
                children: createMut.isPending ? 'Creating…' : 'Create Episode',
              }),
            ],
          }),
        ],
      }),
    }),
  })
}

// The host compiles only the utility classes its own source uses, so the ones
// this plugin needs beyond that are defined here, along with its responsive layout.
// Container queries: the page lives in a pane that is often narrower than the window.
const SR_STYLE_ID = 'screening-room-styles'
const SR_CSS = `
.-top-9{top:-2.25rem}.accent-white{accent-color:#fff}.backdrop-blur-xs{backdrop-filter:blur(4px)}
.bg-\[\#ff0033\]{background-color:#ff0033}.hover\:bg-\[\#ff0033\]:hover{background-color:#ff0033}
.bg-black\/90{background-color:rgb(0 0 0/.9)}.bg-white\/20{background-color:rgb(255 255 255/.2)}
.bg-white\/25{background-color:rgb(255 255 255/.25)}.bg-zinc-950\/95{background-color:rgb(9 9 11/.95)}
.border-white\/15{border-color:rgb(255 255 255/.15)}.border-white\/25{border-color:rgb(255 255 255/.25)}
.border-t-white{border-top-color:#fff}.bottom-10{bottom:2.5rem}.h-16{height:4rem}.pt-10{padding-top:2.5rem}
.from-black\/90.via-black\/55{background-image:linear-gradient(to top,rgb(0 0 0/.9),rgb(0 0 0/.55),transparent)}
.hover\:bg-white\/15:hover{background-color:rgb(255 255 255/.15)}.hover\:bg-white\/25:hover{background-color:rgb(255 255 255/.25)}
.hover\:border-\(--ui-accent\):hover{border-color:var(--ui-accent)}
.hover\:scale-125:hover{scale:1.25}.hover\:text-amber-300:hover{color:#fcd34d}
.min-w-\[2\.5rem\]{min-width:2.5rem}.ring-white\/15{--tw-ring-color:rgb(255 255 255/.15)}
.ring-white\/20{--tw-ring-color:rgb(255 255 255/.2)}.ring-black\/80{--tw-ring-color:rgb(0 0 0/.8)}
.scale-0{scale:0}.group\/bar:hover .group-hover\/bar\:scale-100{scale:1}.group\/bar:hover .group-hover\/bar\:h-1\.5{height:.375rem}
.shadow-xl{box-shadow:0 20px 25px -5px rgb(0 0 0/.3)}.space-y-2\.5>:not(:last-child){margin-bottom:.625rem}
.text-\[\#ff4d6d\]{color:#ff4d6d}.text-white\/50{color:rgb(255 255 255/.5)}
.text-white\/80{color:rgb(255 255 255/.8)}.text-white\/95{color:rgb(255 255 255/.95)}

.sr-page{container:sr / inline-size;height:100%;min-height:0;min-width:0}
.sr-scroll{container-type:size;flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain}
.sr-body{width:100%;max-width:110rem;margin:0 auto;padding:1rem;box-sizing:border-box}
.sr-cards{display:grid;gap:.75rem;grid-template-columns:repeat(auto-fill,minmax(min(100%,17rem),1fr))}
.sr-two{display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,22rem),1fr))}
.sr-viewer{display:grid;gap:1rem;grid-template-columns:minmax(0,1fr);align-items:start}
.sr-viewer>*{min-width:0}
@container sr (min-width:900px){.sr-viewer{grid-template-columns:minmax(0,1fr) 340px}
.sr-viewer:has([data-sr-portrait=true]){grid-template-columns:22rem minmax(20rem,32rem);justify-content:center}
.sr-viewer:has([data-sr-theater=true]){grid-template-columns:minmax(0,1fr)}}

.sr-frame{--sr-cap:clamp(14rem,calc(100cqh - 9rem),38rem);container-type:inline-size;margin-inline:auto;width:min(100%,max(22rem,calc(var(--sr-cap) * var(--sr-ratio,1.7778))))}
.sr-frame:has([data-sr-theater=true]){--sr-cap:max(14rem,calc(100cqh - 4rem))}
.sr-stage{aspect-ratio:var(--sr-ratio,1.7778);width:100%;max-height:var(--sr-cap);min-height:11rem;container-type:inline-size}
.sr-stage>video{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}
.sr-stage:fullscreen,.sr-stage.sr-pseudo-fs{aspect-ratio:auto;width:100vw;height:100vh;height:100dvh;max-height:none}
.sr-stage.sr-pseudo-fs{position:fixed;inset:0;z-index:9999}
.sr-page:has(.sr-pseudo-fs),.sr-page:has(.sr-pseudo-fs) :is(.sr-scroll,.sr-frame){container-type:normal}
.sr-chrome{padding-left:max(.75rem,env(safe-area-inset-left));padding-right:max(.75rem,env(safe-area-inset-right));padding-bottom:max(.5rem,env(safe-area-inset-bottom))}
.sr-chrome{pointer-events:none}.sr-chrome>*{pointer-events:auto}.sr-chrome.pointer-events-none>*{pointer-events:none}
.sr-center{z-index:15}
@container (max-width:520px){.sr-chrome{padding-top:1.5rem}}
.sr-ctrl{flex-shrink:0;touch-action:manipulation}
.sr-speed{max-height:min(15rem,45dvh);overflow-y:auto}
@container (max-width:520px){.sr-wide-only{display:none!important}.sr-speed{max-height:9rem}}

.sr-image{display:flex;justify-content:center;padding:.5rem}
.sr-image>img{max-width:100%;max-height:clamp(14rem,calc(100cqh - 9rem),38rem);height:auto;object-fit:contain}

.sr-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem}
.sr-head>*{min-width:0;max-width:100%}
.sr-actions{display:flex;align-items:center;gap:.375rem;overflow-x:auto;scrollbar-width:none}
.sr-actions>*{flex-shrink:0}
.sr-filters{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem}
.sr-search{width:13rem}
.sr-segments{max-width:100%;overflow-x:auto;scrollbar-width:none}

@container sr (max-width:640px){
.sr-body{padding:.5rem}
.sr-search,.sr-filters,.sr-segments{width:100%}
.sr-compact-label{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.sr-head>.sr-actions{width:100%}}

@media (pointer:coarse){
.sr-fine-only{display:none!important}
.sr-page button{min-height:2.5rem}
.sr-page .sr-ctrl{min-width:2.5rem;height:2.75rem}
.sr-page .sr-marker{min-height:0}
.sr-page input:not([type=range]),.sr-page textarea{font-size:16px}
.sr-rail{height:1.5rem}}
`

function installStyles() {
  if (typeof document === 'undefined') return () => {}
  document.getElementById(SR_STYLE_ID)?.remove()
  const style = document.createElement('style')
  style.id = SR_STYLE_ID
  style.textContent = SR_CSS
  document.head.appendChild(style)
  return () => style.remove()
}

const isTouch = () => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches)
// A phone, in either orientation. Tablets keep the inline player.
const isPhone = () => isTouch() && Math.min(window.screen?.width || 0, window.screen?.height || 0) <= 600

const PLAYER_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2]
// Browsers do not expose a source frame rate. The player measures the frame
// duration with requestVideoFrameCallback and uses this only until it has.
const FALLBACK_FRAME_SECONDS = 1 / 30
// A timestamp stamped at the last instant can round to just past the end.
const END_TOLERANCE_SECONDS = 0.05
const isPastEnd = (time, duration) => time > duration + END_TOLERANCE_SECONDS
const clampToEnd = (time, duration) => (Number.isFinite(duration) ? Math.min(time, duration) : time)

function PlayerIcon({ path, size = 18, viewBox = '0 0 24 24', fill = 'currentColor', stroke = 'none', strokeWidth = 0 }) {
  return jsx('svg', {
    width: size,
    height: size,
    viewBox,
    fill,
    stroke,
    strokeWidth,
    strokeLinecap: stroke !== 'none' ? 'round' : undefined,
    strokeLinejoin: stroke !== 'none' ? 'round' : undefined,
    'aria-hidden': true,
    children: jsx('path', { d: path }),
  })
}

const PLAYER_ICONS = {
  play: 'M8 5.14v14l11-7-11-7z',
  pause: 'M6 5h4v14H6zm8 0h4v14h-4z',
  volumeHigh: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z',
  volumeLow: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02z',
  volumeMute: 'M16.5 12A4.5 4.5 0 0 0 14 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.8 8.8 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z',
  fullscreen: 'M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z',
  fullscreenExit: 'M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z',
  pip: 'M19 11h-8v6h8v-6zm4 8V4.98C23 3.88 22.1 3 21 3H3c-1.1 0-2 .88-2 1.98V19c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2zm-2 .02H3V4.97h18v14.05z',
  theater: 'M19 6H5c-1.1 0-2 .9-2 2v8c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 10H5V8h14v8z',
  loop: 'M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z',
  stamp: 'M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2z',
  stepBack: 'M6 6h2v12H6zm3.5 6 8.5 6V6z',
  stepForward: 'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z',
}

function fmtPlayerTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}

function ScreeningVideoPlayer({
  rev,
  src,
  mediaRef,
  playbackRate,
  onRateChange,
  onFallbackError,
  markers = [],
  onStampTime,
  useHttpFallback,
  onRetry,
  seekRequestRef,
  onSeekRejected,
}) {
  const containerRef = useRef(null)
  const progressRef = useRef(null)
  const hideTimerRef = useRef(null)
  const pulseTimerRef = useRef(null)
  const lastTapRef = useRef(null)
  const chromeAtTapRef = useRef(true)
  const pendingResumeRef = useRef(null)
  const speedButtonRef = useRef(null)
  const draggingRef = useRef(false)
  const speedOpenRef = useRef(false)
  const frameTimeRef = useRef(null)
  const frameDurationRef = useRef(null)
  const forwardStepRef = useRef(null)
  const mediaKey = `${rev.id}:${rev.version}`

  const [playing, setPlaying] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [buffered, setBuffered] = useState([])
  const [volume, setVolume] = useState(1)
  const [muted, setMuted] = useState(false)
  const [loop, setLoop] = useState(false)
  const [theater, setTheater] = useState(false)
  const [nativeFullscreen, setNativeFullscreen] = useState(false)
  // Stand-in where the browser offers no fullscreen for this element.
  const [pseudoFullscreen, setPseudoFullscreen] = useState(false)
  const [ratio, setRatio] = useState(null)
  const isFullscreen = nativeFullscreen || pseudoFullscreen
  const [controlsVisible, setControlsVisible] = useState(true)
  const [speedOpen, setSpeedOpen] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [hoverTime, setHoverTime] = useState(null)
  const [hoverPct, setHoverPct] = useState(0)
  const [hoverMarker, setHoverMarker] = useState(null)
  const [pulseIcon, setPulseIcon] = useState(null)
  const [resolution, setResolution] = useState(null)
  const [volHover, setVolHover] = useState(false)
  const [mediaError, setMediaError] = useState(false)
  const [reloadTick, setReloadTick] = useState(0)
  const [frameMeasured, setFrameMeasured] = useState(false)
  const [controlFocused, setControlFocused] = useState(false)
  const [volFocus, setVolFocus] = useState(false)
  speedOpenRef.current = speedOpen

  const pipSupported = typeof document !== 'undefined' && Boolean(document.pictureInPictureEnabled)

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current)
      hideTimerRef.current = null
    }
  }, [])

  const scheduleHide = useCallback(() => {
    clearHideTimer()
    setControlsVisible(true)
    hideTimerRef.current = setTimeout(() => {
      const el = mediaRef.current
      if (el && !el.paused && !draggingRef.current && !speedOpenRef.current) {
        setControlsVisible(false)
      }
    }, 2400)
  }, [clearHideTimer, mediaRef])

  useEffect(() => () => {
    clearHideTimer()
    if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current)
  }, [clearHideTimer])

  useEffect(() => {
    const onFsChange = () => {
      const on = document.fullscreenElement === containerRef.current
      setNativeFullscreen(on)
      if (!on) window.screen?.orientation?.unlock?.()
    }
    document.addEventListener('fullscreenchange', onFsChange)
    return () => document.removeEventListener('fullscreenchange', onFsChange)
  }, [])

  // Per-revision state: nothing below may carry over to other media.
  useEffect(() => {
    pendingResumeRef.current = null
    frameDurationRef.current = null
    setFrameMeasured(false)
    setReloadTick(0)
    setSpeedOpen(false)
  }, [mediaKey])

  // Per-<video> state: a new element (revision, transport or Retry) starts clean.
  useEffect(() => {
    clearHideTimer()
    draggingRef.current = false
    frameTimeRef.current = null
    forwardStepRef.current = null
    setDragging(false)
    setPlaying(false)
    setCurrentTime(0)
    setDuration(0)
    setBuffered([])
    setResolution(null)
    setRatio(null)
    setWaiting(false)
    setMediaError(false)
    setHoverTime(null)
    setHoverMarker(null)
    setControlsVisible(true)
  }, [mediaKey, useHttpFallback, reloadTick, clearHideTimer])

  useEffect(() => {
    const el = mediaRef.current
    if (!el?.requestVideoFrameCallback) return undefined
    let previous = null
    let handle = null
    const forget = () => {
      previous = null
      frameTimeRef.current = null
    }
    // Variable frame rate: a forward step can land inside the frame it left.
    // Keep seeking until another frame is presented.
    const finishForwardStep = (mediaTime) => {
      const pending = forwardStepRef.current
      if (!pending || el.seeking) return
      const held = pending.from !== null && Math.abs(mediaTime - pending.from) < 1e-4
      if (held && el.paused && Math.abs(el.currentTime - pending.target) < 0.002) {
        const step = frameDurationRef.current ?? FALLBACK_FRAME_SECONDS
        const target = clampToEnd(pending.target + step, el.duration)
        if (target > pending.target) {
          pending.target = target
          el.currentTime = target
          setCurrentTime(target)
          return
        }
      }
      forwardStepRef.current = null
    }
    const onFrame = (_now, meta) => {
      if (previous && !el.paused && !el.seeking) {
        const frames = meta.presentedFrames - previous.presentedFrames
        const step = (meta.mediaTime - previous.mediaTime) / frames
        const best = frameDurationRef.current
        // Keep the shortest plausible frame so a step never skips one.
        if (frames > 0 && step >= 1 / 240 && step <= 0.5 && (best === null || step < best)) {
          frameDurationRef.current = step
          setFrameMeasured(true)
        }
      }
      previous = meta
      frameTimeRef.current = meta.mediaTime
      handle = el.requestVideoFrameCallback(onFrame)
      finishForwardStep(meta.mediaTime)
    }
    el.addEventListener('seeking', forget)
    handle = el.requestVideoFrameCallback(onFrame)
    return () => {
      el.removeEventListener('seeking', forget)
      el.cancelVideoFrameCallback?.(handle)
    }
  }, [mediaKey, useHttpFallback, reloadTick, mediaRef])

  useEffect(() => {
    if (mediaRef.current) mediaRef.current.playbackRate = playbackRate
  }, [playbackRate, mediaRef])

  const triggerPulse = useCallback((kind) => {
    setPulseIcon(kind)
    if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current)
    pulseTimerRef.current = setTimeout(() => setPulseIcon(null), 480)
  }, [])

  const focusPlayer = useCallback(() => {
    containerRef.current?.focus?.({ preventScroll: true })
  }, [])

  const enterFullscreen = useCallback(() => {
    const hostEl = containerRef.current
    const el = mediaRef.current
    if (!hostEl) return
    if (hostEl.requestFullscreen) {
      Promise.resolve(hostEl.requestFullscreen())
        .then(() => {
          // Landscape footage fills a phone only when the screen turns with it.
          if (isPhone() && el && el.videoWidth > el.videoHeight) {
            return window.screen?.orientation?.lock?.('landscape')
          }
          return undefined
        })
        .catch(() => {
          if (document.fullscreenElement !== hostEl) setPseudoFullscreen(true)
        })
    } else if (el?.webkitEnterFullscreen) {
      // iPhone Safari: only the video element itself can go fullscreen.
      try {
        el.webkitEnterFullscreen()
      } catch {
        // metadata not loaded yet; without playsInline, play() goes fullscreen itself
      }
    } else {
      setPseudoFullscreen(true)
    }
  }, [mediaRef])

  const toggleFullscreen = useCallback(() => {
    if (pseudoFullscreen) setPseudoFullscreen(false)
    else if (document.fullscreenElement && document.fullscreenElement === containerRef.current) {
      document.exitFullscreen?.().catch?.(() => {})
    } else enterFullscreen()
  }, [enterFullscreen, pseudoFullscreen])

  const togglePlay = useCallback(() => {
    const el = mediaRef.current
    if (!el) return
    setSpeedOpen(false)
    if (el.paused || el.ended) {
      el.play?.().catch?.(() => {})
      // Phones play fullscreen. Must run inside the tap that started playback.
      if (isPhone() && !isFullscreen) enterFullscreen()
      triggerPulse('play')
      scheduleHide()
    } else {
      el.pause?.()
      triggerPulse('pause')
      clearHideTimer()
      setControlsVisible(true)
    }
  }, [clearHideTimer, enterFullscreen, isFullscreen, mediaRef, scheduleHide, triggerPulse])

  const seekBy = useCallback((delta) => {
    const el = mediaRef.current
    if (!el) return
    const max = Number.isFinite(el.duration) ? el.duration : Infinity
    const next = Math.min(max, Math.max(0, (el.currentTime || 0) + delta))
    el.currentTime = next
    setCurrentTime(next)
    scheduleHide()
  }, [mediaRef, scheduleHide])

  const seekExact = useCallback((target) => {
    const el = mediaRef.current
    if (!el || !Number.isFinite(target)) return
    const max = Number.isFinite(el.duration) ? el.duration : target
    const next = Math.min(Math.max(0, max), Math.max(0, target))
    el.currentTime = next
    setCurrentTime(next)
    scheduleHide()
  }, [mediaRef, scheduleHide])

  const stepFrame = useCallback((dir) => {
    const el = mediaRef.current
    if (!el) return
    if (!el.paused) el.pause?.()
    const step = frameDurationRef.current ?? FALLBACK_FRAME_SECONDS
    const now = el.currentTime || 0
    const t = frameTimeRef.current
    // Start time of the frame on screen. A seek clears it until the next callback.
    const shown = t !== null && t <= now + 0.002 ? t : null
    const last = forwardStepRef.current
    // The last forward step has not left its frame yet: carry on from its target.
    const carry = dir > 0 && last !== null && Math.abs(now - last.target) < 0.002
      && (shown === null || (last.from !== null && Math.abs(shown - last.from) < 1e-4))
    // Just before the shown frame is the previous frame at any frame rate.
    const target = dir > 0
      ? (carry ? last.target + step : (shown ?? now) + step + 0.001)
      : shown !== null ? shown - 0.001 : now - step
    frameTimeRef.current = null
    seekExact(target)
    forwardStepRef.current = dir > 0 ? { from: carry ? last.from : shown, target: el.currentTime } : null
  }, [mediaRef, seekExact])

  const toggleMute = useCallback(() => {
    const el = mediaRef.current
    if (!el) return
    if (el.muted || el.volume === 0) {
      el.muted = false
      if (el.volume === 0) {
        el.volume = 0.7
        setVolume(0.7)
      }
      setMuted(false)
    } else {
      el.muted = true
      setMuted(true)
    }
    scheduleHide()
  }, [mediaRef, scheduleHide])

  const changeVolume = useCallback((val) => {
    const el = mediaRef.current
    const v = Math.min(1, Math.max(0, Number(val)))
    setVolume(v)
    if (el) {
      el.volume = v
      el.muted = v === 0
    }
    setMuted(v === 0)
    scheduleHide()
  }, [mediaRef, scheduleHide])

  const togglePip = useCallback(() => {
    const el = mediaRef.current
    if (!el || !pipSupported) return
    if (document.pictureInPictureElement === el) {
      document.exitPictureInPicture?.().catch?.(() => {})
    } else {
      el.requestPictureInPicture?.().catch?.(() => {})
    }
  }, [mediaRef, pipSupported])

  const updateBuffered = useCallback(() => {
    const el = mediaRef.current
    if (!el || !el.buffered) return
    const ranges = []
    try {
      for (let i = 0; i < el.buffered.length; i += 1) {
        ranges.push([el.buffered.start(i), el.buffered.end(i)])
      }
    } catch {
      // ranges changed while reading; keep what was read
    }
    setBuffered(ranges)
  }, [mediaRef])

  const pointerToTime = useCallback((clientX) => {
    const bar = progressRef.current
    if (!bar || !duration) return { time: 0, pct: 0 }
    const rect = bar.getBoundingClientRect()
    const pct = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)))
    return { time: pct * duration, pct }
  }, [duration])

  // A note past the end belongs to no point of this file: do not pin it there.
  const shownMarkers = duration > 0 ? markers.filter((m) => !isPastEnd(Number(m.time_s), duration)) : []

  const onProgressPointerDown = (ev) => {
    if (!duration) return
    ev.preventDefault()
    ev.stopPropagation()
    containerRef.current?.focus?.({ preventScroll: true })
    draggingRef.current = true
    setDragging(true)
    const { time } = pointerToTime(ev.clientX)
    seekExact(time)
    ev.currentTarget.setPointerCapture?.(ev.pointerId)
  }

  const onProgressPointerMove = (ev) => {
    if (!duration) return
    const { time, pct } = pointerToTime(ev.clientX)
    setHoverTime(time)
    setHoverPct(pct)
    const hit = shownMarkers.find((m) => Math.abs((m.time_s / duration) - pct) < 0.015) || null
    setHoverMarker(hit)
    if (dragging) seekExact(time)
  }

  const endDrag = () => {
    if (!draggingRef.current) return
    draggingRef.current = false
    setDragging(false)
    scheduleHide()
  }

  const onProgressPointerUp = (ev) => {
    if (!draggingRef.current) return
    endDrag()
    ev.currentTarget.releasePointerCapture?.(ev.pointerId)
  }

  const handleKeyDown = (ev) => {
    const tag = (ev.target?.tagName || '').toLowerCase()
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || ev.target?.isContentEditable) return
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return

    const k = ev.key
    if (k === 'Escape' && pseudoFullscreen && !speedOpen) {
      ev.preventDefault()
      ev.stopPropagation()
      setPseudoFullscreen(false)
      return
    }
    if (k === 'Escape' && speedOpen) {
      ev.preventDefault()
      ev.stopPropagation()
      setSpeedOpen(false)
      speedButtonRef.current?.focus?.()
      return
    }
    // Space/Enter on a focused control activates that control, not the player.
    if ((k === ' ' || k === 'Enter') && ev.target?.closest?.('button, a, [role="button"]')) {
      ev.stopPropagation()
      return
    }
    if (ev.target?.getAttribute?.('role') === 'slider') {
      const jump = { Home: -Infinity, End: Infinity, ArrowDown: -5, ArrowUp: 5 }[k]
      if (jump !== undefined) {
        ev.preventDefault()
        ev.stopPropagation()
        seekBy(jump)
        return
      }
    }
    if (k === ' ' || k === 'k' || k === 'K') {
      ev.preventDefault()
      ev.stopPropagation()
      togglePlay()
    } else if (k === 'ArrowLeft') {
      ev.preventDefault()
      ev.stopPropagation()
      seekBy(-5)
    } else if (k === 'ArrowRight') {
      ev.preventDefault()
      ev.stopPropagation()
      seekBy(5)
    } else if (k === 'j' || k === 'J') {
      ev.preventDefault()
      ev.stopPropagation()
      seekBy(-10)
    } else if (k === 'l' || k === 'L') {
      ev.preventDefault()
      ev.stopPropagation()
      seekBy(10)
    } else if (k === ',') {
      ev.preventDefault()
      ev.stopPropagation()
      stepFrame(-1)
    } else if (k === '.') {
      ev.preventDefault()
      ev.stopPropagation()
      stepFrame(1)
    } else if (k === 'm' || k === 'M') {
      ev.preventDefault()
      ev.stopPropagation()
      toggleMute()
    } else if (k === 'f' || k === 'F') {
      ev.preventDefault()
      ev.stopPropagation()
      toggleFullscreen()
    } else if (k === 't' || k === 'T') {
      ev.preventDefault()
      ev.stopPropagation()
      setTheater((v) => !v)
    } else if (k === 's' || k === 'S') {
      if (onStampTime) {
        ev.preventDefault()
        ev.stopPropagation()
        onStampTime()
      }
    } else if (k === '<') {
      ev.preventDefault()
      ev.stopPropagation()
      const idx = PLAYER_RATES.indexOf(playbackRate)
      if (idx > 0) onRateChange(PLAYER_RATES[idx - 1])
    } else if (k === '>') {
      ev.preventDefault()
      ev.stopPropagation()
      const idx = PLAYER_RATES.indexOf(playbackRate)
      if (idx >= 0 && idx < PLAYER_RATES.length - 1) onRateChange(PLAYER_RATES[idx + 1])
    } else if (/^[0-9]$/.test(k) && duration > 0) {
      ev.preventDefault()
      ev.stopPropagation()
      seekExact((Number(k) / 10) * duration)
    }
  }

  const playedPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0
  const volIcon = muted || volume === 0 ? PLAYER_ICONS.volumeMute : volume < 0.5 ? PLAYER_ICONS.volumeLow : PLAYER_ICONS.volumeHigh
  const showChrome = controlsVisible || !playing || dragging || speedOpen || controlFocused
  const showVolume = volHover || volFocus

  const onPlayerFocus = (ev) => {
    let keyboard = ev.target !== containerRef.current
    if (keyboard) {
      try {
        keyboard = ev.target.matches(':focus-visible')
      } catch {
        // selector unsupported: keep the controls visible
      }
    }
    setControlFocused(keyboard)
  }

  return jsxs('div', {
    className: 'sr-frame overflow-hidden rounded-lg border border-(--ui-stroke-secondary) bg-black',
    'data-sr-portrait': ratio !== null && ratio < 0.7,
    style: ratio ? { '--sr-ratio': String(ratio) } : undefined,
    children: [
      jsxs('div', {
        ref: containerRef,
        tabIndex: 0,
        'data-sr-player': 'true',
        'data-sr-theater': theater,
        onPointerDownCapture: () => {
          chromeAtTapRef.current = showChrome
        },
        onKeyDown: handleKeyDown,
        onFocus: onPlayerFocus,
        onBlur: (ev) => {
          if (!ev.currentTarget.contains(ev.relatedTarget)) setControlFocused(false)
        },
        onMouseMove: scheduleHide,
        onMouseLeave: () => {
          setVolHover(false)
          setHoverTime(null)
          setHoverMarker(null)
          if (playing && !dragging && !speedOpen) {
            clearHideTimer()
            setControlsVisible(false)
          }
        },
        className: cn(
          'sr-stage group relative flex w-full items-center justify-center overflow-hidden bg-black outline-none select-none',
          pseudoFullscreen && 'sr-pseudo-fs'
        ),
        children: [
          jsx('video', {
            ref: mediaRef,
            src,
            // iPhone has no element fullscreen: inline playback off lets it take over.
            playsInline: !(isPhone() && !document.documentElement.requestFullscreen),
            loop,
            preload: 'auto',
            className: 'bg-black',
            onClick: (ev) => {
              focusPlayer()
              const el = ev.currentTarget
              if (!isTouch() || el.paused) return togglePlay()
              // Touch: double tap a side to skip 10s, single tap shows or hides controls.
              const rect = el.getBoundingClientRect()
              const side = ev.clientX < rect.left + rect.width / 3 ? -1 : ev.clientX > rect.right - rect.width / 3 ? 1 : 0
              const now = Date.now()
              const last = lastTapRef.current
              lastTapRef.current = { side, now }
              if (side && last?.side === side && now - last.now < 300) return seekBy(side * 10)
              if (chromeAtTapRef.current) {
                clearHideTimer()
                setControlsVisible(false)
              } else scheduleHide()
            },
            onDoubleClick: (ev) => {
              ev.preventDefault()
              if (!isTouch()) toggleFullscreen()
            },
            onLoadedMetadata: (ev) => {
              const el = ev.currentTarget
              setMediaError(false)
              el.playbackRate = playbackRate
              el.volume = volume
              el.muted = muted
              if (Number.isFinite(el.duration)) setDuration(el.duration)
              if (el.videoWidth && el.videoHeight) {
                setResolution(`${el.videoWidth}×${el.videoHeight}`)
                setRatio(el.videoWidth / el.videoHeight)
              }
              const resume = pendingResumeRef.current
              pendingResumeRef.current = null
              if (resume?.key === mediaKey) el.currentTime = resume.time
              const request = seekRequestRef?.current
              if (request?.key === mediaKey) {
                seekRequestRef.current = null
                if (isPastEnd(request.time, el.duration)) onSeekRejected?.()
                else {
                  el.currentTime = clampToEnd(request.time, el.duration)
                  el.play?.().catch?.(() => {})
                }
              }
              updateBuffered()
            },
            onTimeUpdate: (ev) => {
              if (!dragging) setCurrentTime(ev.currentTarget.currentTime || 0)
            },
            onSeeked: (ev) => {
              setCurrentTime(ev.currentTarget.currentTime || 0)
            },
            onDurationChange: (ev) => {
              if (Number.isFinite(ev.currentTarget.duration)) setDuration(ev.currentTarget.duration)
            },
            onProgress: updateBuffered,
            onEmptied: () => setBuffered([]),
            onPlay: () => {
              setPlaying(true)
              setWaiting(false)
              scheduleHide()
            },
            onPause: () => {
              setPlaying(false)
              clearHideTimer()
              setControlsVisible(true)
            },
            onEnded: () => {
              setPlaying(false)
              clearHideTimer()
              setControlsVisible(true)
            },
            onWaiting: () => setWaiting(true),
            onCanPlay: () => {
              setWaiting(false)
              setMediaError(false)
            },
            onError: () => {
              if (!useHttpFallback) {
                const time = mediaRef.current?.currentTime
                if (time > 0) pendingResumeRef.current = { key: mediaKey, time }
                onFallbackError?.()
              } else {
                pendingResumeRef.current = null
                setWaiting(false)
                setPlaying(false)
                setMediaError(true)
                clearHideTimer()
                setControlsVisible(true)
              }
            },
          }, `${rev.id}:${rev.version}:${useHttpFallback ? 'http' : 'media'}:${reloadTick}`),

          // Buffering spinner
          waiting
            ? jsx('div', {
                className: 'pointer-events-none absolute inset-0 flex items-center justify-center',
                children: jsx('div', {
                  className: 'h-10 w-10 animate-spin rounded-full border-2 border-white/25 border-t-white',
                }),
              })
            : null,

          // Playback error overlay (after fallback)
          mediaError
            ? jsxs('div', {
                className: 'absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-black/80 px-4 text-center text-white',
                children: [
                  jsx('div', { className: 'text-xs font-medium text-white/90', children: 'Unable to play video stream.' }),
                  jsx('button', {
                    type: 'button',
                    onClick: (ev) => {
                      ev.stopPropagation()
                      pendingResumeRef.current = null
                      focusPlayer()
                      setReloadTick((n) => n + 1)
                      onRetry?.()
                    },
                    className: 'rounded bg-white/15 px-3 py-1 text-xs font-medium text-white hover:bg-white/25',
                    children: 'Retry',
                  }),
                ],
              })
            : null,

          // Big centered play/pause pulse feedback
          pulseIcon
            ? jsx('div', {
                className: 'pointer-events-none absolute inset-0 flex items-center justify-center',
                children: jsx('div', {
                  className: 'flex h-16 w-16 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-xs',
                  children: jsx(PlayerIcon, {
                    path: pulseIcon === 'play' ? PLAYER_ICONS.play : PLAYER_ICONS.pause,
                    size: 32,
                  }),
                }),
              })
            : !playing && !waiting && !mediaError
              ? jsx('button', {
                  type: 'button',
                  onClick: () => {
                    focusPlayer()
                    togglePlay()
                  },
                  'aria-label': 'Play',
                  className: 'sr-center absolute flex h-16 w-16 items-center justify-center rounded-full bg-black/60 text-white shadow-lg ring-1 ring-white/20 backdrop-blur-xs transition-transform hover:scale-105 hover:bg-[#ff0033]',
                  children: jsx(PlayerIcon, { path: PLAYER_ICONS.play, size: 30 }),
                })
              : null,

          // YouTube-style bottom chrome overlay
          jsxs('div', {
            className: cn(
              'sr-chrome absolute inset-x-0 bottom-0 z-10 flex flex-col gap-1 bg-gradient-to-t from-black/90 via-black/55 to-transparent pt-10 transition-opacity duration-200',
              showChrome ? 'opacity-100' : 'pointer-events-none opacity-0'
            ),
            onClick: (ev) => ev.stopPropagation(),
            children: [
              // Interactive scrubber bar with buffered range + review markers
              jsxs('div', {
                ref: progressRef,
                onPointerDown: onProgressPointerDown,
                onPointerMove: onProgressPointerMove,
                onPointerUp: onProgressPointerUp,
                onPointerCancel: onProgressPointerUp,
                onLostPointerCapture: endDrag,
                onPointerLeave: () => {
                  if (!dragging) {
                    setHoverTime(null)
                    setHoverMarker(null)
                  }
                },
                className: 'sr-rail group/bar relative flex h-5 cursor-pointer items-center touch-none',
                children: [
                  // Keyboard/AT slider; a sibling of the markers so they stay reachable.
                  jsx('div', {
                    role: 'slider',
                    tabIndex: 0,
                    'aria-label': 'Seek',
                    'aria-valuemin': 0,
                    'aria-valuemax': Math.round(duration),
                    'aria-valuenow': Math.round(currentTime),
                    'aria-valuetext': `${fmtPlayerTime(currentTime)} of ${fmtPlayerTime(duration)}`,
                    className: 'absolute inset-0 rounded focus-visible:ring-2 focus-visible:ring-white',
                  }),

                  // Hover timestamp / marker preview bubble
                  hoverTime !== null && duration > 0
                    ? jsxs('div', {
                        style: { left: `${Math.min(96, Math.max(4, hoverPct * 100))}%` },
                        className: 'pointer-events-none absolute -top-9 -translate-x-1/2 whitespace-nowrap rounded bg-black/90 px-2 py-0.5 text-[0.6875rem] font-medium tabular-nums text-white shadow ring-1 ring-white/15',
                        children: [
                          fmtPlayerTime(hoverTime),
                          hoverMarker?.note
                            ? ` · ${hoverMarker.note.slice(0, 38)}${hoverMarker.note.length > 38 ? '…' : ''}`
                            : '',
                        ],
                      })
                    : null,

                  // Track rail
                  jsxs('div', {
                    className: 'relative h-1 w-full rounded-full bg-white/25 transition-all group-hover/bar:h-1.5',
                    children: [
                      // Buffered
                      ...(duration > 0 ? buffered : []).map(([start, end]) =>
                        jsx(
                          'div',
                          {
                            'data-sr-buffered': true,
                            style: {
                              left: `${Math.min(100, (start / duration) * 100)}%`,
                              width: `${Math.max(0, Math.min(100, (end / duration) * 100) - (start / duration) * 100)}%`,
                            },
                            className: 'absolute inset-y-0 rounded-full bg-white/40',
                          },
                          `b-${start}`
                        )
                      ),
                      // Played
                      jsx('div', {
                        style: { width: `${playedPct}%` },
                        className: 'absolute inset-y-0 left-0 rounded-full bg-[#ff0033]',
                      }),
                      // Review note markers along the timeline
                      duration > 0
                        ? shownMarkers.map((m) => {
                            const pct = Math.min(100, Math.max(0, (Number(m.time_s) / duration) * 100))
                            return jsx(
                              'button',
                              {
                                type: 'button',
                                title: `${fmtPlayerTime(Number(m.time_s))} — ${m.note || m.decision}`,
                                'aria-label': `Review note at ${fmtPlayerTime(Number(m.time_s))}: ${m.note || m.decision}`,
                                onPointerDown: (ev) => ev.stopPropagation(),
                                onClick: (ev) => {
                                  ev.stopPropagation()
                                  seekExact(Number(m.time_s))
                                },
                                style: { left: `${pct}%` },
                                className: cn(
                                  'sr-marker absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-1 ring-black/80 transition-transform hover:scale-125',
                                  m.decision === 'approved' ? 'bg-emerald-400' : 'bg-amber-400'
                                ),
                              },
                              `m-${m.id}`
                            )
                          })
                        : null,
                      // Scrub thumb
                      jsx('div', {
                        style: { left: `${playedPct}%` },
                        className: cn(
                          'absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#ff0033] shadow transition-transform',
                          dragging ? 'scale-110' : 'scale-0 group-hover/bar:scale-100'
                        ),
                      }),
                    ],
                  }),
                ],
              }),

              // Controls row
              jsxs('div', {
                className: 'flex items-center justify-between gap-2 text-white',
                children: [
                  // Left cluster
                  jsxs('div', {
                    className: 'flex items-center gap-1',
                    children: [
                      jsx('button', {
                        type: 'button',
                        onClick: togglePlay,
                        title: playing ? 'Pause (K / Space)' : 'Play (K / Space)',
                        'aria-label': playing ? 'Pause' : 'Play',
                        className: 'sr-ctrl flex h-8 w-8 items-center justify-center rounded hover:bg-white/15',
                        children: jsx(PlayerIcon, {
                          path: playing ? PLAYER_ICONS.pause : PLAYER_ICONS.play,
                          size: 20,
                        }),
                      }),
                      jsx('button', {
                        type: 'button',
                        onClick: () => stepFrame(-1),
                        title: frameMeasured ? 'Previous frame (,)' : 'Step back ≈1/30 s (,) · play briefly to measure frames',
                        'aria-label': 'Step back',
                        className: 'sr-wide-only sr-fine-only sr-ctrl flex h-7 w-7 items-center justify-center rounded opacity-80 hover:bg-white/15 hover:opacity-100',
                        children: jsx(PlayerIcon, { path: PLAYER_ICONS.stepBack, size: 15 }),
                      }),
                      jsx('button', {
                        type: 'button',
                        onClick: () => stepFrame(1),
                        title: frameMeasured ? 'Next frame (.)' : 'Step forward ≈1/30 s (.) · play briefly to measure frames',
                        'aria-label': 'Step forward',
                        className: 'sr-wide-only sr-fine-only sr-ctrl flex h-7 w-7 items-center justify-center rounded opacity-80 hover:bg-white/15 hover:opacity-100',
                        children: jsx(PlayerIcon, { path: PLAYER_ICONS.stepForward, size: 15 }),
                      }),

                      // Volume + expand slider
                      jsxs('div', {
                        onMouseEnter: () => setVolHover(true),
                        onMouseLeave: () => setVolHover(false),
                        onFocus: () => setVolFocus(true),
                        onBlur: (ev) => {
                          if (!ev.currentTarget.contains(ev.relatedTarget)) setVolFocus(false)
                        },
                        className: 'flex items-center',
                        children: [
                          jsx('button', {
                            type: 'button',
                            onClick: toggleMute,
                            title: muted ? 'Unmute (M)' : 'Mute (M)',
                            'aria-label': muted ? 'Unmute' : 'Mute',
                            className: 'sr-ctrl flex h-8 w-8 items-center justify-center rounded hover:bg-white/15',
                            children: jsx(PlayerIcon, { path: volIcon, size: 18 }),
                          }),
                          jsx('div', {
                            className: cn(
                              'sr-fine-only flex items-center overflow-hidden transition-all duration-150',
                              showVolume ? 'ml-1 w-16 opacity-100' : 'w-0 opacity-0'
                            ),
                            children: jsx('input', {
                              type: 'range',
                              min: 0,
                              max: 1,
                              step: 0.05,
                              value: muted ? 0 : volume,
                              onChange: (ev) => changeVolume(ev.target.value),
                              'aria-label': 'Volume',
                              className: 'h-1 w-16 cursor-pointer accent-white',
                            }),
                          }),
                        ],
                      }),

                      // Time readout
                      jsxs('span', {
                        className: 'ml-1 whitespace-nowrap text-[0.75rem] tabular-nums text-white/95',
                        children: [
                          fmtPlayerTime(currentTime),
                          jsx('span', { className: 'mx-1 text-white/50', children: '/' }),
                          fmtPlayerTime(duration),
                        ],
                      }),
                    ],
                  }),

                  // Right cluster
                  jsxs('div', {
                    className: 'relative flex items-center gap-0.5',
                    children: [
                      onStampTime
                        ? jsx('button', {
                            type: 'button',
                            onClick: onStampTime,
                            title: 'Stamp current time for feedback (S)',
                            'aria-label': 'Stamp current time',
                            className: 'sr-ctrl flex h-8 w-8 items-center justify-center rounded text-white/85 hover:bg-white/15 hover:text-amber-300',
                            children: jsx(PlayerIcon, { path: PLAYER_ICONS.stamp, size: 16 }),
                          })
                        : null,
                      jsx('button', {
                        type: 'button',
                        onClick: () => setLoop((v) => !v),
                        title: loop ? 'Loop: on' : 'Loop: off',
                        'aria-label': 'Loop',
                        'aria-pressed': loop,
                        className: cn(
                          'sr-wide-only sr-ctrl flex h-8 w-8 items-center justify-center rounded hover:bg-white/15',
                          loop ? 'text-[#ff4d6d]' : 'text-white/80'
                        ),
                        children: jsx(PlayerIcon, { path: PLAYER_ICONS.loop, size: 17 }),
                      }),

                      // Speed dropdown trigger
                      jsxs('div', {
                        className: 'relative',
                        children: [
                          jsx('button', {
                            type: 'button',
                            ref: speedButtonRef,
                            onClick: () => setSpeedOpen((v) => !v),
                            title: 'Playback speed (< / >)',
                            'aria-label': 'Playback speed',
                            'aria-expanded': speedOpen,
                            className: 'sr-ctrl flex h-8 min-w-[2.5rem] items-center justify-center rounded px-1.5 text-[0.72rem] font-semibold tabular-nums hover:bg-white/15',
                            children: `${playbackRate}x`,
                          }),
                          speedOpen
                            ? jsx('div', {
                                className: 'sr-speed absolute bottom-10 right-0 z-20 flex flex-col rounded-md border border-white/15 bg-zinc-950/95 p-1 shadow-xl backdrop-blur',
                                children: PLAYER_RATES.map((r) =>
                                  jsx(
                                    'button',
                                    {
                                      type: 'button',
                                      onClick: () => {
                                        onRateChange(r)
                                        setSpeedOpen(false)
                                        speedButtonRef.current?.focus?.()
                                      },
                                      className: cn(
                                        'rounded px-3 py-1 text-left text-xs tabular-nums hover:bg-white/15',
                                        playbackRate === r ? 'bg-white/20 font-semibold text-white' : 'text-white/80'
                                      ),
                                      children: r === 1 ? 'Normal' : `${r}x`,
                                    },
                                    String(r)
                                  )
                                ),
                              })
                            : null,
                        ],
                      }),

                      pipSupported
                        ? jsx('button', {
                            type: 'button',
                            onClick: togglePip,
                            title: 'Picture-in-picture',
                            'aria-label': 'Picture-in-picture',
                            className: 'sr-wide-only sr-fine-only sr-ctrl flex h-8 w-8 items-center justify-center rounded text-white/85 hover:bg-white/15 hover:text-white',
                            children: jsx(PlayerIcon, { path: PLAYER_ICONS.pip, size: 18 }),
                          })
                        : null,
                      jsx('button', {
                        type: 'button',
                        onClick: () => setTheater((v) => !v),
                        title: theater ? 'Default view (T)' : 'Theater mode (T)',
                        'aria-label': 'Theater mode',
                        'aria-pressed': theater,
                        className: cn(
                          'sr-wide-only sr-fine-only sr-ctrl flex h-8 w-8 items-center justify-center rounded hover:bg-white/15',
                          theater ? 'text-[#ff4d6d]' : 'text-white/85 hover:text-white'
                        ),
                        children: jsx(PlayerIcon, { path: PLAYER_ICONS.theater, size: 18 }),
                      }),
                      jsx('button', {
                        type: 'button',
                        onClick: toggleFullscreen,
                        title: isFullscreen ? 'Exit fullscreen (F)' : 'Fullscreen (F)',
                        'aria-label': isFullscreen ? 'Exit fullscreen' : 'Fullscreen',
                        className: 'sr-ctrl flex h-8 w-8 items-center justify-center rounded text-white/85 hover:bg-white/15 hover:text-white',
                        children: jsx(PlayerIcon, {
                          path: isFullscreen ? PLAYER_ICONS.fullscreenExit : PLAYER_ICONS.fullscreen,
                          size: 20,
                        }),
                      }),
                    ],
                  }),
                ],
              }),
            ],
          }),
        ],
      }),

      // Compact metadata + shortcut hint strip below video
      jsxs('div', {
        className: 'flex flex-wrap items-center justify-between gap-2 border-t border-(--ui-stroke-secondary) bg-(--ui-bg-card) px-3 py-1.5 text-[0.7rem] text-(--ui-text-secondary)',
        children: [
          jsxs('span', {
            className: 'min-w-0 truncate tabular-nums',
            children: [
              rev.filename,
              ` · ${fmtBytes(rev.size)}`,
              resolution ? ` · ${resolution}` : '',
              useHttpFallback ? ' · HTTP' : '',
            ],
          }),
          jsx('span', {
            className: 'sr-wide-only sr-fine-only text-[0.65rem] text-(--ui-text-tertiary)',
            children: 'Space/K play · ←/→ 5s · J/L 10s · ,/. frame · M mute · F full · T theater',
          }),
        ],
      }),
    ],
  })
}

function AssetReviewViewer({ episode, asset, allAssets, defaultReviewer, onBack, onSelectAsset, onMutated }) {
  const connectionId = useValue(host.state.connectionId)
  const profile = useValue(host.state.profile)
  const selectedVideoId = useValue($selectedVideoId)
  const queryClient = useQueryClient()

  const revisions = asset.revisions || []
  const activeRev = useMemo(() => {
    if (selectedVideoId) {
      const hit = revisions.find((r) => r.id === selectedVideoId)
      if (hit) return hit
    }
    return revisions[0] || null
  }, [revisions, selectedVideoId])

  // The fallback is keyed to one file, so a new revision never starts on it.
  const mediaKey = activeRev ? `${activeRev.id}:${activeRev.version}` : ''
  const [fallbackKey, setFallbackKey] = useState(null)
  const useHttpFallback = fallbackKey !== null && fallbackKey === mediaKey
  const seekRequestRef = useRef(null)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [reviewer, setReviewer] = useState(() => _ctx?.storage?.get('reviewer', defaultReviewer || 'owner') || defaultReviewer || 'owner')
  const [note, setNote] = useState('')
  const [stampedTime, setStampedTime] = useState(null)
  const [formError, setFormError] = useState('')
  const mediaRef = useRef(null)
  const swipeRef = useRef(null)
  const [savedFor, setSavedFor] = useState(null)

  // A note typed against one asset must never be filed against another.
  useEffect(() => {
    setNote('')
    setSavedFor(null)
  }, [asset.asset_id])

  useEffect(() => {
    setFallbackKey(null)
    setStampedTime(null)
    setFormError('')
    if (seekRequestRef.current?.key !== mediaKey) seekRequestRef.current = null
  }, [mediaKey])

  const siblings = episode ? episode.assets || [] : allAssets || []
  const currentIdx = siblings.findIndex((a) => a.asset_id === asset.asset_id)
  const prevAsset = currentIdx > 0 ? siblings[currentIdx - 1] : null
  const nextAsset = currentIdx >= 0 && currentIdx < siblings.length - 1 ? siblings[currentIdx + 1] : null

  const nextUnreviewed = siblings.find((a) => a.asset_id !== asset.asset_id && reviewState(a) === 'open') || null

  // Swipe left/right between assets. Controls that use horizontal drags opt out.
  const onTouchStart = (ev) => {
    const busy = ev.touches.length > 1 || ev.target.closest?.('input, textarea, button, .sr-rail, .sr-pseudo-fs')
    swipeRef.current = busy ? null : { x: ev.touches[0].clientX, y: ev.touches[0].clientY }
  }
  const onTouchEnd = (ev) => {
    const from = swipeRef.current
    swipeRef.current = null
    if (!from || document.fullscreenElement) return
    const dx = ev.changedTouches[0].clientX - from.x
    const dy = ev.changedTouches[0].clientY - from.y
    if (Math.abs(dx) < 70 || Math.abs(dx) < 2 * Math.abs(dy)) return
    const target = dx < 0 ? nextAsset : prevAsset
    if (target) onSelectAsset(target)
  }

  // Keyboard navigation inside viewer (Left/Right for prev/next asset when not typing or inside video player)
  useEffect(() => {
    if (!_ctx) return undefined
    return _ctx.addEventListener(window, 'keydown', (ev) => {
      const tag = (ev.target?.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || ev.target?.isContentEditable) return
      if (ev.target?.closest?.('[data-sr-player]')) return
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return
      if (ev.key === 'ArrowLeft' && prevAsset) {
        ev.preventDefault()
        onSelectAsset(prevAsset)
      } else if (ev.key === 'ArrowRight' && nextAsset) {
        ev.preventDefault()
        onSelectAsset(nextAsset)
      }
    })
  }, [prevAsset, nextAsset, onSelectAsset])

  const videoIdsParam = useMemo(() => revisions.map((r) => r.id).join(','), [revisions])
  const { data: reviewRows = [] } = useQuery({
    queryKey: REVIEWS_KEY(asset.asset_id),
    queryFn: () => api(`/reviews?videos=${encodeURIComponent(videoIdsParam)}&limit=100`),
    enabled: Boolean(videoIdsParam),
    staleTime: 5_000,
  })

  const revLabelById = useMemo(() => {
    const map = {}
    for (const r of revisions) map[r.id] = r.revision
    return map
  }, [revisions])

  const submitReview = useMutation({
    mutationFn: ({ body }) => api('/reviews', { method: 'POST', body }),
    // The reviewer may have moved on before the save returns: `asset` is then
    // the new one, and its form must be left alone.
    onSuccess: (_data, { assetId }) => {
      haptic('success')
      if (assetId === asset.asset_id) {
        setNote('')
        setStampedTime(null)
        setFormError('')
        setSavedFor(assetId)
      }
      _ctx?.storage?.set('reviewer', reviewer.trim() || 'owner')
      queryClient.invalidateQueries({ queryKey: REVIEWS_KEY(assetId) })
      queryClient.invalidateQueries({ queryKey: QUERY_KEY })
      onMutated?.()
    },
    onError: (e, { assetId }) => {
      if (assetId !== asset.asset_id) return host.notify?.({ kind: 'error', message: 'A review failed to save.' })
      setFormError(String(e?.message || e || 'Failed to save review'))
    },
  })

  const handleDecision = (decision) => {
    if (!activeRev) return
    if (decision === 'feedback' && !note.trim()) {
      setFormError('Add a feedback note before requesting changes.')
      return
    }
    setFormError('')
    submitReview.mutate({ assetId: asset.asset_id, body: {
      video_id: activeRev.id,
      version: activeRev.version,
      decision,
      note: note.trim(),
      time_s: stampedTime,
      reviewer: reviewer.trim() || defaultReviewer || 'owner',
      source: 'hermes-desktop',
    } })
  }

  const stampCurrentTime = () => {
    const el = mediaRef.current
    if (el && Number.isFinite(el.currentTime)) {
      setStampedTime(Math.round(el.currentTime * 100) / 100)
    }
  }

  const rejectSeek = () => setFormError('That timestamp is past the end of this file.')

  // The revision a review was written against, or null if that file was replaced.
  const reviewedRevision = (row) => revisions.find((r) => r.id === row.video_id && r.version === row.version) || null

  const seekToReview = (row) => {
    const target = reviewedRevision(row)
    const time = Math.max(0, Number(row.time_s))
    if (!target || !Number.isFinite(time)) return
    setFormError('')
    const el = mediaRef.current
    if (target.id === activeRev?.id && el && el.readyState >= 1) {
      if (isPastEnd(time, el.duration)) return rejectSeek()
      el.currentTime = clampToEnd(time, el.duration)
      el.play?.().catch?.(() => {})
      return
    }
    // Apply once the right file has loaded, never to the outgoing element.
    seekRequestRef.current = { key: `${target.id}:${target.version}`, time }
    $selectedVideoId.set(target.id)
  }

  const applyRate = (rate) => {
    setPlaybackRate(rate)
    if (mediaRef.current) mediaRef.current.playbackRate = rate
  }

  const mediaUrl = activeRev ? mediaStreamSrc(activeRev, connectionId, profile, useHttpFallback) : ''
  const directive = activeRev
    ? `::screening{project="${asset.project_id}" episode="${asset.episode_id}" asset="${asset.asset_id}" video="${activeRev.id}"}`
    : ''

  return jsxs('div', {
    className: 'sr-page flex flex-col overflow-hidden',
    children: [
      // Sub-header breadcrumb & prev/next controls
      jsxs('div', {
        className: 'sr-head border-b border-(--ui-stroke-secondary) px-3 py-2',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-2',
            children: [
              jsxs(Button, {
                variant: 'ghost',
                size: 'sm',
                onClick: onBack,
                children: [jsxs(Codicon, { name: 'arrow-left', size: '0.8rem' }), jsx('span', { children: episode ? episode.code : t('allAssets') })],
              }),
              jsx(Separator, { orientation: 'vertical', className: 'h-4' }),
              jsx('div', {
                className: 'truncate text-sm font-medium text-(--ui-text-primary)',
                children: asset.title,
              }),
              activeRev
                ? jsx(Badge, {
                    variant: decisionVariant(revisionState(asset, activeRev)),
                    children: decisionLabel(revisionState(asset, activeRev)),
                  })
                : null,
            ],
          }),
          jsxs('div', {
            className: 'sr-actions',
            children: [
              siblings.length > 1
                ? jsxs('div', {
                    className: 'flex items-center gap-1',
                    children: [
                      jsx(Button, {
                        variant: 'outline',
                        size: 'sm',
                        disabled: !prevAsset,
                        onClick: () => prevAsset && onSelectAsset(prevAsset),
                        title: 'Previous asset (←)',
                        children: jsx(Codicon, { name: 'chevron-left', size: '0.8rem' }),
                      }),
                      jsx('span', {
                        className: 'px-1 text-[0.7rem] tabular-nums text-(--ui-text-tertiary)',
                        children: `${currentIdx + 1} / ${siblings.length}`,
                      }),
                      jsx(Button, {
                        variant: 'outline',
                        size: 'sm',
                        disabled: !nextAsset,
                        onClick: () => nextAsset && onSelectAsset(nextAsset),
                        title: 'Next asset (→)',
                        children: jsx(Codicon, { name: 'chevron-right', size: '0.8rem' }),
                      }),
                    ],
                  })
                : null,
              directive
                ? jsx(CopyButton, {
                    text: directive,
                    label: t('copyDirective'),
                    showLabel: true,
                    buttonVariant: 'secondary',
                    buttonSize: 'sm',
                  })
                : null,
              activeRev?.file_path
                ? jsxs(Button, {
                    variant: 'secondary',
                    size: 'sm',
                    className: 'sr-fine-only',
                    onClick: () => _ctx?.os?.revealPath(activeRev.file_path),
                    children: [jsxs(Codicon, { name: 'folder-opened', size: '0.75rem' }), jsx('span', { children: t('revealFile') })],
                  })
                : null,
              activeRev?.file_path && _downloadFile
                ? jsxs(Button, {
                    variant: 'outline',
                    size: 'sm',
                    onClick: () => _downloadFile(activeRev.file_path, activeRev.filename),
                    children: [jsxs(Codicon, { name: 'cloud-download', size: '0.75rem' }), jsx('span', { children: t('saveFile') })],
                  })
                : null,
            ],
          }),
        ],
      }),
      // Body: Stage + Review rail
      jsx('div', {
        className: 'sr-scroll',
        onTouchStart,
        onTouchEnd,
        children: jsxs('div', {
          className: 'sr-body sr-viewer',
          children: [
            // Left: Player + Revision strip + Notes
            jsxs('div', {
              className: 'space-y-3',
              children: [
                activeRev?.media_type === 'video'
                  ? jsx(ScreeningVideoPlayer, {
                      rev: activeRev,
                      src: mediaUrl,
                      mediaRef,
                      playbackRate,
                      onRateChange: applyRate,
                      onFallbackError: () => setFallbackKey(mediaKey),
                      onRetry: () => setFallbackKey(null),
                      seekRequestRef,
                      onSeekRejected: rejectSeek,
                      markers: reviewRows.filter(
                        (r) =>
                          r.video_id === activeRev.id &&
                          r.version === activeRev.version &&
                          r.time_s !== null &&
                          r.time_s !== undefined &&
                          Number.isFinite(Number(r.time_s)) &&
                          Number(r.time_s) >= 0
                      ),
                      onStampTime: stampCurrentTime,
                      useHttpFallback,
                    })
                  : activeRev?.media_type === 'audio'
                    ? jsxs('div', {
                        className: 'space-y-3 rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-card) p-4',
                        children: [
                          jsxs('div', {
                            className: 'flex items-center gap-2 text-sm font-medium text-(--ui-text-primary)',
                            children: [
                              jsx(Codicon, { name: 'unmute', size: '1rem' }),
                              jsx('span', { children: activeRev.filename }),
                              jsx(Badge, { variant: 'muted', children: fmtBytes(activeRev.size) }),
                            ],
                          }),
                          jsx('audio', {
                            ref: mediaRef,
                            src: mediaUrl,
                            controls: true,
                            preload: 'metadata',
                            className: 'w-full',
                            onError: () => setFallbackKey(mediaKey),
                            onLoadedMetadata: (ev) => {
                              const request = seekRequestRef.current
                              if (request?.key !== mediaKey) return
                              seekRequestRef.current = null
                              const { duration } = ev.currentTarget
                              if (isPastEnd(request.time, duration)) return rejectSeek()
                              ev.currentTarget.currentTime = clampToEnd(request.time, duration)
                              ev.currentTarget.play?.().catch?.(() => {})
                            },
                          }, `${activeRev.id}:${activeRev.version}:${useHttpFallback ? 'http' : 'media'}`),
                        ],
                      })
                    : activeRev?.media_type === 'image'
                      ? jsx(ImageAssetStage, { rev: activeRev })
                      : jsx(EmptyState, { title: 'No playable revision', description: 'Select a revision below.' }),

                // Revision selector bar
                jsxs('div', {
                  className: 'rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-card) p-3 space-y-2',
                  children: [
                    jsxs('div', {
                      className: 'flex flex-wrap items-center justify-between gap-2',
                      children: [
                        jsx('span', {
                          className: 'text-xs font-medium text-(--ui-text-secondary)',
                          children: `Revisions (${revisions.length})`,
                        }),
                        activeRev
                          ? jsx('span', {
                              className: 'text-[0.6875rem] tabular-nums text-(--ui-text-tertiary)',
                              children: formatUpdatedAt(activeRev.modified) ? `Updated ${formatUpdatedAt(activeRev.modified)}` : '',
                            })
                          : null,
                      ],
                    }),
                    jsx('div', {
                      className: 'flex flex-wrap gap-1.5',
                      children: revisions.map((rev) => {
                        const selected = activeRev && rev.id === activeRev.id
                        return jsxs(
                          Button,
                          {
                            variant: selected ? 'default' : 'secondary',
                            size: 'sm',
                            onClick: () => $selectedVideoId.set(rev.id),
                            children: [
                              jsx('span', { children: rev.revision }),
                              rev.is_latest ? jsx('span', { className: 'opacity-70 text-[0.65rem]', children: 'latest' }) : null,
                              rev.review === 'approved'
                                ? jsx(Codicon, { name: 'check', size: '0.7rem' })
                                : rev.review === 'feedback'
                                  ? jsx(Codicon, { name: 'comment', size: '0.7rem' })
                                  : null,
                            ],
                          },
                          rev.id
                        )
                      }),
                    }),
                    activeRev?.note
                      ? jsx('p', {
                          className: 'text-xs leading-relaxed text-(--ui-text-secondary) whitespace-pre-wrap',
                          children: activeRev.note,
                        })
                      : null,
                  ],
                }),
              ],
            }),

            // Right rail: Review form + append-only history
            jsxs('div', {
              className: 'space-y-3',
              children: [
                jsxs('div', {
                  className: 'rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-card) p-3 space-y-2.5',
                  children: [
                    jsxs('div', {
                      className: 'flex items-center justify-between',
                      children: [
                        jsx('h3', {
                          className: 'text-xs font-semibold uppercase tracking-wide text-(--ui-text-secondary)',
                          children: `Review ${activeRev ? activeRev.revision : ''}`,
                        }),
                        activeRev?.media_type === 'video' || activeRev?.media_type === 'audio'
                          ? jsxs(Button, {
                              variant: 'outline',
                              size: 'xs',
                              type: 'button',
                              onClick: stampCurrentTime,
                              children: [
                                jsx(Codicon, { name: 'watch', size: '0.7rem' }),
                                jsx('span', {
                                  children: stampedTime !== null ? `At ${fmtSeconds(stampedTime)}` : t('stampTime'),
                                }),
                              ],
                            })
                          : null,
                      ],
                    }),
                    jsx(Input, {
                      value: reviewer,
                      onChange: (ev) => setReviewer(ev.target.value),
                      placeholder: 'Reviewer name',
                      className: 'h-7 text-xs',
                    }),
                    jsx(Textarea, {
                      rows: 3,
                      value: note,
                      onChange: (ev) => setNote(ev.target.value),
                      placeholder: 'Creative notes or changes needed (required for Feedback, optional for Approve)…',
                      className: 'text-xs',
                    }),
                    stampedTime !== null
                      ? jsxs('div', {
                          className: 'flex items-center justify-between rounded bg-(--ui-bg-tertiary) px-2 py-1 text-[0.7rem] text-(--ui-text-secondary)',
                          children: [
                            jsx('span', { children: `Stamped timestamp: ${fmtSeconds(stampedTime)}` }),
                            jsx(Button, {
                              variant: 'text',
                              size: 'xs',
                              type: 'button',
                              onClick: () => setStampedTime(null),
                              children: 'Clear',
                            }),
                          ],
                        })
                      : null,
                    formError ? jsx('div', { className: 'text-xs text-destructive', children: formError }) : null,
                    revisionState(asset, activeRev) === 'published' || revisionState(asset, activeRev) === 'episode_approved'
                      ? jsx('p', { className: 'text-xs text-(--ui-text-secondary)', children: closedNote(asset, activeRev, episode?.release) })
                      : null,
                    savedFor === asset.asset_id
                      ? jsxs('div', {
                          role: 'status',
                          className: 'flex flex-wrap items-center justify-between gap-2 text-xs text-(--ui-text-secondary)',
                          children: [
                            jsx('span', { children: 'Review saved.' }),
                            nextUnreviewed
                              ? jsx(Button, {
                                  type: 'button',
                                  variant: 'outline',
                                  size: 'sm',
                                  onClick: () => onSelectAsset(nextUnreviewed),
                                  children: 'Next to review →',
                                })
                              : null,
                          ],
                        })
                      : null,
                    jsxs('div', {
                      className: 'grid grid-cols-2 gap-2 pt-0.5',
                      children: [
                        jsxs(Button, {
                          type: 'button',
                          variant: 'default',
                          disabled: submitReview.isPending || !activeRev,
                          onClick: () => handleDecision('approved'),
                          children: [jsxs(Codicon, { name: 'check', size: '0.75rem' }), jsx('span', { children: t('approve') })],
                        }),
                        jsxs(Button, {
                          type: 'button',
                          variant: 'secondary',
                          disabled: submitReview.isPending || !activeRev,
                          onClick: () => handleDecision('feedback'),
                          children: [jsxs(Codicon, { name: 'comment', size: '0.75rem' }), jsx('span', { children: t('sendFeedback') })],
                        }),
                      ],
                    }),
                  ],
                }),

                // Append-only review history
                jsxs('div', {
                  className: 'rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-card) p-3 space-y-2',
                  children: [
                    jsxs('div', {
                      className: 'flex items-center justify-between',
                      children: [
                        jsx('h3', {
                          className: 'text-xs font-semibold uppercase tracking-wide text-(--ui-text-secondary)',
                          children: 'Review History',
                        }),
                        jsx(Badge, { variant: 'muted', size: 'xs', children: String(reviewRows.length) }),
                      ],
                    }),
                    reviewRows.length === 0
                      ? jsx('p', {
                          className: 'py-2 text-xs text-(--ui-text-tertiary)',
                          children: 'No reviews recorded for this asset yet.',
                        })
                      : jsx('div', {
                          className: 'space-y-2',
                          children: reviewRows.map((row) =>
                            jsxs(
                              'div',
                              {
                                className: 'rounded-md border border-(--ui-stroke-secondary) bg-(--ui-bg-tertiary)/40 p-2 space-y-1',
                                children: [
                                  jsxs('div', {
                                    className: 'flex flex-wrap items-center justify-between gap-1',
                                    children: [
                                      jsxs('div', {
                                        className: 'flex items-center gap-1.5',
                                        children: [
                                          jsx(Badge, {
                                            variant: decisionVariant(row.decision),
                                            size: 'xs',
                                            children: decisionLabel(row.decision),
                                          }),
                                          revLabelById[row.video_id]
                                            ? jsx(Badge, { variant: 'outline', size: 'xs', children: revLabelById[row.video_id] })
                                            : null,
                                          row.time_s !== null && row.time_s !== undefined
                                            ? jsx(Button, {
                                                variant: 'chip',
                                                size: 'xs',
                                                type: 'button',
                                                disabled: !reviewedRevision(row),
                                                title: reviewedRevision(row) ? 'Jump to this time' : 'Written for a file that has since been replaced',
                                                onClick: () => seekToReview(row),
                                                children: `@ ${fmtSeconds(row.time_s)}${reviewedRevision(row) ? '' : ' · replaced file'}`,
                                              })
                                            : null,
                                        ],
                                      }),
                                      jsx('span', {
                                        className: 'text-[0.65rem] text-(--ui-text-tertiary)',
                                        children: `${row.reviewer} · ${formatRelative(row.created_utc)}`,
                                      }),
                                    ],
                                  }),
                                  row.note
                                    ? jsx('p', {
                                        className: 'text-xs leading-snug text-(--ui-text-primary) whitespace-pre-wrap',
                                        children: row.note,
                                      })
                                    : null,
                                ],
                              },
                              String(row.id)
                            )
                          ),
                        }),
                  ],
                }),
              ],
            }),
          ],
        }),
      }),
    ],
  })
}

function EpisodeDetailView({ episode, defaultReviewer, onBack, onSelectAsset, onMutated }) {
  const queryClient = useQueryClient()
  const [assetFilter, setAssetFilter] = useState('all')
  const [gateNote, setGateNote] = useState('')
  const [reviewer, setReviewer] = useState(() => _ctx?.storage?.get('reviewer', defaultReviewer || 'owner') || defaultReviewer || 'owner')
  const [gateErr, setGateErr] = useState('')
  const [showAllCards, setShowAllCards] = useState(false)

  const gateMut = useMutation({
    mutationFn: (payload) => api('/episode-reviews', { method: 'POST', body: payload }),
    onSuccess: () => {
      haptic('success')
      setGateNote('')
      setGateErr('')
      _ctx?.storage?.set('reviewer', reviewer.trim() || 'owner')
      queryClient.invalidateQueries({ queryKey: QUERY_KEY })
      onMutated?.()
    },
    onError: (e) => setGateErr(String(e?.message || e || 'Failed to save episode decision')),
  })

  const submitGate = (decision) => {
    if (decision === 'feedback' && !gateNote.trim()) {
      setGateErr('Add a note explaining what changes are needed.')
      return
    }
    setGateErr('')
    gateMut.mutate({
      project_id: episode.project_id,
      episode_id: episode.episode_id,
      decision,
      note: gateNote.trim(),
      reviewer: reviewer.trim() || defaultReviewer || 'owner',
      source: 'hermes-desktop',
    })
  }

  const assets = useMemo(() => {
    const list = episode.assets || []
    const filter = effectiveFilter(assetFilter, !!episode.closed_assets)
    if (filter === 'all') return list
    if (filter === 'closed') return list.filter(isClosed)
    return list.filter((a) => reviewState(a) === filter)
  }, [episode.assets, episode.closed_assets, assetFilter])

  const kb = episode.kanban

  return jsxs('div', {
    className: 'sr-page flex flex-col overflow-hidden',
    children: [
      jsxs('div', {
        className: 'sr-head border-b border-(--ui-stroke-secondary) px-3 py-2',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-2',
            children: [
              jsxs(Button, {
                variant: 'ghost',
                size: 'sm',
                onClick: onBack,
                children: [jsxs(Codicon, { name: 'arrow-left', size: '0.8rem' }), jsx('span', { children: t('projects') })],
              }),
              jsx(Separator, { orientation: 'vertical', className: 'h-4' }),
              jsx(Badge, { variant: 'outline', children: episode.project_title }),
              jsx('h2', { className: 'truncate text-sm font-semibold text-(--ui-text-primary)', children: episode.title }),
              jsx(Badge, {
                variant: decisionVariant(episode.gate_decision),
                children: episode.gate_decision
                  ? `Gate: ${decisionLabel(episode.gate_decision)}`
                  : episode.release
                    ? 'No episode approval'
                    : 'Gate open',
              }),
              episode.release ? jsx(Badge, { variant: 'success', children: publishedLabel(episode.release) }) : null,
            ],
          }),
          jsxs('div', {
            className: 'flex items-center gap-1.5',
            children: [
              episode.folder_abs
                ? jsx(Button, {
                    variant: 'secondary',
                    size: 'sm',
                    onClick: () => _ctx?.os?.revealPath(episode.folder_abs),
                    children: [jsxs(Codicon, { name: 'folder-opened', size: '0.75rem' }), jsx('span', { children: 'Open folder' })],
                  })
                : null,
              kb?.board
                ? jsx(Button, {
                    variant: 'outline',
                    size: 'sm',
                    onClick: () => host.navigate('/kanban'),
                    children: [jsxs(Codicon, { name: 'project', size: '0.75rem' }), jsx('span', { children: `${t('openKanban')} (${kb.board})` })],
                  })
                : null,
            ],
          }),
        ],
      }),
      jsx('div', {
        className: 'sr-scroll',
        children: jsxs('div', {
          className: 'sr-body space-y-4',
          children: [
            // Top summary + Gate + Kanban cards
            jsxs('div', {
              className: 'sr-two',
              children: [
                // Episode Gate Approval card
                jsxs('div', {
                  className: 'rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-card) p-3.5 space-y-3',
                  children: [
                    jsxs('div', {
                      className: 'flex items-start justify-between gap-2',
                      children: [
                        jsxs('div', {
                          className: 'space-y-0.5',
                          children: [
                            jsx('h3', { className: 'text-xs font-semibold uppercase tracking-wide text-(--ui-text-secondary)', children: 'Episode Gate' }),
                            episode.description
                              ? jsx('p', { className: 'text-xs text-(--ui-text-secondary)', children: episode.description })
                              : null,
                          ],
                        }),
                        jsx(CopyButton, {
                          text: episode.folder_rel,
                          label: 'Copy path',
                          buttonSize: 'xs',
                          buttonVariant: 'ghost',
                        }),
                      ],
                    }),
                    jsx(ProgressStrip, {
                      approved: episode.approved_assets,
                      feedback: episode.feedback_assets,
                      open: episode.unreviewed_assets,
                      closed: episode.closed_assets,
                      total: episode.asset_count,
                    }),
                    jsxs('div', {
                      className: 'space-y-2 pt-1',
                      children: [
                        jsx(Input, {
                          value: reviewer,
                          onChange: (ev) => setReviewer(ev.target.value),
                          placeholder: 'Reviewer name',
                          className: 'h-7 text-xs',
                        }),
                        jsx(Textarea, {
                          rows: 2,
                          value: gateNote,
                          onChange: (ev) => setGateNote(ev.target.value),
                          placeholder: 'Episode-level gate decision note…',
                          className: 'text-xs',
                        }),
                        gateErr ? jsx('div', { className: 'text-xs text-destructive', children: gateErr }) : null,
                        jsxs('div', {
                          className: 'flex flex-wrap gap-2',
                          children: [
                            jsxs(Button, {
                              size: 'sm',
                              disabled: gateMut.isPending,
                              onClick: () => submitGate('approved'),
                              children: [jsxs(Codicon, { name: 'verified', size: '0.75rem' }), jsx('span', { children: t('approveEpisode') })],
                            }),
                            jsxs(Button, {
                              size: 'sm',
                              variant: 'secondary',
                              disabled: gateMut.isPending,
                              onClick: () => submitGate('feedback'),
                              children: [jsxs(Codicon, { name: 'comment', size: '0.75rem' }), jsx('span', { children: t('requestChanges') })],
                            }),
                          ],
                        }),
                      ],
                    }),
                    episode.gate_reviews?.length > 0
                      ? jsxs('div', {
                          className: 'space-y-1.5 border-t border-(--ui-stroke-secondary) pt-2',
                          children: [
                            jsx('div', { className: 'text-[0.6875rem] font-medium text-(--ui-text-tertiary)', children: 'Gate History' }),
                            episode.gate_reviews.slice(0, 4).map((gr) =>
                              jsxs(
                                'div',
                                {
                                  className: 'flex items-start justify-between gap-2 text-xs',
                                  children: [
                                    jsxs('div', {
                                      className: 'flex items-center gap-1.5',
                                      children: [
                                        jsx(Badge, { variant: decisionVariant(gr.decision), size: 'xs', children: decisionLabel(gr.decision) }),
                                        jsx('span', { className: 'text-(--ui-text-primary)', children: gr.note || 'Approved' }),
                                      ],
                                    }),
                                    jsx('span', {
                                      className: 'shrink-0 text-[0.65rem] text-(--ui-text-tertiary)',
                                      children: `${gr.reviewer} · ${formatRelative(gr.created_utc)}`,
                                    }),
                                  ],
                                },
                                String(gr.id)
                              )
                            ),
                          ],
                        })
                      : null,
                  ],
                }),

                // Kanban Gate & Pipeline card
                jsxs('div', {
                  className: 'rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-card) p-3.5 space-y-2.5',
                  children: [
                    jsxs('div', {
                      className: 'flex items-center justify-between',
                      children: [
                        jsx('h3', { className: 'text-xs font-semibold uppercase tracking-wide text-(--ui-text-secondary)', children: 'Kanban Pipeline' }),
                        kb
                          ? jsx(Badge, {
                              variant: kb.blocked_cards > 0 ? 'destructive' : kb.done_cards === kb.total_cards ? 'success' : 'default',
                              children: `${kb.done_cards}/${kb.total_cards} done`,
                            })
                          : jsx(Badge, { variant: 'muted', children: 'No linked board' }),
                      ],
                    }),
                    !kb
                      ? jsx('p', {
                          className: 'text-xs text-(--ui-text-tertiary)',
                          children: 'Link a Hermes Kanban board slug in project.json or episode.json to surface live gate status and card dependencies here (read-only).',
                        })
                      : jsxs(Fragment, {
                          children: [
                            kb.gate_card
                              ? jsxs('div', {
                                  className: 'rounded-md border border-(--ui-stroke-secondary) bg-(--ui-bg-tertiary)/40 p-2.5 space-y-1',
                                  children: [
                                    jsxs('div', {
                                      className: 'flex items-center justify-between gap-2',
                                      children: [
                                        jsx('span', { className: 'text-xs font-medium text-(--ui-text-primary)', children: kb.gate_card.title }),
                                        jsx(Badge, { variant: kanbanStatusTone(kb.gate_card.status), size: 'xs', children: kb.gate_card.status }),
                                      ],
                                    }),
                                    kb.gate_card.unsatisfied_parents?.length > 0
                                      ? jsx('div', {
                                          className: 'text-[0.6875rem] text-amber-600 dark:text-amber-300',
                                          children: `Waiting on ${kb.gate_card.unsatisfied_parents.length} upstream card(s): ${kb.gate_card.unsatisfied_parents.map((p) => p.title).join(', ')}`,
                                        })
                                      : null,
                                    kb.gate_card.latest_comment
                                      ? jsx('p', {
                                          className: 'text-[0.6875rem] text-(--ui-text-secondary)',
                                          children: kb.gate_card.latest_comment,
                                        })
                                      : null,
                                  ],
                                })
                              : null,
                            jsxs('div', {
                              className: 'flex flex-wrap gap-1.5 text-[0.6875rem]',
                              children: [
                                kb.running_cards > 0 ? jsx(Badge, { variant: 'default', size: 'xs', children: `${kb.running_cards} running` }) : null,
                                kb.review_cards > 0 ? jsx(Badge, { variant: 'warn', size: 'xs', children: `${kb.review_cards} review` }) : null,
                                kb.blocked_cards > 0 ? jsx(Badge, { variant: 'destructive', size: 'xs', children: `${kb.blocked_cards} blocked` }) : null,
                                kb.todo_cards > 0 ? jsx(Badge, { variant: 'muted', size: 'xs', children: `${kb.todo_cards} queued` }) : null,
                              ],
                            }),
                            kb.cards?.length > 0
                              ? jsxs('div', {
                                  className: 'space-y-1 pt-1',
                                  children: [
                                    (showAllCards ? kb.cards : kb.cards.slice(0, 5)).map((c) =>
                                      jsxs(
                                        'div',
                                        {
                                          className: 'flex items-center justify-between gap-2 text-xs',
                                          children: [
                                            jsx('span', { className: 'truncate text-(--ui-text-secondary)', children: c.title }),
                                            jsx(Badge, { variant: kanbanStatusTone(c.status), size: 'xs', children: c.status }),
                                          ],
                                        },
                                        c.id
                                      )
                                    ),
                                    kb.cards.length > 5
                                      ? jsx(Button, {
                                          variant: 'text',
                                          size: 'xs',
                                          onClick: () => setShowAllCards((v) => !v),
                                          children: showAllCards ? 'Show fewer' : `Show all ${kb.cards.length} cards`,
                                        })
                                      : null,
                                  ],
                                })
                              : null,
                          ],
                        }),
                  ],
                }),
              ],
            }),

            // Assets header + filter
            jsxs('div', {
              className: 'flex flex-wrap items-center justify-between gap-2',
              children: [
                jsx('h3', {
                  className: 'text-xs font-semibold uppercase tracking-wide text-(--ui-text-secondary)',
                  children: `Assets (${assets.length}/${episode.asset_count})`,
                }),
                jsx(SegmentedControl, {
                  sizing: 'content',
                  value: effectiveFilter(assetFilter, !!episode.closed_assets),
                  onChange: setAssetFilter,
                  options: [
                    { id: 'all', label: `All (${episode.asset_count})` },
                    { id: 'open', label: `Open (${episode.unreviewed_assets})` },
                    { id: 'feedback', label: `Feedback (${episode.feedback_assets})` },
                    { id: 'approved', label: `Approved (${episode.approved_assets})` },
                    ...(episode.closed_assets ? [{ id: 'closed', label: `${t('closed')} (${episode.closed_assets})` }] : []),
                  ],
                }),
              ],
            }),

            // Asset grid
            assets.length === 0
              ? jsx(EmptyState, {
                  title: episode.asset_count === 0 ? 'No media assets yet' : 'No matching assets',
                  description:
                    episode.asset_count === 0
                      ? `Drop video, audio, or image files into ${episode.folder_rel} or call screening_publish_asset.`
                      : 'Try clearing the status filter.',
                })
              : jsx('div', {
                  className: 'sr-cards',
                  children: assets.map((asset) =>
                    jsxs(
                      'button',
                      {
                        type: 'button',
                        onClick: () => onSelectAsset(asset),
                        className: cn(
                          'group flex flex-col justify-between rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-card) p-3 text-left transition-colors',
                          'hover:border-(--ui-accent) hover:bg-(--ui-bg-tertiary)/40'
                        ),
                        children: [
                          jsxs('div', {
                            className: 'space-y-1.5',
                            children: [
                              jsxs('div', {
                                className: 'flex items-start justify-between gap-2',
                                children: [
                                  jsxs('div', {
                                    className: 'flex items-center gap-1.5 min-w-0',
                                    children: [
                                      jsx(Codicon, {
                                        name:
                                          asset.media_type === 'video'
                                            ? 'play-circle'
                                            : asset.media_type === 'audio'
                                              ? 'unmute'
                                              : 'file-media',
                                        size: '0.9rem',
                                        className: 'shrink-0 text-(--ui-text-secondary)',
                                      }),
                                      jsx('span', {
                                        className: 'truncate text-sm font-medium text-(--ui-text-primary)',
                                        children: asset.title,
                                      }),
                                    ],
                                  }),
                                  jsx(Badge, {
                                    variant: decisionVariant(reviewState(asset)),
                                    size: 'xs',
                                    children: decisionLabel(reviewState(asset)),
                                  }),
                                ],
                              }),
                              asset.note
                                ? jsx('p', {
                                    className: 'line-clamp-2 text-xs text-(--ui-text-secondary)',
                                    children: asset.note,
                                  })
                                : null,
                            ],
                          }),
                          jsxs('div', {
                            className: 'mt-3 flex items-center justify-between text-[0.6875rem] tabular-nums text-(--ui-text-tertiary)',
                            children: [
                              jsxs('span', {
                                children: [
                                  `${asset.latest_revision}`,
                                  asset.revision_count > 1 ? ` · ${asset.revision_count} revs` : '',
                                  ` · ${fmtBytes(asset.latest_size)}`,
                                ],
                              }),
                              jsx('span', { children: asset.latest_modified != null ? formatRelative(asset.latest_modified * 1000) : '' }),
                            ],
                          }),
                        ],
                      },
                      asset.asset_id
                    )
                  ),
                }),
          ],
        }),
      }),
    ],
  })
}

function ScreeningRoomPage() {
  const view = useValue($view)
  const selectedProject = useValue($selectedProject)
  const selectedEpisode = useValue($selectedEpisode)
  const selectedAssetId = useValue($selectedAssetId)
  const newEpisodeOpen = useValue($newEpisodeOpen)
  const queryClient = useQueryClient()

  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')

  const { data: snap, isLoading, isError, error, refetch, isFetching } = useSnapshot()

  const syncMut = useMutation({
    mutationFn: () => api('/sync-kanban', { method: 'POST', body: {} }),
    onSuccess: (res) => {
      haptic('light')
      queryClient.invalidateQueries({ queryKey: QUERY_KEY })
      host.notify?.({
        kind: 'info',
        message: res?.synced ? `Synced ${res.synced} episode folder(s) from Kanban.` : 'Kanban boards are up to date.',
      })
    },
    onError: (e) => {
      host.notify?.({ kind: 'error', message: String(e?.message || 'Kanban sync failed') })
    },
  })

  const projects = snap?.projects || []
  const episodes = snap?.episodes || []
  const allAssets = snap?.assets || []
  const defaultReviewer = snap?.config?.default_reviewer || 'owner'
  const defaultProject = snap?.config?.default_project || ''

  const activeEpisode = useMemo(() => {
    if (!selectedEpisode) return null
    return (
      episodes.find(
        (e) => e.episode_id === selectedEpisode && (!selectedProject || e.project_id === selectedProject)
      ) || null
    )
  }, [episodes, selectedProject, selectedEpisode])

  const activeAsset = useMemo(() => {
    if (!selectedAssetId) return null
    if (activeEpisode) {
      const hit = (activeEpisode.assets || []).find((a) => a.asset_id === selectedAssetId)
      if (hit) return hit
    }
    return allAssets.find((a) => a.asset_id === selectedAssetId) || null
  }, [activeEpisode, allAssets, selectedAssetId])

  const openAsset = useCallback((asset) => {
    $selectedProject.set(asset.project_id)
    $selectedEpisode.set(asset.episode_id)
    $selectedAssetId.set(asset.asset_id)
    $selectedVideoId.set(asset.latest_id)
  }, [])

  const q = query.trim().toLowerCase()
  const hasClosed = !!snap?.summary?.closed_assets
  const filter = effectiveFilter(statusFilter, hasClosed)

  // Newest asset still waiting on a decision.
  const reviewQueue = allAssets
    .filter((a) => reviewState(a) === 'open')
    .sort((a, b) => (b.latest_modified || 0) - (a.latest_modified || 0))

  const filteredAssets = useMemo(() => {
    return allAssets.filter((a) => {
      if (filter === 'closed' && !isClosed(a)) return false
      if (!['all', 'closed'].includes(filter) && reviewState(a) !== filter) return false
      if (!q) return true
      return `${a.title} ${a.project_id} ${a.episode_id} ${a.episode_title || ''} ${a.note || ''} ${a.group || ''}`
        .toLowerCase()
        .includes(q)
    })
  }, [allAssets, filter, q])

  const filteredProjects = useMemo(() => {
    return projects
      .map((p) => {
        const eps = (p.episodes || []).filter((e) => {
          if (filter === 'open' && e.unreviewed_assets === 0 && (e.gate_decision || e.release)) return false
          if (filter === 'closed' && !e.closed_assets) return false
          if (filter === 'feedback' && e.feedback_assets === 0 && !gateFeedbackOpen(e)) return false
          if (filter === 'approved' && e.gate_decision !== 'approved' && e.approved_assets === 0) return false
          if (!q) return true
          return `${p.title} ${p.project_id} ${e.title} ${e.episode_id} ${e.description || ''}`
            .toLowerCase()
            .includes(q)
        })
        return { ...p, episodes: eps }
      })
      .filter((p) => !q || p.episodes.length > 0 || `${p.title} ${p.project_id}`.toLowerCase().includes(q))
  }, [projects, filter, q])

  if (isLoading && !snap) {
    return jsxs('div', {
      className: 'flex h-full flex-col gap-3 p-4',
      children: [
        jsx(Skeleton, { className: 'h-9 w-72' }),
        jsxs('div', {
          className: 'grid grid-cols-1 gap-3 md:grid-cols-3',
          children: [
            jsx(Skeleton, { className: 'h-32' }),
            jsx(Skeleton, { className: 'h-32' }),
            jsx(Skeleton, { className: 'h-32' }),
          ],
        }),
      ],
    })
  }

  if (isError) {
    return jsx('div', {
      className: 'flex h-full items-center justify-center p-6',
      children: jsx(ErrorState, {
        title: 'Screening Room unavailable',
        description: String(error?.message || 'Could not reach /api/plugins/screening-room/snapshot.'),
        children: jsx(Button, { onClick: () => refetch(), children: 'Retry' }),
      }),
    })
  }

  // Deep-view: Asset Review Viewer
  if (activeAsset) {
    return jsxs('div', {
      className: 'h-full',
      children: [
        jsx(AssetReviewViewer, {
          episode: activeEpisode,
          asset: activeAsset,
          allAssets: filteredAssets,
          defaultReviewer,
          onBack: () => {
            $selectedAssetId.set(null)
            $selectedVideoId.set(null)
          },
          onSelectAsset: openAsset,
          onMutated: () => refetch(),
        }),
      ],
    })
  }

  // Mid-view: Episode Gate & Assets
  if (activeEpisode && view === 'projects') {
    return jsx('div', {
      className: 'h-full',
      children: jsx(EpisodeDetailView, {
        episode: activeEpisode,
        defaultReviewer,
        onBack: () => {
          $selectedEpisode.set(null)
          $selectedAssetId.set(null)
        },
        onSelectAsset: openAsset,
        onMutated: () => refetch(),
      }),
    })
  }

  // Top-level: Projects & Episodes OR All Assets
  const summary = snap?.summary || { project_count: 0, episode_count: 0, asset_count: 0, unreviewed_assets: 0, feedback_assets: 0, approved_assets: 0 }

  return jsxs('div', {
    className: 'sr-page flex flex-col overflow-hidden',
    children: [
      // Header bar
      jsxs('div', {
        className: 'sr-head border-b border-(--ui-stroke-secondary) px-3 py-2.5',
        children: [
          jsxs('div', {
            className: 'flex flex-wrap items-center gap-3',
            children: [
              jsxs('div', {
                className: 'flex items-center gap-1.5',
                children: [
                  jsx(Codicon, { name: 'play-circle', size: '1rem', className: 'text-(--ui-accent)' }),
                  jsx('h1', { className: 'text-sm font-semibold text-(--ui-text-primary)', children: t('nav') }),
                ],
              }),
              jsx(SegmentedControl, {
                value: view,
                onChange: (v) => {
                  $view.set(v)
                  if (v === 'assets') {
                    $selectedEpisode.set(null)
                  }
                },
                options: [
                  { id: 'projects', label: t('projects') },
                  { id: 'assets', label: `${t('allAssets')} (${summary.asset_count})` },
                ],
              }),
            ],
          }),
          jsxs('div', {
            className: 'sr-filters',
            children: [
              jsx(SearchField, {
                value: query,
                onChange: setQuery,
                placeholder: 'Search projects, episodes, assets…',
                containerClassName: 'sr-search',
              }),
              jsx('div', {
                className: 'sr-segments',
                children: jsx(SegmentedControl, {
                  sizing: 'content',
                  value: filter,
                  onChange: setStatusFilter,
                  options: [
                    { id: 'all', label: t('all') },
                    { id: 'open', label: `${t('needsReview')} (${summary.unreviewed_assets})` },
                    { id: 'feedback', label: `${t('feedback')} (${summary.feedback_assets})` },
                    { id: 'approved', label: `${t('approved')} (${summary.approved_assets})` },
                    ...(summary.closed_assets ? [{ id: 'closed', label: `${t('closed')} (${summary.closed_assets})` }] : []),
                  ],
                }),
              }),
              jsxs(Button, {
                variant: 'outline',
                size: 'sm',
                disabled: syncMut.isPending,
                onClick: () => syncMut.mutate(),
                children: [jsxs(Codicon, { name: 'sync', size: '0.75rem' }), jsx('span', { className: 'sr-compact-label', children: t('syncKanban') })],
              }),
              jsxs(Button, {
                variant: 'default',
                size: 'sm',
                onClick: () => $newEpisodeOpen.set(true),
                children: [jsxs(Codicon, { name: 'add', size: '0.75rem' }), jsx('span', { className: 'sr-compact-label', children: t('newEpisode') })],
              }),
              jsx(Tip, {
                label: t('refresh'),
                children: jsx(Button, {
                  variant: 'ghost',
                  size: 'sm',
                  onClick: () => refetch(),
                  children: jsx(Codicon, { name: 'refresh', size: '0.8rem', className: isFetching ? 'animate-spin' : '' }),
                }),
              }),
            ],
          }),
        ],
      }),

      // Main scrollable content
      jsx('div', {
        className: 'sr-scroll',
        children: jsxs('div', {
          className: 'sr-body space-y-6',
          children: [
            reviewQueue.length > 0 && !q && statusFilter === 'all'
              ? jsxs('button', {
                  type: 'button',
                  onClick: () => openAsset(reviewQueue[0]),
                  className: 'flex w-full items-center justify-between gap-3 rounded-lg border border-(--ui-accent) bg-(--ui-bg-card) p-3 text-left',
                  children: [
                    jsxs('span', {
                      className: 'min-w-0',
                      children: [
                        jsx('span', {
                          className: 'block text-[0.6875rem] uppercase tracking-wide text-(--ui-text-tertiary)',
                          children: `${reviewQueue.length} awaiting review · newest`,
                        }),
                        jsx('span', { className: 'block truncate text-sm font-medium text-(--ui-text-primary)', children: reviewQueue[0].title }),
                      ],
                    }),
                    jsx('span', { className: 'shrink-0 text-sm font-semibold text-(--ui-accent)', children: 'Review →' }),
                  ],
                })
              : null,
            view === 'projects'
              ? filteredProjects.length === 0
                ? jsx(EmptyState, {
                    title: projects.length === 0 ? 'No screening projects yet' : 'No matching episodes',
                    description:
                      projects.length === 0
                        ? `Create an episode or configure library_root in Settings ▸ Plugins ▸ Screening Room (current: ${snap?.config?.library_root || ''}).`
                        : 'Try clearing your search or review filter.',
                    action:
                      projects.length === 0
                        ? jsx(Button, { onClick: () => $newEpisodeOpen.set(true), children: 'Create First Episode' })
                        : null,
                  })
                : filteredProjects.map((proj) =>
                    jsxs(
                      'section',
                      {
                        className: 'space-y-2.5',
                        children: [
                          jsxs('div', {
                            className: 'flex flex-wrap items-center justify-between gap-2',
                            children: [
                              jsxs('div', {
                                className: 'flex items-center gap-2',
                                children: [
                                  jsx('h2', { className: 'text-sm font-semibold text-(--ui-text-primary)', children: proj.title }),
                                  proj.kanban_board
                                    ? jsxs(Badge, {
                                        variant: 'outline',
                                        size: 'xs',
                                        children: [jsxs(Codicon, { name: 'project', size: '0.65rem' }), jsx('span', { children: proj.kanban_board })],
                                      })
                                    : null,
                                  jsx('span', {
                                    className: 'text-xs text-(--ui-text-tertiary) tabular-nums',
                                    children: `${proj.episode_count} episode${proj.episode_count === 1 ? '' : 's'} · ${proj.asset_count} asset${proj.asset_count === 1 ? '' : 's'}`,
                                  }),
                                ],
                              }),
                              proj.description
                                ? jsx('span', { className: 'text-xs text-(--ui-text-tertiary)', children: proj.description })
                                : null,
                            ],
                          }),
                          jsx('div', {
                            className: 'sr-cards',
                            children: (proj.episodes || []).map((ep) =>
                              jsxs(
                                'button',
                                {
                                  type: 'button',
                                  onClick: () => {
                                    $selectedProject.set(ep.project_id)
                                    $selectedEpisode.set(ep.episode_id)
                                    $selectedAssetId.set(null)
                                  },
                                  className: cn(
                                    'flex flex-col justify-between gap-3 rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-card) p-3.5 text-left transition-colors',
                                    'hover:border-(--ui-accent) hover:bg-(--ui-bg-tertiary)/40'
                                  ),
                                  children: [
                                    jsxs('div', {
                                      className: 'space-y-1.5',
                                      children: [
                                        jsxs('div', {
                                          className: 'flex items-center justify-between gap-2',
                                          children: [
                                            jsx(Badge, { variant: 'default', size: 'xs', children: ep.code }),
                                            jsxs('div', {
                                              className: 'flex items-center gap-1',
                                              children: [
                                                ep.kanban
                                                  ? jsx(Badge, {
                                                      variant: kanbanStatusTone(ep.kanban.gate_card?.status || (ep.kanban.blocked_cards ? 'blocked' : 'default')),
                                                      size: 'xs',
                                                      children: `${ep.kanban.done_cards}/${ep.kanban.total_cards} cards`,
                                                    })
                                                  : null,
                                                jsx(Badge, {
                                                  variant: ep.release && !gateFeedbackOpen(ep) ? 'success' : decisionVariant(ep.gate_decision),
                                                  size: 'xs',
                                                  children: ep.release && !gateFeedbackOpen(ep) ? 'Published' : ep.gate_decision ? decisionLabel(ep.gate_decision) : 'Open',
                                                }),
                                              ],
                                            }),
                                          ],
                                        }),
                                        jsx('div', {
                                          className: 'line-clamp-2 text-sm font-medium text-(--ui-text-primary)',
                                          children: ep.title,
                                        }),
                                        ep.description
                                          ? jsx('p', {
                                              className: 'line-clamp-2 text-xs text-(--ui-text-secondary)',
                                              children: ep.description,
                                            })
                                          : null,
                                      ],
                                    }),
                                    jsxs('div', {
                                      className: 'space-y-1.5',
                                      children: [
                                        jsx(ProgressStrip, {
                                          approved: ep.approved_assets,
                                          feedback: ep.feedback_assets,
                                          open: ep.unreviewed_assets,
                                          closed: ep.closed_assets,
                                          total: ep.asset_count,
                                        }),
                                        jsxs('div', {
                                          className: 'flex items-center justify-between text-[0.6875rem] text-(--ui-text-tertiary)',
                                          children: [
                                            jsx('span', {
                                              children: `${ep.asset_count} asset${ep.asset_count === 1 ? '' : 's'} · ${ep.revision_count} rev${ep.revision_count === 1 ? '' : 's'}`,
                                            }),
                                            ep.asset_count
                                              ? jsx('span', { children: formatRelative(ep.latest_modified * 1000) })
                                              : jsx('span', { children: 'Empty' }),
                                          ],
                                        }),
                                      ],
                                    }),
                                  ],
                                },
                                `${ep.project_id}:${ep.episode_id}`
                              )
                            ),
                          }),
                        ],
                      },
                      proj.project_id
                    )
                  )
              : filteredAssets.length === 0
                ? jsx(EmptyState, {
                    title: 'No assets match your filter',
                    description: 'Try adjusting the search text or status filter.',
                  })
                : jsx('div', {
                    className: 'sr-cards',
                    children: filteredAssets.map((asset) =>
                      jsxs(
                        'button',
                        {
                          type: 'button',
                          onClick: () => openAsset(asset),
                          className: cn(
                            'flex flex-col justify-between gap-2 rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-card) p-3 text-left transition-colors',
                            'hover:border-(--ui-accent) hover:bg-(--ui-bg-tertiary)/40'
                          ),
                          children: [
                            jsxs('div', {
                              className: 'space-y-1',
                              children: [
                                jsxs('div', {
                                  className: 'flex items-center justify-between gap-2',
                                  children: [
                                    jsx(Badge, { variant: 'outline', size: 'xs', children: `${asset.project_id} / ${asset.episode_id}` }),
                                    jsx(Badge, { variant: decisionVariant(reviewState(asset)), size: 'xs', children: decisionLabel(reviewState(asset)) }),
                                  ],
                                }),
                                jsx('div', { className: 'truncate text-sm font-medium text-(--ui-text-primary)', children: asset.title }),
                                asset.note
                                  ? jsx('p', { className: 'line-clamp-2 text-xs text-(--ui-text-secondary)', children: asset.note })
                                  : null,
                              ],
                            }),
                            jsxs('div', {
                              className: 'flex items-center justify-between text-[0.6875rem] tabular-nums text-(--ui-text-tertiary)',
                              children: [
                                jsx('span', { children: `${asset.latest_revision} · ${fmtBytes(asset.latest_size)}` }),
                                jsx('span', { children: asset.latest_modified != null ? formatRelative(asset.latest_modified * 1000) : '' }),
                              ],
                            }),
                          ],
                        },
                        asset.asset_id
                      )
                    ),
                  }),
          ],
        }),
      }),

      jsx(NewEpisodeDialog, {
        open: newEpisodeOpen,
        onOpenChange: (v) => $newEpisodeOpen.set(v),
        projects,
        defaultProject,
        onCreated: (res) => {
          queryClient.invalidateQueries({ queryKey: QUERY_KEY })
          if (res?.project_id && res?.episode_id) {
            $selectedProject.set(res.project_id)
            $selectedEpisode.set(res.episode_id)
            $view.set('projects')
          }
        },
      }),
    ],
  })
}

function StatusbarChip() {
  const { data: snap } = useSnapshot()
  const openCount = snap?.summary?.unreviewed_assets || 0
  const feedbackCount = snap?.summary?.feedback_assets || 0
  const pending = openCount + feedbackCount
  if (!pending) return null

  return jsx(Tip, {
    label: t('statusTip', openCount, feedbackCount),
    children: jsxs('button', {
      type: 'button',
      onClick: () => host.navigate(ROUTE_PATH),
      className: cn(
        'inline-flex h-full items-center gap-1 rounded-none px-1.5 text-[0.6875rem] tabular-nums transition-colors',
        'text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground'
      ),
      children: [
        jsx(StatusDot, { tone: feedbackCount > 0 ? 'warn' : 'info' }),
        jsx(Codicon, { name: 'play-circle', size: '0.7rem' }),
        jsx('span', { children: String(pending) }),
      ],
    }),
  })
}

function ScreeningDirectiveCard({ attrs }) {
  const { data: snap } = useSnapshot()
  const project = attrs?.project || ''
  const episode = attrs?.episode || ''
  const assetId = attrs?.asset || ''
  const videoId = attrs?.video || ''

  const matchedAsset = useMemo(() => {
    if (!snap?.assets) return null
    if (assetId) {
      const byAsset = snap.assets.find((a) => a.asset_id === assetId)
      if (byAsset) return byAsset
    }
    if (videoId) {
      return snap.assets.find((a) => (a.revisions || []).some((r) => r.id === videoId)) || null
    }
    return null
  }, [snap, assetId, videoId])

  const title = matchedAsset?.title || attrs?.title || `${episode || 'Episode'} media cut`
  const matchedRevision = videoId && matchedAsset
    ? (matchedAsset.revisions || []).find((r) => r.id === videoId) || null
    : null
  const decision = matchedRevision ? revisionState(matchedAsset, matchedRevision) : reviewState(matchedAsset)

  return jsxs('div', {
    className: 'my-2 flex items-center justify-between gap-3 rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-card) px-3 py-2',
    children: [
      jsxs('div', {
        className: 'min-w-0 space-y-0.5',
        children: [
          jsxs('div', {
            className: 'flex items-center gap-1.5',
            children: [
              jsx(Codicon, { name: 'play-circle', size: '0.85rem', className: 'text-(--ui-accent)' }),
              jsx('span', { className: 'truncate text-xs font-medium text-(--ui-text-primary)', children: title }),
              jsx(Badge, { variant: decisionVariant(decision), size: 'xs', children: decisionLabel(decision) }),
            ],
          }),
          jsxs('div', {
            className: 'truncate text-[0.6875rem] text-(--ui-text-tertiary)',
            children: [project, episode, matchedRevision?.revision || matchedAsset?.latest_revision].filter(Boolean).join(' · ') || 'Screening Room review item',
          }),
        ],
      }),
      jsxs(Button, {
        size: 'xs',
        variant: 'secondary',
        onClick: () => openInScreeningRoom({ project, episode, asset: matchedAsset?.asset_id || assetId, video: videoId }),
        children: [jsx(Codicon, { name: 'link-external', size: '0.7rem' }), jsx('span', { children: 'Review' })],
      }),
    ],
  })
}

function SettingsView() {
  const { data: status, isLoading, refetch } = useQuery({
    queryKey: ['plugin', PLUGIN_ID, 'status'],
    queryFn: () => api('/status'),
    staleTime: 10_000,
  })
  const [reviewer, setReviewer] = useState(() => _ctx?.storage?.get('reviewer', '') || '')
  const [saved, setSaved] = useState(false)

  const saveReviewer = () => {
    _ctx?.storage?.set('reviewer', reviewer.trim())
    setSaved(true)
    _ctx?.setTimeout(() => setSaved(false), 1500)
  }

  return jsxs('div', {
    className: 'space-y-4 p-1',
    children: [
      jsxs('div', {
        className: 'space-y-1',
        children: [
          jsx('h3', { className: 'text-sm font-semibold text-(--ui-text-primary)', children: 'Screening Room' }),
          jsx('p', {
            className: 'text-xs text-(--ui-text-secondary)',
            children: 'Configure library paths and Kanban sync in the Agent settings sub-page, or set your local reviewer display name below.',
          }),
        ],
      }),
      jsxs('div', {
        className: 'rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-card) p-3 space-y-2',
        children: [
          jsx('div', { className: 'text-xs font-medium text-(--ui-text-secondary)', children: 'Local Reviewer Name' }),
          jsxs('div', {
            className: 'flex items-center gap-2',
            children: [
              jsx(Input, {
                value: reviewer,
                onChange: (ev) => setReviewer(ev.target.value),
                placeholder: status?.config?.default_reviewer || 'owner',
                className: 'max-w-xs text-xs',
              }),
              jsx(Button, { size: 'sm', onClick: saveReviewer, children: saved ? 'Saved' : 'Save' }),
            ],
          }),
        ],
      }),
      isLoading
        ? jsx(Skeleton, { className: 'h-24 w-full' })
        : status
          ? jsxs('div', {
              className: 'rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-card) p-3 space-y-2 text-xs',
              children: [
                jsx('div', { className: 'font-medium text-(--ui-text-secondary)', children: 'Resolved Paths' }),
                jsxs('div', {
                  className: 'space-y-1 font-mono text-[0.7rem] text-(--ui-text-tertiary)',
                  children: [
                    jsx('div', { children: `library_root: ${status.config?.library_root || '—'}` }),
                    jsx('div', { children: `reviews_db: ${status.config?.reviews_db || '—'}` }),
                    jsx('div', { children: `kanban_boards_dir: ${status.config?.kanban_boards_dir || '—'}` }),
                  ],
                }),
                jsxs('div', {
                  className: 'flex items-center gap-2 pt-1',
                  children: [
                    jsx(Button, { size: 'sm', variant: 'secondary', onClick: () => host.navigate(ROUTE_PATH), children: 'Open Screening Room' }),
                    jsx(Button, { size: 'sm', variant: 'ghost', onClick: () => refetch(), children: 'Refresh Status' }),
                  ],
                }),
              ],
            })
          : null,
    ],
  })
}

const plugin = {
  id: PLUGIN_ID,
  name: 'Screening Room',
  description: 'Private media review & approval room with Projects, Episodes/Gates, versioned playback, timestamped feedback, and Kanban integration.',
  defaultEnabled: false,
  register(ctx) {
    ctx.i18n.register(LOCALES)
    ctx.onDispose(bindRuntime(ctx))
    ctx.onDispose(installStyles())

    const invalidateAll = () => {
      try {
        queryClient.invalidateQueries({ queryKey: QUERY_KEY })
      } catch {
        // query cache refreshes on next focus/poll
      }
    }

    // Live updates via plugin WebSocket + gateway plugin events
    ctx.socket('/events', () => invalidateAll())
    ctx.onEvent(`plugin:${PLUGIN_ID}:updated`, () => invalidateAll())
    ctx.onEvent(`plugin:${PLUGIN_ID}:review.created`, () => invalidateAll())
    ctx.onEvent(`plugin:${PLUGIN_ID}:episode_review.created`, () => invalidateAll())

    const openRoom = () => host.navigate(ROUTE_PATH)
    const openNewEpisode = () => {
      $newEpisodeOpen.set(true)
      host.navigate(ROUTE_PATH)
    }

    ctx.registerMany([
      {
        id: 'page',
        area: ROUTES_AREA,
        data: { path: ROUTE_PATH },
        render: () => jsx(ScreeningRoomPage, {}),
      },
      {
        id: 'statusbar',
        area: STATUSBAR_AREAS.right,
        order: 82,
        render: () => jsx(StatusbarChip, {}),
      },
      {
        id: 'directive',
        area: TRANSCRIPT_DIRECTIVE_AREA,
        data: {
          name: 'screening',
          render: (props) => jsx(ScreeningDirectiveCard, props),
        },
      },
      {
        id: 'kanban-badges',
        area: KANBAN_CARD_AREAS.badges,
        data: {
          decorate(card) {
            const badges = $kanbanBadges.get()
            const info = badges && card?.id ? badges[card.id] : null
            if (!info) return null
            const gateOpen = gateFeedbackOpen(info)
            // Work that still needs a decision must never be shown as done.
            if (info.feedback_assets > 0 || gateOpen) {
              return { label: `${info.code} FB`, tone: 'yellow', tooltip: `Screening feedback pending (${info.feedback_assets} asset feedback)` }
            }
            if (info.unreviewed_assets > 0) {
              return { label: `${info.approved_assets}/${info.asset_count} rev`, tone: 'blue', tooltip: `${info.unreviewed_assets} asset(s) awaiting screening review` }
            }
            if (info.release) {
              return { label: `${info.code} OUT`, tone: 'green', tooltip: `${publishedLabel(info.release)} (${info.approved_assets}/${info.asset_count} assets approved)` }
            }
            if (info.gate_decision === 'approved') {
              return { label: `${info.code} OK`, tone: 'green', tooltip: `Screening gate approved (${info.approved_assets}/${info.asset_count} assets)` }
            }
            if (info.asset_count > 0) {
              return { label: `${info.approved_assets}/${info.asset_count} rev`, tone: 'blue', tooltip: `${info.unreviewed_assets} asset(s) awaiting screening review` }
            }
            return null
          },
        },
      },
    ])

    const registerLabels = () =>
      ctx.registerMany([
        {
          id: 'nav',
          area: SIDEBAR_NAV_AREA,
          order: 54,
          data: { codicon: 'play-circle', label: t('nav'), path: ROUTE_PATH },
        },
        {
          id: 'open',
          area: PALETTE_AREA,
          data: {
            id: 'screening-room.open',
            action: 'screening-room.open',
            label: t('openCommand'),
            keywords: ['screening', 'approval', 'review', 'media', 'video', 'gate'],
            run: openRoom,
          },
        },
        {
          id: 'open-keybind',
          area: KEYBINDS_AREA,
          data: {
            id: 'screening-room.open',
            category: 'view',
            defaults: ['mod+alt+s'],
            label: t('openCommand'),
            run: openRoom,
          },
        },
        {
          id: 'new-episode',
          area: PALETTE_AREA,
          data: {
            id: 'screening-room.newEpisode',
            label: t('newEpisodeCommand'),
            keywords: ['screening', 'episode', 'new', 'gate'],
            run: openNewEpisode,
          },
        },
        {
          id: 'sync-kanban',
          area: PALETTE_AREA,
          data: {
            id: 'screening-room.syncKanban',
            label: t('syncCommand'),
            keywords: ['screening', 'kanban', 'sync'],
            run: () => {
              api('/sync-kanban', { method: 'POST', body: {} })
                .then((res) => {
                  invalidateAll()
                  host.notify?.({
                    kind: 'info',
                    message: res?.synced ? `Synced ${res.synced} episode(s).` : 'Kanban boards up to date.',
                  })
                })
                .catch((e) => host.notify?.({ kind: 'error', message: String(e?.message || 'Sync failed') }))
            },
          },
        },
      ])

    let disposeLabels = registerLabels()
    ctx.i18n.onLocaleChange(() => {
      disposeLabels()
      disposeLabels = registerLabels()
    })

    if (typeof ctx.registerSettingsPage === 'function') {
      ctx.registerSettingsPage({
        id: 'settings',
        title: t('settingsTitle'),
        icon: 'play-circle',
        order: 60,
        render: () => jsx(SettingsView, {}),
      })
    }
  },
}

export default plugin
