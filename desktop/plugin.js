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
  ScrollArea,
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
  return t('needsReview')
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

function ProgressStrip({ approved, feedback, open, total }) {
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
    className: 'flex max-h-[62vh] items-center justify-center overflow-hidden rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-tertiary) p-2',
    children: jsx('img', {
      src: data.data_url,
      alt: rev.title || rev.filename,
      className: 'max-h-[58vh] max-w-full rounded object-contain',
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

  const [useHttpFallback, setUseHttpFallback] = useState(false)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [reviewer, setReviewer] = useState(() => _ctx?.storage?.get('reviewer', defaultReviewer || 'owner') || defaultReviewer || 'owner')
  const [note, setNote] = useState('')
  const [stampedTime, setStampedTime] = useState(null)
  const [formError, setFormError] = useState('')
  const mediaRef = useRef(null)

  useEffect(() => {
    setUseHttpFallback(false)
    setStampedTime(null)
    setFormError('')
  }, [activeRev?.id, activeRev?.version])

  const siblings = episode ? episode.assets || [] : allAssets || []
  const currentIdx = siblings.findIndex((a) => a.asset_id === asset.asset_id)
  const prevAsset = currentIdx > 0 ? siblings[currentIdx - 1] : null
  const nextAsset = currentIdx >= 0 && currentIdx < siblings.length - 1 ? siblings[currentIdx + 1] : null

  // Keyboard navigation inside viewer (Left/Right for prev/next asset when not typing)
  useEffect(() => {
    if (!_ctx) return undefined
    return _ctx.addEventListener(window, 'keydown', (ev) => {
      const tag = (ev.target?.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || ev.target?.isContentEditable) return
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
    mutationFn: (payload) => api('/reviews', { method: 'POST', body: payload }),
    onSuccess: () => {
      haptic('success')
      setNote('')
      setStampedTime(null)
      setFormError('')
      _ctx?.storage?.set('reviewer', reviewer.trim() || 'owner')
      queryClient.invalidateQueries({ queryKey: REVIEWS_KEY(asset.asset_id) })
      queryClient.invalidateQueries({ queryKey: QUERY_KEY })
      onMutated?.()
    },
    onError: (e) => {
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
    submitReview.mutate({
      video_id: activeRev.id,
      version: activeRev.version,
      decision,
      note: note.trim(),
      time_s: stampedTime,
      reviewer: reviewer.trim() || defaultReviewer || 'owner',
      source: 'hermes-desktop',
    })
  }

  const stampCurrentTime = () => {
    const el = mediaRef.current
    if (el && Number.isFinite(el.currentTime)) {
      setStampedTime(Math.round(el.currentTime * 100) / 100)
    }
  }

  const seekTo = (timeS) => {
    const el = mediaRef.current
    if (el && Number.isFinite(Number(timeS))) {
      el.currentTime = Math.max(0, Number(timeS))
      el.play?.().catch?.(() => {})
    }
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
    className: 'flex h-full flex-col overflow-hidden',
    children: [
      // Sub-header breadcrumb & prev/next controls
      jsxs('div', {
        className: 'flex flex-wrap items-center justify-between gap-2 border-b border-(--ui-stroke-secondary) px-4 py-2',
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
                    variant: decisionVariant(activeRev.review),
                    children: decisionLabel(activeRev.review),
                  })
                : null,
            ],
          }),
          jsxs('div', {
            className: 'flex items-center gap-1.5',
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
                ? jsx(Button, {
                    variant: 'secondary',
                    size: 'sm',
                    onClick: () => _ctx?.os?.revealPath(activeRev.file_path),
                    children: [jsxs(Codicon, { name: 'folder-opened', size: '0.75rem' }), jsx('span', { children: t('revealFile') })],
                  })
                : null,
              activeRev?.file_path && _downloadFile
                ? jsx(Button, {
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
      jsx(ScrollArea, {
        className: 'flex-1',
        children: jsxs('div', {
          className: 'mx-auto grid max-w-6xl grid-cols-1 gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_340px]',
          children: [
            // Left: Player + Revision strip + Notes
            jsxs('div', {
              className: 'space-y-3',
              children: [
                activeRev?.media_type === 'video'
                  ? jsxs('div', {
                      className: 'overflow-hidden rounded-lg border border-(--ui-stroke-secondary) bg-black',
                      children: [
                        jsx('video', {
                          key: `${activeRev.id}:${activeRev.version}:${useHttpFallback ? 'http' : 'media'}`,
                          ref: mediaRef,
                          src: mediaUrl,
                          controls: true,
                          playsInline: true,
                          preload: 'metadata',
                          className: 'max-h-[62vh] w-full bg-black',
                          onLoadedMetadata: () => {
                            if (mediaRef.current) mediaRef.current.playbackRate = playbackRate
                          },
                          onError: () => {
                            if (!useHttpFallback) setUseHttpFallback(true)
                          },
                        }),
                        jsxs('div', {
                          className: 'flex items-center justify-between border-t border-(--ui-stroke-secondary) bg-(--ui-bg-card) px-3 py-1.5 text-[0.7rem] text-(--ui-text-secondary)',
                          children: [
                            jsxs('span', {
                              className: 'truncate',
                              children: [`${activeRev.filename} · ${fmtBytes(activeRev.size)}`],
                            }),
                            jsxs('div', {
                              className: 'flex items-center gap-1',
                              children: [0.5, 1, 1.25, 1.5].map((r) =>
                                jsx(
                                  Button,
                                  {
                                    variant: playbackRate === r ? 'secondary' : 'ghost',
                                    size: 'xs',
                                    onClick: () => applyRate(r),
                                    children: `${r}x`,
                                  },
                                  String(r)
                                )
                              ),
                            }),
                          ],
                        }),
                      ],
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
                            key: `${activeRev.id}:${activeRev.version}:${useHttpFallback ? 'http' : 'media'}`,
                            ref: mediaRef,
                            src: mediaUrl,
                            controls: true,
                            preload: 'metadata',
                            className: 'w-full',
                            onError: () => {
                              if (!useHttpFallback) setUseHttpFallback(true)
                            },
                          }),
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
                              children: `Updated ${fmtDateTime(activeRev.modified * 1000)}`,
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
                                                onClick: () => {
                                                  if (activeRev?.id !== row.video_id) {
                                                    $selectedVideoId.set(row.video_id)
                                                  }
                                                  seekTo(row.time_s)
                                                },
                                                children: `@ ${fmtSeconds(row.time_s)}`,
                                              })
                                            : null,
                                        ],
                                      }),
                                      jsx('span', {
                                        className: 'text-[0.65rem] text-(--ui-text-tertiary)',
                                        children: `${row.reviewer} · ${relativeTime(row.created_utc)}`,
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
    if (assetFilter === 'open') return list.filter((a) => !a.latest_review)
    if (assetFilter === 'feedback') return list.filter((a) => a.latest_review === 'feedback')
    if (assetFilter === 'approved') return list.filter((a) => a.latest_review === 'approved')
    return list
  }, [episode.assets, assetFilter])

  const kb = episode.kanban

  return jsxs('div', {
    className: 'flex h-full flex-col overflow-hidden',
    children: [
      jsxs('div', {
        className: 'flex flex-wrap items-center justify-between gap-2 border-b border-(--ui-stroke-secondary) px-4 py-2',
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
                children: episode.gate_decision ? `Gate: ${decisionLabel(episode.gate_decision)}` : 'Gate open',
              }),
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
      jsx(ScrollArea, {
        className: 'flex-1',
        children: jsxs('div', {
          className: 'mx-auto max-w-6xl space-y-4 p-4',
          children: [
            // Top summary + Gate + Kanban cards
            jsxs('div', {
              className: 'grid grid-cols-1 gap-4 lg:grid-cols-2',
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
                                      children: `${gr.reviewer} · ${relativeTime(gr.created_utc)}`,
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
                  className: 'grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3',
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
                                    variant: decisionVariant(asset.latest_review),
                                    size: 'xs',
                                    children: decisionLabel(asset.latest_review),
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
                              jsx('span', { children: relativeTime(asset.latest_modified * 1000) }),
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

  const filteredAssets = useMemo(() => {
    return allAssets.filter((a) => {
      if (statusFilter === 'open' && a.latest_review) return false
      if (statusFilter === 'feedback' && a.latest_review !== 'feedback') return false
      if (statusFilter === 'approved' && a.latest_review !== 'approved') return false
      if (!q) return true
      return `${a.title} ${a.project_id} ${a.episode_id} ${a.episode_title || ''} ${a.note || ''} ${a.group || ''}`
        .toLowerCase()
        .includes(q)
    })
  }, [allAssets, statusFilter, q])

  const filteredProjects = useMemo(() => {
    return projects
      .map((p) => {
        const eps = (p.episodes || []).filter((e) => {
          if (statusFilter === 'open' && e.unreviewed_assets === 0 && e.gate_decision) return false
          if (statusFilter === 'feedback' && e.feedback_assets === 0 && e.gate_decision !== 'feedback') return false
          if (statusFilter === 'approved' && e.gate_decision !== 'approved' && e.approved_assets === 0) return false
          if (!q) return true
          return `${p.title} ${p.project_id} ${e.title} ${e.episode_id} ${e.description || ''}`
            .toLowerCase()
            .includes(q)
        })
        return { ...p, episodes: eps }
      })
      .filter((p) => !q || p.episodes.length > 0 || `${p.title} ${p.project_id}`.toLowerCase().includes(q))
  }, [projects, statusFilter, q])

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
    className: 'flex h-full flex-col overflow-hidden',
    children: [
      // Header bar
      jsxs('div', {
        className: 'flex flex-wrap items-center justify-between gap-2 border-b border-(--ui-stroke-secondary) px-4 py-2.5',
        children: [
          jsxs('div', {
            className: 'flex items-center gap-3',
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
            className: 'flex flex-wrap items-center gap-2',
            children: [
              jsx(SearchField, {
                value: query,
                onChange: setQuery,
                placeholder: 'Search projects, episodes, assets…',
                containerClassName: 'w-52',
              }),
              jsx(SegmentedControl, {
                sizing: 'content',
                value: statusFilter,
                onChange: setStatusFilter,
                options: [
                  { id: 'all', label: t('all') },
                  { id: 'open', label: `${t('needsReview')} (${summary.unreviewed_assets})` },
                  { id: 'feedback', label: `${t('feedback')} (${summary.feedback_assets})` },
                  { id: 'approved', label: `${t('approved')} (${summary.approved_assets})` },
                ],
              }),
              jsxs(Button, {
                variant: 'outline',
                size: 'sm',
                disabled: syncMut.isPending,
                onClick: () => syncMut.mutate(),
                children: [jsxs(Codicon, { name: 'sync', size: '0.75rem' }), jsx('span', { children: t('syncKanban') })],
              }),
              jsxs(Button, {
                variant: 'default',
                size: 'sm',
                onClick: () => $newEpisodeOpen.set(true),
                children: [jsxs(Codicon, { name: 'add', size: '0.75rem' }), jsx('span', { children: t('newEpisode') })],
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
      jsx(ScrollArea, {
        className: 'flex-1',
        children: jsx('div', {
          className: 'mx-auto max-w-6xl space-y-6 p-4',
          children:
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
                            className: 'grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3',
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
                                                  variant: decisionVariant(ep.gate_decision),
                                                  size: 'xs',
                                                  children: ep.gate_decision ? decisionLabel(ep.gate_decision) : 'Open',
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
                                          total: ep.asset_count,
                                        }),
                                        jsxs('div', {
                                          className: 'flex items-center justify-between text-[0.6875rem] text-(--ui-text-tertiary)',
                                          children: [
                                            jsx('span', {
                                              children: `${ep.asset_count} asset${ep.asset_count === 1 ? '' : 's'} · ${ep.revision_count} rev${ep.revision_count === 1 ? '' : 's'}`,
                                            }),
                                            ep.latest_modified
                                              ? jsx('span', { children: relativeTime(ep.latest_modified * 1000) })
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
                    className: 'grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3',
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
                                    jsx(Badge, { variant: decisionVariant(asset.latest_review), size: 'xs', children: decisionLabel(asset.latest_review) }),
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
                                jsx('span', { children: relativeTime(asset.latest_modified * 1000) }),
                              ],
                            }),
                          ],
                        },
                        asset.asset_id
                      )
                    ),
                  }),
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
  const decision = matchedAsset?.latest_review || null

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
            children: [project, episode, matchedAsset?.latest_revision].filter(Boolean).join(' · ') || 'Screening Room review item',
          }),
        ],
      }),
      jsxs(Button, {
        size: 'xs',
        variant: 'secondary',
        onClick: () => openInScreeningRoom({ project, episode, asset: matchedAsset?.asset_id || assetId, video: videoId }),
        children: [jsxs(Codicon, { name: 'link-external', size: '0.7rem' }), jsx('span', { children: 'Review' })],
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
            if (info.gate_decision === 'approved') {
              return { label: `${info.code} OK`, tone: 'green', tooltip: `Screening gate approved (${info.approved_assets}/${info.asset_count} assets)` }
            }
            if (info.feedback_assets > 0 || info.gate_decision === 'feedback') {
              return { label: `${info.code} FB`, tone: 'yellow', tooltip: `Screening feedback pending (${info.feedback_assets} asset feedback)` }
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
