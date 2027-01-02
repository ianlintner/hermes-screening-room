// Behavioral tests for the review player: see desktop_harness.mjs for the setup.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { afterEach } from 'node:test'
import { window, React, createRoot, act, sdk, stateOf, plugin, internals } from './desktop_harness.mjs'

const { AssetReviewViewer, $drafts, $selectedVideoId } = internals

// --- helpers ---
const rev = (id, version = 'v1') => ({
  id,
  version,
  revision: id,
  filename: `${id}.mp4`,
  file_path: `/lib/${id}.mp4`,
  media_type: 'video',
  size: 10,
  modified: 0,
})
const mounted = []
afterEach(async () => {
  for (const { root, container } of mounted.splice(0)) {
    await act(async () => root.unmount())
    container.remove()
  }
  $selectedVideoId.set(null)
  $drafts.set({})
  sdk.reviews = []
  sdk.reviewCache = new Map()
})

async function mount(revisions) {
  const container = window.document.body.appendChild(window.document.createElement('div'))
  const root = createRoot(container)
  mounted.push({ root, container })
  const asset = { asset_id: 'a', project_id: 'p', episode_id: 'e', title: 'A', revisions }
  const render = (next = asset) =>
    act(async () => root.render(React.createElement(AssetReviewViewer, { asset: next, allAssets: [next] })))
  await render()
  const $ = (selector) => container.querySelector(selector)
  const video = () => $('video')
  const fire = (target, event) => act(async () => void target.dispatchEvent(event))
  const emit = (type, target = video()) => fire(target, new window.Event(type))
  const load = async (duration = 100) => {
    Object.assign(stateOf(video()), { duration, readyState: 1 })
    await emit('loadedmetadata')
  }
  const press = async (target, key) => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    await fire(target, event)
    return event
  }
  const click = (target) => fire(target, new window.MouseEvent('click', { bubbles: true }))
  const button = (label) => $(`button[aria-label="${label}"]`)
  const byText = (text) => [...container.querySelectorAll('button')].find((b) => b.textContent.startsWith(text))
  return { container, render, asset, $, video, emit, fire, load, press, click, button, byText }
}

const frame = (video, mediaTime, presentedFrames) =>
  act(async () => stateOf(video).frame(0, { mediaTime, presentedFrames }))

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`)

for (const fps of [24, 60]) {
  test(`frame step moves one measured frame at ${fps} fps`, async () => {
    const ui = await mount([rev('r1')])
    await ui.load()
    await act(async () => void ui.video().play())
    await frame(ui.video(), 1, 100)
    await frame(ui.video(), 1 + 1 / fps, 101)
    stateOf(ui.video()).currentTime = 1 + 1 / fps + 0.004

    await ui.click(ui.button('Step forward'))
    assert.equal(ui.video().paused, true)
    near(ui.video().currentTime, 1 + 2 / fps + 0.001)

    await frame(ui.video(), 1 + 2 / fps, 102)
    await ui.press(ui.$('[data-sr-player]'), ',')
    near(ui.video().currentTime, 1 + 2 / fps - 0.001)
    assert.equal(ui.button('Step forward').title, 'Next frame (.)')
  })
}

// The browser presents whichever frame covers the seek position.
const present = async (ui, starts) => {
  const at = ui.video().currentTime
  await frame(ui.video(), starts.findLast((s) => s <= at), 200)
}
// 60 fps up to 0.1 s, 24 fps after it, then one frame held for two seconds.
const VFR = [0, 1 / 60, 2 / 60, 3 / 60, 4 / 60, 5 / 60, 0.1, 0.1 + 1 / 24, 0.1 + 2 / 24, 2.2]

async function mountVfr() {
  const ui = await mount([rev('r1')])
  await ui.load()
  await act(async () => void ui.video().play())
  await frame(ui.video(), 0, 100)
  await frame(ui.video(), 1 / 60, 101)
  await act(async () => ui.video().pause())
  stateOf(ui.video()).currentTime = VFR[5]
  await ui.emit('seeking')
  await present(ui, VFR)
  return ui
}

test('one forward step per frame on variable-frame-rate footage', async () => {
  const ui = await mountVfr()
  for (const next of VFR.slice(6)) {
    await ui.click(ui.button('Step forward'))
    let previous
    do {
      previous = ui.video().currentTime
      await present(ui, VFR)
    } while (ui.video().currentTime !== previous)
    assert.equal(VFR.findLast((s) => s <= ui.video().currentTime), next)
  }
})

test('repeated forward steps advance even if no frame is presented in between', async () => {
  const ui = await mountVfr()
  const positions = []
  for (let i = 0; i < 3; i += 1) {
    await ui.click(ui.button('Step forward'))
    positions.push(ui.video().currentTime)
  }
  assert.ok(positions[0] < positions[1] && positions[1] < positions[2], String(positions))
})

test('a later seek abandons an unfinished forward step', async () => {
  const ui = await mountVfr()
  await ui.click(ui.button('Step forward'))
  stateOf(ui.video()).currentTime = 50
  await frame(ui.video(), VFR[5], 201)
  assert.equal(ui.video().currentTime, 50)
})

test('a stamp rounded just past the end still seeks, clamped to the end', async () => {
  sdk.reviews = [review(1, { time_s: 10.01 })]
  const ui = await mount([rev('r1')])
  await ui.load(10.006)
  await ui.click(ui.byText('@ 00:10'))
  assert.equal(ui.video().currentTime, 10.006)
  assert.doesNotMatch(ui.container.textContent, /past the end/)
})

test('a stamp at the end of another revision seeks once it loads', async () => {
  sdk.reviews = [review(1, { time_s: 10.01 })]
  const ui = await mount([rev('r2'), rev('r1')])
  await ui.load()
  await ui.click(ui.byText('@ 00:10'))
  await ui.load(10.006)
  assert.equal(ui.video().currentTime, 10.006)
})

test('frame step is labelled approximate until a frame rate is measured', async () => {
  const ui = await mount([rev('r1')])
  await ui.load()
  assert.match(ui.button('Step forward').title, /≈1\/30 s/)
})

test('protocol failure falls back to HTTP and resumes the position', async () => {
  const ui = await mount([rev('r1')])
  await ui.load()
  stateOf(ui.video()).currentTime = 41
  assert.match(ui.video().src, /^hermes-media:/)
  await ui.emit('error')
  assert.match(ui.video().getAttribute('src'), /^\/api\/plugins\//)
  await ui.load()
  assert.equal(ui.video().currentTime, 41)
})

test('a pending resume never reaches another revision', async () => {
  const ui = await mount([rev('r2'), rev('r1')])
  await ui.load()
  stateOf(ui.video()).currentTime = 41
  await ui.emit('error')
  await act(async () => $selectedVideoId.set('r1'))
  assert.match(ui.video().src, /^hermes-media:.*r1\.mp4\?v=r1%3Av1%3A$/)
  await ui.load()
  assert.equal(ui.video().currentTime, 0)
})

test('Retry restarts on the original transport with a clean display', async () => {
  const ui = await mount([rev('r1')])
  await ui.load()
  stateOf(ui.video()).currentTime = 41
  stateOf(ui.video()).buffered = [[0, 50]]
  await ui.emit('timeupdate')
  await ui.emit('progress')
  await ui.emit('error')
  await ui.emit('error')
  await ui.click(ui.byText('Retry'))
  assert.match(ui.video().src, /^hermes-media:/)
  assert.equal(ui.byText('Retry'), undefined)
  assert.match(ui.container.textContent, /0:00\/0:00/)
  assert.equal(ui.container.querySelectorAll('[data-sr-buffered]').length, 0)
  await ui.load()
  assert.equal(ui.video().currentTime, 0)
})

const review = (id, over) => ({ id, video_id: 'r1', version: 'v1', time_s: 10, decision: 'feedback', note: `n${id}`, ...over })

test('markers and history ignore replaced files and out-of-range times', async () => {
  sdk.reviews = [review(1), review(2, { version: 'old', time_s: 20 }), review(3, { time_s: 500 })]
  const ui = await mount([rev('r1')])
  await ui.load()
  const markers = [...ui.container.querySelectorAll('button[aria-label^="Review note"]')]
  assert.deepEqual(markers.map((m) => m.getAttribute('aria-label')), ['Review note at 0:10: n1'])

  const stale = ui.byText('@ 00:20')
  assert.equal(stale.disabled, true)
  assert.match(stale.textContent, /replaced file/)

  await ui.click(ui.byText('@ 08:20'))
  assert.equal(ui.video().currentTime, 0)
  assert.match(ui.container.textContent, /past the end/)
})

test('a history timestamp on another revision seeks the new element once it loads', async () => {
  sdk.reviews = [review(1, { video_id: 'r1', time_s: 12 })]
  const ui = await mount([rev('r2'), rev('r1')])
  await ui.load()
  const outgoing = ui.video()
  await ui.click(ui.byText('@ 00:12'))
  assert.equal(outgoing.currentTime, 0)
  await ui.load()
  assert.equal(ui.video().currentTime, 12)
  assert.equal(ui.video().paused, false)
})

test('seeked and rate keys stay in sync with the element', async () => {
  const ui = await mount([rev('r1')])
  await ui.load()
  stateOf(ui.video()).currentTime = 30
  await ui.emit('seeked')
  assert.match(ui.container.textContent, /0:30\/1:40/)
  await ui.press(ui.$('[data-sr-player]'), '>')
  assert.equal(ui.video().playbackRate, 1.25)
  assert.equal(ui.button('Playback speed').textContent, '1.25x')
})

test('Space on a focused control is left to that control', async () => {
  const ui = await mount([rev('r1')])
  await ui.load()
  const event = await ui.press(ui.button('Loop'), ' ')
  assert.equal(event.defaultPrevented, false)
  assert.equal(ui.video().paused, true)
  await ui.press(ui.$('[data-sr-player]'), ' ')
  assert.equal(ui.video().paused, false)
})

test('keyboard focus reveals hidden controls and the volume slider', async () => {
  const ui = await mount([rev('r1')])
  await ui.load()
  await act(async () => void ui.video().play())
  const chrome = () => ui.$('[role="slider"]').parentElement.parentElement
  await ui.fire(ui.$('[data-sr-player]'), new window.MouseEvent('mouseout', { bubbles: true }))
  assert.match(chrome().className, /opacity-0/)

  await act(async () => ui.button('Mute').focus())
  assert.doesNotMatch(chrome().className, /opacity-0/)
  assert.match(ui.$('input[type="range"]').parentElement.className, /w-16 opacity-100/)
})

test('the scrub rail is a keyboard slider', async () => {
  const ui = await mount([rev('r1')])
  await ui.load()
  const slider = ui.$('[role="slider"]')
  assert.equal(slider.tabIndex, 0)
  assert.equal(slider.getAttribute('aria-valuemax'), '100')
  await ui.press(slider, 'End')
  assert.equal(ui.video().currentTime, 100)
  await ui.press(slider, 'ArrowDown')
  assert.equal(ui.video().currentTime, 95)
  await ui.press(slider, 'Home')
  assert.equal(slider.getAttribute('aria-valuenow'), '0')
})

test('buffered ranges keep their gaps and clear when the buffer empties', async () => {
  const ui = await mount([rev('r1')])
  await ui.load()
  stateOf(ui.video()).buffered = [[0, 10], [50, 60]]
  await ui.emit('progress')
  const bars = () => [...ui.container.querySelectorAll('[data-sr-buffered]')].map((b) => [b.style.left, b.style.width])
  assert.deepEqual(bars(), [['0%', '10%'], ['50%', '10%']])
  stateOf(ui.video()).buffered = []
  await ui.emit('emptied')
  assert.deepEqual(bars(), [])
})

for (const end of ['pointerup', 'lostpointercapture']) {
  test(`controls auto-hide after a drag ends by ${end}`, async (t) => {
    const ui = await mount([rev('r1')])
    await ui.load()
    await act(async () => void ui.video().play())
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const rail = ui.$('[role="slider"]').parentElement
    const pointer = (type) => ui.fire(rail, new window.MouseEvent(type, { bubbles: true, clientX: 0 }))
    await pointer('pointerdown')
    // React only maps lostpointercapture from the native event of the same name.
    await pointer(end === 'pointerup' ? 'pointerup' : 'lostpointercapture')
    await act(async () => t.mock.timers.tick(2500))
    assert.match(rail.parentElement.className, /opacity-0/)
  })
}

test('timestamps: out-of-range values format as empty, epoch zero is valid', () => {
  assert.equal(internals.formatUpdatedAt(1e15), '')
  assert.equal(internals.toEpochMs(9e15), null)
  assert.equal(internals.formatUpdatedAt(0), '1/1/1970')
})

test('disposing clears runtime state and relabelling drops old registrations', async () => {
  const live = new Set()
  const disposers = []
  let relabel
  plugin.register({
    i18n: { register: () => {}, t: (k) => k, onLocaleChange: (fn) => (relabel = fn) },
    onDispose: (fn) => disposers.push(fn),
    socket: () => {},
    onEvent: () => {},
    registerMany: (items) => {
      items.forEach((item) => live.add(item))
      return () => items.forEach((item) => live.delete(item))
    },
  })
  const count = live.size
  relabel()
  assert.equal(live.size, count)
  $selectedVideoId.set('r1')
  internals.$view.set('assets')
  internals.$kanbanBadges.set({ c: {} })
  disposers.forEach((dispose) => dispose())
  assert.equal($selectedVideoId.get(), null)
  assert.equal(internals.$view.get(), 'projects')
  assert.deepEqual(internals.$kanbanBadges.get(), {})
})

for (const phone of [true, false]) {
  test(`pressing play ${phone ? 'goes' : 'does not go'} fullscreen on a ${phone ? 'phone' : 'desktop'}`, async (t) => {
    window.matchMedia = () => ({ matches: phone })
    Object.defineProperty(window, 'screen', { configurable: true, value: { width: 390, height: 844 } })
    let requests = 0
    window.HTMLElement.prototype.requestFullscreen = async () => void (requests += 1)
    t.after(() => {
      delete window.matchMedia
      delete window.HTMLElement.prototype.requestFullscreen
    })
    const ui = await mount([rev('r1')])
    await ui.load()
    await ui.click(ui.button('Play'))
    assert.equal(ui.video().paused, false)
    assert.equal(requests, phone ? 1 : 0)
  })
}

test('controls row wraps so Fullscreen stays reachable in a narrow pane', async () => {
  const ui = await mount([rev('r1')])
  const row = ui.$('.sr-ctrl-row')
  assert.ok(row, 'controls row present')
  assert.match(row.className, /flex-wrap/)
  assert.ok(row.querySelector('button[aria-label="Fullscreen"]') || [...row.querySelectorAll('button')].some((b) => /fullscreen/i.test(b.title || '')), 'Fullscreen button inside the wrapping row')
  // Geometry, not just the class: jsdom does no layout, so assert the rule
  // that causes wrapping and that a wrapped last cluster fits at 320px
  // while the unwrapped row would not.
  const css = readFileSync(new URL('../desktop/plugin.js', import.meta.url), 'utf8')
  // Scan EVERY .sr-ctrl-row rule (incl. prefixed/later overrides): a trailing
  // nowrap/overflow-hidden rule must fail, not just the first match.
  const rowRules = [...css.matchAll(/(?:^|[}\n])((?:\.sr-page\s+)?\.sr-ctrl-row)\{([^}]*)\}/g)].map((m) => m[2])
  assert.ok(rowRules.length >= 1, 'controls row CSS present')
  for (const body of rowRules) {
    assert.doesNotMatch(body, /flex-wrap\s*:\s*nowrap/, 'no rule unwraps the controls row')
    assert.doesNotMatch(body, /overflow\s*:\s*hidden/, 'no rule clips the controls row')
  }
  assert.match(rowRules.at(-1), /flex-wrap\s*:\s*wrap/, 'effective last controls-row rule wraps')
  assert.ok(rowRules.some((b) => /min-width\s*:\s*0/.test(b) || css.match(/\.sr-ctrl-row>div\{[^}]*min-width:0/)), 'row children may shrink to zero')
  const ctrlMin = Number((css.match(/\.sr-page \.sr-ctrl\{[^}]*min-width:([\d.]+)rem/) || [])[1] || 2.5) * 16
  const controls = [...row.querySelectorAll('.sr-ctrl')].length
  assert.ok(controls >= 6, 'several controls in the row')
  assert.ok(controls * ctrlMin > 320, `unwrapped row (${controls} x ${ctrlMin}px) overflows a 320px pane`)
  // The Fullscreen button is in the last cluster (2 controls + timecode);
  // on its own wrapped line it fits.
  assert.ok(2 * ctrlMin + 110 < 320, 'Fullscreen cluster fits on a wrapped line at 320px')
})

test('landscape lock is retried when metadata arrives after fullscreen', async (t) => {
  window.matchMedia = () => ({ matches: true })
  const locks = []
  Object.defineProperty(window, 'screen', { configurable: true, value: { width: 390, height: 844, orientation: { lock: (m) => { locks.push(m); return Promise.resolve() } } } })
  let fsEl = null
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fsEl })
  window.HTMLElement.prototype.requestFullscreen = async function () { fsEl = this }
  t.after(() => { delete window.matchMedia; delete window.HTMLElement.prototype.requestFullscreen; delete document.fullscreenElement })
  const ui = await mount([rev('r1')])
  await ui.load() // videoWidth still 0: the one-shot lock cannot fire
  await ui.click(ui.button('Play'))
  assert.deepEqual(locks, [])
  const video = ui.video()
  Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1920 })
  Object.defineProperty(video, 'videoHeight', { configurable: true, value: 1080 })
  await ui.emit('loadedmetadata')
  assert.deepEqual(locks, ['landscape'])
})

test('phone without document fullscreen uses webkitEnterFullscreen and disables playsInline', async (t) => {
  window.matchMedia = () => ({ matches: true })
  Object.defineProperty(window, 'screen', { configurable: true, value: { width: 390, height: 844 } })
  delete window.document.documentElement.requestFullscreen
  let webkitCalls = 0
  t.after(() => delete window.matchMedia)
  const ui = await mount([rev('r1')])
  await ui.load()
  assert.equal(ui.video().playsInline, false)
  ui.video().webkitEnterFullscreen = () => { webkitCalls += 1 }
  await ui.click(ui.button('Play'))
  assert.equal(webkitCalls, 1)
})

test('a save that returns after moving on leaves the next asset alone', async (t) => {
  let done
  sdk.mutation = (options) => ({ mutate: (vars) => (done = () => sdk.mutationOptions.onSuccess(null, vars)), isPending: false })
  t.after(() => delete sdk.mutation)
  const ui = await mount([rev('r1')])
  await ui.click(ui.byText('Approve'))
  await ui.render({ ...ui.asset, asset_id: 'b' })
  await act(async () => done())
  assert.doesNotMatch(ui.container.textContent, /Review saved/)
})

test('assets of a published episode read as published, never as approved or waiting', async (t) => {
  const asset = (id, latest_review, review_state) => ({
    asset_id: id, project_id: 'p', episode_id: 'e', title: `asset ${id}`, latest_id: id, latest_review, review_state,
    revisions: [{ ...rev(id), review: latest_review }],
  })
  const assets = [asset('a', null, 'published'), asset('b', 'feedback', 'published'), asset('c', 'approved', 'approved')]
  const episode = {
    project_id: 'p', project_title: 'P', episode_id: 'e', code: 'E', title: 'Ep', kind: 'Episode', assets, asset_count: 3,
    revision_count: 3, approved_assets: 1, feedback_assets: 0, unreviewed_assets: 0, closed_assets: 2, gate_decision: null,
    gate_reviews: [], release: { date: '2026-01-05', url: 'https://youtu.be/x' },
  }
  const summary = { unreviewed_assets: 0, feedback_assets: 0, approved_assets: 1, closed_assets: 2 }
  sdk.reviews = { assets, episodes: [episode], projects: [{ project_id: 'p', title: 'P', episodes: [episode] }], summary }
  const container = window.document.body.appendChild(window.document.createElement('div'))
  const root = createRoot(container)
  mounted.push({ root, container })
  t.after(() => {
    internals.$view.set('projects')
    internals.$selectedProject.set(null)
    internals.$selectedEpisode.set(null)
    sdk.reviews = []
  })
  const show = (set) =>
    act(async () => {
      set()
      root.render(React.createElement(internals.ScreeningRoomPage))
    })
  await show(() => internals.$view.set('assets'))
  const assetCards = [...container.querySelectorAll('[data-sr-asset]')].map((card) => card.textContent)
  assert.equal(assetCards.length, 3)
  assert.equal(assetCards.filter((text) => text.includes('Published, not approved')).length, 2)
  assetCards.forEach((text) => assert.doesNotMatch(text, /awaiting review|Needs review/))
  await show(() => {
    internals.$view.set('projects')
    internals.$selectedProject.set('p')
    internals.$selectedEpisode.set('e')
  })
  assert.match(container.textContent, /No episode approval/)
  assert.match(container.textContent, /Published 2026-01-05/)
  assert.match(container.textContent, /1\/3 approved/)
  assert.match(container.textContent, /2 closed/)
  sdk.reviews = []
  await act(async () => root.render(React.createElement(AssetReviewViewer, { asset: assets[1], episode, allAssets: assets })))
  assert.match(container.textContent, /published on 2026-01-05, so no review is needed. The last verdict here was feedback/)
})

test('a selected older revision does not inherit the latest revision closure', async (t) => {
  const asset = {
    asset_id: 'a', project_id: 'p', episode_id: 'e', title: 'Two cuts', latest_id: 'v2', latest_revision: 'v2',
    review_state: 'published',
    revisions: [
      { ...rev('v2'), revision: 'v2', is_latest: true, review: null, review_state: 'open' },
      { ...rev('v1'), revision: 'v1', is_latest: false, review: 'feedback', review_state: 'feedback' },
    ],
  }
  const episode = {
    project_id: 'p', project_title: 'P', episode_id: 'e', title: 'Ep', asset_count: 1, closed_assets: 1,
    unreviewed_assets: 0, feedback_assets: 1, revision_count: 2, approved_assets: 0,
    gate_reviews: [], release: { date: '2026-01-05', url: 'https://youtu.be/x' },
  }
  const container = window.document.body.appendChild(window.document.createElement('div'))
  const root = createRoot(container)
  mounted.push({ root, container })
  const show = (videoId) =>
    act(async () => {
      internals.$selectedVideoId.set(videoId)
      root.render(React.createElement(AssetReviewViewer, { asset, episode, allAssets: [asset] }))
    })
  await show('v1')
  assert.match(container.textContent, /Feedback/)
  assert.doesNotMatch(container.textContent, /no review is needed/)
  await show('v2')
  assert.match(container.textContent, /Published/)
  t.after(() => {
    internals.$selectedVideoId.set(null)
  })
})

test('a revision with only review_state and no is_latest pins the fallback', async (t) => {
  const asset = {
    asset_id: 'a', project_id: 'p', episode_id: 'e', title: 'No flag', latest_id: 'v2', latest_revision: 'v2',
    review_state: 'open',
    revisions: [
      { ...rev('v2'), revision: 'v2', review_state: 'open' },
      { ...rev('v1'), revision: 'v1', review_state: 'feedback' },
    ],
  }
  const episode = {
    project_id: 'p', project_title: 'P', episode_id: 'e', title: 'Ep', asset_count: 1, closed_assets: 1,
    unreviewed_assets: 1, feedback_assets: 1, revision_count: 2, approved_assets: 0,
    gate_reviews: [], release: { date: '2026-01-05', url: 'https://youtu.be/x' },
  }
  const container = window.document.body.appendChild(window.document.createElement('div'))
  const root = createRoot(container)
  mounted.push({ root, container })
  await act(async () => {
    internals.$selectedVideoId.set('v1')
    root.render(React.createElement(AssetReviewViewer, { asset, episode, allAssets: [asset] }))
  })
  assert.match(container.textContent, /Feedback/)
  assert.doesNotMatch(container.textContent, /no review is needed/)
  t.after(() => { internals.$selectedVideoId.set(null) })
})

test('directive for an explicit older video shows that revision verdict', async (t) => {
  const asset = {
    asset_id: 'a', project_id: 'p', episode_id: 'e', title: 'Two cuts', latest_id: 'v2', latest_revision: 'v2',
    review_state: 'published',
    revisions: [
      { ...rev('v2'), revision: 'v2', is_latest: true, review: null, review_state: 'open' },
      { ...rev('v1'), revision: 'v1', is_latest: false, review: 'feedback', review_state: 'feedback' },
    ],
  }
  sdk.reviews = { assets: [asset], episodes: [], projects: [], summary: {} }
  const container = window.document.body.appendChild(window.document.createElement('div'))
  const root = createRoot(container)
  mounted.push({ root, container })
  t.after(() => { sdk.reviews = [] })
  const render = (video) =>
    act(async () => {
      root.render(React.createElement(internals.ScreeningDirectiveCard, {
        attrs: { project: 'p', episode: 'e', asset: 'a', video },
      }))
    })
  await render('v1')
  assert.match(container.textContent, /Feedback/)
  assert.match(container.textContent, /v1/)
  await render('v2')
  assert.match(container.textContent, /Published/)
})

test('a file overwritten on disk cannot be reviewed until it is looked at again', async (t) => {
  const posted = []
  sdk.mutation = () => ({ mutate: ({ body }) => posted.push(body.version), isPending: false })
  t.after(() => delete sdk.mutation)
  const ui = await mount([rev('r1', 'first')])
  await ui.render({ ...ui.asset, revisions: [rev('r1', 'second')] })
  assert.equal(ui.byText('Approve').disabled, true)
  assert.match(ui.$('[role="alert"]').textContent, /replaced on disk/)
  await ui.click(ui.byText('Approve'))
  assert.deepEqual(posted, [])
  await ui.click(ui.byText('Review the new file'))
  await ui.click(ui.byText('Approve'))
  assert.deepEqual(posted, ['second'])
})

test('a revision published during a review does not take its place', async (t) => {
  const posted = []
  sdk.mutation = () => ({ mutate: ({ body }) => posted.push(body.video_id), isPending: false })
  t.after(() => delete sdk.mutation)
  const ui = await mount([rev('r1')])
  await ui.render({ ...ui.asset, revisions: [rev('r2'), rev('r1')] })
  await ui.click(ui.byText('Approve'))
  assert.deepEqual(posted, ['r1'])
})

test('arrow keys pressed while the page is hidden, or in another pane, do not change the asset', async (t) => {
  const disposers = []
  const listeners = []
  const nothing = () => () => {}
  plugin.register({
    i18n: { register: () => {}, t: (k) => k, onLocaleChange: () => {} },
    onDispose: (fn) => disposers.push(fn),
    socket: () => {},
    onEvent: () => {},
    registerMany: nothing,
    storage: { get: (key, fallback) => fallback, set: () => {} },
    setTimeout: nothing,
    addEventListener: (target, type, fn) => {
      target.addEventListener(type, fn)
      listeners.push(() => target.removeEventListener(type, fn))
      return listeners.at(-1)
    },
  })
  t.after(() => [...listeners, ...disposers].forEach((fn) => fn()))
  const opened = []
  const container = window.document.body.appendChild(window.document.createElement('div'))
  const root = createRoot(container)
  mounted.push({ root, container })
  const assets = ['a', 'b'].map((id) => ({ asset_id: id, project_id: 'p', episode_id: 'e', title: id, revisions: [rev(`${id}1`)] }))
  await act(async () => root.render(React.createElement(AssetReviewViewer, { asset: assets[0], allAssets: assets, onSelectAsset: (next) => opened.push(next.asset_id) })))
  const right = (target) => act(async () => void target.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })))
  const elsewhere = window.document.body.appendChild(window.document.createElement('button'))
  await right(elsewhere)
  elsewhere.remove()
  container.style.visibility = 'hidden'
  await right(window.document.body)
  assert.deepEqual(opened, [])
  container.style.visibility = ''
  await right(window.document.body)
  assert.deepEqual(opened, ['b'])
})

test('a draft waits with its own revision, and a late save clears only what it sent', async (t) => {
  let done
  sdk.mutation = () => ({ mutate: (vars) => (done = () => sdk.mutationOptions.onSuccess(null, vars)), isPending: false })
  t.after(() => delete sdk.mutation)
  const ui = await mount([rev('r2'), rev('r1')])
  const field = () => ui.$('textarea')
  const write = (text) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field(), text)
      field().dispatchEvent(new window.Event('input', { bubbles: true }))
    })
  await write('about r2')
  await act(async () => $selectedVideoId.set('r1'))
  assert.equal(field().value, '')
  await write('about r1')
  await act(async () => $selectedVideoId.set('r2'))
  assert.equal(field().value, 'about r2')

  await ui.click(ui.byText('Send Feedback'))
  await act(async () => $selectedVideoId.set('r1'))
  await act(async () => done())
  assert.equal(field().value, 'about r1')
  await act(async () => $selectedVideoId.set('r2'))
  assert.equal(field().value, '')

  await write('second thought')
  await ui.click(ui.byText('Send Feedback'))
  await write('second thought, and a third')
  await act(async () => done())
  assert.equal(field().value, 'second thought, and a third')
})

test('a draft is still there after leaving the review page and coming back', async () => {
  const first = await mount([rev('r1')])
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(first.$('textarea'), 'half a thought')
    first.$('textarea').dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const { root, container } = mounted.pop()
  await act(async () => root.unmount())
  container.remove()
  const again = await mount([rev('r1')])
  assert.equal(again.$('textarea').value, 'half a thought')
})

test('a file swapped for one of the same date and size cannot be reviewed unseen', async (t) => {
  const posted = []
  sdk.mutation = () => ({ mutate: ({ body }) => posted.push(body.fingerprint), isPending: false })
  t.after(() => delete sdk.mutation)
  const ui = await mount([{ ...rev('r1', 'same'), fingerprint: 'first' }])
  const player = ui.video()
  await ui.render({ ...ui.asset, revisions: [{ ...rev('r1', 'same'), fingerprint: 'second' }] })
  assert.ok(ui.video() !== player, 'the player loads the new file')
  assert.equal(ui.byText('Approve').disabled, true)
  await ui.click(ui.byText('Review the new file'))
  await ui.click(ui.byText('Approve'))
  assert.deepEqual(posted, ['second'])
})


test('history cache is keyed by revision set, not asset alone', async () => {
  sdk.reviews = [review(1, { video_id: 'r1', note: 'first-cut note' })]
  const ui = await mount([rev('r1')])
  await ui.load()
  assert.match(ui.container.textContent, /first-cut note/)
  // A new revision appears; its history must not reuse the r1-only cache entry.
  sdk.reviews = [review(2, { video_id: 'r2', note: 'new-cut note' })]
  await ui.render({ ...ui.asset, revisions: [rev('r2'), rev('r1')] })
  assert.match(ui.container.textContent, /new-cut note/)
  assert.doesNotMatch(ui.container.textContent, /first-cut note/)
})

test('landscape lock uses the video current when fullscreen resolves, not the captured one', async (t) => {
  window.matchMedia = () => ({ matches: true })
  const locks = []
  Object.defineProperty(window, 'screen', { configurable: true, value: { width: 390, height: 844, orientation: { lock: (m) => { locks.push(m); return Promise.resolve() } } } })
  let resolveFs
  let fsEl = null
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fsEl })
  t.after(() => { delete window.matchMedia; delete document.fullscreenElement; delete window.HTMLElement.prototype.requestFullscreen })
  window.HTMLElement.prototype.requestFullscreen = function () {
    fsEl = this
    return new Promise((resolve) => { resolveFs = resolve })
  }
  const ui = await mount([rev('r2'), rev('r1')])
  await ui.load()
  const oldVideo = ui.video()
  Object.defineProperty(oldVideo, 'videoWidth', { configurable: true, value: 1080 })
  Object.defineProperty(oldVideo, 'videoHeight', { configurable: true, value: 1920 }) // portrait: captured el must not lock
  await ui.click(ui.button('Play'))
  // Switch to a wide revision while the fullscreen promise is still pending.
  await act(async () => $selectedVideoId.set('r1'))
  const newVideo = ui.video()
  assert.ok(newVideo !== oldVideo)
  Object.defineProperty(newVideo, 'videoWidth', { configurable: true, value: 1920 })
  Object.defineProperty(newVideo, 'videoHeight', { configurable: true, value: 1080 })
  await act(async () => resolveFs())
  assert.deepEqual(locks, ['landscape'])
})
