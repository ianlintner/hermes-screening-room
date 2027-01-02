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
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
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
    timeline: 'Timeline',
    overview: 'Overview',
    timelineCommand: 'Screening Room: Open Latest Timeline',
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
// Which face of an episode is open: its timeline or its gate and assets.
const $episodeTab = atom('timeline') // 'timeline' | 'assets'
// A moment a chat card or command asked the timeline to open at.
const $timelineSeek = atom(null) // { project, episode, time?, video? } | null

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
  $episodeTab.set(ctx.storage?.get('episodeTab', 'timeline') === 'assets' ? 'assets' : 'timeline')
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
    $episodeTab.set('timeline')
    $timelineSeek.set(null)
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

// Captions carry full checksums; ten characters identify one just as well, and
// a 64-character word cannot wrap in a phone-width panel.
const shortHashes = (text) => String(text || '').replace(/\b[0-9a-f]{40,64}\b/gi, (hash) => `${hash.slice(0, 10)}…`)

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

// One revision as one file on disk. Date and size (the version) can survive a
// file being replaced; the fingerprint of its content does not.
const fileKey = (rev) => (rev ? `${rev.id}:${rev.version || ''}:${rev.fingerprint || ''}` : '')

function mediaStreamSrc(rev, connectionId, profile, useHttpFallback) {
  if (!rev) return ''
  const httpUrl = `/api/plugins/${PLUGIN_ID}/media/${encodeURIComponent(rev.id)}?rev=${encodeURIComponent(rev.version || '')}&file=${encodeURIComponent(rev.fingerprint || '')}`
  if (useHttpFallback) return httpUrl
  const filePath = rev.file_path || ''
  if (!filePath) return httpUrl
  const conn = (connectionId || '').trim()
  if (conn && conn !== 'local') {
    const params = new URLSearchParams()
    params.set('connectionId', conn)
    if (profile) params.set('profile', profile)
    params.set('v', fileKey(rev))
    return `hermes-media://remote/${encodeURIComponent(filePath)}?${params.toString()}`
  }
  // The host reads only the path; the rest keeps an overwritten file from being
  // answered out of the media cache.
  return `hermes-media://stream/${encodeURIComponent(filePath)}?v=${encodeURIComponent(fileKey(rev))}`
}

// Never later than the moment itself, so a stamp cannot slip into the next part.
const stampOf = (seconds) => Math.floor(seconds * 1000 + 0.01) / 1000

const NO_DRAFT = { note: '', stamp: null }
// Unsaved text and its time stamp, kept with the file (or episode) they are
// about. Outside the components, so a draft is still there after its editor was
// closed, and the timeline and the review page of one file share it.
const $drafts = atom({})
const reviewDraftKey = (assetId, file) => `review:${assetId}:${file}`

function useDraft(key) {
  const drafts = useValue($drafts)
  const keyRef = useRef(key)
  keyRef.current = key
  const actions = useMemo(() => {
    const put = (at, draft) => {
      const { [at]: _old, ...rest } = $drafts.get()
      $drafts.set(draft && (draft.note || draft.stamp !== null) ? { ...rest, [at]: draft } : rest)
    }
    const edit = (change) => put(keyRef.current, { ...($drafts.get()[keyRef.current] || NO_DRAFT), ...change })
    return {
      isOpen: (at) => keyRef.current === at,
      setNote: (note) => edit({ note }),
      setStamp: (stamp) => edit({ stamp }),
      // A save clears only the draft it sent, not what was typed since.
      saved: (at, sent) => {
        const now = $drafts.get()[at]
        if (now && now.note.trim() === sent.note && now.stamp === sent.stamp) put(at, null)
      },
      // The words may still apply to the file that took this one's place; the moment does not.
      carryTo: (next) => {
        const draft = $drafts.get()[keyRef.current]
        put(keyRef.current, null)
        if (draft?.note) put(next, { note: draft.note, stamp: null })
      },
    }
  }, [])
  return { key, ...(drafts[key] || NO_DRAFT), ...actions }
}

// What a manual Kanban sync did, including the boards it could not read.
function syncNotice(result) {
  const failed = Array.isArray(result?.failed) ? result.failed : []
  const synced = result?.synced ? `Synced ${result.synced} episode folder(s) from Kanban.` : ''
  if (!failed.length) return { kind: 'info', message: synced || 'Kanban boards are up to date.' }
  const boards = failed.map((item) => item.board || 'Kanban').join(', ')
  return { kind: 'error', message: `Could not sync ${boards}: ${failed[0].error}.${synced ? ` ${synced}` : ''}` }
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

// A timeline clip / asset row / revision: prefer the closure-aware
// review_state over the raw ledger verdict so published and episode_approved
// read the same on every surface.
function decisionState(item) {
  if (!item) return 'open'
  return item.review_state || item.latest_review || item.review || 'open'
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

// Open an episode's timeline, optionally on one revision and at a moment of it.
function openTimeline({ project, episode, time, video } = {}) {
  if (!project || !episode) return
  $selectedProject.set(project)
  $selectedEpisode.set(episode)
  $selectedAssetId.set(null)
  $selectedVideoId.set(null)
  $episodeTab.set('timeline')
  const moment = Number.isFinite(time) && time >= 0 ? time : undefined
  $timelineSeek.set(moment !== undefined || video ? { project, episode, time: moment, video: video || undefined } : null)
  $view.set('projects')
  host.navigate(ROUTE_PATH)
}

function mediaIcon(mediaType) {
  if (mediaType === 'video') return 'play-circle'
  if (mediaType === 'audio') return 'unmute'
  return 'file-media'
}

// Length and picture size of a revision or asset, where the catalog knows them.
function mediaFacts(duration, width, height) {
  return [fmtDuration(duration), width && height ? `${width}×${height}` : ''].filter(Boolean).join(' · ')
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
        className: 'sr-prog',
        role: 'img',
        'aria-label': `${approved} of ${total} approved, ${feedback} with feedback`,
        children: [
          aPct > 0 ? jsx('i', { 'data-tone': 'approved', style: { width: `${aPct}%` } }) : null,
          fPct > 0 ? jsx('i', { 'data-tone': 'feedback', style: { width: `${fPct}%` } }) : null,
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
    queryKey: IMAGE_DATA_KEY(rev.id, fileKey(rev)),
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
// String.raw keeps the backslashes of escaped selectors; a plain template
// literal drops them, and the browser then discards each of those rules.
const SR_STYLE_ID = 'screening-room-styles'
const SR_CSS = String.raw`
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
.sr-body{width:100%;max-width:110rem;margin:0 auto;padding:.875rem .75rem 1.25rem;box-sizing:border-box}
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
.sr-ctrl-row{flex-wrap:wrap}.sr-ctrl-row>div{min-width:0}
.sr-speed{max-height:min(15rem,45dvh);overflow-y:auto}
@container (max-width:520px){.sr-wide-only{display:none!important}.sr-speed{max-height:9rem}}

.sr-image{display:flex;justify-content:center;padding:.5rem}
.sr-image>img{max-width:100%;max-height:clamp(14rem,calc(100cqh - 9rem),38rem);height:auto;object-fit:contain}

.sr-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem}
.sr-head>*{min-width:0;max-width:100%}
.sr-actions{display:flex;align-items:center;gap:.375rem;overflow-x:auto;scrollbar-width:none}
.sr-actions>*{flex-shrink:0}
.sr-filters{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem}
.sr-search{width:17rem}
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

/* ---- shared surfaces ---- */
.sr-page,.sr-vars{--ui-text-tertiary:color-mix(in srgb,var(--ui-text-primary) 70%,transparent)}
:is(.sr-page,.sr-vars) .text-amber-600{color:color-mix(in srgb,var(--sr-warn) 45%,var(--ui-text-primary))}
:is(.sr-page,.sr-vars) .text-emerald-600{color:color-mix(in srgb,var(--sr-ok) 45%,var(--ui-text-primary))}
.sr-page,.sr-vars{--sr-surface:var(--ui-bg-editor,var(--background,#fff));--sr-play:#ff3b30;--sr-ok:#10b981;--sr-warn:#f59e0b;--sr-k-scene:var(--ui-blue,#4c8dff);--sr-k-card:var(--ui-purple,#a78bfa);--sr-k-intro:var(--ui-cyan,#22b8cf);--sr-k-outro:var(--ui-text-tertiary,#8b8b93);--sr-k-bumper:var(--ui-orange,#fb923c);--sr-k-chapter:var(--ui-yellow,#d9a514);--sr-k-cut:var(--ui-accent,#4c8dff)}
:is(.sr-page,.sr-vars) [data-kind]{--k:var(--sr-k-scene)}
:is(.sr-page,.sr-vars) [data-kind=card]{--k:var(--sr-k-card)}:is(.sr-page,.sr-vars) [data-kind=intro]{--k:var(--sr-k-intro)}
:is(.sr-page,.sr-vars) [data-kind=outro]{--k:var(--sr-k-outro)}:is(.sr-page,.sr-vars) [data-kind=bumper]{--k:var(--sr-k-bumper)}
:is(.sr-page,.sr-vars) [data-kind=chapter]{--k:var(--sr-k-chapter)}:is(.sr-page,.sr-vars) [data-kind=cut]{--k:var(--sr-k-cut)}
.sr-card{display:flex;flex-direction:column;justify-content:space-between;gap:.625rem;padding:.75rem;border:1px solid var(--ui-stroke-secondary);border-radius:.5rem;background:var(--ui-bg-card);text-align:left;transition:border-color .12s,background-color .12s}
.sr-card:hover{border-color:var(--ui-accent);background:color-mix(in srgb,var(--ui-bg-tertiary) 55%,var(--ui-bg-card))}
.sr-card:focus-visible,.sr-row:focus-visible,.sr-tl-btn:focus-visible,.sr-tl-block:focus-visible,.sr-tl-clip:focus-visible,.sr-tl-note:focus-visible,.sr-tl-chapter:focus-visible{outline:2px solid var(--ui-accent);outline-offset:1px}
.sr-sec-title{font-size:.625rem;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--ui-text-tertiary)}
.sr-muted{font-size:.6875rem;line-height:1.35;color:var(--ui-text-tertiary)}
.sr-meta{display:flex;flex-wrap:wrap;align-items:center;gap:.25rem .5rem;font-size:.6875rem;font-variant-numeric:tabular-nums;color:var(--ui-text-tertiary)}
.sr-skeletons{display:grid;gap:.75rem;grid-template-columns:repeat(auto-fill,minmax(min(100%,17rem),1fr))}
.sr-queue{display:flex;width:100%;align-items:center;justify-content:space-between;gap:.75rem;padding:.75rem;border:1px solid var(--ui-accent);border-radius:.5rem;background:color-mix(in srgb,var(--ui-accent) 7%,var(--ui-bg-card));text-align:left}
.sr-queue:hover{background:color-mix(in srgb,var(--ui-accent) 13%,var(--ui-bg-card))}
.sr-stage [role=slider]:focus-visible{outline:2px solid #fff;outline-offset:1px}
.sr-frame,.sr-foot{background:var(--sr-surface)}
.sr-prog{display:flex;height:.375rem;overflow:hidden;border-radius:999px;background:var(--ui-bg-tertiary)}
.sr-prog>i{display:block;height:100%}
.sr-prog>i[data-tone=approved]{background:var(--sr-ok)}.sr-prog>i[data-tone=feedback]{background:var(--sr-warn)}
.sr-meta-row{flex-wrap:nowrap}.sr-meta-row>:last-child{flex-shrink:0}
.sr-strip{position:relative;display:flex;gap:1px;height:.375rem;border-radius:.2rem;overflow:hidden;background:var(--ui-bg-tertiary)}
.sr-strip>i{display:block;min-width:1px;height:100%;background:color-mix(in srgb,var(--k) 75%,transparent)}
.sr-strip>b{position:absolute;top:0;bottom:0;width:2px;margin-left:-1px;background:var(--sr-play)}
.sr-chip{display:inline-flex;flex-shrink:0;align-items:center;justify-content:center;min-width:1.875rem;padding:.0625rem .3125rem;border-radius:.2rem;background:color-mix(in srgb,var(--k) 66%,#000);color:#fff;font-size:.625rem;font-weight:600;letter-spacing:.03em;line-height:1rem}
.sr-tl-dot{display:inline-block;flex-shrink:0;width:.4375rem;height:.4375rem;border-radius:50%;background:var(--ui-text-quaternary,var(--ui-stroke-primary))}
.sr-tl-dot[data-review=approved]{background:var(--sr-ok)}.sr-tl-dot[data-review=feedback]{background:var(--sr-warn)}

/* ---- episode timeline ---- */
.sr-ed{display:flex;flex:1;flex-direction:column;min-width:0;min-height:0}
.sr-ed-top{display:grid;flex:1;grid-template-columns:minmax(0,1fr) minmax(17rem,21rem);gap:.75rem;min-height:0;padding:.75rem .75rem .625rem}
.sr-ed-stage{display:flex;flex-direction:column;gap:.375rem;min-width:0;min-height:0}
.sr-ed-tag{display:flex;flex:none;align-items:center;gap:.5rem;min-height:1.5rem;font-size:.6875rem;color:var(--ui-text-secondary)}
.sr-ed-tag>b{flex-shrink:0;padding:.0625rem .375rem;border-radius:.2rem;background:var(--ui-bg-tertiary);color:var(--ui-text-secondary);font-size:.625rem;letter-spacing:.08em}
.sr-ed-tag>b[data-mode=clip]{background:var(--sr-play);color:#fff}
.sr-ed-now{display:flex;min-width:0;align-items:center;gap:.375rem;margin-left:auto;color:var(--ui-text-tertiary)}
.sr-ed-monitor{display:flex;flex:1;align-items:center;min-width:0;min-height:0;overflow:hidden;container-type:size}
.sr-ed-monitor>*{flex:1 1 auto}
.sr-ed-monitor .sr-frame{flex:none;--sr-cap:max(11rem,calc(100cqh - 2.25rem))}
.sr-ed-side{display:flex;flex-direction:column;min-height:0;overflow:hidden;border:1px solid var(--ui-stroke-secondary);border-radius:.5rem;background:var(--ui-bg-card)}
.sr-ed-side-head{flex:none;padding:.5rem;border-bottom:1px solid var(--ui-stroke-secondary)}
.sr-ed-side-body{display:flex;flex:1;flex-direction:column;gap:.875rem;min-height:0;padding:.75rem;overflow-y:auto;overscroll-behavior:contain}
.sr-ed-title{font-size:.875rem;font-weight:600;line-height:1.3;color:var(--ui-text-primary)}
.sr-ed-dock{position:relative;display:flex;flex:none;flex-direction:column;height:var(--sr-dock-h,15.75rem);max-height:70%;border-top:1px solid var(--ui-stroke-secondary);background:var(--ui-bg-card)}
.sr-ed-dock-empty{align-items:center;justify-content:center;height:4rem}
.sr-page:has(.sr-pseudo-fs) .sr-ed-monitor{container-type:normal}
.sr-sec{display:flex;flex-direction:column;gap:.375rem}
.sr-kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:.25rem .75rem;margin:0;font-size:.6875rem}
.sr-kv>dt{color:var(--ui-text-tertiary)}
.sr-kv>dd{margin:0;overflow:hidden;color:var(--ui-text-primary);font-variant-numeric:tabular-nums;text-align:right;text-overflow:ellipsis;white-space:nowrap}
.sr-rows{display:flex;flex-direction:column;gap:.125rem}
.sr-row{display:flex;width:100%;min-width:0;align-items:center;gap:.5rem;padding:.3125rem .375rem;border-radius:.3rem;color:var(--ui-text-primary);font-size:.75rem;text-align:left}
.sr-row:hover{background:var(--chrome-action-hover,var(--ui-bg-tertiary))}
.sr-row-meta{flex-shrink:0;color:var(--ui-text-tertiary);font-size:.6875rem;font-variant-numeric:tabular-nums}
.sr-clipcard{display:flex;flex-direction:column;gap:.5rem;padding:.5rem;border:1px solid color-mix(in srgb,var(--k) 45%,var(--ui-stroke-secondary));border-radius:.4rem;background:color-mix(in srgb,var(--k) 8%,transparent)}
.sr-clipcard[data-state=empty]{align-items:flex-start;border:1px dashed var(--ui-stroke-primary,var(--ui-stroke-secondary));background:transparent}
.sr-composer{display:flex;flex-direction:column;gap:.5rem}
.sr-note{display:flex;flex-direction:column;gap:.25rem;padding:.5rem;border:1px solid var(--ui-stroke-secondary);border-left:2px solid var(--sr-warn);border-radius:.3rem}
.sr-note[data-decision=approved]{border-left-color:var(--sr-ok)}
.sr-note[data-active=true]{background:color-mix(in srgb,var(--ui-accent) 10%,transparent);border-color:var(--ui-accent)}
.sr-note-text{font-size:.75rem;line-height:1.4;color:var(--ui-text-primary);white-space:pre-wrap;overflow-wrap:anywhere}
.sr-clamp{display:-webkit-box;overflow:hidden;-webkit-box-orient:vertical;-webkit-line-clamp:3}
.sr-warnbox{padding:.5rem;border-radius:.3rem;background:color-mix(in srgb,var(--sr-warn) 14%,transparent);color:var(--ui-text-primary);font-size:.6875rem;line-height:1.4}

.sr-tl{display:flex;flex:1;flex-direction:column;min-height:0;user-select:none}
.sr-tl-bar{display:flex;flex:none;align-items:center;gap:.625rem;min-height:2.375rem;padding:.25rem .5rem;border-bottom:1px solid var(--ui-stroke-secondary);overflow-x:auto;scrollbar-width:none}
.sr-tl-bar>*{flex-shrink:0}
.sr-tl-spacer{flex:1 1 0;min-width:0}
.sr-tl-group{display:flex;align-items:center;gap:.125rem}
.sr-tl-btn{display:inline-flex;align-items:center;justify-content:center;gap:.25rem;min-width:1.75rem;height:1.75rem;padding:0 .3125rem;border-radius:.3rem;color:var(--ui-text-secondary);font-size:.6875rem;font-weight:500;touch-action:manipulation}
.sr-tl-btn:hover{background:var(--chrome-action-hover,var(--ui-bg-tertiary));color:var(--ui-text-primary)}
.sr-tl-btn[aria-pressed=true]{background:color-mix(in srgb,var(--ui-accent) 20%,transparent);color:var(--ui-text-primary)}
.sr-tl-btn:disabled{opacity:.35;pointer-events:none}
.sr-tl-play{width:2.125rem;background:var(--ui-text-primary);color:var(--sr-surface)}
.sr-tl-play:hover{background:var(--ui-text-primary);color:var(--sr-surface);opacity:.85}
.sr-tl-accent{padding:0 .5rem;background:color-mix(in srgb,var(--sr-warn) 18%,transparent);color:var(--ui-text-primary)}
.sr-tl-zoom{width:5.5rem;height:.25rem;accent-color:var(--ui-accent);cursor:pointer}
.sr-tc{padding:.1875rem .5rem;border-radius:.3rem;background:var(--ui-bg-tertiary);color:var(--ui-text-primary);font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:.8125rem;font-variant-numeric:tabular-nums;letter-spacing:.02em;white-space:nowrap}
.sr-tc-dim{color:var(--ui-text-tertiary)}
.sr-tl-body{display:grid;flex:1;grid-template-columns:5rem minmax(0,1fr);min-height:0;overflow-x:hidden;overflow-y:auto}
.sr-tl-heads,.sr-tl-content{display:flex;flex-direction:column}
.sr-tl-head,.sr-tl-lane{flex:none}
.sr-tl-heads{border-right:1px solid var(--ui-stroke-secondary)}
.sr-tl-head{display:flex;align-items:center;padding:0 .25rem 0 .75rem;border-bottom:1px solid var(--ui-stroke-secondary);color:var(--ui-text-tertiary);font-size:.625rem;font-weight:600;letter-spacing:.05em;text-transform:uppercase}
.sr-tl-h-ruler{height:1.625rem}.sr-tl-h-chapters{height:1.375rem}.sr-tl-h-parts{flex:1 1 auto;min-height:3.5rem}.sr-tl-h-clips{height:1.75rem}.sr-tl-h-notes{height:1.625rem}
.sr-tl-scroll{position:relative;overflow-x:auto;overflow-y:hidden;overscroll-behavior-x:contain;scrollbar-width:thin}
.sr-tl-content{position:relative;box-sizing:border-box;min-width:100%;height:100%;cursor:crosshair;touch-action:pan-y}
.sr-tl-lane{position:relative;box-sizing:border-box;border-bottom:1px solid var(--ui-stroke-secondary)}
.sr-tl-ruler{background:var(--ui-bg-tertiary);cursor:ew-resize;touch-action:none}
.sr-tl-tick{position:absolute;bottom:0;width:1px;height:.25rem;background:var(--ui-text-quaternary,var(--ui-stroke-primary))}
.sr-tl-tick[data-major=true]{height:.5625rem;background:var(--ui-text-tertiary)}
.sr-tl-tick-label{position:absolute;bottom:.5rem;left:.25rem;color:var(--ui-text-tertiary);font-size:.625rem;font-variant-numeric:tabular-nums;line-height:1;white-space:nowrap;pointer-events:none}
.sr-tl-chapter{position:absolute;top:.1875rem;bottom:.1875rem;display:flex;align-items:center;overflow:hidden;padding:0 .375rem;border-radius:.2rem;background:color-mix(in srgb,var(--ui-text-primary) 7%,transparent);color:var(--ui-text-secondary);font-size:.625rem;cursor:pointer}
.sr-tl-chapter:hover{background:color-mix(in srgb,var(--ui-text-primary) 14%,transparent);color:var(--ui-text-primary)}
.sr-tl-chapter>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sr-tl-block{position:absolute;top:.25rem;bottom:.25rem;overflow:hidden;border-radius:.2rem;background:color-mix(in srgb,var(--k) 24%,var(--ui-bg-tertiary));color:var(--ui-text-primary);cursor:pointer;text-align:left}
.sr-tl-block::before{position:absolute;inset:0 auto 0 0;z-index:2;width:2px;background:var(--k);content:""}
.sr-tl-block::after{position:absolute;inset:0;z-index:4;border-radius:inherit;content:"";pointer-events:none}
.sr-tl-block:hover{background:color-mix(in srgb,var(--k) 34%,var(--ui-bg-tertiary))}
.sr-tl-block[data-current=true]::after{box-shadow:inset 0 -2px 0 var(--k)}
.sr-tl-block[data-selected=true]::after{box-shadow:inset 0 0 0 2px var(--k)}
.sr-tl-film{position:absolute;top:0;height:100%;opacity:.8;pointer-events:none}
.sr-tl-block-label{position:absolute;top:.1875rem;left:.4375rem;z-index:3;display:flex;max-width:calc(100% - .625rem);align-items:center;gap:.3125rem;overflow:hidden;padding:.0625rem .375rem .0625rem .0625rem;border-radius:.2rem;background:color-mix(in srgb,var(--sr-surface) 86%,transparent);backdrop-filter:blur(3px);font-size:.6875rem;line-height:1rem;white-space:nowrap}
.sr-tl-block-label>b{flex-shrink:0;padding:0 .25rem;border-radius:.15rem;background:color-mix(in srgb,var(--k) 66%,#000);color:#fff;font-size:.625rem;font-weight:600;letter-spacing:.03em}
.sr-tl-block-label>span{overflow:hidden;text-overflow:ellipsis}
.sr-tl-block-notes{position:absolute;right:.25rem;bottom:.25rem;z-index:3;min-width:1rem;padding:0 .25rem;border-radius:.5rem;background:var(--sr-warn);color:#1a1205;font-size:.625rem;font-weight:700;line-height:1rem;text-align:center}
.sr-tl-clip{position:absolute;top:.25rem;bottom:.25rem;display:flex;align-items:center;gap:.3125rem;overflow:hidden;padding:0 .375rem;border-radius:.2rem;font-size:.625rem;white-space:nowrap}
.sr-tl-clip[data-state=loaded]{background:color-mix(in srgb,var(--k) 55%,var(--ui-bg-tertiary));color:var(--ui-text-primary);cursor:pointer}
.sr-tl-clip[data-state=loaded]:hover{background:color-mix(in srgb,var(--k) 72%,var(--ui-bg-tertiary))}
.sr-tl-clip[data-state=empty]{border:1px dashed color-mix(in srgb,var(--ui-text-tertiary) 45%,transparent);color:var(--ui-text-tertiary)}
.sr-tl-clip[data-active=true]{box-shadow:0 0 0 1.5px var(--sr-play)}
.sr-tl-clip>span{overflow:hidden;text-overflow:ellipsis}
.sr-tl-note{position:absolute;top:50%;width:.6875rem;height:.6875rem;margin:-.34375rem 0 0 -.34375rem;border-radius:.125rem;background:var(--sr-warn);box-shadow:0 0 0 1.5px var(--sr-surface);cursor:pointer;rotate:45deg;transition:scale .1s}
.sr-tl-note::before{position:absolute;inset:-.4rem;content:""}
.sr-tl-note:hover{scale:1.3}
.sr-tl-note[data-decision=approved]{background:var(--sr-ok)}
.sr-tl-note[data-on-cut=false]{background:var(--sr-surface);box-shadow:inset 0 0 0 1.5px var(--sr-warn)}
.sr-tl-note[data-on-cut=false][data-decision=approved]{box-shadow:inset 0 0 0 1.5px var(--sr-ok)}
.sr-tl-note[data-active=true]{outline:2px solid var(--ui-text-primary);outline-offset:1.5px}
.sr-tl-playhead{position:absolute;top:0;bottom:0;left:0;z-index:6;width:0;pointer-events:none;will-change:transform}
.sr-tl-playhead::before{position:absolute;top:0;bottom:0;left:-.5px;width:1px;background:var(--sr-play);content:""}
.sr-tl-playhead::after{position:absolute;top:0;left:-.375rem;border:.375rem solid transparent;border-top:.5rem solid var(--sr-play);border-bottom:0;content:""}
.sr-tl-hover{position:absolute;top:0;bottom:0;left:0;z-index:5;display:none;width:1px;background:color-mix(in srgb,var(--ui-text-primary) 40%,transparent);pointer-events:none}
.sr-tl-tip{position:absolute;top:1.75rem;left:.375rem;padding:.0625rem .375rem;border:1px solid var(--ui-stroke-secondary);border-radius:.2rem;background:var(--ui-bg-elevated,var(--sr-surface));color:var(--ui-text-primary);font-size:.625rem;font-variant-numeric:tabular-nums;white-space:nowrap}
.sr-tl-tip[data-flip=true]{right:.375rem;left:auto}
.sr-tl-map{position:relative;flex:none;height:.875rem;margin:.3125rem .5rem .4375rem 5.5rem;overflow:hidden;border-radius:.2rem;background:var(--ui-bg-tertiary);cursor:grab;touch-action:none}
.sr-tl-map[data-drag=true]{cursor:grabbing}
.sr-tl-map-seg{position:absolute;top:0;bottom:0;border-left:1px solid var(--sr-surface);background:color-mix(in srgb,var(--k) 60%,transparent)}
.sr-tl-map-view{position:absolute;top:0;bottom:0;box-sizing:border-box;border:1.5px solid var(--ui-text-primary);border-radius:.2rem;background:color-mix(in srgb,var(--ui-text-primary) 12%,transparent)}
.sr-tl-map-play{position:absolute;top:0;bottom:0;width:1.5px;margin-left:-.75px;background:var(--sr-play)}
.sr-tl-resize{position:absolute;top:-3px;right:0;left:0;z-index:8;height:6px;cursor:row-resize;touch-action:none}
.sr-tl-resize:hover{background:color-mix(in srgb,var(--ui-accent) 45%,transparent)}

/* Narrow panes: monitor, then the timeline, then the inspector, in one scroll. */
@container sr (max-width:899px){
.sr-ed{overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain}
.sr-ed-top{display:contents}
.sr-ed-stage{flex:none;order:1;padding:.5rem .5rem 0}
.sr-ed-monitor{flex:none;display:block;container-type:inline-size}
.sr-ed-monitor .sr-frame{--sr-cap:clamp(11rem,56.25cqw,60cqh)}
.sr-ed-dock{order:2;height:auto;max-height:none;margin-top:.5rem;border-bottom:1px solid var(--ui-stroke-secondary)}
.sr-ed-side{flex:none;order:3;margin:.5rem;overflow:visible}
.sr-ed-side-body{overflow:visible}
.sr-tl-body{grid-template-columns:3.75rem minmax(0,1fr);overflow-y:visible}
.sr-tl-head{padding:0 .375rem;letter-spacing:.04em}
.sr-tl-map{margin-left:4.25rem}
.sr-tl-resize,.sr-wide-badge,.sr-tl-zoom,.sr-tc-total{display:none}}
@container sr (max-width:520px){
.sr-tl-body{grid-template-columns:minmax(0,1fr)}
.sr-tl-heads{display:none}
.sr-tl-map{margin-left:.5rem}
.sr-tl-bar{gap:.375rem}}
@media (pointer:coarse){
.sr-page .sr-tl-btn{min-width:2.5rem;height:2.5rem}
.sr-page .sr-tl-note,.sr-page .sr-tl-block,.sr-page .sr-tl-clip,.sr-page .sr-tl-chapter{min-height:0}
.sr-tl-h-notes{height:2.25rem}.sr-tl-h-ruler{height:2rem}.sr-tl-h-chapters{height:1.75rem}.sr-tl-h-clips{height:2rem}
.sr-tl-note::before{inset:-.75rem}}
@media (prefers-reduced-motion:reduce){.sr-tl-note,.sr-card{transition:none}}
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
  partPrev: 'M18.41 16.59 13.82 12l4.59-4.59L17 6l-6 6 6 6zM6 6h2v12H6z',
  partNext: 'M5.59 7.41 10.18 12l-4.59 4.59L7 18l6-6-6-6zM16 6h2v12h-2z',
  zoomIn: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14zm.5-7H9v2H7v1h2v2h1v-2h2V9h-2z',
  zoomOut: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14zM7 9h5v1H7z',
  fit: 'M17 4h3c1.1 0 2 .9 2 2v2h-2V6h-3V4zM4 8V6h3V4H4c-1.1 0-2 .9-2 2v2h2zm16 8v2h-3v2h3c1.1 0 2-.9 2-2v-2h-2zM7 18H4v-2H2v2c0 1.1.9 2 2 2h3v-2zM18 8H6v8h12V8z',
  film: 'M18 3v2h-2V3H8v2H6V3H4v18h2v-2h2v2h8v-2h2v2h2V3h-2zM8 17H6v-2h2v2zm0-4H6v-2h2v2zm0-4H6V7h2v2zm10 8h-2v-2h2v2zm0-4h-2v-2h2v2zm0-4h-2V7h2v2z',
  noteAdd: 'M22 4c0-1.1-.9-2-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h14l4 4V4zm-5 7h-4v4h-2v-4H7V9h4V5h2v4h4v2z',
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
  controlsRef,
  embedded = false,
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
  const mediaKey = fileKey(rev)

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

  const lockLandscapeIfWide = useCallback((el) => {
    // Only once fullscreen is actually on: locking before then is refused,
    // and onLoadedMetadata is the retry for metadata arriving too late.
    if (isPhone() && el && el.videoWidth > el.videoHeight && document.fullscreenElement === containerRef.current) {
      window.screen?.orientation?.lock?.('landscape')?.catch?.(() => {})
    }
  }, [])

  const enterFullscreen = useCallback(() => {
    const hostEl = containerRef.current
    const el = mediaRef.current
    if (!hostEl) return
    if (hostEl.requestFullscreen) {
      Promise.resolve(hostEl.requestFullscreen())
        .then(() => {
          // Re-read the media: a switch made while the promise was pending
          // must not lock for the previous video. lockLandscapeIfWide also
          // requires this container to own fullscreen.
          lockLandscapeIfWide(mediaRef.current)
        })
        .catch(() => {
          if (document.fullscreenElement !== hostEl) setPseudoFullscreen(true)
        })
    } else if (el?.webkitEnterFullscreen) {
      // iPhone Safari: only the video element itself can go fullscreen.
      // UNTESTED in real WebKit — no WebKit runner in CI; stubbed only.
      try {
        el.webkitEnterFullscreen()
      } catch {
        // metadata not loaded yet; without playsInline, play() goes fullscreen itself
      }
    } else {
      setPseudoFullscreen(true)
    }
  }, [mediaRef, lockLandscapeIfWide])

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

  // The timeline drives the same transport as the player's own buttons.
  useEffect(() => {
    if (!controlsRef) return undefined
    controlsRef.current = { togglePlay, seekBy, seekExact, stepFrame }
    return () => {
      controlsRef.current = null
    }
  }, [controlsRef, togglePlay, seekBy, seekExact, stepFrame])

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
    } else if ((k === 't' || k === 'T') && !embedded) {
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
    className: 'sr-frame overflow-hidden rounded-lg border border-(--ui-stroke-secondary)',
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
                // Fullscreen may have started before the size was known; retry the lock now.
                lockLandscapeIfWide(el)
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
                  if (request.play !== false) el.play?.().catch?.(() => {})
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
          }, `${mediaKey}:${useHttpFallback ? 'http' : 'media'}:${reloadTick}`),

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
                    className: 'absolute inset-0 rounded',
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

              // Controls row: wraps so the fullscreen button stays reachable in a narrow pane.
              jsxs('div', {
                className: 'sr-ctrl-row flex flex-wrap items-center justify-between gap-2 text-white',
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
                      embedded
                        ? null
                        : jsx('button', {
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
        className: 'sr-foot flex flex-wrap items-center justify-between gap-2 border-t border-(--ui-stroke-secondary) px-3 py-1.5 text-[0.7rem] text-(--ui-text-secondary)',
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
            children: embedded
              ? 'Space play · ←/→ 5s · ,/. frame · ↑/↓ part · N note · P loop · +/− zoom'
              : 'Space/K play · ←/→ 5s · J/L 10s · ,/. frame · M mute · F full · T theater',
          }),
        ],
      }),
    ],
  })
}

// ───────────────────────────── Episode timeline ─────────────────────────────
// The cutting room: the cut in a monitor, its parts on a time-proportional
// track, the clips agents have published for those parts, and every timed
// review note. Read-only: nothing here moves or trims anything.

const TIMELINE_KEY = (project, episode, video) => ['plugin', PLUGIN_ID, 'timeline', project, episode, video || 'auto']
// Space before 0:00 and after the end, so the playhead never sits on an edge.
const TL_PAD = 12
// At full zoom one frame is this wide.
const TL_FRAME_PX = 10
const TL_TICK_PX = 84
const TL_SNAP_PX = 7
// [seconds between labelled ticks, minor ticks per labelled tick]
const TL_MAJOR_STEPS = [[0.5, 5], [1, 4], [2, 4], [5, 5], [10, 5], [15, 3], [30, 6], [60, 6], [120, 4], [300, 5], [600, 5], [1800, 6], [3600, 6]]
const TL_EMPTY = Object.freeze([])
const FILM_THUMB_W = 256
const FILM_MAX_FRAMES = 160
const FILM_MAX_QUEUE = 96
const DOCK_MIN_PX = 200
const DOCK_DEFAULT_PX = 272

const PART_KIND_NAMES = {
  intro: 'Intro',
  scene: 'Scene',
  card: 'Chapter card',
  bumper: 'Bumper',
  outro: 'Outro',
  chapter: 'Chapter',
  cut: 'Cut',
}
// A part of one of these kinds can have its own clip.
const CLIP_KINDS = new Set(['intro', 'scene', 'card', 'bumper', 'outro'])
// Any part can be given a clip; these are expected to get one.
const hasClipSlot = (part) => Boolean(part.clip) || CLIP_KINDS.has(part.kind)
const TIMING_SOURCE_LABELS = {
  'episode:parts': 'episode.json',
  'episode:chapters': 'episode.json chapters',
  'packaging:parts': 'packaging metadata',
  'packaging:chapters_file': 'render chapters file',
  'packaging:chapters': 'description chapters',
  none: 'none declared',
}

const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
const pad2 = (n) => String(n).padStart(2, '0')

function tlZoomToPps(zoom, fitPps, maxPps) {
  if (!(maxPps > fitPps)) return fitPps
  return fitPps * Math.pow(maxPps / fitPps, clamp(zoom, 0, 1))
}

// Ruler ticks for the visible span. Labelled ticks stay TL_TICK_PX apart;
// close in, the minor ticks are the frames themselves.
function tlTicks(from, to, pps, fps) {
  let [major, div] = TL_MAJOR_STEPS[TL_MAJOR_STEPS.length - 1]
  for (const step of TL_MAJOR_STEPS) {
    if (step[0] * pps >= TL_TICK_PX) {
      ;[major, div] = step
      break
    }
  }
  if (fps && major <= 1 && pps / fps >= 5) div = Math.max(1, Math.round(major * fps))
  while (div > 1 && (major / div) * pps < 5) div = div % 2 === 0 ? div / 2 : 1
  const minor = major / div
  const ticks = []
  const last = Math.ceil(to / minor)
  for (let i = Math.max(0, Math.floor(from / minor)); i <= last && ticks.length < 600; i += 1) {
    ticks.push({ time: i * minor, major: i % div === 0 })
  }
  return { major, minor, ticks }
}

// Index of the part on screen at `time`; -1 before the first part. Stamps and
// part starts are both in thousandths of a second; the rest is float noise.
function tlPartIndexAt(parts, time) {
  let index = -1
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].start_s <= time + 0.0001) index = i
    else break
  }
  return index
}

function tlSnap(time, points, tolerance) {
  let best = time
  let gap = tolerance
  for (const point of points) {
    const distance = Math.abs(point - time)
    if (distance <= gap) {
      best = point
      gap = distance
    }
  }
  return best
}

// Filmstrip frames are captured on a power-of-two grid of seconds, so a
// coarser zoom reuses the frames a finer one already has.
function tlSampleStep(seconds) {
  return Math.pow(2, clamp(Math.round(Math.log2(Math.max(seconds, 1e-3))), -3, 7))
}

// The playhead's position as SMPTE timecode, HH:MM:SS:FF. Always four fields,
// so the last one cannot be read as seconds. Without a frame rate: MM:SS.t
function fmtTimecode(seconds, fps) {
  const t = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  const rate = Number.isFinite(fps) && fps > 0 ? Math.round(fps) : 0
  if (!rate) {
    const whole = Math.floor(t)
    const head = whole >= 3600 ? `${Math.floor(whole / 3600)}:` : ''
    return `${head}${pad2(Math.floor((whole % 3600) / 60))}:${pad2(whole % 60)}.${Math.floor((t - whole) * 10 + 1e-6)}`
  }
  const frame = Math.floor(t * fps + 1e-6)
  const whole = Math.floor(frame / rate)
  return `${pad2(Math.floor(whole / 3600))}:${pad2(Math.floor((whole % 3600) / 60))}:${pad2(whole % 60)}:${pad2(frame % rate)}`
}

function fmtDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  const total = Math.floor(seconds + 1e-6)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  return h ? `${h}:${pad2(m)}:${pad2(total % 60)}` : `${m}:${pad2(total % 60)}`
}

function fmtRulerLabel(seconds, major) {
  const whole = Math.floor(seconds + 1e-6)
  const h = Math.floor(whole / 3600)
  const m = Math.floor((whole % 3600) / 60)
  const base = h ? `${h}:${pad2(m)}:${pad2(whole % 60)}` : `${m}:${pad2(whole % 60)}`
  return major < 1 ? `${base}.${Math.round((seconds - whole) * 10)}` : base
}

// This close to a part's end, the next part is a frame or two away.
const PART_END_SLACK = 0.04
const partEnd = (part, duration) => (Number.isFinite(part.end_s) ? part.end_s : Math.max(part.start_s, duration || 0))

// Frames of one video, captured through a second, silent <video> for the
// filmstrip. Decorative: any failure just leaves the blocks plain.
function createFrameCache(src, aspect) {
  const frames = new Map()
  const queue = []
  const $version = atom(0)
  const width = FILM_THUMB_W
  const height = Math.max(8, Math.round(width / (aspect > 0 ? aspect : 16 / 9)))
  let video = null
  let current = null
  let busy = false
  let dead = !src || typeof document === 'undefined'
  let disposed = false
  let watchdog = null
  let bumping = null
  const key = (time) => Math.round(time * 1000)

  const bump = () => {
    if (bumping !== null) return
    bumping = setTimeout(() => {
      bumping = null
      if (!disposed) $version.set($version.get() + 1)
    }, 80)
  }
  const fail = () => {
    dead = true
    busy = false
    queue.length = 0
  }
  const onSeeked = () => {
    if (disposed || current === null) return
    clearTimeout(watchdog)
    try {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (ctx && video.videoWidth) {
        ctx.drawImage(video, 0, 0, width, height)
        frames.set(current, canvas)
        while (frames.size > FILM_MAX_FRAMES) frames.delete(frames.keys().next().value)
        bump()
      }
    } catch {
      // this frame could not be decoded; the tile stays empty
    }
    current = null
    busy = false
    pump()
  }
  function pump() {
    if (busy || dead || disposed || !queue.length) return
    if (!video) {
      video = document.createElement('video')
      video.muted = true
      video.preload = 'auto'
      video.playsInline = true
      video.addEventListener('error', fail)
      video.addEventListener('seeked', onSeeked)
      video.addEventListener('loadedmetadata', pump)
      video.src = src
    }
    if (video.readyState < 1) return
    current = queue.pop()
    busy = true
    // A seek that never settles must not stall the frames behind it.
    watchdog = setTimeout(() => {
      current = null
      busy = false
      pump()
    }, 4000)
    try {
      const end = Number.isFinite(video.duration) ? Math.max(0, video.duration - 0.05) : Infinity
      video.currentTime = Math.min(current / 1000, end)
    } catch {
      fail()
    }
  }

  return {
    $version,
    width,
    height,
    request(time) {
      const k = key(time)
      if (dead || disposed || frames.has(k) || k === current) return
      const queued = queue.indexOf(k)
      if (queued >= 0) queue.splice(queued, 1)
      // Newest request first: it is the one on screen now.
      queue.push(k)
      if (queue.length > FILM_MAX_QUEUE) queue.shift()
      pump()
    },
    get(time) {
      return frames.get(key(time)) || null
    },
    // Closest captured frame within `tolerance` seconds: a stand-in while the exact one loads.
    nearest(time, tolerance) {
      const want = key(time)
      let best = null
      let gap = tolerance * 1000
      for (const [k, frame] of frames) {
        const distance = Math.abs(k - want)
        if (distance <= gap) {
          best = frame
          gap = distance
        }
      }
      return best
    },
    dispose() {
      disposed = true
      clearTimeout(watchdog)
      clearTimeout(bumping)
      queue.length = 0
      frames.clear()
      if (video) {
        video.removeEventListener('error', fail)
        video.removeEventListener('seeked', onSeeked)
        video.removeEventListener('loadedmetadata', pump)
        video.removeAttribute('src')
        try {
          video.load()
        } catch {
          // already torn down
        }
        video = null
      }
    },
  }
}

const TEXT_FIELD = 'input, textarea, select, [contenteditable]'

// Give the keyboard back to the transport: a click on the timeline or on a
// control must not leave a text field, or the control itself, holding Space.
function releaseTextFocus() {
  const active = typeof document !== 'undefined' ? document.activeElement : null
  if (active && active.matches?.(TEXT_FIELD)) active.blur()
}
function keepKeyboardOnTransport(ev) {
  const target = ev.target
  if (!target?.closest || target.closest(`[data-sr-player], ${TEXT_FIELD}`)) return
  if (!target.closest('button')) return
  ev.preventDefault()
  if (!target.closest('.sr-composer')) releaseTextFocus()
}

// Whether a key pressed on `target` is meant for this timeline. The host keeps
// inactive tabs mounted, hidden with `visibility`, and shows panes side by side:
// keys belong here only while it is on screen and nothing elsewhere has focus.
function keysAreFor(root, target) {
  if (!root?.isConnected || window.getComputedStyle(root).visibility === 'hidden') return false
  if (!target?.closest || target === document.body || target === document.documentElement) return true
  return (root.closest('.sr-page') || root).contains(target)
}

function decisionTone(decision) {
  return decision === 'approved' ? 'approved' : decision === 'feedback' ? 'feedback' : 'open'
}

// A thin strip of the cut's parts, for cards and chat.
function CutStrip({ strip, markerPct }) {
  if (!strip || strip.length < 2) return null
  return jsxs('div', {
    className: 'sr-strip',
    'aria-hidden': true,
    children: [
      strip.map((seg, i) =>
        jsx('i', { 'data-kind': seg.kind, style: { flexGrow: Math.max(0.001, (seg.end_s ?? seg.start_s) - seg.start_s) } }, i)
      ),
      Number.isFinite(markerPct) ? jsx('b', { style: { left: `${clamp(markerPct, 0, 100)}%` } }) : null,
    ],
  })
}

const TimelineRuler = memo(function TimelineRuler({ pps, fps, from, to, duration }) {
  const { major, ticks } = tlTicks(from, Math.min(to, duration), pps, fps)
  const lastLabel = duration - 40 / pps
  return jsx('div', {
    className: 'sr-tl-lane sr-tl-h-ruler sr-tl-ruler',
    'data-tl-ruler': true,
    children: ticks
      .filter((tick) => tick.time <= duration + 1e-6)
      .map((tick) =>
        jsxs(
          'span',
          {
            className: 'sr-tl-tick',
            'data-major': tick.major,
            style: { left: `${TL_PAD + tick.time * pps}px` },
            children: [
              tick.major && (tick.time <= lastLabel || tick.time === 0)
                ? jsx('span', { className: 'sr-tl-tick-label', children: fmtRulerLabel(tick.time, major) })
                : null,
            ],
          },
          Math.round(tick.time * 1000)
        )
      ),
  })
})

// Frames across one part block. Only the tiles in view exist.
function FilmTiles({ cache, part, end, pps, blockLeft, blockWidth, viewLeft, viewRight, tileW, tileH }) {
  useValue(cache.$version)
  const nodes = useRef(new Map())
  const span = Math.max(0, end - part.start_s)
  const tileDur = tileW / pps
  // Half a tile, so neighbouring tiles never round to the same frame.
  const step = tlSampleStep(tileDur / 2)
  const count = Math.max(1, Math.ceil(blockWidth / tileW))
  const first = clamp(Math.floor((viewLeft - blockLeft) / tileW) - 1, 0, count - 1)
  const last = clamp(Math.ceil((viewRight - blockLeft) / tileW) + 1, 0, count - 1)
  const tiles = []
  const onScreen = blockLeft + blockWidth > viewLeft - tileW && blockLeft < viewRight + tileW
  for (let i = first; onScreen && i <= last && tiles.length < 80; i += 1) {
    const centre = part.start_s + (i + 0.5) * tileDur
    // Stay inside the part: a tile must never show its neighbour's picture.
    const time = clamp(Math.round(centre / step) * step, part.start_s + Math.min(0.2, span / 2), Math.max(part.start_s, end - 0.1))
    tiles.push({ index: i, time })
  }

  useEffect(() => {
    for (const tile of tiles) {
      const node = nodes.current.get(tile.index)
      if (!node) continue
      const exact = cache.get(tile.time)
      if (!exact) cache.request(tile.time)
      const frame = exact || cache.nearest(tile.time, Math.max(step * 2, 1))
      // Resizing a canvas clears it, so its size is part of what was drawn.
      const stamp = frame ? `${tile.time}:${exact ? 1 : 0}:${node.width}x${node.height}` : ''
      if (!frame || node.dataset.drawn === stamp) continue
      try {
        const ctx = node.getContext('2d')
        if (ctx) {
          ctx.drawImage(frame, 0, 0, node.width, node.height)
          node.dataset.drawn = stamp
        }
      } catch {
        // drawing is best effort
      }
    }
  })

  const scale = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1
  return tiles.map((tile) =>
    jsx(
      'canvas',
      {
        ref: (node) => {
          if (node) nodes.current.set(tile.index, node)
          else nodes.current.delete(tile.index)
        },
        className: 'sr-tl-film',
        width: Math.round(tileW * scale),
        height: Math.round(tileH * scale),
        style: { left: `${tile.index * tileW}px`, width: `${tileW}px` },
      },
      tile.index
    )
  )
}

function TimelinePlayhead({ $clock, pps }) {
  const time = useValue($clock)
  return jsx('div', {
    className: 'sr-tl-playhead',
    'data-tl-playhead': true,
    style: { transform: `translateX(${TL_PAD + time * pps}px)` },
  })
}

function TimecodeReadout({ $clock, fps, duration }) {
  const time = useValue($clock)
  return jsxs('div', {
    className: 'sr-tc',
    role: 'timer',
    'aria-label': 'Playhead position',
    title: fps ? `Hours : minutes : seconds : frames, at ${Number(fps.toFixed(2))} fps` : 'Minutes : seconds',
    children: [
      jsx('span', { 'data-tl-timecode': true, children: fmtTimecode(time, fps) }),
      jsx('span', { className: 'sr-tc-dim sr-tc-total', children: ` / ${fmtDuration(duration) || '0:00'}` }),
    ],
  })
}

function MinimapPlayhead({ $clock, duration }) {
  const time = useValue($clock)
  return jsx('i', { className: 'sr-tl-map-play', style: { left: `${duration > 0 ? clamp((time / duration) * 100, 0, 100) : 0}%` } })
}

function TlButton({ label, shortcut, pressed, disabled, onClick, icon, text, className }) {
  return jsxs('button', {
    type: 'button',
    className: cn('sr-tl-btn', className),
    title: shortcut ? `${label} (${shortcut})` : label,
    'aria-label': label,
    'aria-pressed': pressed === undefined ? undefined : Boolean(pressed),
    disabled,
    onClick,
    children: [icon ? jsx(PlayerIcon, { path: icon, size: 16 }) : null, text ? jsx('span', { children: text }) : null],
  })
}

// The dock: transport, ruler, lanes and overview. It owns zoom and scroll;
// time itself lives in `$clock`, which only the small readouts subscribe to.
function TimelineDock({
  view,
  duration,
  $clock,
  playing,
  controls,
  selectedPartId,
  currentPartId,
  onSelectPart,
  onPlayPart,
  clipPartId,
  onOpenClip,
  activeNoteId,
  onSelectNote,
  loopPart,
  onToggleLoop,
  filmCache,
  filmOn,
  onToggleFilm,
  onAddNote,
  revealRef,
}) {
  const parts = view.parts || TL_EMPTY
  const chapters = view.chapters || TL_EMPTY
  const notes = view.notes || TL_EMPTY
  const fps = view.fps || null
  const scrollRef = useRef(null)
  const contentRef = useRef(null)
  const partsRef = useRef(null)
  const hoverRef = useRef(null)
  const tipRef = useRef(null)
  const anchorRef = useRef(null)
  const scrubbingRef = useRef(false)
  const scrollFrameRef = useRef(null)
  const [viewWidth, setViewWidth] = useState(0)
  const [laneHeight, setLaneHeight] = useState(56)
  const [scrollLeft, setScrollLeft] = useState(0)
  const [zoom, setZoom] = useState(0)

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return undefined
    const measure = () => {
      setViewWidth(el.clientWidth || 0)
      setLaneHeight(partsRef.current?.clientHeight || 56)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    if (partsRef.current) observer.observe(partsRef.current)
    return () => observer.disconnect()
  }, [])

  const width = viewWidth || 960
  const fitPps = duration > 0 ? Math.max(1e-4, (width - 2 * TL_PAD) / duration) : 1
  const maxPps = Math.max(fitPps, (fps || 30) * TL_FRAME_PX)
  const pps = tlZoomToPps(zoom, fitPps, maxPps)
  const contentWidth = Math.max(width, Math.ceil(duration * pps + 2 * TL_PAD))
  const zoomed = contentWidth > width + 1
  const viewFrom = Math.max(0, (scrollLeft - TL_PAD) / pps)
  const viewTo = (scrollLeft + width - TL_PAD) / pps

  const snapPoints = useMemo(() => {
    const points = [0, duration]
    for (const part of parts) points.push(part.start_s)
    for (const note of notes) points.push(note.time_s)
    return points
  }, [parts, notes, duration])

  const live = useRef({})
  live.current = { pps, zoom, duration, playing, snapPoints, parts, fps }

  const zoomTo = useCallback((next, anchorTime, anchorOffset) => {
    const state = live.current
    const target = clamp(next, 0, 1)
    if (target === state.zoom) return
    const el = scrollRef.current
    let time = anchorTime
    let offset = anchorOffset
    if (time === undefined && el) {
      // Keep the playhead where it is if it is in view, else the middle of the view.
      const head = TL_PAD + $clock.get() * state.pps - el.scrollLeft
      offset = head >= 0 && head <= el.clientWidth ? head : el.clientWidth / 2
      time = (el.scrollLeft + offset - TL_PAD) / state.pps
    }
    anchorRef.current = { time: clamp(time || 0, 0, state.duration), offset: offset || 0 }
    setZoom(target)
  }, [$clock])

  // After a zoom, put the anchored moment back under the pointer.
  useLayoutEffect(() => {
    const el = scrollRef.current
    const anchor = anchorRef.current
    if (!el || !anchor) return
    anchorRef.current = null
    el.scrollLeft = Math.max(0, TL_PAD + anchor.time * pps - anchor.offset)
    setScrollLeft(el.scrollLeft)
  }, [pps])

  const reveal = useCallback((time) => {
    const el = scrollRef.current
    if (!el) return
    const head = TL_PAD + time * live.current.pps
    if (head < el.scrollLeft + 8 || head > el.scrollLeft + el.clientWidth - 24) {
      el.scrollLeft = Math.max(0, head - el.clientWidth * 0.2)
    }
  }, [])

  // Follow the playhead while it plays, and after a jump made elsewhere.
  useEffect(
    () =>
      $clock.listen((time) => {
        if (scrubbingRef.current) return
        if (revealRef.current) {
          revealRef.current = false
          reveal(time)
        } else if (live.current.playing) reveal(time)
      }),
    [$clock, reveal, revealRef]
  )

  // Ctrl/⌘ + wheel zooms about the pointer. A plain wheel pans, but only
  // when the page itself has nowhere to scroll.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return undefined
    const onWheel = (ev) => {
      if (ev.ctrlKey || ev.metaKey) {
        ev.preventDefault()
        const offset = ev.clientX - el.getBoundingClientRect().left
        const state = live.current
        zoomTo(state.zoom - ev.deltaY * 0.003, (el.scrollLeft + offset - TL_PAD) / state.pps, offset)
        return
      }
      if (Math.abs(ev.deltaY) <= Math.abs(ev.deltaX) || el.scrollWidth <= el.clientWidth + 1) return
      const page = el.closest('.sr-ed')
      if (page && page.scrollHeight > page.clientHeight + 1) return
      ev.preventDefault()
      el.scrollLeft += ev.deltaY
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomTo])

  useEffect(() => {
    const onKey = (ev) => {
      if (ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.altKey) return
      const tag = (ev.target?.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || ev.target?.isContentEditable) return
      if (!keysAreFor(scrollRef.current, ev.target)) return
      if (ev.key === '=' || ev.key === '+') zoomTo(live.current.zoom + 0.12)
      else if (ev.key === '-' || ev.key === '_') zoomTo(live.current.zoom - 0.12)
      else if (ev.key === '\\' || ev.key === 'Z') zoomTo(0)
      else return
      ev.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoomTo])

  useEffect(() => () => {
    if (scrollFrameRef.current !== null) window.cancelAnimationFrame?.(scrollFrameRef.current)
  }, [])

  const onScroll = (ev) => {
    const left = ev.currentTarget.scrollLeft
    if (typeof window.requestAnimationFrame !== 'function') return setScrollLeft(left)
    if (scrollFrameRef.current !== null) return undefined
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = null
      if (scrollRef.current) setScrollLeft(scrollRef.current.scrollLeft)
    })
    return undefined
  }

  const timeAt = (clientX) => {
    const rect = contentRef.current?.getBoundingClientRect()
    if (!rect) return 0
    return clamp((clientX - rect.left - TL_PAD) / live.current.pps, 0, live.current.duration)
  }
  const snapped = (time, free) => (free ? time : tlSnap(time, live.current.snapPoints, TL_SNAP_PX / live.current.pps))

  const showHover = (ev) => {
    const line = hoverRef.current
    const tip = tipRef.current
    if (!line || !tip || !duration) return
    const time = timeAt(ev.clientX)
    const index = tlPartIndexAt(parts, time)
    line.style.display = 'block'
    line.style.transform = `translateX(${TL_PAD + time * pps}px)`
    tip.textContent = `${fmtTimecode(time, fps)}${index >= 0 ? ` · ${parts[index].label}` : ''}`
    // Flip the label to the left near the right edge of the view.
    tip.dataset.flip = String(TL_PAD + time * pps - scrollLeft > width - 110)
  }
  const hideHover = () => {
    if (hoverRef.current) hoverRef.current.style.display = 'none'
  }

  const onPointerDown = (ev) => {
    if (!duration || (ev.button !== undefined && ev.button !== 0)) return
    if (ev.target.closest?.('[data-tl-item]')) return
    ev.preventDefault()
    releaseTextFocus()
    scrubbingRef.current = true
    ev.currentTarget.setPointerCapture?.(ev.pointerId)
    controls.seek(snapped(timeAt(ev.clientX), ev.shiftKey), { scrub: true })
  }
  const onPointerMove = (ev) => {
    showHover(ev)
    if (scrubbingRef.current) controls.seek(snapped(timeAt(ev.clientX), ev.shiftKey), { scrub: true })
  }
  const endScrub = (ev) => {
    if (!scrubbingRef.current) return
    scrubbingRef.current = false
    ev.currentTarget.releasePointerCapture?.(ev.pointerId)
  }

  const onMapPointer = (ev) => {
    const el = scrollRef.current
    if (!el || !duration) return
    if (ev.type === 'pointerdown') {
      ev.preventDefault()
      ev.currentTarget.setPointerCapture?.(ev.pointerId)
      ev.currentTarget.dataset.drag = 'true'
    } else if (ev.currentTarget.dataset.drag !== 'true') return
    const rect = ev.currentTarget.getBoundingClientRect()
    const ratio = clamp((ev.clientX - rect.left) / Math.max(1, rect.width), 0, 1)
    el.scrollLeft = Math.max(0, TL_PAD + ratio * duration * pps - el.clientWidth / 2)
  }
  const endMapDrag = (ev) => {
    ev.currentTarget.dataset.drag = 'false'
    ev.currentTarget.releasePointerCapture?.(ev.pointerId)
  }

  const aspect = view.cut?.width && view.cut?.height ? view.cut.width / view.cut.height : 16 / 9
  // A block is inset 4px from each edge of its lane.
  const tileH = Math.max(24, laneHeight - 9)
  const tileW = Math.max(20, Math.round(tileH * aspect))
  const hasClipLane = parts.some(hasClipSlot)
  const stepLabel = fps ? 'frame' : '≈1/30 s'

  const partBlocks = useMemo(
    () =>
      parts.map((part) => {
        const end = partEnd(part, duration)
        const left = TL_PAD + part.start_s * pps
        return { part, end, left, width: Math.max(2, (end - part.start_s) * pps - 1) }
      }),
    [parts, pps, duration]
  )

  return jsxs('div', {
    className: 'sr-tl',
    'data-sr-timeline': true,
    children: [
      // Transport
      jsxs('div', {
        className: 'sr-tl-bar',
        role: 'toolbar',
        'aria-label': 'Timeline transport',
        children: [
          jsxs('div', {
            className: 'sr-tl-group',
            children: [
              jsx(TlButton, { label: 'Previous part', shortcut: '↑', icon: PLAYER_ICONS.partPrev, onClick: () => controls.goPart(-1), disabled: !parts.length }),
              jsx(TlButton, { label: `Back one ${stepLabel}`, shortcut: ',', icon: PLAYER_ICONS.stepBack, onClick: () => controls.step(-1), className: 'sr-fine-only' }),
              jsx(TlButton, {
                label: playing ? 'Pause' : 'Play',
                shortcut: 'Space',
                icon: playing ? PLAYER_ICONS.pause : PLAYER_ICONS.play,
                onClick: () => controls.togglePlay(),
                className: 'sr-tl-play',
              }),
              jsx(TlButton, { label: `Forward one ${stepLabel}`, shortcut: '.', icon: PLAYER_ICONS.stepForward, onClick: () => controls.step(1), className: 'sr-fine-only' }),
              jsx(TlButton, { label: 'Next part', shortcut: '↓', icon: PLAYER_ICONS.partNext, onClick: () => controls.goPart(1), disabled: !parts.length }),
            ],
          }),
          jsx(TimecodeReadout, { $clock, fps, duration }),
          jsxs('div', {
            className: 'sr-tl-group',
            children: [
              jsx(TlButton, { label: 'Loop the selected part', shortcut: 'P', icon: PLAYER_ICONS.loop, pressed: loopPart, onClick: onToggleLoop, disabled: !parts.length }),
              filmCache || !filmOn
                ? jsx(TlButton, { label: 'Filmstrip', icon: PLAYER_ICONS.film, pressed: filmOn, onClick: onToggleFilm, className: 'sr-fine-only' })
                : null,
            ],
          }),
          jsx('div', { className: 'sr-tl-spacer' }),
          jsxs('div', {
            className: 'sr-tl-group',
            children: [
              jsx(TlButton, { label: 'Zoom out', shortcut: '−', icon: PLAYER_ICONS.zoomOut, onClick: () => zoomTo(zoom - 0.12), disabled: zoom <= 0 }),
              jsx('input', {
                type: 'range',
                className: 'sr-tl-zoom sr-fine-only',
                min: 0,
                max: 1,
                step: 0.01,
                value: zoom,
                'aria-label': 'Timeline zoom',
                onChange: (ev) => zoomTo(Number(ev.target.value)),
              }),
              jsx(TlButton, { label: 'Zoom in', shortcut: '+', icon: PLAYER_ICONS.zoomIn, onClick: () => zoomTo(zoom + 0.12), disabled: zoom >= 1 }),
              jsx(TlButton, { label: 'Fit the whole cut', shortcut: '\\', icon: PLAYER_ICONS.fit, onClick: () => zoomTo(0), disabled: zoom <= 0 }),
            ],
          }),
          onAddNote
            ? jsx(TlButton, { label: 'Add a note at the playhead', shortcut: 'N', icon: PLAYER_ICONS.noteAdd, text: 'Note', onClick: onAddNote, className: 'sr-tl-accent' })
            : null,
        ],
      }),

      // Lanes
      jsxs('div', {
        className: 'sr-tl-body',
        children: [
          jsxs('div', {
            className: 'sr-tl-heads',
            'aria-hidden': true,
            children: [
              jsx('div', { className: 'sr-tl-head sr-tl-h-ruler', children: 'Time' }),
              chapters.length ? jsx('div', { className: 'sr-tl-head sr-tl-h-chapters', children: 'Chapters' }) : null,
              jsx('div', { className: 'sr-tl-head sr-tl-h-parts', children: 'Cut' }),
              hasClipLane ? jsx('div', { className: 'sr-tl-head sr-tl-h-clips', children: 'Clips' }) : null,
              jsx('div', { className: 'sr-tl-head sr-tl-h-notes', children: 'Notes' }),
            ],
          }),
          jsx('div', {
            ref: scrollRef,
            className: 'sr-tl-scroll',
            onScroll,
            children: jsxs('div', {
              ref: contentRef,
              className: 'sr-tl-content',
              style: { width: `${contentWidth}px` },
              onPointerDown,
              onPointerMove,
              onPointerUp: endScrub,
              onPointerCancel: endScrub,
              onLostPointerCapture: () => {
                scrubbingRef.current = false
              },
              onPointerLeave: hideHover,
              children: [
                jsx(TimelineRuler, { pps, fps, from: viewFrom, to: viewTo, duration }),

                chapters.length
                  ? jsx('div', {
                      className: 'sr-tl-lane sr-tl-h-chapters',
                      children: chapters.map((chapter, i) => {
                        const end = Number.isFinite(chapter.end_s) ? chapter.end_s : duration
                        return jsx(
                          'button',
                          {
                            type: 'button',
                            'data-tl-item': 'chapter',
                            className: 'sr-tl-chapter',
                            title: `${chapter.title} · ${fmtSeconds(chapter.start_s)}`,
                            style: { left: `${TL_PAD + chapter.start_s * pps}px`, width: `${Math.max(2, (end - chapter.start_s) * pps - 1)}px` },
                            onClick: () => controls.seek(chapter.start_s),
                            children: jsx('span', { children: chapter.title }),
                          },
                          i
                        )
                      }),
                    })
                  : null,

                jsx('div', {
                  ref: partsRef,
                  className: 'sr-tl-lane sr-tl-h-parts',
                  role: 'list',
                  'aria-label': 'Parts of the cut',
                  children: partBlocks.map(({ part, end, left, width: blockWidth }) =>
                    jsxs(
                      'button',
                      {
                        type: 'button',
                        role: 'listitem',
                        'data-tl-item': 'part',
                        'data-part': part.id,
                        'data-kind': part.kind,
                        'data-selected': part.id === selectedPartId,
                        'data-current': part.id === currentPartId,
                        'aria-current': part.id === selectedPartId ? 'true' : undefined,
                        'aria-label': `${part.label} ${part.title}, ${fmtSeconds(part.start_s)} to ${fmtSeconds(end)}`,
                        className: 'sr-tl-block',
                        title: `${part.label} · ${part.title}\n${fmtSeconds(part.start_s)} → ${fmtSeconds(end)} (${fmtDuration(end - part.start_s) || '0:00'})`,
                        style: { left: `${left}px`, width: `${blockWidth}px` },
                        onClick: () => onSelectPart(part),
                        onDoubleClick: () => onPlayPart(part),
                        children: [
                          filmCache && blockWidth > 20
                            ? jsx(FilmTiles, {
                                cache: filmCache,
                                part,
                                end,
                                pps,
                                blockLeft: left,
                                blockWidth,
                                viewLeft: scrollLeft,
                                viewRight: scrollLeft + width,
                                tileW,
                                tileH,
                              })
                            : null,
                          blockWidth > 46
                            ? jsxs('span', {
                                className: 'sr-tl-block-label',
                                children: [
                                  jsx('b', { children: part.label }),
                                  blockWidth > 96 ? jsx('span', { children: part.title }) : null,
                                ],
                              })
                            : null,
                          part.note_count > 0 && blockWidth > 64
                            ? jsx('span', { className: 'sr-tl-block-notes', children: String(part.note_count) })
                            : null,
                        ],
                      },
                      part.id
                    )
                  ),
                }),

                hasClipLane
                  ? jsx('div', {
                      className: 'sr-tl-lane sr-tl-h-clips',
                      children: partBlocks.map(({ part, left, width: blockWidth }) => {
                        if (!hasClipSlot(part)) return null
                        const style = { left: `${left}px`, width: `${blockWidth}px` }
                        if (!part.clip) {
                          return blockWidth > 10
                            ? jsx(
                                'span',
                                {
                                  className: 'sr-tl-clip',
                                  'data-state': 'empty',
                                  title: `No clip published for ${part.label} yet: this part plays from the cut`,
                                  style,
                                  children: blockWidth > 70 ? 'no clip' : null,
                                },
                                part.id
                              )
                            : null
                        }
                        return jsxs(
                          'button',
                          {
                            type: 'button',
                            'data-tl-item': 'clip',
                            'data-kind': part.kind,
                            'data-state': 'loaded',
                            'data-review': decisionTone(decisionState(part.clip)),
                            'data-active': part.id === clipPartId,
                            className: 'sr-tl-clip',
                            title: `${part.clip.title} · ${part.clip.latest_revision} · ${decisionLabel(decisionState(part.clip))}\nClick to play this clip in the monitor`,
                            'aria-label': `Clip for ${part.label}: ${part.clip.title} ${part.clip.latest_revision}`,
                            style,
                            onClick: () => onOpenClip(part),
                            children: [
                              jsx('i', { className: 'sr-tl-dot' }),
                              blockWidth > 34 ? jsx('b', { children: part.clip.latest_revision }) : null,
                              blockWidth > 120 ? jsx('span', { children: part.clip.title }) : null,
                            ],
                          },
                          part.id
                        )
                      }),
                    })
                  : null,

                jsx('div', {
                  className: 'sr-tl-lane sr-tl-h-notes',
                  children: notes
                    .filter((note) => note.time_s <= duration + END_TOLERANCE_SECONDS)
                    .map((note) =>
                      jsx(
                        'button',
                        {
                          type: 'button',
                          'data-tl-item': 'note',
                          'data-decision': note.decision,
                          'data-on-cut': note.on_cut,
                          'data-active': note.id === activeNoteId,
                          className: 'sr-tl-note',
                          title: `${fmtSeconds(note.time_s)} · ${note.reviewer}${note.on_cut ? '' : ` · on ${note.revision}`}\n${note.note || decisionLabel(note.decision)}`,
                          'aria-label': `Note at ${fmtSeconds(note.time_s)}: ${note.note || note.decision}`,
                          style: { left: `${TL_PAD + Math.min(note.time_s, duration) * pps}px` },
                          disabled: !canOpenNote(note),
                          onClick: () => onSelectNote(note),
                        },
                        note.id
                      )
                    ),
                }),

                jsx('div', {
                  ref: hoverRef,
                  className: 'sr-tl-hover',
                  children: jsx('span', { ref: tipRef, className: 'sr-tl-tip' }),
                }),
                jsx(TimelinePlayhead, { $clock, pps }),
              ],
            }),
          }),
        ],
      }),

      // Overview: the whole cut, and the window the lanes are showing.
      zoomed
        ? jsxs('div', {
            className: 'sr-tl-map',
            title: 'Drag to move along the cut',
            onPointerDown: onMapPointer,
            onPointerMove: onMapPointer,
            onPointerUp: endMapDrag,
            onPointerCancel: endMapDrag,
            children: [
              parts.map((part) =>
                jsx(
                  'i',
                  {
                    className: 'sr-tl-map-seg',
                    'data-kind': part.kind,
                    style: {
                      left: `${(part.start_s / duration) * 100}%`,
                      width: `${((partEnd(part, duration) - part.start_s) / duration) * 100}%`,
                    },
                  },
                  part.id
                )
              ),
              jsx('i', {
                className: 'sr-tl-map-view',
                style: {
                  left: `${clamp((viewFrom / duration) * 100, 0, 100)}%`,
                  width: `${clamp(((Math.min(viewTo, duration) - viewFrom) / duration) * 100, 1, 100)}%`,
                },
              }),
              jsx(MinimapPlayhead, { $clock, duration }),
            ],
          })
        : null,
    ],
  })
}

function PartChip({ part }) {
  return jsx('span', { className: 'sr-chip', 'data-kind': part.kind, children: part.label })
}

function KeyValues({ rows }) {
  return jsx('dl', {
    className: 'sr-kv',
    children: rows
      .filter((row) => row && row[1] !== null && row[1] !== undefined && row[1] !== '')
      .map(([label, value]) => jsxs(Fragment, { children: [jsx('dt', { children: label }), jsx('dd', { children: value })] }, label)),
  })
}

function AssetRow({ asset, icon, hint, onOpen }) {
  return jsxs('button', {
    type: 'button',
    className: 'sr-row',
    onClick: () => onOpen(asset.asset_id, asset.latest_id),
    title: 'Open in review',
    children: [
      jsx(Codicon, { name: icon, size: '0.8rem', className: 'shrink-0 text-(--ui-text-tertiary)' }),
      jsx('span', { className: 'min-w-0 flex-1 truncate', children: asset.title }),
      jsx('span', { className: 'sr-row-meta', children: hint || asset.latest_revision }),
      jsx('i', { className: 'sr-tl-dot', 'data-review': decisionTone(decisionState(asset)) }),
    ],
  })
}

const canOpenNote = (note) => note.on_cut || note.playable !== false
const noteWhere = (note) =>
  note.on_cut ? 'Jump to this moment' : canOpenNote(note) ? `Open ${note.revision} at this moment` : `${note.revision || 'That revision'} was replaced on disk after this note`

function PartInspector({ view, part, pinned, duration, clipRev, onUnpin, onPlayPart, onOpenClip, onBackToCut, onOpenAsset, onSelectNote, loopPart, onToggleLoop }) {
  if (!part) {
    return jsx('p', { className: 'sr-muted', children: 'Play the cut or pick a part on the timeline to inspect it.' })
  }
  const fps = view.fps
  const end = partEnd(part, duration)
  const notes = (view.notes || TL_EMPTY).filter((note) => note.part_id === part.id)
  const canClip = hasClipSlot(part)
  const brief = [
    `Screening Room · ${view.code} · ${part.label} "${part.title}" (${fmtSeconds(part.start_s)}–${fmtSeconds(end)})`,
    view.cut
      ? `::screening{project="${view.project_id}" episode="${view.episode_id}" asset="${view.cut.asset_id}" video="${view.cut.video_id}" t="${part.start_s}"}`
      : '',
  ]
    .filter(Boolean)
    .join('\n')

  return jsxs(Fragment, {
    children: [
      jsxs('div', {
        className: 'space-y-1',
        children: [
          jsxs('div', {
            className: 'flex items-center gap-2',
            children: [
              jsx(PartChip, { part }),
              jsx('span', { className: 'sr-muted', children: PART_KIND_NAMES[part.kind] || 'Part' }),
              jsx('span', { className: 'flex-1' }),
              pinned
                ? jsx(Button, { variant: 'text', size: 'xs', onClick: onUnpin, title: 'Follow the playhead again (Esc)', children: 'Unpin' })
                : jsx('span', { className: 'sr-muted', children: 'at playhead' }),
            ],
          }),
          jsx('h3', { className: 'sr-ed-title', children: part.title }),
          part.chapter && part.chapter !== part.title ? jsx('p', { className: 'sr-muted', children: part.chapter }) : null,
        ],
      }),
      jsx(KeyValues, {
        rows: [
          ['In', fmtSeconds(part.start_s)],
          ['Out', fmtSeconds(end)],
          ['Length', `${fmtDuration(end - part.start_s) || '0:00'}${fps ? ` · ${Math.max(0, Math.round((end - part.start_s) * fps))} frames` : ''}`],
        ],
      }),
      jsxs('div', {
        className: 'flex flex-wrap gap-1.5',
        children: [
          jsxs(Button, { size: 'sm', variant: 'secondary', onClick: () => onPlayPart(part), children: [jsx(Codicon, { name: 'play', size: '0.75rem' }), jsx('span', { children: 'Play part' })] }),
          jsxs(Button, {
            size: 'sm',
            variant: loopPart ? 'default' : 'outline',
            onClick: () => onToggleLoop(part),
            'aria-pressed': loopPart,
            children: [jsx(Codicon, { name: 'sync', size: '0.75rem' }), jsx('span', { children: 'Loop' })],
          }),
          jsx(CopyButton, { text: brief, label: 'Copy for agent', showLabel: true, buttonVariant: 'outline', buttonSize: 'sm' }),
        ],
      }),

      canClip
        ? jsxs('section', {
            className: 'sr-sec',
            children: [
              jsx('h4', { className: 'sr-sec-title', children: 'Clip' }),
              part.clip
                ? jsxs(Fragment, {
                    children: [
                      jsxs('div', {
                        className: 'sr-clipcard',
                        'data-kind': part.kind,
                        children: [
                          jsxs('div', {
                            className: 'flex items-center justify-between gap-2',
                            children: [
                              jsx('span', { className: 'min-w-0 truncate text-xs font-medium text-(--ui-text-primary)', children: part.clip.title }),
                              jsx(Badge, { variant: decisionVariant(decisionState(part.clip)), size: 'xs', children: decisionLabel(decisionState(part.clip)) }),
                            ],
                          }),
                          jsx('div', {
                            className: 'flex flex-wrap gap-1',
                            children: part.clip.revisions.map((rev) =>
                              jsx(
                                Button,
                                {
                                  size: 'xs',
                                  variant: clipRev && clipRev.id === rev.id ? 'default' : 'chip',
                                  title: `Play ${rev.revision} in the monitor${rev.duration_s ? ` · ${fmtDuration(rev.duration_s)}` : ''}`,
                                  onClick: () => onOpenClip(part, rev.id),
                                  children: rev.revision,
                                },
                                rev.id
                              )
                            ),
                          }),
                          jsxs('div', {
                            className: 'flex flex-wrap gap-1.5',
                            children: [
                              clipRev
                                ? jsx(Button, { size: 'xs', variant: 'secondary', onClick: onBackToCut, children: 'Back to the cut' })
                                : jsx(Button, { size: 'xs', variant: 'secondary', onClick: () => onOpenClip(part), children: 'Play clip' }),
                              jsx(Button, { size: 'xs', variant: 'outline', onClick: () => onOpenAsset(part.clip.asset_id, clipRev?.id || part.clip.latest_id), children: 'Review clip' }),
                            ],
                          }),
                        ],
                      }),
                    ],
                  })
                : jsxs('div', {
                    className: 'sr-clipcard',
                    'data-state': 'empty',
                    children: [
                      jsx('p', { className: 'sr-muted', children: 'No clip published for this part yet. It plays from the cut.' }),
                      jsx(CopyButton, {
                        text: `screening_publish_asset(source_path="…", project_id="${view.project_id}", episode_id="${view.episode_id}", part="${part.id}")`,
                        label: 'Copy publish call',
                        showLabel: true,
                        buttonVariant: 'ghost',
                        buttonSize: 'xs',
                      }),
                    ],
                  }),
            ],
          })
        : null,

      part.related?.length || part.stills?.length
        ? jsxs('section', {
            className: 'sr-sec',
            children: [
              jsx('h4', { className: 'sr-sec-title', children: 'Takes and stills' }),
              jsxs('div', {
                className: 'sr-rows',
                children: [
                  (part.related || TL_EMPTY).map((asset) =>
                    jsx(AssetRow, { asset, icon: 'play-circle', hint: `${asset.latest_revision}${asset.duration_s ? ` · ${fmtDuration(asset.duration_s)}` : ''}`, onOpen: onOpenAsset }, asset.asset_id)
                  ),
                  (part.stills || TL_EMPTY).map((asset) => jsx(AssetRow, { asset, icon: 'file-media', onOpen: onOpenAsset }, asset.asset_id)),
                ],
              }),
            ],
          })
        : null,

      part.cards?.length
        ? jsxs('section', {
            className: 'sr-sec',
            children: [
              jsx('h4', { className: 'sr-sec-title', children: 'Kanban cards' }),
              jsx('div', {
                className: 'sr-rows',
                children: part.cards.map((card) =>
                  jsxs(
                    'button',
                    {
                      type: 'button',
                      className: 'sr-row',
                      title: card.assignee ? `${card.title} · ${card.assignee}` : card.title,
                      onClick: () => host.navigate('/kanban'),
                      children: [
                        jsx(Codicon, { name: 'project', size: '0.8rem', className: 'shrink-0 text-(--ui-text-tertiary)' }),
                        jsx('span', { className: 'min-w-0 flex-1 truncate', children: card.title }),
                        jsx(Badge, { variant: kanbanStatusTone(card.status), size: 'xs', children: card.status }),
                      ],
                    },
                    card.id
                  )
                ),
              }),
            ],
          })
        : null,

      jsxs('section', {
        className: 'sr-sec',
        children: [
          jsx('h4', { className: 'sr-sec-title', children: `Notes on this part (${notes.length})` }),
          notes.length
            ? jsx('div', {
                className: 'sr-rows',
                children: notes.map((note) =>
                  jsxs(
                    'button',
                    {
                      type: 'button',
                      className: 'sr-row',
                      onClick: () => onSelectNote(note),
                      children: [
                        jsx('i', { className: 'sr-tl-dot', 'data-review': decisionTone(note.decision) }),
                        jsx('span', { className: 'sr-row-meta', children: fmtSeconds(note.time_s) }),
                        jsx('span', { className: 'min-w-0 flex-1 line-clamp-2', children: note.note || decisionLabel(note.decision) }),
                      ],
                    },
                    note.id
                  )
                ),
              })
            : jsx('p', { className: 'sr-muted', children: 'None yet. Press N to add one at the playhead.' }),
        ],
      }),
    ],
  })
}

function NotesInspector({ view, composer, activeNoteId, onSelectNote }) {
  const notes = view.notes || TL_EMPTY
  const general = view.general_notes || TL_EMPTY
  const parts = view.parts || TL_EMPTY
  const labelOf = (id) => parts.find((part) => part.id === id)
  const listRef = useRef(null)

  useEffect(() => {
    if (activeNoteId === null) return
    const node = listRef.current?.querySelector(`[data-note="${activeNoteId}"]`)
    node?.scrollIntoView?.({ block: 'nearest' })
  }, [activeNoteId])

  return jsxs(Fragment, {
    children: [
      composer,
      jsxs('section', {
        className: 'sr-sec',
        ref: listRef,
        children: [
          jsx('h4', { className: 'sr-sec-title', children: `On the timeline (${notes.length})` }),
          notes.length === 0
            ? jsx('p', { className: 'sr-muted', children: 'No timed notes yet. Pause where something is off and press N.' })
            : notes.map((note) => {
                const part = labelOf(note.part_id)
                return jsxs(
                  'div',
                  {
                    className: 'sr-note',
                    'data-note': note.id,
                    'data-active': note.id === activeNoteId,
                    'data-decision': note.decision,
                    children: [
                      jsxs('div', {
                        className: 'flex flex-wrap items-center gap-1.5',
                        children: [
                          jsx(Button, {
                            variant: 'chip',
                            size: 'xs',
                            title: noteWhere(note),
                            disabled: !canOpenNote(note),
                            onClick: () => onSelectNote(note),
                            children: fmtSeconds(note.time_s),
                          }),
                          part ? jsx(PartChip, { part }) : null,
                          jsx(Badge, { variant: decisionVariant(note.decision), size: 'xs', children: decisionLabel(note.decision) }),
                          note.on_cut ? null : jsx(Badge, { variant: 'outline', size: 'xs', children: `on ${note.revision || 'an older cut'}` }),
                        ],
                      }),
                      note.note ? jsx('p', { className: 'sr-note-text', children: note.note }) : null,
                      jsx('span', { className: 'sr-muted', children: `${note.reviewer} · ${formatRelative(note.created_utc)}` }),
                    ],
                  },
                  note.id
                )
              }),
        ],
      }),
      general.length
        ? jsxs('section', {
            className: 'sr-sec',
            children: [
              jsx('h4', { className: 'sr-sec-title', children: `Untimed (${general.length})` }),
              general.map((note) =>
                jsxs(
                  'div',
                  {
                    className: 'sr-note',
                    'data-decision': note.decision,
                    children: [
                      jsxs('div', {
                        className: 'flex flex-wrap items-center gap-1.5',
                        children: [
                          jsx(Badge, { variant: decisionVariant(note.decision), size: 'xs', children: decisionLabel(note.decision) }),
                          note.on_cut ? null : jsx(Badge, { variant: 'outline', size: 'xs', children: `on ${note.revision || 'an older cut'}` }),
                        ],
                      }),
                      jsx('p', { className: 'sr-note-text', children: note.note }),
                      jsx('span', { className: 'sr-muted', children: `${note.reviewer} · ${formatRelative(note.created_utc)}` }),
                    ],
                  },
                  note.id
                )
              ),
            ],
          })
        : null,
    ],
  })
}

function CutInspector({ view, duration, cutRev, onPickCut, onOpenAsset }) {
  const cut = view.cut
  const [noteOpen, setNoteOpen] = useState(false)
  if (!cut) return jsx('p', { className: 'sr-muted', children: 'No video has been published to this episode yet.' })
  const asset = (view.cuts || TL_EMPTY).find((item) => item.asset_id === cut.asset_id)
  const others = (view.cuts || TL_EMPTY).filter((item) => item.asset_id !== cut.asset_id)
  const timing = view.timing || {}
  const directive = `::screening{project="${view.project_id}" episode="${view.episode_id}" asset="${cut.asset_id}" video="${cut.video_id}"}`
  return jsxs(Fragment, {
    children: [
      jsxs('div', {
        className: 'space-y-1',
        children: [
          jsxs('div', {
            className: 'flex items-center justify-between gap-2',
            children: [
              jsx('h3', { className: 'sr-ed-title', children: cut.asset_title }),
              jsx(Badge, { variant: decisionVariant(decisionState(cut)), size: 'xs', children: decisionLabel(decisionState(cut)) }),
            ],
          }),
          cut.note && cut.note !== 'Ready for review.'
            ? jsxs(Fragment, {
                children: [
                  jsx('p', { className: cn('sr-note-text', !noteOpen && 'sr-clamp'), children: cut.note }),
                  cut.note.length > 160
                    ? jsx(Button, {
                        variant: 'text',
                        size: 'xs',
                        'aria-expanded': noteOpen,
                        onClick: () => setNoteOpen((open) => !open),
                        children: noteOpen ? 'Show less' : 'Show all',
                      })
                    : null,
                ],
              })
            : null,
        ],
      }),
      asset && asset.revisions.length > 1
        ? jsxs('section', {
            className: 'sr-sec',
            children: [
              jsx('h4', { className: 'sr-sec-title', children: `Revisions (${asset.revisions.length})` }),
              jsx('div', {
                className: 'flex flex-wrap gap-1',
                children: asset.revisions.map((rev) =>
                  jsxs(
                    Button,
                    {
                      size: 'xs',
                      variant: rev.id === cut.video_id ? 'default' : 'chip',
                      title: `Lay out ${rev.revision} on the timeline${rev.duration_s ? ` · ${fmtDuration(rev.duration_s)}` : ''}`,
                      onClick: () => onPickCut(rev.id),
                      children: [
                        jsx('span', { children: rev.revision }),
                        rev.review || rev.review_state ? jsx('i', { className: 'sr-tl-dot', 'data-review': decisionTone(decisionState(rev)) }) : null,
                      ],
                    },
                    rev.id
                  )
                ),
              }),
            ],
          })
        : null,
      jsx(KeyValues, {
        rows: [
          ['File', cut.filename],
          ['Length', `${fmtDuration(duration) || '—'}${view.frames ? ` · ${view.frames} frames` : ''}`],
          ['Picture', cut.width && cut.height ? `${cut.width}×${cut.height}${view.fps ? ` · ${Number(view.fps.toFixed(2))} fps` : ''}` : null],
          ['Size', fmtBytes(cut.size)],
          ['Updated', formatUpdatedAt(cut.modified)],
          ['Parts from', TIMING_SOURCE_LABELS[timing.source] || timing.source || '—'],
        ],
      }),
      timing.matches_cut === false
        ? jsx('p', {
            className: 'sr-warnbox',
            role: 'status',
            children: `The part timings were written for a ${fmtDuration(timing.declared_duration_s)} cut and this file is ${fmtDuration(duration)}. Starts may be off.`,
          })
        : null,
      jsxs('div', {
        className: 'flex flex-wrap gap-1.5',
        children: [
          jsx(Button, { size: 'sm', variant: 'secondary', onClick: () => onOpenAsset(cut.asset_id, cut.video_id), children: 'Open in review' }),
          jsx(CopyButton, { text: directive, label: t('copyDirective'), showLabel: true, buttonVariant: 'outline', buttonSize: 'sm' }),
          cutRev?.file_path && _downloadFile
            ? jsx(Button, { size: 'sm', variant: 'outline', onClick: () => _downloadFile(cutRev.file_path, cutRev.filename), children: t('saveFile') })
            : null,
        ],
      }),
      others.length
        ? jsxs('section', {
            className: 'sr-sec',
            children: [
              jsx('h4', { className: 'sr-sec-title', children: 'Lay out another video' }),
              jsx('div', {
                className: 'sr-rows',
                children: others.map((item) =>
                  jsxs(
                    'button',
                    {
                      type: 'button',
                      className: 'sr-row',
                      title: 'Use this video as the cut on the timeline',
                      onClick: () => onPickCut(item.latest_id),
                      children: [
                        jsx(Codicon, { name: 'play-circle', size: '0.8rem', className: 'shrink-0 text-(--ui-text-tertiary)' }),
                        jsx('span', { className: 'min-w-0 flex-1 truncate', children: item.title }),
                        jsx('span', { className: 'sr-row-meta', children: `${item.latest_revision}${item.duration_s ? ` · ${fmtDuration(item.duration_s)}` : ''}` }),
                      ],
                    },
                    item.asset_id
                  )
                ),
              }),
            ],
          })
        : null,
    ],
  })
}

function TimelineWorkspace({ episode, defaultReviewer, onOpenAsset, onShowAssets, onMutated }) {
  const connectionId = useValue(host.state.connectionId)
  const profile = useValue(host.state.profile)
  const pendingSeek = useValue($timelineSeek)
  const queryClient = useQueryClient()
  const inScope = (request) => Boolean(request) && request.project === episode.project_id && request.episode === episode.episode_id
  // The revision on the timeline. Null only until the first answer names it.
  const [cutVideoId, setCutVideoId] = useState(() => (inScope(pendingSeek) && pendingSeek.video) || null)

  const { data: view, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: TIMELINE_KEY(episode.project_id, episode.episode_id, cutVideoId),
    queryFn: () =>
      api(
        `/timeline?project=${encodeURIComponent(episode.project_id)}&episode=${encodeURIComponent(episode.episode_id)}` +
          (cutVideoId ? `&video=${encodeURIComponent(cutVideoId)}` : '')
      ),
    staleTime: 5_000,
    // Switching the cut keeps the old layout on screen until the new one lands.
    placeholderData: (previous) => previous,
  })

  const $clock = useMemo(() => atom(0), [])
  const rootRef = useRef(null)
  const mediaRef = useRef(null)
  const controlsRef = useRef(null)
  const seekRequestRef = useRef(null)
  const revealRef = useRef(false)
  const stopRef = useRef(null) // { start, end, entered } while one part plays on its own
  const clipTimeRef = useRef(null) // { key, time } where the clip on the monitor was a moment ago
  const [slotEnded, setSlotEnded] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [mediaDuration, setMediaDuration] = useState(0)
  const [selectedPartId, setSelectedPartId] = useState(null)
  const [currentPartId, setCurrentPartId] = useState(null)
  const [clipSource, setClipSource] = useState(null)
  const [loopPart, setLoopPart] = useState(false)
  const [tab, setTab] = useState('part')
  const [activeNoteId, setActiveNoteId] = useState(null)
  const [fallbackKey, setFallbackKey] = useState(null)
  const [filmOn, setFilmOn] = useState(() => Boolean(_ctx?.storage?.get('filmstrip', !isTouch())))
  const [dockHeight, setDockHeight] = useState(() => Number(_ctx?.storage?.get('dockHeight', DOCK_DEFAULT_PX)) || DOCK_DEFAULT_PX)
  const [reviewer, setReviewer] = useState(() => _ctx?.storage?.get('reviewer', defaultReviewer || 'owner') || defaultReviewer || 'owner')
  const [formError, setFormError] = useState('')
  const [savedKey, setSavedKey] = useState(null)
  // The file the review on screen is about: { video_id, file }.
  const [subject, setSubject] = useState(null)

  const parts = view?.parts || TL_EMPTY
  const cut = view?.cut || null
  const cutKey = cut ? fileKey({ id: cut.video_id, version: cut.version, fingerprint: cut.fingerprint }) : ''
  const draft = useDraft(cut ? reviewDraftKey(cut.asset_id, subject?.video_id === cut.video_id ? subject.file : cutKey) : '')
  const { note, stamp, setNote, setStamp } = draft
  useEffect(() => setFormError(''), [draft.key])
  const cutRev = useMemo(
    () =>
      cut
        ? {
            id: cut.video_id,
            version: cut.version,
            fingerprint: cut.fingerprint,
            revision: cut.revision,
            title: cut.asset_title,
            filename: cut.filename,
            file_path: cut.file_path,
            media_type: cut.media_type,
            size: cut.size,
            modified: cut.modified,
            review: cut.review,
          }
        : null,
    // The cut object is rebuilt on every fetch; its identity is the file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cutKey]
  )
  const clipPart = clipSource ? parts.find((part) => part.id === clipSource.partId && part.clip) || null : null
  const clipRev = clipPart ? clipPart.clip.revisions.find((rev) => rev.id === clipSource.revId) || clipPart.clip.revisions[0] : null
  const monitorRev = clipRev || cutRev
  const mediaKey = fileKey(monitorRev)
  const useHttpFallback = fallbackKey !== null && fallbackKey === mediaKey
  const src = monitorRev ? mediaStreamSrc(monitorRev, connectionId, profile, useHttpFallback) : ''
  const duration = view?.duration_s || mediaDuration || 0
  const selectedPart = parts.find((part) => part.id === selectedPartId) || null
  const currentPart = parts.find((part) => part.id === currentPartId) || null
  const inspected = selectedPart || currentPart

  const live = useRef({})
  live.current = { parts, duration, clipPart: clipRev ? clipPart : null, loopPart, loopTarget: selectedPart, cutKey, clipKey: clipRev ? mediaKey : '', mediaDuration, fps: view?.fps || null }

  // Stay on the revision that opened. A newer one is offered, never swapped in:
  // a note or an approval must be about the file the reviewer has been watching.
  useEffect(() => {
    if (!cut || cutVideoId !== null || (inScope(pendingSeek) && pendingSeek.video)) return
    if (isFetching && stamp === null && !note) return
    queryClient.setQueryData?.(TIMELINE_KEY(episode.project_id, episode.episode_id, cut.video_id), view)
    setCutVideoId(cut.video_id)
  }, [cut, cutVideoId, isFetching, stamp, note, pendingSeek])
  useEffect(() => {
    if (!cut || subject?.video_id === cut.video_id) return
    if (subject) $clock.set(0) // a moment in the other file
    setMediaDuration(0)
    setSubject({ video_id: cut.video_id, file: cutKey })
  }, [cut?.video_id])
  // The same revision was overwritten on disk since it was opened.
  const replaced = Boolean(cut && subject && subject.video_id === cut.video_id && subject.file !== cutKey)
  const newer = view?.main && cut && view.main.video_id !== cut.video_id ? view.main : null

  // One clock for the whole workspace, read from whichever element the
  // monitor is showing. Polled, so a retried or replaced <video> is followed
  // without rewiring listeners.
  useEffect(() => {
    const request = typeof window.requestAnimationFrame === 'function' ? (fn) => window.requestAnimationFrame(fn) : (fn) => setTimeout(fn, 50)
    const cancel = typeof window.cancelAnimationFrame === 'function' ? (id) => window.cancelAnimationFrame(id) : (id) => clearTimeout(id)
    let handle = null
    let wasPlaying = null
    let lastPart
    const tick = () => {
      const el = mediaRef.current
      const state = live.current
      // A video that is still loading reads 0:00; the playhead stays where it was put.
      if (el && el.readyState >= 1) {
        const local = Number.isFinite(el.currentTime) ? el.currentTime : 0
        let time = local
        if (state.clipPart) {
          // The cut leaves this clip at the end of its slot, so playback stops
          // there. Playing on shows the rest; the playhead waits in the slot.
          const slot = Math.max(0, partEnd(state.clipPart, state.duration) - state.clipPart.start_s - PART_END_SLACK)
          const last = clipTimeRef.current?.key === state.clipKey ? clipTimeRef.current.time : null
          clipTimeRef.current = { key: state.clipKey, time: local }
          if (!el.paused && local >= slot && el.duration > slot + 4 * PART_END_SLACK) {
            const reached = last !== null && last < slot && local - last < 1
            if (reached) el.pause()
            setSlotEnded(reached)
          } else if (local < slot) setSlotEnded(false)
          time = state.clipPart.start_s + Math.min(slot, local)
        }
        else {
          const target = state.loopPart && !el.paused ? state.loopTarget : null
          if (target) {
            const end = partEnd(target, state.duration)
            if (time >= end - PART_END_SLACK || time < target.start_s - 0.25) {
              el.currentTime = target.start_s
              time = target.start_s
            }
          }
          const stop = stopRef.current
          if (stop && !el.paused) {
            const past = time - (stop.end - PART_END_SLACK)
            if (past < 0 && time >= stop.start - 0.25) stop.entered = true
            else if (stop.entered) {
              stopRef.current = null
              // Further off than playback gets between two looks: someone moved the playhead.
              if (!target && past >= 0 && past < 1) el.pause()
            }
          }
          if (Number.isFinite(el.duration) && el.duration > 0 && el.duration !== state.mediaDuration) {
            setMediaDuration(el.duration)
          }
        }
        if (Math.abs(time - $clock.get()) > 0.002) $clock.set(time)
        const isPlaying = !el.paused && !el.ended
        if (isPlaying !== wasPlaying) {
          wasPlaying = isPlaying
          setPlaying(isPlaying)
        }
      }
      const index = tlPartIndexAt(state.parts, $clock.get())
      const partId = index >= 0 ? state.parts[index].id : null
      if (partId !== lastPart) {
        lastPart = partId
        setCurrentPartId(partId)
      }
      handle = request(tick)
    }
    handle = request(tick)
    return () => cancel(handle)
  }, [$clock])

  useEffect(() => {
    setFallbackKey(null)
  }, [mediaKey])

  const filmSrc = filmOn && cutRev && cutRev.media_type === 'video' ? mediaStreamSrc(cutRev, connectionId, profile, fallbackKey !== null && fallbackKey === cutKey) : ''
  const filmAspect = cut?.width && cut?.height ? cut.width / cut.height : 16 / 9
  const filmCache = useMemo(() => (filmSrc ? createFrameCache(filmSrc, filmAspect) : null), [filmSrc, filmAspect])
  useEffect(() => () => filmCache?.dispose(), [filmCache])

  const seek = useCallback((time, opts = {}) => {
    const state = live.current
    const target = clamp(Number(time) || 0, 0, state.duration || Number(time) || 0)
    if (!opts.scrub) revealRef.current = true
    stopRef.current = null
    const el = mediaRef.current
    if (state.clipPart) {
      const start = state.clipPart.start_s
      if (!opts.onCut && target >= start && target < partEnd(state.clipPart, state.duration) && el && el.readyState >= 1) {
        controlsRef.current?.seekExact(target - start)
        if (opts.play) el.play?.().catch?.(() => {})
      } else {
        // Only the cut has that moment.
        if (state.cutKey) seekRequestRef.current = { key: state.cutKey, time: target, play: Boolean(opts.play) }
        setClipSource(null)
      }
    } else if (el && el.readyState >= 1) {
      if (controlsRef.current) controlsRef.current.seekExact(target)
      else el.currentTime = target
      if (opts.play) el.play?.().catch?.(() => {})
    } else if (state.cutKey) {
      seekRequestRef.current = { key: state.cutKey, time: target, play: Boolean(opts.play) }
    }
    $clock.set(target)
  }, [$clock])

  const goPart = useCallback((direction) => {
    const { parts: list } = live.current
    if (!list.length) return
    const now = $clock.get()
    const index = tlPartIndexAt(list, now)
    let next
    if (direction > 0) next = list[Math.min(list.length - 1, index + 1)]
    // Like a player's "previous": first back to the start of this part.
    else next = index >= 0 && now - list[index].start_s > 1 ? list[index] : list[Math.max(0, index - 1)]
    if (!next) return
    setSelectedPartId((current) => (current === null ? current : next.id))
    seek(next.start_s)
  }, [$clock, seek])

  const selectPart = useCallback((part) => {
    setSelectedPartId(part.id)
    setTab('part')
    seek(part.start_s)
  }, [seek])

  const playPart = useCallback((part) => {
    setSelectedPartId(part.id)
    seek(part.start_s, { play: true, onCut: true })
    stopRef.current = { start: part.start_s, end: partEnd(part, live.current.duration), entered: false }
  }, [seek])

  const openClip = useCallback((part, revId) => {
    if (!part.clip) return
    const rev = part.clip.revisions.find((item) => item.id === revId) || part.clip.revisions[0]
    setSelectedPartId(part.id)
    setTab('part')
    setLoopPart(false)
    if (live.current.clipKey === fileKey(rev)) {
      // Already on the monitor: carry on from where it stopped.
      mediaRef.current?.play?.().catch?.(() => {})
      return
    }
    seekRequestRef.current = { key: fileKey(rev), time: 0, play: true }
    setClipSource({ partId: part.id, revId: rev.id })
    $clock.set(part.start_s)
  }, [$clock])

  const backToCut = useCallback(() => {
    const state = live.current
    if (state.cutKey) seekRequestRef.current = { key: state.cutKey, time: $clock.get(), play: false }
    setClipSource(null)
  }, [$clock])

  const toggleLoop = useCallback((part) => {
    const target = part?.id || selectedPartId || currentPartId
    if (!target) return
    setSelectedPartId(target)
    setLoopPart((on) => !(on && target === selectedPartId))
  }, [selectedPartId, currentPartId])

  const pickCut = useCallback((videoId) => {
    setClipSource(null)
    setLoopPart(false)
    setCutVideoId(videoId)
  }, [])

  const focusNote = () => {
    const focus = () => rootRef.current?.querySelector('[data-sr-note-input]')?.focus?.()
    if (_ctx?.setTimeout) _ctx.setTimeout(focus, 0)
    else setTimeout(focus, 0)
  }
  const startNote = useCallback(() => {
    mediaRef.current?.pause?.()
    if (live.current.clipPart) backToCut()
    setStamp(stampOf($clock.get()))
    setTab('notes')
    setSavedKey(null)
    focusNote()
  }, [$clock, backToCut, setStamp])

  const selectNote = useCallback((item) => {
    if (!canOpenNote(item)) return
    setActiveNoteId(item.id)
    setTab('notes')
    // The same second of another revision is other footage.
    if (item.on_cut) seek(item.time_s, { onCut: true })
    else $timelineSeek.set({ project: episode.project_id, episode: episode.episode_id, time: item.time_s, video: item.video_id })
  }, [seek, episode.project_id, episode.episode_id])

  // A chat card or command asked for a moment in this episode.
  useEffect(() => {
    if (!inScope(pendingSeek)) return
    if (pendingSeek.video && cutVideoId !== pendingSeek.video) {
      setClipSource(null)
      setCutVideoId(pendingSeek.video)
      return
    }
    if (!view) {
      if (!isError || !pendingSeek.video) return
      // The linked revision is gone from the library: open what is there.
      host.notify?.({ kind: 'info', message: 'That version is no longer in the library. Showing the current one.' })
      $timelineSeek.set(null)
      setCutVideoId(null)
      return
    }
    if (pendingSeek.video && cut?.video_id !== pendingSeek.video) return // still loading
    $timelineSeek.set(null)
    if (Number.isFinite(pendingSeek.time)) seek(pendingSeek.time, { onCut: true })
  }, [pendingSeek, view, isError, cutVideoId, episode.project_id, episode.episode_id, seek])

  // The episode changed under us: forget what belonged to the old data.
  useEffect(() => {
    if (selectedPartId && !parts.some((part) => part.id === selectedPartId)) setSelectedPartId(null)
  }, [parts, selectedPartId])

  useEffect(() => {
    const onKey = (ev) => {
      if (ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.altKey) return
      const target = ev.target
      const tag = (target?.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return
      // The player has already answered, and stopped, the keys it has a use for.
      if (!keysAreFor(rootRef.current, target)) return
      const controls = controlsRef.current
      const key = ev.key
      if (key === ' ' || key === 'k' || key === 'K') {
        if (key === ' ' && target?.closest?.('button, a, [role="button"]')) return
        controls?.togglePlay()
      } else if (key === 'ArrowLeft') controls?.seekBy(ev.shiftKey ? -1 : -5)
      else if (key === 'ArrowRight') controls?.seekBy(ev.shiftKey ? 1 : 5)
      else if (key === 'j' || key === 'J') controls?.seekBy(-10)
      else if (key === 'l' || key === 'L') controls?.seekBy(10)
      else if (key === ',') controls?.stepFrame(-1)
      else if (key === '.') controls?.stepFrame(1)
      else if (key === 'ArrowUp' || key === '[') goPart(-1)
      else if (key === 'ArrowDown' || key === ']') goPart(1)
      else if (key === 'Home') seek(0)
      else if (key === 'End') seek(live.current.duration)
      else if (key === 'n' || key === 'N') startNote()
      else if (key === 'p' || key === 'P') toggleLoop()
      else if (key === 'Escape') {
        if (live.current.clipPart) backToCut()
        else if (live.current.loopTarget) {
          setSelectedPartId(null)
          setLoopPart(false)
        } else return // nothing to leave: Escape may mean something to the host
      } else return
      ev.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [goPart, seek, startNote, toggleLoop, backToCut])

  const submit = useMutation({
    mutationFn: ({ body }) => api('/reviews', { method: 'POST', body }),
    // Another cut may be open by the time a save returns.
    onSuccess: (_data, { body, draftKey, assetId }) => {
      haptic('success')
      draft.saved(draftKey, { note: body.note, stamp: body.time_s })
      if (draft.isOpen(draftKey)) setFormError('')
      if (draft.isOpen(draftKey)) setSavedKey(draftKey)
      _ctx?.storage?.set('reviewer', reviewer.trim() || 'owner')
      queryClient.invalidateQueries({ queryKey: ['plugin', PLUGIN_ID, 'timeline'] })
      queryClient.invalidateQueries({ queryKey: QUERY_KEY })
      queryClient.invalidateQueries({ queryKey: REVIEWS_KEY(assetId) })
      onMutated?.()
    },
    onError: (e, { draftKey, revision }) => {
      const message = String(e?.message || e || 'Failed to save the note')
      if (draft.isOpen(draftKey)) setFormError(message)
      else host.notify?.({ kind: 'error', message: `The note on ${revision} was not saved: ${message}` })
    },
  })

  const send = (decision) => {
    if (!cut || replaced || clipRev) return
    if (decision === 'feedback' && !note.trim()) {
      setFormError('Write the note first.')
      return
    }
    setFormError('')
    setSavedKey(null)
    submit.mutate({
      draftKey: draft.key,
      assetId: cut.asset_id,
      revision: cut.revision,
      body: {
        video_id: cut.video_id,
        version: cut.version,
        fingerprint: cut.fingerprint,
        decision,
        note: note.trim(),
        time_s: stamp,
        reviewer: reviewer.trim() || defaultReviewer || 'owner',
        source: 'hermes-desktop',
      },
    })
  }

  const controls = useMemo(
    () => ({
      seek,
      goPart,
      togglePlay: () => controlsRef.current?.togglePlay(),
      step: (direction) => controlsRef.current?.stepFrame(direction),
    }),
    [seek, goPart]
  )

  const dragRef = useRef(null)
  const onResizeDown = (ev) => {
    ev.preventDefault()
    ev.currentTarget.setPointerCapture?.(ev.pointerId)
    dragRef.current = { y: ev.clientY, height: dockHeight }
  }
  const onResizeMove = (ev) => {
    const drag = dragRef.current
    if (!drag) return
    const limit = Math.max(DOCK_MIN_PX, (rootRef.current?.clientHeight || 800) * 0.65)
    setDockHeight(Math.round(clamp(drag.height - (ev.clientY - drag.y), DOCK_MIN_PX, limit)))
  }
  const onResizeUp = (ev) => {
    if (!dragRef.current) return
    dragRef.current = null
    ev.currentTarget.releasePointerCapture?.(ev.pointerId)
    _ctx?.storage?.set('dockHeight', dockHeight)
  }

  if (isLoading && !view) {
    return jsxs('div', {
      className: 'sr-ed',
      children: [
        jsxs('div', { className: 'sr-ed-top', children: [jsx(Skeleton, { className: 'h-full' }), jsx(Skeleton, { className: 'h-full' })] }),
        jsx('div', { className: 'p-3', children: jsx(Skeleton, { className: 'h-32 w-full' }) }),
      ],
    })
  }
  // A failed refresh keeps what is on screen; the next one catches up.
  if (!view) {
    return jsx('div', {
      className: 'flex flex-1 items-center justify-center p-6',
      children: jsx(ErrorState, {
        title: 'Timeline unavailable',
        description: String(error?.message || 'Could not load this episode’s timeline.'),
        children: jsx(Button, { onClick: () => (cutVideoId ? setCutVideoId(null) : refetch()), children: 'Retry' }),
      }),
    })
  }
  if (!cut && !parts.length) {
    return jsx('div', {
      className: 'flex flex-1 items-center justify-center p-6',
      children: jsx(EmptyState, {
        title: 'No cut to lay out yet',
        description: `Publish the episode's video with screening_publish_asset, or drop it into ${episode.folder_rel}. Its parts appear here once it lands.`,
        action: jsx(Button, { variant: 'secondary', onClick: onShowAssets, children: 'Show the assets' }),
      }),
    })
  }

  const stampPart = stamp !== null ? parts[tlPartIndexAt(parts, stamp)] : null
  const composer = clipRev && cut
    ? jsxs('div', {
        className: 'sr-composer',
        children: [
          jsx('h4', { className: 'sr-sec-title', children: `Watching ${clipPart.label} · clip ${clipRev.revision}` }),
          jsx('p', { className: 'sr-muted', children: `Notes here are about the cut, so they wait until it is back on screen.${note ? ' Your draft is kept.' : ''}` }),
          jsxs('div', {
            className: 'grid grid-cols-2 gap-2',
            children: [
              jsx(Button, { type: 'button', variant: 'secondary', onClick: startNote, children: 'Note on the cut' }),
              jsx(Button, { type: 'button', variant: 'outline', onClick: () => onOpenAsset(clipPart.clip.asset_id, clipRev.id), children: 'Review this clip' }),
            ],
          }),
        ],
      })
    : cut
    ? jsxs('div', {
        className: 'sr-composer',
        children: [
          jsxs('div', {
            className: 'flex items-center justify-between gap-2',
            children: [
              jsx('h4', { className: 'sr-sec-title', children: `Note on ${cut.revision}` }),
              jsxs('div', {
                className: 'flex items-center gap-1',
                children: [
                  jsxs(Button, {
                    variant: stamp !== null ? 'secondary' : 'outline',
                    size: 'xs',
                    type: 'button',
                    title: 'Pin this note to the playhead position',
                    onClick: () => setStamp(stampOf($clock.get())),
                    children: [
                      jsx(Codicon, { name: 'watch', size: '0.7rem' }),
                      jsx('span', { children: stamp !== null ? `${fmtSeconds(stamp)}${stampPart ? ` · ${stampPart.label}` : ''}` : t('stampTime') }),
                    ],
                  }),
                  stamp !== null ? jsx(Button, { variant: 'text', size: 'xs', type: 'button', onClick: () => setStamp(null), children: 'Clear' }) : null,
                ],
              }),
            ],
          }),
          jsx(Textarea, {
            rows: 3,
            value: note,
            'data-sr-note-input': true,
            onChange: (ev) => {
              // The first word typed is about what was on screen just then.
              if (!note && stamp === null) setStamp(stampOf($clock.get()))
              setNote(ev.target.value)
              setSavedKey(null)
            },
            placeholder: 'What should change at this moment?',
            className: 'text-xs',
          }),
          jsx(Input, { value: reviewer, onChange: (ev) => setReviewer(ev.target.value), placeholder: 'Reviewer name', 'aria-label': 'Reviewer name', className: 'h-7 text-xs' }),
          formError ? jsx('div', { className: 'text-xs text-destructive', role: 'alert', children: formError }) : null,
          replaced
            ? jsxs('div', {
                className: 'sr-warnbox space-y-1.5',
                role: 'alert',
                children: [
                  jsx('p', { children: `${cut.revision} was replaced on disk after you opened it. Watch the new file before you review it.` }),
                  jsx(Button, {
                    variant: 'secondary',
                    size: 'xs',
                    type: 'button',
                    onClick: () => {
                      draft.carryTo(reviewDraftKey(cut.asset_id, cutKey))
                      setSubject({ video_id: cut.video_id, file: cutKey })
                    },
                    children: 'Review the new file',
                  }),
                ],
              })
            : null,
          savedKey === draft.key ? jsx('div', { className: 'sr-muted', role: 'status', children: 'Saved.' }) : null,
          jsxs('div', {
            className: 'grid grid-cols-2 gap-2',
            children: [
              jsxs(Button, { type: 'button', variant: 'default', disabled: submit.isPending || replaced, onClick: () => send('feedback'), children: [jsx(Codicon, { name: 'comment', size: '0.75rem' }), jsx('span', { children: 'Add note' })] }),
              jsxs(Button, { type: 'button', variant: 'secondary', disabled: submit.isPending || replaced, onClick: () => send('approved'), children: [jsx(Codicon, { name: 'check', size: '0.75rem' }), jsx('span', { children: 'Approve cut' })] }),
            ],
          }),
        ],
      })
    : null

  const noteCount = (view.notes?.length || 0) + (view.general_notes?.length || 0)
  const onCutNotes = (view.notes || TL_EMPTY).filter((item) => item.on_cut)

  return jsxs('div', {
    ref: rootRef,
    className: 'sr-ed',
    'data-sr-editor': true,
    style: { '--sr-dock-h': `${dockHeight}px` },
    onMouseDown: keepKeyboardOnTransport,
    children: [
      jsxs('div', {
        className: 'sr-ed-top',
        children: [
          jsxs('div', {
            className: 'sr-ed-stage',
            children: [
              jsxs('div', {
                className: 'sr-ed-tag',
                children: [
                  jsx('b', { 'data-mode': clipRev ? 'clip' : 'cut', children: clipRev ? 'CLIP' : 'CUT' }),
                  clipRev
                    ? jsxs(Fragment, {
                        children: [
                          jsx(PartChip, { part: clipPart }),
                          jsx('span', { className: 'min-w-0 truncate', children: `${clipPart.clip.title} · ${clipRev.revision}` }),
                          slotEnded ? jsx('span', { className: 'shrink-0', role: 'status', children: 'The cut leaves here. Play on for the rest.' }) : null,
                          jsx(Button, { variant: 'text', size: 'xs', onClick: backToCut, title: 'Back to the cut (Esc)', children: 'Back to the cut' }),
                        ],
                      })
                    : cut
                      ? jsxs(Fragment, {
                          children: [
                            jsx('span', { className: 'min-w-0 truncate', children: `${cut.asset_title} · ${cut.revision}` }),
                            cut.is_latest ? null : jsx(Badge, { variant: 'warn', size: 'xs', children: 'older revision' }),
                            newer
                              ? jsx(Button, {
                                  variant: 'secondary',
                                  size: 'xs',
                                  title: `Lay out ${newer.title} ${newer.revision} instead`,
                                  onClick: () => pickCut(newer.video_id),
                                  children: newer.asset_id === cut.asset_id ? `Open ${newer.revision}` : 'Open the main cut',
                                })
                              : null,
                            inspected ? jsxs('span', { className: 'sr-ed-now', children: [jsx(PartChip, { part: currentPart || inspected }), jsx('span', { className: 'min-w-0 truncate', children: (currentPart || inspected).title })] }) : null,
                          ],
                        })
                      : jsx('span', { children: 'No video yet' }),
                ],
              }),
              jsx('div', {
                className: 'sr-ed-monitor',
                children:
                  monitorRev && monitorRev.media_type === 'video'
                    ? jsx(ScreeningVideoPlayer, {
                        rev: monitorRev,
                        src,
                        mediaRef,
                        controlsRef,
                        embedded: true,
                        playbackRate,
                        onRateChange: (rate) => {
                          setPlaybackRate(rate)
                          if (mediaRef.current) mediaRef.current.playbackRate = rate
                        },
                        onFallbackError: () => setFallbackKey(mediaKey),
                        onRetry: () => setFallbackKey(null),
                        seekRequestRef,
                        markers: clipRev ? TL_EMPTY : onCutNotes,
                        onStampTime: clipRev ? undefined : startNote,
                        useHttpFallback,
                      })
                    : jsx(EmptyState, {
                        title: 'No video published yet',
                        description: 'The parts below come from the episode’s manifest. They become playable when the cut lands.',
                      }),
              }),
            ],
          }),

          jsxs('aside', {
            className: 'sr-ed-side',
            'aria-label': 'Inspector',
            children: [
              jsx('div', {
                className: 'sr-ed-side-head',
                children: jsx(SegmentedControl, {
                  className: 'w-full',
                  value: tab,
                  onChange: setTab,
                  options: [
                    { id: 'part', label: 'Part' },
                    { id: 'notes', label: noteCount ? `Notes (${noteCount})` : 'Notes' },
                    { id: 'cut', label: 'Cut' },
                  ],
                }),
              }),
              jsx('div', {
                className: 'sr-ed-side-body',
                'data-tab': tab,
                children:
                  tab === 'notes'
                    ? jsx(NotesInspector, { view, composer, activeNoteId, onSelectNote: selectNote })
                    : tab === 'cut'
                      ? jsx(CutInspector, { view, duration, cutRev, onPickCut: pickCut, onOpenAsset })
                      : jsx(PartInspector, {
                          view,
                          part: inspected,
                          pinned: Boolean(selectedPart),
                          duration,
                          clipRev: clipPart && inspected && clipPart.id === inspected.id ? clipRev : null,
                          onUnpin: () => {
                            setSelectedPartId(null)
                            setLoopPart(false)
                          },
                          onPlayPart: playPart,
                          onOpenClip: openClip,
                          onBackToCut: backToCut,
                          onOpenAsset,
                          onSelectNote: selectNote,
                          loopPart: loopPart && Boolean(selectedPart) && selectedPart.id === inspected?.id,
                          onToggleLoop: toggleLoop,
                        }),
              }),
            ],
          }),
        ],
      }),

      duration > 0
        ? jsxs('div', {
            className: 'sr-ed-dock',
            children: [
              jsx('div', {
                className: 'sr-tl-resize sr-fine-only',
                role: 'separator',
                'aria-orientation': 'horizontal',
                'aria-label': 'Resize the timeline',
                onPointerDown: onResizeDown,
                onPointerMove: onResizeMove,
                onPointerUp: onResizeUp,
                onPointerCancel: onResizeUp,
              }),
              jsx(TimelineDock, {
                view,
                duration,
                $clock,
                playing,
                controls,
                selectedPartId,
                currentPartId,
                onSelectPart: selectPart,
                onPlayPart: playPart,
                clipPartId: clipRev ? clipPart.id : null,
                onOpenClip: openClip,
                activeNoteId,
                onSelectNote: selectNote,
                loopPart: loopPart && Boolean(selectedPart),
                onToggleLoop: () => toggleLoop(),
                filmCache,
                filmOn,
                onToggleFilm: () =>
                  setFilmOn((on) => {
                    _ctx?.storage?.set('filmstrip', !on)
                    return !on
                  }),
                onAddNote: cut && !clipRev ? startNote : null,
                revealRef,
              }),
            ],
          })
        : jsx('div', {
            className: 'sr-ed-dock sr-ed-dock-empty',
            children: jsx('p', { className: 'sr-muted', children: 'Reading the length of this video… the timeline appears once it loads.' }),
          }),
    ],
  })
}

function notifyFollowUp(review) {
  const followup = review?.followup
  if (!followup) return
  const verb = followup.action === 'resumed' ? 'resumed' : followup.action === 'commented' ? 'updated' : 'created'
  host.notify?.({ kind: 'success', message: `Sent to Kanban: ${verb} card ${followup.task_id} on ${followup.board}.` })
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
  // Opened without naming a revision: stay on this one when a newer one lands.
  useEffect(() => {
    if (activeRev && selectedVideoId !== activeRev.id) $selectedVideoId.set(activeRev.id)
  }, [selectedVideoId, activeRev])
  // The file this review is about. The same revision can be overwritten on disk
  // while its note is being written; the verdict must not land on the new one.
  const [subject, setSubject] = useState(null)
  useEffect(() => {
    if (activeRev) setSubject({ id: activeRev.id, file: fileKey(activeRev) })
  }, [activeRev?.id])
  const replaced = Boolean(activeRev && subject && subject.id === activeRev.id && subject.file !== fileKey(activeRev))

  // The fallback is keyed to one file, so a new revision never starts on it.
  const mediaKey = fileKey(activeRev)
  const [fallbackKey, setFallbackKey] = useState(null)
  const useHttpFallback = fallbackKey !== null && fallbackKey === mediaKey
  const seekRequestRef = useRef(null)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [reviewer, setReviewer] = useState(() => _ctx?.storage?.get('reviewer', defaultReviewer || 'owner') || defaultReviewer || 'owner')
  const draft = useDraft(activeRev ? reviewDraftKey(asset.asset_id, subject?.id === activeRev.id ? subject.file : mediaKey) : '')
  const { note, stamp: stampedTime, setNote, setStamp: setStampedTime } = draft
  const [formError, setFormError] = useState('')
  const mediaRef = useRef(null)
  const swipeRef = useRef(null)
  const pageRef = useRef(null)
  const [savedKey, setSavedKey] = useState(null)

  useEffect(() => {
    setFallbackKey(null)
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
      if (!keysAreFor(pageRef.current, ev.target)) return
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
    // Include the revision set: keying by asset alone reuses history
    // fetched for a different set of revisions.
    queryKey: [...REVIEWS_KEY(asset.asset_id), videoIdsParam],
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
    // The reviewer may have moved on before the save returns: the form is then
    // about another file and must be left alone.
    onSuccess: (_data, { assetId, draftKey, body }) => {
      haptic('success')
      notifyFollowUp(_data)
      draft.saved(draftKey, { note: body.note, stamp: body.time_s })
      if (draft.isOpen(draftKey)) setFormError('')
      if (draft.isOpen(draftKey)) setSavedKey(draftKey)
      _ctx?.storage?.set('reviewer', reviewer.trim() || 'owner')
      queryClient.invalidateQueries({ queryKey: REVIEWS_KEY(assetId) })
      queryClient.invalidateQueries({ queryKey: QUERY_KEY })
      onMutated?.()
    },
    onError: (e, { draftKey, title }) => {
      const message = String(e?.message || e || 'Failed to save review')
      if (draft.isOpen(draftKey)) setFormError(message)
      else host.notify?.({ kind: 'error', message: `The review of ${title} was not saved: ${message}` })
    },
  })

  const handleDecision = (decision) => {
    if (!activeRev || replaced) return
    if (decision === 'feedback' && !note.trim()) {
      setFormError('Add a feedback note before requesting changes.')
      return
    }
    setFormError('')
    setSavedKey(null)
    submitReview.mutate({ assetId: asset.asset_id, title: `${asset.title} ${activeRev.revision}`, draftKey: draft.key, body: {
      video_id: activeRev.id,
      version: activeRev.version,
      fingerprint: activeRev.fingerprint,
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
      setStampedTime(stampOf(el.currentTime))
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
    seekRequestRef.current = { key: fileKey(target), time }
    $selectedVideoId.set(target.id)
  }

  const applyRate = (rate) => {
    setPlaybackRate(rate)
    if (mediaRef.current) mediaRef.current.playbackRate = rate
  }

  // This asset is the episode's cut: its parts and notes are on the timeline.
  const isCut = Boolean(episode?.cut && episode.cut.asset_id === asset.asset_id)
  const showOnTimeline = () => {
    const time = mediaRef.current?.currentTime
    openTimeline({ project: asset.project_id, episode: asset.episode_id, time: Number.isFinite(time) ? time : 0, video: activeRev?.id })
  }

  const mediaUrl = activeRev ? mediaStreamSrc(activeRev, connectionId, profile, useHttpFallback) : ''
  const directive = activeRev
    ? `::screening{project="${asset.project_id}" episode="${asset.episode_id}" asset="${asset.asset_id}" video="${activeRev.id}"}`
    : ''

  return jsxs('div', {
    ref: pageRef,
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
                children: [jsx(Codicon, { name: 'arrow-left', size: '0.8rem' }), jsx('span', { children: episode ? episode.code : t('allAssets') })],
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
              isCut
                ? jsxs(Button, {
                    variant: 'default',
                    size: 'sm',
                    onClick: showOnTimeline,
                    title: 'See this cut on the episode timeline, at this moment',
                    children: [jsx(Codicon, { name: 'layout', size: '0.75rem' }), jsx('span', { children: t('timeline') })],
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
                    children: [jsx(Codicon, { name: 'folder-opened', size: '0.75rem' }), jsx('span', { children: t('revealFile') })],
                  })
                : null,
              activeRev?.file_path && _downloadFile
                ? jsxs(Button, {
                    variant: 'outline',
                    size: 'sm',
                    onClick: () => _downloadFile(activeRev.file_path, activeRev.filename),
                    children: [jsx(Codicon, { name: 'cloud-download', size: '0.75rem' }), jsx('span', { children: t('saveFile') })],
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
                          }, `${mediaKey}:${useHttpFallback ? 'http' : 'media'}`),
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
                              children: [
                                mediaFacts(activeRev.duration_s, activeRev.width, activeRev.height),
                                formatUpdatedAt(activeRev.modified) ? `Updated ${formatUpdatedAt(activeRev.modified)}` : '',
                              ]
                                .filter(Boolean)
                                .join(' · '),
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
                          className: 'text-xs leading-relaxed text-(--ui-text-secondary) whitespace-pre-wrap wrap-anywhere',
                          children: shortHashes(activeRev.note),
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
                    formError ? jsx('div', { className: 'text-xs text-destructive', role: 'alert', children: formError }) : null,
                    revisionState(asset, activeRev) === 'published' || revisionState(asset, activeRev) === 'episode_approved'
                      ? jsx('p', { className: 'text-xs text-(--ui-text-secondary)', children: closedNote(asset, activeRev, episode?.release) })
                      : null,
                    replaced
                      ? jsxs('div', {
                          className: 'sr-warnbox space-y-1.5',
                          role: 'alert',
                          children: [
                            jsx('p', { children: `${activeRev.revision} was replaced on disk after you opened it. Look at the new file before you review it.` }),
                            jsx(Button, {
                              variant: 'secondary',
                              size: 'xs',
                              type: 'button',
                              onClick: () => {
                                draft.carryTo(reviewDraftKey(asset.asset_id, mediaKey))
                                setSubject({ id: activeRev.id, file: mediaKey })
                              },
                              children: 'Review the new file',
                            }),
                          ],
                        })
                      : null,
                    savedKey === draft.key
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
                          disabled: submitReview.isPending || !activeRev || replaced,
                          onClick: () => handleDecision('approved'),
                          children: [jsx(Codicon, { name: 'check', size: '0.75rem' }), jsx('span', { children: t('approve') })],
                        }),
                        jsxs(Button, {
                          type: 'button',
                          variant: 'secondary',
                          disabled: submitReview.isPending || !activeRev || replaced,
                          onClick: () => handleDecision('feedback'),
                          children: [jsx(Codicon, { name: 'comment', size: '0.75rem' }), jsx('span', { children: t('sendFeedback') })],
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

function AssetCard({ asset, onOpen, scoped }) {
  const facts = mediaFacts(asset.latest_duration_s, asset.latest_width, asset.latest_height)
  return jsxs('button', {
    type: 'button',
    onClick: () => onOpen(asset),
    className: 'sr-card',
    'data-sr-asset': asset.asset_id,
    children: [
      jsxs('div', {
        className: 'space-y-1.5',
        children: [
          jsxs('div', {
            className: 'flex items-start justify-between gap-2',
            children: [
              jsxs('div', {
                className: 'flex min-w-0 items-center gap-1.5',
                children: [
                  jsx(Codicon, { name: mediaIcon(asset.media_type), size: '0.9rem', className: 'shrink-0 text-(--ui-text-secondary)' }),
                  jsx('span', { className: 'truncate text-sm font-medium text-(--ui-text-primary)', children: asset.title }),
                ],
              }),
              jsx(Badge, { variant: decisionVariant(reviewState(asset)), size: 'xs', children: decisionLabel(reviewState(asset)) }),
            ],
          }),
          scoped ? jsx('div', { className: 'sr-meta', children: `${asset.project_id} / ${asset.episode_id}` }) : null,
          asset.note ? jsx('p', { className: 'line-clamp-2 text-xs text-(--ui-text-secondary)', children: shortHashes(asset.note) }) : null,
        ],
      }),
      jsxs('div', {
        className: 'sr-meta justify-between',
        children: [
          jsx('span', {
            children: [
              asset.latest_revision,
              asset.revision_count > 1 ? `${asset.revision_count} revs` : '',
              facts || fmtBytes(asset.latest_size),
            ]
              .filter(Boolean)
              .join(' · '),
          }),
          jsx('span', { children: asset.latest_modified != null ? formatRelative(asset.latest_modified * 1000) : '' }),
        ],
      }),
    ],
  })
}

function EpisodeCard({ episode, onOpen }) {
  const cut = episode.cut
  return jsxs('button', {
    type: 'button',
    onClick: () => onOpen(episode),
    className: 'sr-card',
    'data-sr-episode': episode.episode_id,
    children: [
      jsxs('div', {
        className: 'space-y-1.5',
        children: [
          jsxs('div', {
            className: 'flex items-center justify-between gap-2',
            children: [
              jsx(Badge, { variant: 'default', size: 'xs', children: episode.code }),
              jsxs('div', {
                className: 'flex items-center gap-1',
                children: [
                  episode.kanban
                    ? jsx(Badge, {
                        variant: kanbanStatusTone(episode.kanban.gate_card?.status || (episode.kanban.blocked_cards ? 'blocked' : 'default')),
                        size: 'xs',
                        children: `${episode.kanban.done_cards}/${episode.kanban.total_cards} cards`,
                      })
                    : null,
                  jsx(Badge, {
                    variant: episode.release && !gateFeedbackOpen(episode) ? 'success' : decisionVariant(episode.gate_decision),
                    size: 'xs',
                    children: episode.release && !gateFeedbackOpen(episode) ? 'Published' : episode.gate_decision ? decisionLabel(episode.gate_decision) : 'Open',
                  }),
                ],
              }),
            ],
          }),
          jsx('div', { className: 'line-clamp-2 text-sm font-medium text-(--ui-text-primary)', children: episode.title }),
          episode.description ? jsx('p', { className: 'line-clamp-2 text-xs text-(--ui-text-secondary)', children: episode.description }) : null,
        ],
      }),
      jsxs('div', {
        className: 'space-y-1.5',
        children: [
          cut
            ? jsxs('div', {
                className: 'space-y-1',
                title: cut.strip?.length > 1 ? `${cut.strip.length} parts on the timeline` : undefined,
                children: [
                  jsx(CutStrip, { strip: cut.strip }),
                  jsxs('div', {
                    className: 'sr-meta sr-meta-row justify-between',
                    children: [
                      jsxs('span', {
                        className: 'flex min-w-0 items-center gap-1',
                        children: [
                          jsx('i', { className: 'sr-tl-dot', 'data-review': decisionTone(decisionState(cut)) }),
                          jsx('span', { className: 'truncate', children: `${cut.title} · ${cut.revision}` }),
                        ],
                      }),
                      jsx('span', { children: mediaFacts(cut.duration_s, cut.width, cut.height) }),
                    ],
                  }),
                ],
              })
            : null,
          jsx(ProgressStrip, {
            approved: episode.approved_assets,
            feedback: episode.feedback_assets,
            open: episode.unreviewed_assets,
            total: episode.asset_count,
          }),
          jsxs('div', {
            className: 'sr-meta justify-between',
            children: [
              jsx('span', {
                children: `${episode.asset_count} asset${episode.asset_count === 1 ? '' : 's'} · ${episode.revision_count} rev${episode.revision_count === 1 ? '' : 's'}`,
              }),
              episode.asset_count ? jsx('span', { children: formatRelative(episode.latest_modified * 1000) }) : jsx('span', { children: 'Empty' }),
            ],
          }),
        ],
      }),
    ],
  })
}

function EpisodeDetailView({ episode, defaultReviewer, onBack, onSelectAsset, onMutated }) {
  const queryClient = useQueryClient()
  const tabPref = useValue($episodeTab)
  const [assetFilter, setAssetFilter] = useState('all')
  const gate = useDraft(`gate:${episode.project_id}/${episode.episode_id}`)
  const { note: gateNote, setNote: setGateNote } = gate
  const [reviewer, setReviewer] = useState(() => _ctx?.storage?.get('reviewer', defaultReviewer || 'owner') || defaultReviewer || 'owner')
  const [gateErr, setGateErr] = useState('')
  const [showAllCards, setShowAllCards] = useState(false)

  useEffect(() => setGateErr(''), [gate.key])

  const gateMut = useMutation({
    mutationFn: ({ body }) => api('/episode-reviews', { method: 'POST', body }),
    onSuccess: (_data, { body, draftKey }) => {
      haptic('success')
      notifyFollowUp(_data)
      gate.saved(draftKey, { note: body.note, stamp: null })
      if (gate.isOpen(draftKey)) setGateErr('')
      _ctx?.storage?.set('reviewer', reviewer.trim() || 'owner')
      queryClient.invalidateQueries({ queryKey: QUERY_KEY })
      onMutated?.()
    },
    onError: (e, { draftKey, title }) => {
      const message = String(e?.message || e || 'Failed to save episode decision')
      if (gate.isOpen(draftKey)) setGateErr(message)
      else host.notify?.({ kind: 'error', message: `The decision on ${title} was not saved: ${message}` })
    },
  })

  const submitGate = (decision) => {
    if (decision === 'feedback' && !gateNote.trim()) {
      setGateErr('Add a note explaining what changes are needed.')
      return
    }
    setGateErr('')
    gateMut.mutate({
      draftKey: gate.key,
      title: episode.title,
      body: {
        project_id: episode.project_id,
        episode_id: episode.episode_id,
        decision,
        note: gateNote.trim(),
        reviewer: reviewer.trim() || defaultReviewer || 'owner',
        source: 'hermes-desktop',
      },
    })
  }

  const assets = useMemo(() => {
    const list = episode.assets || []
    const filter = assetFilter
    if (filter === 'all') return list
    if (filter === 'closed') return list.filter(isClosed)
    return list.filter((a) => reviewState(a) === filter)
  }, [episode.assets, episode.closed_assets, assetFilter])

  const kb = episode.kanban
  // Only an episode with a video has anything to lay out.
  const hasVideo = (episode.assets || []).some((a) => a.media_type === 'video')
  const tab = hasVideo && tabPref === 'timeline' ? 'timeline' : 'assets'
  const setTab = (next) => {
    $episodeTab.set(next)
    _ctx?.storage?.set('episodeTab', next)
  }
  const openAssetById = (assetId, videoId) => {
    const hit = (episode.assets || []).find((a) => a.asset_id === assetId)
    if (!hit) return
    onSelectAsset(hit)
    if (videoId) $selectedVideoId.set(videoId)
  }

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
                children: [jsx(Codicon, { name: 'arrow-left', size: '0.8rem' }), jsx('span', { children: t('projects') })],
              }),
              jsx(Separator, { orientation: 'vertical', className: 'h-4' }),
              jsx(Badge, { variant: 'outline', className: 'sr-wide-badge', children: episode.project_title }),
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
            className: 'sr-actions',
            children: [
              hasVideo
                ? jsx(SegmentedControl, {
                    sizing: 'content',
                    value: tab,
                    onChange: setTab,
                    options: [
                      { id: 'timeline', label: t('timeline') },
                      { id: 'assets', label: `${t('overview')} (${episode.asset_count})` },
                    ],
                  })
                : null,
              episode.folder_abs
                ? jsxs(Button, {
                    variant: 'secondary',
                    size: 'sm',
                    className: 'sr-fine-only',
                    onClick: () => _ctx?.os?.revealPath(episode.folder_abs),
                    children: [jsx(Codicon, { name: 'folder-opened', size: '0.75rem' }), jsx('span', { className: 'sr-compact-label', children: 'Open folder' })],
                  })
                : null,
              kb?.board
                ? jsxs(Button, {
                    variant: 'outline',
                    size: 'sm',
                    onClick: () => host.navigate('/kanban'),
                    children: [jsx(Codicon, { name: 'project', size: '0.75rem' }), jsx('span', { className: 'sr-compact-label', children: `${t('openKanban')} (${kb.board})` })],
                  })
                : null,
            ],
          }),
        ],
      }),
      tab === 'timeline'
        ? jsx(
            TimelineWorkspace,
            {
              episode,
              defaultReviewer,
              onOpenAsset: openAssetById,
              onShowAssets: () => setTab('assets'),
              onMutated,
            },
            `${episode.project_id}:${episode.episode_id}`
          )
        : jsx('div', {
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
                              children: [jsx(Codicon, { name: 'verified', size: '0.75rem' }), jsx('span', { children: t('approveEpisode') })],
                            }),
                            jsxs(Button, {
                              size: 'sm',
                              variant: 'secondary',
                              disabled: gateMut.isPending,
                              onClick: () => submitGate('feedback'),
                              children: [jsx(Codicon, { name: 'comment', size: '0.75rem' }), jsx('span', { children: t('requestChanges') })],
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
                  value: assetFilter,
                  onChange: setAssetFilter,
                  options: [
                    { id: 'all', label: `All (${episode.asset_count})` },
                    { id: 'open', label: `Open (${episode.unreviewed_assets})` },
                    { id: 'feedback', label: `Feedback (${episode.feedback_assets})` },
                    { id: 'approved', label: `Approved (${episode.approved_assets})` },
                    { id: 'closed', label: `${t('closed')} (${episode.closed_assets || 0})` },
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
                  children: assets.map((asset) => jsx(AssetCard, { asset, onOpen: onSelectAsset }, asset.asset_id)),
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
      host.notify?.(syncNotice(res))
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
  const filter = statusFilter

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
          // A late cut is new work: keep the episode in Open even when an
          // earlier gate approval or release covered the rest (mirrors the
          // Dashboard's episodeMatchesFilter).
          if (filter === 'open' && e.unreviewed_assets === 0) return false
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
          className: 'sr-skeletons',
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
                    { id: 'closed', label: `${t('closed')} (${summary.closed_assets || 0})` },
                  ],
                }),
              }),
              jsxs(Button, {
                variant: 'outline',
                size: 'sm',
                disabled: syncMut.isPending,
                onClick: () => syncMut.mutate(),
                children: [jsx(Codicon, { name: 'sync', size: '0.75rem' }), jsx('span', { className: 'sr-compact-label', children: t('syncKanban') })],
              }),
              jsxs(Button, {
                variant: 'default',
                size: 'sm',
                onClick: () => $newEpisodeOpen.set(true),
                children: [jsx(Codicon, { name: 'add', size: '0.75rem' }), jsx('span', { className: 'sr-compact-label', children: t('newEpisode') })],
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
                  className: 'sr-queue',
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
                                        children: [jsx(Codicon, { name: 'project', size: '0.65rem' }), jsx('span', { children: proj.kanban_board })],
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
                              jsx(
                                EpisodeCard,
                                {
                                  episode: ep,
                                  onOpen: (target) => {
                                    $selectedProject.set(target.project_id)
                                    $selectedEpisode.set(target.episode_id)
                                    $selectedAssetId.set(null)
                                  },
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
                    children: filteredAssets.map((asset) => jsx(AssetCard, { asset, onOpen: openAsset, scoped: true }, asset.asset_id)),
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
  const { data: snap, isLoading } = useSnapshot()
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

  // `t` pins the card to a moment; with it (or view="timeline") a cut opens on its timeline.
  const time = attrs?.t !== undefined && attrs.t !== '' && Number.isFinite(Number(attrs.t)) && Number(attrs.t) >= 0 ? Number(attrs.t) : null
  const scope = {
    project: matchedAsset?.project_id || project,
    episode: matchedAsset?.episode_id || episode,
  }
  const matchedEpisode = useMemo(
    () => (snap?.episodes || []).find((e) => e.project_id === scope.project && e.episode_id === scope.episode) || null,
    [snap, scope.project, scope.episode]
  )
  const cut = matchedEpisode?.cut || null
  const onCut = Boolean(cut && (!matchedAsset || matchedAsset.asset_id === cut.asset_id))
  const toTimeline = onCut && (time !== null || attrs?.view === 'timeline' || !matchedAsset)
  const facts = matchedAsset ? mediaFacts(matchedAsset.latest_duration_s, matchedAsset.latest_width, matchedAsset.latest_height) : ''

  return jsxs('div', {
    className: 'sr-vars my-2 space-y-1.5 rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-card) px-3 py-2',
    'data-sr-directive': true,
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between gap-3',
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
              jsx('div', {
                className: 'truncate text-[0.6875rem] text-(--ui-text-tertiary)',
                children:
                  [project, episode, matchedRevision?.revision || matchedAsset?.latest_revision, facts, time !== null ? `at ${fmtSeconds(time)}` : '']
                    .filter(Boolean)
                    .join(' · ') || 'Screening Room review item',
              }),
            ],
          }),
          jsxs(Button, {
            size: 'sm',
            variant: 'default',
            // Until the library is here the card cannot tell a cut from any other asset.
            disabled: isLoading,
            onClick: () =>
              toTimeline
                ? openTimeline({ ...scope, time: time ?? undefined, video: (matchedAsset?.revisions || []).some((r) => r.id === videoId) ? videoId : undefined })
                : openInScreeningRoom({ project, episode, asset: matchedAsset?.asset_id || assetId, video: videoId }),
            children: [
              jsx(Codicon, { name: toTimeline ? 'layout' : 'link-external', size: '0.7rem' }),
              jsx('span', { children: toTimeline ? t('timeline') : 'Review' }),
            ],
          }),
        ],
      }),
      onCut && cut.strip?.length > 1
        ? jsx(CutStrip, { strip: cut.strip, markerPct: time !== null && cut.duration_s ? (time / cut.duration_s) * 100 : undefined })
        : null,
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
    ctx.onDispose(() => $drafts.set({}))

    const invalidateAll = () => {
      try {
        queryClient.invalidateQueries({ queryKey: QUERY_KEY })
        // An open timeline or review rail shows the same ledger.
        queryClient.invalidateQueries({ queryKey: ['plugin', PLUGIN_ID, 'timeline'] })
        queryClient.invalidateQueries({ queryKey: ['plugin', PLUGIN_ID, 'reviews'] })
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
    // The episode whose cut changed most recently.
    const openLatestTimeline = () => {
      const pick = (snap) => {
        const latest = (snap?.episodes || [])
          .filter((e) => e.cut)
          .sort((a, b) => (b.latest_modified || 0) - (a.latest_modified || 0))[0]
        if (latest) openTimeline({ project: latest.project_id, episode: latest.episode_id })
        else {
          host.notify?.({ kind: 'info', message: 'No episode has a video cut yet.' })
          openRoom()
        }
      }
      const cached = queryClient.getQueryData?.(QUERY_KEY)
      if (cached) pick(cached)
      else
        api('/snapshot')
          .then(pick)
          .catch((e) => host.notify?.({ kind: 'error', message: String(e?.message || 'Screening Room is unavailable') }))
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
          id: 'latest-timeline',
          area: PALETTE_AREA,
          data: {
            id: 'screening-room.latestTimeline',
            label: t('timelineCommand'),
            keywords: ['screening', 'timeline', 'cut', 'editor', 'video', 'parts'],
            run: openLatestTimeline,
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
                  host.notify?.(syncNotice(res))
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
