// Behavioral tests for the episode timeline: see desktop_harness.mjs for the setup.
import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { window, React, createRoot, act, sdk, stateOf, internals } from './desktop_harness.mjs'

const { EpisodeDetailView, $drafts, $episodeTab, ScreeningDirectiveCard, $selectedAssetId, TimelineWorkspace, FilmTiles, CutStrip, $timelineSeek, tlTicks, tlPartIndexAt, tlSnap, tlZoomToPps, tlSampleStep, fmtTimecode, fmtDuration } = internals

// --- fixture: a 100 s cut in three parts; the second has its own 20 s clip ---
const revision = (id, revisionLabel, extra = {}) => ({
  id, revision: revisionLabel, version: `${id}-ver`, filename: `${id}.mp4`, file_path: `/lib/${id}.mp4`, media_type: 'video', size: 10, modified: 0, review: null, is_latest: true, ...extra,
})
const part = (id, index, start, end, extra = {}) => ({
  id, index, kind: 'scene', label: `S0${index + 1}`, title: `Scene ${index + 1}`, chapter: null, start_s: start, end_s: end, duration_s: end - start,
  start_frame: start * 30, end_frame: end * 30, clip: null, related: [], stills: [], cards: [], note_count: 0, ...extra,
})
const noteRow = (id, time, extra = {}) => ({
  id, decision: 'feedback', note: `note ${id}`, reviewer: 'owner', created_utc: '2026-12-27T10:00:00Z', video_id: 'cut1', revision: 'v2', on_cut: true, time_s: time, part_id: 'scene_01', ...extra,
})
const timeline = (extra = {}) => ({
  project_id: 'p', episode_id: 'e', episode_title: 'Episode', code: 'E', duration_s: 100, fps: 30, frames: 3000,
  cut: { asset_id: 'a1', asset_title: 'Main cut', video_id: 'cut1', version: 'cut1-ver', fingerprint: 'cut1-print', revision: 'v2', review: null, is_latest: true, filename: 'cut1.mp4', file_path: '/lib/cut1.mp4', media_type: 'video', mime_type: 'video/mp4', size: 10, modified: 0, width: 1920, height: 1080 },
  cuts: [],
  timing: { source: 'manifest', declared_duration_s: 100, matches_cut: true },
  parts: [
    part('scene_01', 0, 0, 30),
    part('scene_02', 1, 30, 60, {
      clip: { asset_id: 'c1', title: 'Scene two clip', media_type: 'video', latest_id: 'clip1', latest_revision: 'v1', latest_review: null, revision_count: 1, duration_s: 30, revisions: [revision('clip1', 'v1', { duration_s: 30 })] },
    }),
    part('scene_03', 2, 60, 100),
  ],
  chapters: [{ title: 'Opening', start_s: 0, end_s: 60 }, { title: 'Close', start_s: 60, end_s: 100 }],
  notes: [noteRow(1, 5), noteRow(2, 45, { part_id: 'scene_02' })],
  general_notes: [],
  summary: { parts: 3, clips_loaded: 1, notes: 2, notes_on_cut: 2, open_feedback: 2 },
  ...extra,
})

const mounted = []
afterEach(async () => {
  for (const { root, container } of mounted.splice(0)) {
    await act(async () => root.unmount())
    container.remove()
  }
  $timelineSeek.set(null)
  $drafts.set({})
  delete sdk.timeline
  delete sdk.mutation
  delete sdk.failing
  delete sdk.loading
  delete sdk.snapshot
})

// The workspace follows the player on a polled clock (50 ms without rAF).
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 130))))

async function mount(view = timeline(), props = {}) {
  sdk.timeline = view
  const container = window.document.body.appendChild(window.document.createElement('div'))
  const root = createRoot(container)
  mounted.push({ root, container })
  const episode = { project_id: 'p', episode_id: 'e', title: 'Episode', code: 'E', assets: [], cut: null }
  const render = () => act(async () => root.render(React.createElement(TimelineWorkspace, { episode, defaultReviewer: 'owner', onOpenAsset: () => {}, onShowAssets: () => {}, onMutated: () => {}, ...props })))
  await render()
  const $ = (selector) => container.querySelector(selector)
  const $$ = (selector) => [...container.querySelectorAll(selector)]
  const video = () => $('[data-sr-player] video')
  const fire = (target, event) => act(async () => void target.dispatchEvent(event))
  const load = async (duration = 100) => {
    Object.assign(stateOf(video()), { duration, readyState: 4 })
    await fire(video(), new window.Event('loadedmetadata'))
    await settle()
  }
  const click = async (target) => {
    await fire(target, new window.MouseEvent('click', { bubbles: true, cancelable: true }))
    await settle()
  }
  const press = async (key, target = window.document.body, init = {}) => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
    await fire(target, event)
    await settle()
    return event
  }
  const now = () => stateOf(video()).currentTime
  const buttonNamed = (pattern) => $$('button').find((item) => pattern.test(item.textContent))
  // What a live update does: new data, same mounted workspace.
  const update = async (next) => {
    sdk.timeline = next
    await render()
    await settle()
  }
  const write = async (text) => {
    const field = $('textarea')
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field, text)
      field.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
  }
  return { container, $, $$, video, load, click, press, now, buttonNamed, update, write }
}

// --- pure helpers ---

test('a moment on a boundary belongs to the part that starts there', () => {
  const { parts } = timeline()
  assert.equal(tlPartIndexAt(parts, 0), 0)
  assert.equal(tlPartIndexAt(parts, 29.98), 0)
  const pair = [part('a', 0, 0, 20.333), part('b', 1, 20.333, 60)]
  assert.deepEqual([20.33, 20.332, 20.333].map((time) => tlPartIndexAt(pair, time)), [0, 0, 1])
  assert.equal(tlPartIndexAt(parts, 30), 1)
  assert.equal(tlPartIndexAt(parts, 1000), 2)
  assert.equal(tlPartIndexAt([part('x', 0, 10, 20)], 3), -1)
})

test('snapping picks the nearest point inside the tolerance and otherwise leaves the time alone', () => {
  assert.equal(tlSnap(29.7, [0, 30, 60], 0.5), 30)
  assert.equal(tlSnap(29.7, [29.5, 30], 0.5), 29.5)
  assert.equal(tlSnap(29, [0, 30, 60], 0.5), 29)
})

test('timecode always has four fields and counts frames, not hundredths', () => {
  assert.equal(fmtTimecode(0, 30), '00:00:00:00')
  assert.equal(fmtTimecode(64.8334, 30), '00:01:04:25')
  assert.equal(fmtTimecode(3600.5, 24), '01:00:00:12')
  assert.equal(fmtTimecode(12.34, null), '00:12.3')
  assert.equal(fmtDuration(636.933), '10:36')
})

test('the ruler stays bounded at every zoom and shows single frames when close', () => {
  for (const pps of [0.05, 1, 40, 900]) {
    const { ticks } = tlTicks(0, 3600, pps, 30)
    assert.ok(ticks.length <= 600, `${ticks.length} ticks at ${pps}px/s`)
  }
  const close = tlTicks(10, 12, 900, 30)
  assert.ok(Math.abs(close.minor - 1 / 30) < 1e-9, `minor step ${close.minor}`)
})

test('zoom runs from fit to frame level and never below fit', () => {
  assert.equal(tlZoomToPps(0, 2, 200), 2)
  assert.equal(Math.round(tlZoomToPps(1, 2, 200)), 200)
  assert.equal(tlZoomToPps(0.5, 300, 200), 300)
  assert.equal(tlSampleStep(3), 4)
})

// --- the workspace ---

test('lays out every part, one clip slot per part, and the notes on the cut', async () => {
  const view = await mount()
  assert.equal(view.$$('.sr-tl-block').length, 3)
  assert.equal(view.$$('.sr-tl-clip[data-state=loaded]').length, 1)
  assert.equal(view.$$('.sr-tl-note').length, 2)
  assert.equal(view.$$('.sr-tl-chapter').length, 2)
  assert.match(view.video().getAttribute('src'), /cut1/)
})

test('clicking a part seeks the cut there and selects it', async () => {
  const view = await mount()
  await view.load()
  await view.click(view.$('.sr-tl-block[data-part="scene_03"]'))
  assert.equal(view.now(), 60)
  assert.equal(view.$('.sr-tl-block[data-selected=true]').dataset.part, 'scene_03')
  assert.equal(view.$('.sr-tl-block[data-current=true]').dataset.part, 'scene_03')
})

test('a seek made before the video is ready is applied when it loads', async () => {
  const view = await mount()
  await view.click(view.$('.sr-tl-block[data-part="scene_02"]'))
  await view.load()
  assert.equal(view.now(), 30)
})

test('arrow keys walk the parts; typing in a field does not', async () => {
  const view = await mount()
  await view.load()
  await view.press('ArrowDown')
  assert.equal(view.now(), 30)
  await view.press('ArrowDown')
  assert.equal(view.now(), 60)
  await view.press('ArrowUp')
  assert.equal(view.now(), 30)
  await view.press('n')
  const field = view.$('textarea')
  const typed = await view.press('ArrowDown', field)
  assert.equal(typed.defaultPrevented, false)
  assert.equal(view.now(), 30)
})

test('a clip plays in the monitor, and Escape returns to the cut at the same moment', async () => {
  const view = await mount()
  await view.load()
  await view.click(view.$('.sr-tl-clip[data-state=loaded]'))
  assert.match(view.video().getAttribute('src'), /clip1/)
  await view.load(30)
  stateOf(view.video()).currentTime = 12
  await settle()
  await view.press('Escape')
  assert.match(view.video().getAttribute('src'), /cut1/)
  await view.load()
  assert.equal(view.now(), 42)
})

test('seeking outside the open clip goes back to the cut', async () => {
  const view = await mount()
  await view.load()
  await view.click(view.$('.sr-tl-clip[data-state=loaded]'))
  await view.load(30)
  await view.click(view.$('.sr-tl-block[data-part="scene_03"]'))
  assert.match(view.video().getAttribute('src'), /cut1/)
  await view.load()
  assert.equal(view.now(), 60)
})

test('N stamps the playhead and the note is filed against the cut on screen', async () => {
  const posted = []
  sdk.mutation = () => ({ isPending: false, mutate: ({ body }) => posted.push(body) })
  const view = await mount()
  await view.load()
  stateOf(view.video()).currentTime = 47.25
  await settle()
  await view.press('n')
  assert.equal(stateOf(view.video()).paused, true)
  await view.write('hold this longer')
  await view.click(view.buttonNamed(/Add note/))
  assert.deepEqual(posted, [
    { video_id: 'cut1', version: 'cut1-ver', fingerprint: 'cut1-print', decision: 'feedback', note: 'hold this longer', time_s: 47.25, reviewer: 'owner', source: 'hermes-desktop' },
  ])
})

test('an empty note is refused before anything is sent', async () => {
  const posted = []
  sdk.mutation = () => ({ isPending: false, mutate: (value) => posted.push(value) })
  const view = await mount()
  await view.load()
  await view.press('n')
  const add = view.buttonNamed(/Add note/)
  if (!add.disabled) await view.click(add)
  assert.deepEqual(posted, [])
})

test('looping a part jumps back to its start at the end', async () => {
  const view = await mount()
  await view.load()
  await view.click(view.$('.sr-tl-block[data-part="scene_02"]'))
  await view.press('p')
  Object.assign(stateOf(view.video()), { currentTime: 59.99, paused: false })
  await settle()
  assert.equal(view.now(), 30)
})

test('a chat card asking for a moment opens the timeline there, once', async () => {
  $timelineSeek.set({ project: 'p', episode: 'e', time: 72 })
  const view = await mount()
  await view.load()
  assert.equal(view.now(), 72)
  assert.equal($timelineSeek.get(), null)
})

test('a request for another episode is left for that episode', async () => {
  $timelineSeek.set({ project: 'p', episode: 'other', time: 72 })
  const view = await mount()
  await view.load()
  assert.equal(view.now(), 0)
  assert.equal($timelineSeek.get().episode, 'other')
})

test('an episode without a cut explains itself instead of drawing lanes', async () => {
  const view = await mount(timeline({ cut: null, parts: [], chapters: [], notes: [], duration_s: null, fps: null, frames: null }))
  assert.equal(view.$$('.sr-tl-block').length, 0)
  assert.equal(view.video(), null)
  assert.match(view.container.textContent, /No cut to lay out yet/)
})

test('the card strip draws parts in proportion and stays away from a single part', async () => {
  const container = window.document.body.appendChild(window.document.createElement('div'))
  const root = createRoot(container)
  mounted.push({ root, container })
  await act(async () => root.render(React.createElement(CutStrip, { strip: [{ kind: 'scene', start_s: 0, end_s: 30 }, { kind: 'card', start_s: 30, end_s: 40 }] })))
  assert.deepEqual([...container.querySelectorAll('i')].map((item) => [item.dataset.kind, item.style.flexGrow]), [['scene', '30'], ['card', '10']])
  await act(async () => root.render(React.createElement(CutStrip, { strip: [{ kind: 'scene', start_s: 0, end_s: 30 }] })))
  assert.equal(container.querySelector('i'), null)
})

// --- a review is about the file that was watched ---

const cutRevision = (id, label, extra = {}) => timeline({
  cut: { ...timeline().cut, video_id: id, version: `${id}-ver`, revision: label, filename: `${id}.mp4`, file_path: `/lib/${id}.mp4`, ...extra },
  main: { asset_id: 'a1', video_id: 'cut3', revision: 'v3', title: 'Main cut' },
})
const posts = () => {
  const posted = []
  sdk.mutation = () => ({ isPending: false, mutate: ({ body }) => posted.push(body) })
  return posted
}
const at = async (view, time) => {
  stateOf(view.video()).currentTime = time
  await settle()
}

test('a revision published mid-note is offered, not swapped in', async () => {
  const posted = posts()
  const view = await mount(cutRevision('cut1', 'v2'))
  await view.load()
  await at(view, 47.25)
  await view.press('n')
  await view.write('hold this longer')
  // The next answer to "the episode's cut" is v3; to "revision cut1" it is still v2.
  await view.update((key) => (key.includes('cut1') ? cutRevision('cut1', 'v2') : cutRevision('cut3', 'v3')))
  assert.match(view.video().getAttribute('src'), /cut1/)
  await view.click(view.buttonNamed(/Add note/))
  await view.click(view.buttonNamed(/Approve cut/))
  assert.deepEqual(posted.map((body) => [body.video_id, body.version, body.decision]), [['cut1', 'cut1-ver', 'feedback'], ['cut1', 'cut1-ver', 'approved']])
  assert.equal(posted[0].time_s, 47.25)

  await view.click(view.buttonNamed(/^Open v3$/))
  assert.match(view.video().getAttribute('src'), /cut3/)
  assert.doesNotMatch(view.container.textContent, /00:47/, 'the stamp belongs to the other file')
  assert.equal(view.$('textarea').value, '', 'and so do the words')
  await view.press('n') // before v3 has loaded
  await view.write('about v3')
  await view.click(view.buttonNamed(/Add note/))
  assert.deepEqual([posted.at(-1).video_id, posted.at(-1).time_s, posted.at(-1).note], ['cut3', 0, 'about v3'])
  await act(async () => $timelineSeek.set({ project: 'p', episode: 'e', video: 'cut1' }))
  await settle()
  assert.equal(view.$('textarea').value, 'hold this longer')
})

test('a save that returns late clears the note it sent and nothing else', async () => {
  let done
  sdk.mutation = () => ({ isPending: false, mutate: (vars) => (done = () => sdk.mutationOptions.onSuccess(null, vars)) })
  const view = await mount((key) => (key.includes('cut3') ? cutRevision('cut3', 'v3') : cutRevision('cut1', 'v2')))
  await view.load()
  await view.press('n')
  await view.write('first')
  await view.click(view.buttonNamed(/Add note/))
  await view.write('first, and more')
  await act(async () => done())
  assert.equal(view.$('textarea').value, 'first, and more')
  await view.click(view.buttonNamed(/Add note/))
  await view.click(view.buttonNamed(/^Open v3$/))
  await view.press('n')
  await view.write('about v3')
  await act(async () => done())
  assert.equal(view.$('textarea').value, 'about v3')
  await act(async () => $timelineSeek.set({ project: 'p', episode: 'e', video: 'cut1' }))
  await settle()
  assert.equal(view.$('textarea').value, '')
})

test('a file overwritten on disk cannot be reviewed until it is looked at again', async () => {
  const posted = posts()
  const view = await mount(cutRevision('cut1', 'v2'))
  await view.load()
  await view.press('n')
  await view.write('late cut')
  await view.update(cutRevision('cut1', 'v2', { version: 'cut1-overwritten' }))
  assert.equal(view.buttonNamed(/Add note/).disabled, true)
  assert.equal(view.buttonNamed(/Approve cut/).disabled, true)
  assert.match(view.$('[role="alert"]').textContent, /replaced on disk/)
  await view.click(view.buttonNamed(/Review the new file/))
  await view.click(view.buttonNamed(/Add note/))
  assert.deepEqual(posted.map((body) => [body.version, body.time_s]), [['cut1-overwritten', null]])
})

test('a link to one revision opens that revision at that moment', async () => {
  $timelineSeek.set({ project: 'p', episode: 'e', time: 42, video: 'cut1' })
  const view = await mount((key) => (key.includes('cut1') ? cutRevision('cut1', 'v2') : cutRevision('cut3', 'v3')))
  await view.load()
  assert.match(view.video().getAttribute('src'), /cut1/)
  assert.equal(view.now(), 42)
  assert.equal($timelineSeek.get(), null)
})

test('a link followed while another revision is open switches to its own', async () => {
  const view = await mount((key) => (key.includes('cut1') ? cutRevision('cut1', 'v2') : cutRevision('cut3', 'v3')))
  await view.load()
  assert.match(view.video().getAttribute('src'), /cut3/)
  await act(async () => $timelineSeek.set({ project: 'p', episode: 'e', time: 42, video: 'cut1' }))
  await view.load()
  assert.match(view.video().getAttribute('src'), /cut1/)
  assert.equal(view.now(), 42)
})

test('a link to a deleted revision falls back to what is there', async () => {
  $timelineSeek.set({ project: 'p', episode: 'e', time: 42, video: 'gone' })
  sdk.failing = 'timeline'
  const view = await mount((key) => (key.includes('gone') ? undefined : cutRevision('cut3', 'v3')))
  assert.match(view.video().getAttribute('src'), /cut3/)
  assert.equal($timelineSeek.get(), null)
})

test('a failed refresh leaves the player where it is', async () => {
  const view = await mount()
  await view.load()
  const before = view.video()
  sdk.failing = 'timeline'
  await view.update(sdk.timeline)
  assert.ok(view.video() === before)
})

// --- keys ---

test('keys pressed for another pane, or while the timeline is hidden, are left alone', async () => {
  const view = await mount()
  await view.load()
  const elsewhere = window.document.body.appendChild(window.document.createElement('button'))
  for (const key of [' ', 'ArrowDown', 'Home', 'n', '+', 'Escape']) {
    assert.equal((await view.press(key, elsewhere)).defaultPrevented, false, `${key} in another pane`)
  }
  elsewhere.remove()
  view.container.style.visibility = 'hidden'
  for (const key of [' ', 'ArrowDown', 'n', '+']) {
    assert.equal((await view.press(key)).defaultPrevented, false, `${key} while hidden`)
  }
  assert.equal(stateOf(view.video()).paused, true)
  assert.equal(view.now(), 0)
})

test('the shortcuts work with the player focused', async () => {
  const view = await mount()
  await view.load()
  const player = view.$('[data-sr-player]')
  await view.press('ArrowDown', player)
  assert.equal(view.now(), 30)
  await view.press('n', player)
  assert.ok(view.$('textarea'))
})

test('Escape is taken only when there is something to leave, and disarms the loop', async () => {
  const view = await mount()
  await view.load()
  assert.equal((await view.press('Escape')).defaultPrevented, false)
  await view.click(view.$('.sr-tl-block[data-part="scene_02"]'))
  await view.press('p')
  assert.equal((await view.press('Escape')).defaultPrevented, true)
  await view.click(view.$('.sr-tl-block[data-part="scene_01"]'))
  Object.assign(stateOf(view.video()), { currentTime: 29.99, paused: false })
  await settle()
  assert.equal(view.now(), 29.99, 'the next part must not loop')
})

// --- loading ---

test('the playhead holds its place while the cut loads again', async () => {
  const view = await mount()
  await view.load()
  await view.click(view.$('.sr-tl-clip[data-state=loaded]'))
  await view.load(30)
  await at(view, 12)
  await view.press('Escape')
  await settle()
  await view.press('n') // before the cut has loaded
  assert.match(view.container.textContent, /00:42 · S02/)
})

test('two quick steps before the video loads are two parts', async () => {
  const view = await mount()
  await view.press('ArrowDown')
  await view.press('ArrowDown')
  await view.load()
  assert.equal(view.now(), 60)
})

test('a clip already on the monitor plays on when it is asked for again', async () => {
  const view = await mount()
  await view.load()
  await view.click(view.$('.sr-tl-clip[data-state=loaded]'))
  await view.load(30)
  Object.assign(stateOf(view.video()), { currentTime: 12, paused: true })
  await view.click(view.$('.sr-tl-clip[data-state=loaded]'))
  assert.equal(stateOf(view.video()).paused, false)
  assert.equal(view.now(), 12)
})

test('a cut whose length only the browser knows keeps its timeline while a clip is open', async () => {
  const view = await mount(timeline({ duration_s: null, parts: timeline().parts.map((item, i) => (i === 2 ? { ...item, end_s: null, duration_s: null } : item)) }))
  await view.load()
  await view.click(view.$('.sr-tl-clip[data-state=loaded]'))
  await view.load(30)
  assert.equal(view.$$('.sr-tl-block').length, 3)
})

test('filmstrip tiles are drawn again after a resize, and only for parts in view', async () => {
  let drawn = 0
  const requested = new Set()
  window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage: () => { drawn += 1 } })
  const cache = { $version: { get: () => 0, listen: () => () => {} }, get: (time) => (requested.add(time), {}), request: () => {}, nearest: () => null }
  const container = window.document.body.appendChild(window.document.createElement('div'))
  const root = createRoot(container)
  mounted.push({ root, container })
  const render = (props) => act(async () => root.render(React.createElement(FilmTiles, { cache, part: part('a', 0, 0, 40), end: 40, pps: 10, blockLeft: 0, blockWidth: 400, viewLeft: 0, viewRight: 900, tileW: 100, tileH: 56, ...props })))
  await render()
  assert.equal(drawn, 4)
  await render()
  assert.equal(drawn, 4)
  await render({ tileH: 57 })
  assert.equal(drawn, 8)
  requested.clear()
  await render({ blockLeft: 5000 })
  assert.equal(requested.size, 0)
})

// --- the card in chat ---

test('a chat card waits for the library, then opens its revision at its moment', async () => {
  const asset = { asset_id: 'a1', project_id: 'p', episode_id: 'e', title: 'Main cut', latest_revision: 'v2', revisions: [{ id: 'cut2' }, { id: 'cut1' }] }
  sdk.snapshot = { assets: [asset], episodes: [{ project_id: 'p', episode_id: 'e', cut: { asset_id: 'a1', duration_s: 90, strip: [] } }] }
  const container = window.document.body.appendChild(window.document.createElement('div'))
  const root = createRoot(container)
  mounted.push({ root, container })
  const attrs = { project: 'p', episode: 'e', asset: 'a1', video: 'cut1', t: '42' }
  const render = () => act(async () => root.render(React.createElement(ScreeningDirectiveCard, { attrs: { ...attrs } })))
  const button = () => container.querySelector('button')

  sdk.loading = 'snapshot'
  await render()
  assert.equal(button().disabled, true)
  await act(async () => button().click())
  assert.equal($timelineSeek.get(), null)
  assert.equal($selectedAssetId.get(), null)

  delete sdk.loading
  await render()
  assert.equal(button().disabled, false)
  assert.equal(button().textContent, 'Timeline')
  await act(async () => button().click())
  assert.deepEqual($timelineSeek.get(), { project: 'p', episode: 'e', time: 42, video: 'cut1' })
})

// --- what is on screen is what is played and reviewed ---

test('Play part stops at the end of the part, and playing on from there is not stopped again', async () => {
  const view = await mount()
  await view.load()
  await view.click(view.$('.sr-tl-block[data-part="scene_02"]'))
  await view.click(view.buttonNamed(/^Play part$/))
  assert.deepEqual([view.now(), stateOf(view.video()).paused], [30, false])
  await at(view, 45)
  assert.equal(stateOf(view.video()).paused, false)
  await at(view, 59.98)
  assert.equal(stateOf(view.video()).paused, true)
  stateOf(view.video()).paused = false
  await at(view, 60.5)
  assert.equal(stateOf(view.video()).paused, false)
})

test('moving somewhere else while a part plays on its own cancels the stop', async () => {
  const view = await mount()
  await view.load()
  await view.click(view.$('.sr-tl-block[data-part="scene_02"]'))
  await view.click(view.buttonNamed(/^Play part$/))
  await at(view, 40)
  await at(view, 80) // dragged there on the player's own bar
  assert.equal(stateOf(view.video()).paused, false)
  await at(view, 59.98)
  assert.equal(stateOf(view.video()).paused, false)
})

test('a note cannot be filed against the cut while a clip is on screen', async () => {
  const posted = posts()
  const view = await mount()
  await view.load()
  await view.press('n')
  await view.write('half a thought')
  await view.click(view.$('.sr-tl-clip[data-state=loaded]'))
  await view.load(45) // longer than its slot, which ends at 60
  stateOf(view.video()).paused = false
  await at(view, 29.5)
  assert.equal(stateOf(view.video()).paused, false)
  await at(view, 30)
  assert.equal(stateOf(view.video()).paused, true, 'the cut leaves the clip here')
  assert.match(view.container.textContent, /Play on for the rest/)
  stateOf(view.video()).paused = false
  await at(view, 30.5)
  await at(view, 44)
  assert.equal(stateOf(view.video()).paused, false, 'asked for the rest')
  assert.doesNotMatch(view.container.textContent, /Play on for the rest/)
  await view.click(view.buttonNamed(/^Notes/))
  assert.ok(!view.$('textarea'))
  assert.ok(!view.buttonNamed(/Approve cut/))
  assert.match(view.container.textContent, /Your draft is kept/)

  await view.press('n')
  assert.match(view.video().getAttribute('src'), /cut1/)
  await view.load()
  assert.ok(view.now() > 59.9 && view.now() < 60, `${view.now()} is still in the clip's part`)
  assert.equal(view.$('textarea').value, 'half a thought')
  await view.click(view.buttonNamed(/Add note/))
  assert.deepEqual(posted.map((body) => [body.video_id, body.time_s]), [['cut1', 59.96]])
})

test('a note about the cut leaves the clip that is on screen', async () => {
  const view = await mount()
  await view.load()
  await view.click(view.$('.sr-tl-clip[data-state=loaded]'))
  await view.load(30)
  await view.click(view.$$('.sr-tl-note')[1]) // 45 s, inside the clip's slot
  assert.match(view.video().getAttribute('src'), /cut1/)
  await view.load()
  assert.equal(view.now(), 45)
})

test('a note from another revision opens that revision, unless its file was replaced', async () => {
  const notes = [noteRow(7, 12, { on_cut: false, playable: true, video_id: 'cut1', part_id: null }), noteRow(8, 20, { on_cut: false, playable: false, video_id: 'cut0', revision: 'v1', part_id: null })]
  const view = await mount((key) => ({ ...(key.includes('cut1') ? cutRevision('cut1', 'v2') : cutRevision('cut3', 'v3')), notes }))
  await view.load()
  assert.match(view.video().getAttribute('src'), /cut3/)
  assert.deepEqual(view.$$('.sr-tl-note').map((item) => item.disabled), [false, true])
  await view.click(view.$$('.sr-tl-note')[0])
  await view.load()
  assert.match(view.video().getAttribute('src'), /cut1/)
  assert.equal(view.now(), 12)
})

test('a chapter that was given a clip shows it', async () => {
  const clip = timeline().parts[1].clip
  const view = await mount(timeline({ parts: [part('one', 0, 0, 50, { kind: 'chapter' }), part('two', 1, 50, 100, { kind: 'chapter', clip })] }))
  await view.load()
  assert.equal(view.$$('.sr-tl-clip').length, 1)
  await view.click(view.$('.sr-tl-block[data-part="two"]'))
  assert.ok(view.buttonNamed(/^Play clip$/))
})

test('a draft is still there after leaving the timeline, and is kept apart from the episode gate', async () => {
  const first = await mount()
  await first.load()
  await at(first, 12)
  await first.press('n')
  await first.write('half a thought')
  const { root, container } = mounted.pop()
  await act(async () => root.unmount())
  container.remove()

  const again = await mount()
  await again.load()
  await again.click(again.buttonNamed(/^Notes/))
  assert.equal(again.$('textarea').value, 'half a thought')
  assert.match(again.container.textContent, /00:12/)

  // The gate on the episode's other tab, closed and opened again.
  $episodeTab.set('assets')
  const episode = { project_id: 'p', episode_id: 'e', title: 'Episode', code: 'E', assets: [], cut: null, asset_count: 0, approved_assets: 0, feedback_assets: 0, unreviewed_assets: 0, latest_modified: 0, folder_rel: 'x' }
  const gate = async () => {
    const box = window.document.body.appendChild(window.document.createElement('div'))
    const at = createRoot(box)
    mounted.push({ root: at, container: box })
    await act(async () => at.render(React.createElement(EpisodeDetailView, { episode, defaultReviewer: 'owner', onBack: () => {}, onSelectAsset: () => {}, onMutated: () => {} })))
    return box.querySelector('textarea')
  }
  const field = await gate()
  assert.equal(field.value, '')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field, 'not yet')
    field.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const closed = mounted.pop()
  await act(async () => closed.root.unmount())
  closed.container.remove()
  assert.equal((await gate()).value, 'not yet')
})

test('the timeline reads the closure-aware review_state, not the raw verdict', async () => {
  // The cut's ledger verdict is feedback, but the episode went public after it:
  // the timeline badge and the revision dots must agree with the asset list.
  const base = timeline()
  const view = timeline({
    cut: { ...base.cut, review: 'feedback', review_state: 'published' },
    cuts: [{
      asset_id: 'a1', title: 'Main cut', media_type: 'video', latest_id: 'cut1', latest_revision: 'v2',
      latest_review: 'feedback', review_state: 'published', revision_count: 2, duration_s: 100,
      revisions: [
        { ...revision('cut1', 'v2'), review: 'feedback', review_state: 'published', is_latest: true },
        { ...revision('cut0', 'v1'), review: null, review_state: 'open', is_latest: false },
      ],
    }],
    parts: [
      part('scene_01', 0, 0, 50),
      part('scene_02', 1, 50, 100, {
        clip: {
          asset_id: 'c1', title: 'Scene two clip', media_type: 'video', latest_id: 'clip1', latest_revision: 'v1',
          latest_review: 'feedback', review_state: 'published', revision_count: 1, duration_s: 50,
          revisions: [{ ...revision('clip1', 'v1', { duration_s: 50 }), review: 'feedback', review_state: 'published' }],
        },
      }),
    ],
  })
  const m = await mount(view)
  await m.load()
  const cut = m.$('.sr-tl-clip')
  assert.ok(cut)
  assert.notEqual(cut.getAttribute('data-review'), 'feedback')
  // Open the Cut tab in the inspector: the badge comes from the payload's
  // closure-aware review_state, not the raw ledger verdict (which is feedback).
  const cutTab = m.buttonNamed(/^Cut$/)
  assert.ok(cutTab)
  await m.click(cutTab)
  assert.match(m.container.textContent, /Published, not approved/)
})
