// Behavioral tests for the web dashboard page: the shipped bundle mounted with
// React into jsdom, with the host SDK reduced to an authenticated fetch.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { afterEach } from 'node:test'
import vm from 'node:vm'
import { window, React, createRoot, act } from './desktop_harness.mjs'

const SOURCE = readFileSync(new URL('../dashboard/dist/index.js', import.meta.url), 'utf8')
const MB = 1024 * 1024

const rev = (id, size = 10) => ({ id, version: `${id}-ver`, fingerprint: `${id}-print`, revision: 'v1', filename: `${id}.mp4`, file_path: `/lib/${id}.mp4`, media_type: 'video', size, is_latest: true, review: null, note: '' })
const asset = (id, episode, review, size) => ({
  asset_id: id, project_id: 'p', episode_id: episode, title: `Asset ${id}`, note: `sha256 ${'a1'.repeat(32)}`, latest_id: `${id}-rev`, latest_revision: 'v1', latest_review: review, latest_size: 10, revisions: [rev(`${id}-rev`, size)],
})
const episode = (id, review, gate, size) => ({
  project_id: 'p', episode_id: id, code: id.toUpperCase(), title: `Title ${id}`, description: '', asset_count: 1, gate_decision: gate, kanban: null, cut: null,
  approved_assets: review === 'approved' ? 1 : 0, feedback_assets: review === 'feedback' ? 1 : 0, unreviewed_assets: review ? 0 : 1, assets: [asset(`${id}a`, id, review, size)],
})
const snapshot = (size) => {
  const episodes = [episode('ep1', 'feedback', null, size), episode('ep2', 'approved', 'approved'), episode('ep3', null, null)]
  return { config: { default_reviewer: 'ian' }, projects: [{ project_id: 'p', title: 'Show', episode_count: 3, asset_count: 3, episodes }], episodes, assets: episodes.flatMap((item) => item.assets) }
}

const mounted = []
const timers = new Set()
Object.defineProperty(window.document, 'hidden', { value: false, configurable: true })
// What the page does once a minute.
const poll = async () => {
  for (const run of [...timers]) await act(async () => run())
  await settle()
}
afterEach(async () => {
  timers.clear()
  for (const { root, container } of mounted.splice(0)) {
    await act(async () => root.unmount())
    container.remove()
  }
})
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))))

async function mount({ size, authRequired = false, answer, sdk = {}, globals = {}, phone = false } = {}) {
  const calls = []
  const json = (data, status = 200) => ({ ok: status < 400, status, json: async () => data, blob: async () => new Blob(['x']) })
  const authedFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', signal: init.signal, body: init.body ? JSON.parse(init.body) : null })
    const custom = answer?.(url, init)
    if (custom) return json(...(await custom))
    if (url.includes('/snapshot')) return json(snapshot(size))
    return json([])
  }
  const pages = {}
  const host = {
    location: { search: '' }, matchMedia: () => ({ matches: phone }), screen: { width: phone ? 390 : 1440, height: phone ? 844 : 900, orientation: { lock: (mode) => (globals.__locks?.push(mode), Promise.resolve()) } }, __HERMES_AUTH_REQUIRED__: authRequired,
    __HERMES_PLUGIN_SDK__: { React, hooks: {}, components: {}, authedFetch, ...sdk },
    __HERMES_PLUGINS__: { register: (id, component) => { pages[id] = component } },
  }
  const refuse = () => { throw new Error('bare fetch() used') }
  vm.runInNewContext(SOURCE, {
    window: host, document: window.document, URLSearchParams, console, setTimeout, clearTimeout, fetch: refuse, AbortController,
    setInterval: (run) => (timers.add(run), run), clearInterval: (run) => timers.delete(run), ...globals,
    URL: { createObjectURL: () => 'blob:held', revokeObjectURL: () => {} },
  })
  const container = window.document.body.appendChild(window.document.createElement('div'))
  let entry = null
  const show = async () => {
    entry = { root: createRoot(container), container }
    mounted.push(entry)
    await act(async () => entry.root.render(React.createElement(pages['screening-room'])))
    await settle()
  }
  await show()
  // The host unmounts the page when another tab is opened.
  const remount = async () => {
    mounted.splice(mounted.indexOf(entry), 1)
    await act(async () => entry.root.unmount())
    await show()
  }
  const $ = (selector) => container.querySelector(selector)
  const cards = () => [...container.querySelectorAll('.hsr-card')]
  const click = async (target) => {
    await act(async () => void target.dispatchEvent(new window.MouseEvent('click', { bubbles: true })))
    await settle()
  }
  const button = (label) => [...container.querySelectorAll('button')].find((item) => item.textContent.trim() === label)
  const type = (field, value) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value)
      field.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
  const openAsset = async (code) => {
    await click(cards().find((item) => item.textContent.startsWith(code)))
    await click($('.hsr-grid .hsr-card'))
  }
  return { container, $, cards, click, button, type, calls, openAsset, remount }
}

test('every request goes through the host\'s authenticated fetch', async () => {
  const page = await mount()
  assert.equal(page.cards().length, 3)
  await page.openAsset('EP1')
  assert.ok(page.calls.some((call) => call.url.includes('/reviews')))
})

test('typing a reviewer name does not reload the library', async () => {
  const page = await mount()
  await page.openAsset('EP1')
  const field = page.$('input[aria-label="Reviewer"]')
  assert.equal(field.value, 'ian')
  const before = page.calls.filter((call) => call.url.includes('/snapshot')).length
  await page.type(field, 'ian l')
  await settle()
  assert.equal(page.calls.filter((call) => call.url.includes('/snapshot')).length, before)
  assert.equal(field.value, 'ian l')
})

test('the status filter applies to episodes, and an empty result can be cleared', async () => {
  const page = await mount()
  await page.click(page.button('Feedback'))
  assert.deepEqual(page.cards().map((item) => item.textContent.slice(0, 3)), ['EP1'])
  await page.type(page.$('input[aria-label="Search"]') || page.$('input'), 'nothing like this')
  assert.equal(page.cards().length, 0)
  await page.click(page.button('Clear filters'))
  assert.equal(page.cards().length, 3)
})

test('on loopback a large file waits for a click; behind a sign-in it streams', async () => {
  const media = (page) => page.calls.filter((call) => call.url.includes('/media/')).length
  const loopback = await mount({ size: 400 * MB })
  await loopback.openAsset('EP1')
  assert.equal(media(loopback), 0)
  await loopback.click(loopback.button('Load video (400 MB)'))
  assert.equal(media(loopback), 1)
  assert.equal(loopback.$('video').getAttribute('src'), 'blob:held')

  const signedIn = await mount({ size: 400 * MB, authRequired: true })
  await signedIn.openAsset('EP1')
  assert.match(signedIn.$('video').getAttribute('src'), /\/media\/ep1a-rev\?rev=ep1a-rev-ver&file=ep1a-rev-print$/)
})

test('a slow history answer never lands on the asset opened after it', async () => {
  let release
  const slow = new Promise((resolve) => { release = resolve })
  const row = (id, text) => ({ id, reviewer: 'x', decision: 'feedback', note: text, time_s: null, created_utc: '' })
  const page = await mount({
    answer: (url) => {
      if (url.includes('/reviews?videos=ep1a')) return slow.then(() => [[row(1, 'about the first')]])
      if (url.includes('/reviews?videos=ep2a')) return [[row(2, 'about the second')]]
      return null
    },
  })
  await page.openAsset('EP1')
  await page.click(page.button('← EP1'))
  await page.click(page.button('← Projects'))
  await page.openAsset('EP2')
  release()
  await settle()
  assert.match(page.container.textContent, /about the second/)
  assert.doesNotMatch(page.container.textContent, /about the first/)
})

test('a failed sync is reported instead of swallowed', async () => {
  const page = await mount({ answer: (url) => (url.includes('/sync-kanban') ? [{ detail: 'board is locked' }, 500] : null) })
  await page.click(page.button('Sync Kanban'))
  assert.match(page.$('[role="alert"]').textContent, /board is locked/)
})

test('a sync that could not read one board says which', async () => {
  const page = await mount({ answer: (url) => (url.includes('/sync-kanban') ? [{ synced: 0, actions: [], failed: [{ board: 'films', error: 'file is not a database' }] }] : null) })
  await page.click(page.button('Sync Kanban'))
  assert.match(page.$('[role="alert"]').textContent, /films: file is not a database/)
})

test('captions shorten checksums', async () => {
  const page = await mount()
  await page.click(page.cards()[0])
  assert.match(page.$('.hsr-card-note').textContent, /^sha256 a1a1a1a1a1…$/)
})

const withTimeline = (extra = {}) => ({
  cut: { asset_id: 'ep1a', asset_title: 'Main cut', video_id: 'ep1a-rev', version: 'ep1a-rev-ver', revision: 'v1', media_type: 'video', size: 10, filename: 'cut.mp4' },
  duration_s: 60, notes: [],
  parts: [{ id: 's1', kind: 'scene', label: 'S01', title: 'One', start_s: 0, end_s: 60, duration_s: 60, clip: null }], ...extra,
})

test('a file published by an agent shows up without a reload', async () => {
  let published = false
  const page = await mount({
    answer: (url) => {
      if (!published || !url.includes('/snapshot')) return null
      const next = snapshot()
      next.episodes.push(episode('ep4', null, null))
      next.projects[0].episodes = next.episodes
      return [next]
    },
  })
  assert.equal(page.cards().length, 3)
  published = true
  await poll()
  assert.equal(page.cards().length, 4)
})

test('a background refresh neither clears an error nor reports its own', async () => {
  let down = false
  const page = await mount({
    answer: (url) => {
      if (url.includes('/sync-kanban')) return [{ detail: 'board is locked' }, 500]
      return down ? [{ detail: 'offline' }, 503] : null
    },
  })
  down = true
  await poll()
  assert.ok(!page.$('[role="alert"]'))
  assert.equal(page.cards().length, 3)
  await page.click(page.button('Sync Kanban'))
  down = false
  await poll()
  assert.match(page.$('[role="alert"]').textContent, /board is locked/)
})

test('a failed refresh keeps the timeline player and the review history', async () => {
  let down = false
  const row = { id: 1, reviewer: 'x', decision: 'feedback', note: 'keep me', time_s: null, created_utc: '' }
  const page = await mount({
    answer: (url) => {
      if (down && !url.includes('/snapshot')) return [{ detail: 'offline' }, 503]
      if (url.includes('/timeline')) return [withTimeline()]
      if (url.includes('/snapshot')) {
        const next = snapshot()
        next.episodes[0].cut = { asset_id: 'ep1a', duration_s: 60, strip: [] }
        return [next]
      }
      return url.includes('/reviews?') ? [[row]] : null
    },
  })
  await page.click(page.cards()[0])
  const player = page.$('.hsr-cut video')
  assert.ok(player)
  down = true
  await poll()
  assert.ok(page.$('.hsr-cut video') === player)
  down = false
  await page.click(page.$('.hsr-grid .hsr-card'))
  assert.match(page.container.textContent, /keep me/)
  down = true
  await poll()
  assert.match(page.container.textContent, /keep me/)
})

test('agreeing to one large download is not agreeing to the next, and leaving stops it', async () => {
  const media = (page) => page.calls.filter((call) => call.url.includes('/media/'))
  const page = await mount({
    answer: (url) => {
      if (url.includes('/media/')) return new Promise(() => {}) // still downloading
      if (!url.includes('/snapshot')) return null
      const next = snapshot(400 * MB)
      next.episodes[0].assets.push(asset('ep1b', 'ep1', null, 400 * MB))
      next.assets = next.episodes.flatMap((item) => item.assets)
      return [next]
    },
  })
  await page.openAsset('EP1')
  await page.click(page.button('Load video (400 MB)'))
  assert.equal(media(page).length, 1)
  assert.equal(media(page)[0].signal.aborted, false)
  await page.click(page.button('Next →'))
  assert.equal(media(page).length, 1)
  assert.equal(media(page)[0].signal.aborted, true)
  assert.ok(page.button('Load video (400 MB)'))
})

test('a file overwritten on disk cannot be reviewed until it is looked at again', async () => {
  let version = 'first'
  const page = await mount({
    answer: (url) => {
      if (!url.includes('/snapshot')) return null
      const next = snapshot()
      for (const item of next.assets) item.revisions[0].version = version
      return [next]
    },
  })
  const posted = () => page.calls.filter((call) => call.method === 'POST' && call.url.includes('/reviews')).map((call) => call.body.version)
  await page.openAsset('EP1')
  await page.type(page.$('textarea'), 'late cut')
  version = 'second'
  await poll()
  assert.equal(page.button('Send Feedback').disabled, true)
  assert.equal(page.button('Approve').disabled, true)
  assert.match(page.$('[role="alert"]').textContent, /replaced on disk/)
  await page.click(page.button('Review the new file'))
  assert.equal(page.$('textarea').value, 'late cut')
  await page.click(page.button('Send Feedback'))
  assert.deepEqual(posted(), ['second'])
})

test('a review that finishes saving late leaves the next asset alone', async () => {
  let release
  const slow = new Promise((resolve) => { release = resolve })
  const page = await mount({
    answer: (url, init) => {
      if (init.method === 'POST') return slow.then(() => [{}])
      if (!url.includes('/snapshot')) return null
      const next = snapshot()
      next.episodes[0].assets.push(asset('ep1b', 'ep1', null))
      next.assets = next.episodes.flatMap((item) => item.assets)
      return [next]
    },
  })
  await page.openAsset('EP1')
  await page.type(page.$('textarea'), 'about the first')
  await page.click(page.button('Send Feedback'))
  await page.click(page.button('Next →'))
  await page.type(page.$('textarea'), 'about the second')
  release()
  await settle()
  assert.equal(page.$('textarea').value, 'about the second')
  assert.match(page.calls.filter((call) => call.url.includes('/reviews?')).at(-1).url, /ep1b/)
  // The late save must still release the page-wide saving flag.
  assert.equal(page.button('Send Feedback').disabled, false)
  assert.equal(page.button('Approve').disabled, false)
})

test('a steady stream of events still refreshes, and a reconnect catches up', async () => {
  const sockets = []
  class FakeSocket {
    constructor() { sockets.push(this) }
    close() {}
  }
  const waits = []
  const later = (run, ms) => {
    if (ms === 400 || ms === 10000) return waits.push({ run, ms })
    return setTimeout(run, ms)
  }
  const page = await mount({
    sdk: { buildWsUrl: async () => 'ws://x' },
    globals: { WebSocket: FakeSocket, setTimeout: later, clearTimeout: () => {} },
  })
  const loads = () => page.calls.filter((call) => call.url.includes('/snapshot')).length
  const fire = async (ms) => {
    const due = waits.splice(0).filter((wait) => wait.ms === ms)
    await act(async () => due.forEach((wait) => wait.run()))
    await settle()
    return due.length
  }
  assert.equal(loads(), 1)
  sockets[0].onopen()
  assert.equal(waits.length, 0, 'the first connection has nothing to catch up on')
  for (let i = 0; i < 5; i += 1) sockets[0].onmessage()
  assert.equal(await fire(400), 1)
  assert.equal(loads(), 2)
  sockets[0].onclose()
  await fire(10000)
  sockets[1].onopen()
  await fire(400)
  assert.equal(loads(), 3)
})

test('search finds a project by its title, and an unknown length is left out', async () => {
  const page = await mount({
    answer: (url) => {
      if (!url.includes('/snapshot')) return null
      const next = snapshot()
      next.episodes[0].cut = { asset_id: 'ep1a', duration_s: null, strip: [] }
      return [next]
    },
  })
  assert.doesNotMatch(page.cards()[0].textContent, /00:00/)
  await page.type(page.$('input'), 'show')
  assert.equal(page.cards().length, 3)
})

test('the cut stays loaded while a clip plays', async () => {
  const media = (page) => page.calls.filter((call) => call.url.includes('/media/')).map((call) => call.url.match(/media\/([^?]+)/)[1])
  const page = await mount({
    answer: (url) => {
      if (url.includes('/timeline')) {
        const view = withTimeline()
        view.cut.size = 400 * MB
        view.parts[0].clip = { title: 'Clip one', latest_revision: 'v1', revisions: [rev('clip1')] }
        return [view]
      }
      if (!url.includes('/snapshot')) return null
      const next = snapshot()
      next.episodes[0].cut = { asset_id: 'ep1a', duration_s: 60, strip: [] }
      return [next]
    },
  })
  await page.click(page.cards()[0])
  await page.click(page.button('Load video (400 MB)'))
  const cut = page.$('.hsr-cut video')
  await page.click(page.button('Play clip v1'))
  const shown = () => [...page.container.querySelectorAll('.hsr-cut video')].filter((video) => !video.closest('[hidden]'))
  assert.equal(shown().length, 1)
  assert.ok(shown()[0] !== cut)
  assert.deepEqual(media(page), ['ep1a-rev', 'clip1'])
  await page.click(page.button('Back to the cut'))
  assert.equal(shown().length, 1)
  assert.ok(shown()[0] === cut)
  assert.deepEqual(media(page), ['ep1a-rev', 'clip1'])
})

// jsdom elements neither load nor play.
const loaded = async (video, duration) => {
  let time = 0
  Object.defineProperties(video, {
    duration: { value: duration, configurable: true }, readyState: { value: 4, configurable: true },
    currentTime: { get: () => time, set: (next) => { time = next }, configurable: true },
    play: { value: () => { video.dataset.playing = 'yes' }, configurable: true }, pause: { value: () => { delete video.dataset.playing }, configurable: true },
  })
  await act(async () => void video.dispatchEvent(new window.Event('loadedmetadata')))
}
const timelinePage = async (answer) => {
  const page = await mount({
    answer: (url, init) => {
      const custom = answer(url, init)
      if (custom || !url.includes('/snapshot')) return custom
      const next = snapshot()
      next.episodes[0].cut = { asset_id: 'ep1a', duration_s: 60, strip: [] }
      return [next]
    },
  })
  await page.click(page.cards()[0])
  return page
}
const shownVideo = (page) => [...page.container.querySelectorAll('.hsr-cut video')].find((video) => !video.closest('[hidden]'))

test('Play clip plays', async () => {
  const page = await timelinePage((url) => {
    if (!url.includes('/timeline')) return null
    const view = withTimeline()
    view.parts[0].clip = { title: 'Clip one', latest_revision: 'v1', revisions: [rev('clip1')] }
    return [view]
  })
  await page.click(page.button('Play clip v1'))
  await loaded(shownVideo(page), 10)
  assert.equal(shownVideo(page).dataset.playing, 'yes')
})

test('the timeline player offers a newer or replaced file and never swaps it in', async () => {
  let state = 'one'
  const cut = (id, fingerprint, revision) => ({ ...withTimeline().cut, video_id: id, version: 'same', fingerprint, revision })
  const main = (id, revision) => ({ asset_id: 'ep1a', video_id: id, revision, title: 'Main cut' })
  const asked = []
  const page = await timelinePage((url) => {
    if (!url.includes('/timeline')) return null
    const video = new URL(url, 'http://x').searchParams.get('video')
    asked.push(video)
    if (state === 'one') return [withTimeline({ cut: cut('a', '1', 'v1'), main: main('a', 'v1') })]
    if (state === 'two') return [withTimeline(video === 'a' ? { cut: cut('a', '1', 'v1'), main: main('b', 'v2') } : { cut: cut('b', '1', 'v2'), main: main('b', 'v2') })]
    if (state === 'replaced') return [withTimeline({ cut: cut('b', '2', 'v2'), main: main('b', 'v2') })]
    return video === 'b' ? [{ detail: 'Cut not found' }, 404] : [withTimeline({ cut: cut('c', '1', 'v3'), main: main('c', 'v3') })]
  })
  const media = () => page.calls.filter((call) => call.url.includes('/media/')).map((call) => call.url.match(/media\/(.*)$/)[1])
  const player = shownVideo(page)
  assert.deepEqual([asked, media()], [[null], ['a?rev=same&file=1']])

  state = 'two'
  await poll()
  assert.equal(asked.at(-1), 'a')
  assert.ok(shownVideo(page) === player)
  await page.click(page.button('Open v2'))
  assert.equal(media().at(-1), 'b?rev=same&file=1')

  state = 'replaced'
  await poll()
  assert.equal(media().at(-1), 'b?rev=same&file=1')
  assert.match(page.container.textContent, /v2 was replaced on disk/)
  await page.click(page.button('Load the new file'))
  assert.equal(media().at(-1), 'b?rev=same&file=2')

  state = 'gone'
  await poll()
  assert.equal(media().at(-1), 'b?rev=same&file=2')
  await page.click(page.button('Open v3'))
  assert.equal(media().at(-1), 'c?rev=same&file=1')
  assert.ok(!page.button('Open v3'))
})

test('a cut whose length only the player knows still gets its timeline', async () => {
  const page = await timelinePage((url) => {
    if (!url.includes('/timeline')) return null
    const view = withTimeline({ duration_s: null })
    Object.assign(view.parts[0], { end_s: null, duration_s: null })
    return [view]
  })
  assert.ok(shownVideo(page))
  assert.ok(!page.$('.hsr-cut-part'))
  await loaded(shownVideo(page), 80)
  assert.equal(page.$('.hsr-cut-part').style.width, '100%')
  assert.match(page.$('.hsr-cut').textContent, /01:20/)
})

test('a stamp in the history opens the revision it was made on', async () => {
  const row = (id, video, version, time) => ({ id, video_id: video, version, reviewer: 'x', decision: 'feedback', note: `n${id}`, time_s: time, created_utc: '' })
  const page = await mount({
    answer: (url) => {
      if (url.includes('/reviews?')) return [[row(1, 'old', 'old-ver', 7), row(2, 'ep1a-rev', 'ep1a-rev-ver', 9), row(3, 'old', 'before-it-was-replaced', 11)]]
      if (!url.includes('/snapshot')) return null
      const next = snapshot()
      next.episodes[0].assets[0].revisions.push({ ...rev('old'), revision: 'v0', is_latest: false })
      return [next]
    },
  })
  await page.openAsset('EP1')
  const video = () => page.$('.hsr-media-stage video')
  await loaded(video(), 60)
  const latest = video()
  await page.click(page.button('@ 00:09'))
  assert.deepEqual([video() === latest, video().currentTime], [true, 9])
  assert.equal(page.button('@ 00:11').disabled, true)
  await page.click(page.button('@ 00:07'))
  assert.ok(video() !== latest)
  await loaded(video(), 60)
  assert.deepEqual([video().currentTime, video().dataset.playing], [7, 'yes'])
})

test('a draft waits with its own file or episode, and a late save clears only what it sent', async () => {
  let release
  const page = await mount({
    answer: (url, init) => {
      if (init.method === 'POST') return new Promise((resolve) => { release = () => resolve([{}]) })
      if (!url.includes('/snapshot')) return null
      const next = snapshot()
      next.episodes[0].assets[0].revisions.push({ ...rev('old'), revision: 'v0', is_latest: false })
      return [next]
    },
  })
  const field = () => page.$('textarea')
  await page.click(page.cards()[0])
  await page.type(field(), 'about episode one')
  await page.click(page.button('Request Changes'))
  await page.click(page.button('← Projects'))
  await page.click(page.cards()[1])
  await page.type(field(), 'about episode two')
  release()
  await settle()
  assert.equal(field().value, 'about episode two')
  await page.click(page.button('← Projects'))
  await page.click(page.cards()[0])
  assert.equal(field().value, '')

  await page.click(page.$('.hsr-grid .hsr-card'))
  await page.type(field(), 'about v1')
  await page.click(page.button('Send Feedback'))
  await page.type(field(), 'about v1, and more')
  release()
  await settle()
  assert.equal(field().value, 'about v1, and more')
  await page.click(page.button('v0'))
  assert.equal(field().value, '')
  await page.click(page.button('v1 (latest)'))
  assert.equal(field().value, 'about v1, and more')
})

test('an answer asked for before a switch cannot undo it', async () => {
  const cut = (id, revision) => ({ ...withTimeline().cut, video_id: id, version: id, revision })
  const main = { asset_id: 'ep1a', video_id: 'b', revision: 'v2', title: 'Main cut' }
  const waiting = []
  let slow = false
  const page = await timelinePage((url) => {
    if (!url.includes('/timeline')) return null
    const id = new URL(url, 'http://x').searchParams.get('video') || 'a'
    const answer = [withTimeline({ cut: cut(id, id === 'a' ? 'v1' : 'v2'), main })]
    return slow ? new Promise((resolve) => waiting.push(() => resolve(answer))) : answer
  })
  const playing = () => shownVideo(page).closest('.hsr-cut').textContent.match(/Main cut · (v\d)/)[1]
  assert.equal(playing(), 'v1')
  slow = true
  await poll() // asks for v1 again
  await page.click(page.button('Open v2'))
  assert.equal(waiting.length, 2)
  waiting[1]()
  await settle()
  assert.equal(playing(), 'v2')
  waiting[0]()
  await settle()
  assert.equal(playing(), 'v2')

  // The other way round: the refresh answers first, the switch still happens.
  slow = false
  const again = await timelinePage((url) => {
    if (!url.includes('/timeline')) return null
    const id = new URL(url, 'http://x').searchParams.get('video') || 'a'
    const answer = [withTimeline({ cut: cut(id, id === 'a' ? 'v1' : 'v2'), main })]
    return slow ? new Promise((resolve) => waiting.push(() => resolve(answer))) : answer
  })
  waiting.length = 0
  slow = true
  await poll()
  await again.click(again.button('Open v2'))
  waiting.forEach((answer) => answer())
  await settle()
  assert.match(again.$('.hsr-cut').textContent, /Main cut · v2/)
})

test('a clip stops where the cut leaves it, and plays on when asked', async () => {
  const page = await timelinePage((url) => {
    if (!url.includes('/timeline')) return null
    const view = withTimeline()
    view.parts = [
      { id: 's1', kind: 'scene', label: 'S01', title: 'One', start_s: 0, end_s: 20, duration_s: 20, clip: { title: 'Clip one', latest_revision: 'v1', revisions: [rev('clip1')] } },
      { id: 's2', kind: 'scene', label: 'S02', title: 'Two', start_s: 20, end_s: 60, duration_s: 40, clip: null },
    ]
    return [view]
  })
  await page.click(page.button('Play clip v1'))
  const clip = shownVideo(page)
  await loaded(clip, 30)
  Object.defineProperty(clip, 'paused', { get: () => clip.dataset.playing !== 'yes', configurable: true })
  const reach = async (time) => {
    clip.currentTime = time
    await act(async () => void clip.dispatchEvent(new window.Event('timeupdate', { bubbles: true })))
  }
  await reach(19.8)
  assert.equal(clip.paused, false)
  await reach(20.05)
  assert.equal(clip.paused, true)
  assert.match(page.$('.hsr-cut').textContent, /Play on for the rest/)
  clip.play()
  await reach(20.3)
  await reach(25)
  assert.equal(clip.paused, false)
  assert.doesNotMatch(page.$('.hsr-cut').textContent, /Play on for the rest/)
})

test('a draft is still there after visiting another tab of the dashboard', async () => {
  const page = await mount()
  await page.openAsset('EP1')
  await page.type(page.$('textarea'), 'half a thought')
  await page.remount()
  await page.openAsset('EP1')
  assert.equal(page.$('textarea').value, 'half a thought')
})

// Closure-aware behaviour on the Projects grid: the Closed filter works on the
// default view, the Published badge shows, and closure stays on the latest cut.
const closedEpisode = (extra = {}) => ({
  project_id: 'p', episode_id: 'ep9', code: 'EP9', title: 'Published one', description: '', asset_count: 2,
  revision_count: 2, approved_assets: 0, feedback_assets: 0, unreviewed_assets: 0, closed_assets: 2,
  gate_decision: null, gate_reviews: [], gate_feedback_open: false,
  release: { date: '2026-01-05', url: 'https://youtu.be/abc', covers_until: 0 },
  assets: [
    {
      asset_id: 'pub1', project_id: 'p', episode_id: 'ep9', title: 'Published cut', note: '',
      latest_id: 'pub1-rev', latest_revision: 'v1', latest_review: 'feedback', review_state: 'published',
      latest_size: 10,
      revisions: [
        { ...rev('pub1-rev'), is_latest: true, review: 'feedback', review_state: 'published' },
        { ...rev('pub1-old'), revision: 'v0', is_latest: false, review: 'feedback', review_state: 'feedback' },
      ],
    },
    {
      asset_id: 'pub2', project_id: 'p', episode_id: 'ep9', title: 'Unreviewed alternate', note: '',
      latest_id: 'pub2-rev', latest_revision: 'v1', latest_review: null, review_state: 'published', latest_size: 10,
      revisions: [{ ...rev('pub2-rev'), is_latest: true, review: null, review_state: 'open' }],
    },
  ],
  cut: null, kanban: null, ...extra,
})
const closedSnapshot = () => {
  const open = episode('ep1', null, null)
  const closed = closedEpisode()
  return {
    config: { default_reviewer: 'ian' },
    projects: [{ project_id: 'p', title: 'Show', episode_count: 2, asset_count: 3, episodes: [closed, open] }],
    episodes: [closed, open],
    assets: [closed, open].flatMap((item) => item.assets),
  }
}

test('the Closed filter works on the Projects grid and the Published badge is shown', async () => {
  const page = await mount({ answer: (url) => (url.includes('/snapshot') ? [closedSnapshot()] : null) })
  assert.deepEqual(page.cards().map((item) => item.textContent.slice(0, 3)), ['EP9', 'EP1'])
  await page.click(page.button('Closed'))
  assert.deepEqual(page.cards().map((item) => item.textContent.slice(0, 3)), ['EP9'])
  assert.match(page.cards()[0].textContent, /Published 2026-01-05/)
  await page.click(page.button('Needs review'))
  assert.deepEqual(page.cards().map((item) => item.textContent.slice(0, 3)), ['EP1'])
})

test('dashboard phones do not force playsInline and landscape locks retry on metadata', () => {
  assert.doesNotMatch(SOURCE, /playsInline: true/)
  assert.equal((SOURCE.match(/playsInline: !\(isPhone\(\) && !document\.documentElement\.requestFullscreen\)/g) || []).length, 2)
  assert.match(SOURCE, /onLoadedMetadata: \(ev\) => \{ lockLandscapeIfWide\(ev\.currentTarget\)/)
  // A lock only fires for the video that owns fullscreen, not inline play
  // or a different video's fullscreen session.
  assert.match(SOURCE, /document\.fullscreenElement === video && video\.videoWidth > video\.videoHeight/)
})

test('dashboard closure lands on the latest cut, not an older or unreviewed sibling', async () => {
  const page = await mount({ answer: (url) => (url.includes('/snapshot') ? [closedSnapshot()] : null) })
  // Open the closed episode then the published asset.
  await page.click(page.cards().find((item) => item.textContent.startsWith('EP9')))
  const assetCards = [...page.container.querySelectorAll('.hsr-card')]
  assert.ok(assetCards.length >= 2)
  await page.click(assetCards.find((item) => item.textContent.includes('Published cut')))
  const badge = () => page.container.querySelector('.hsr-badge')
  assert.ok(badge())
  assert.equal(badge().getAttribute('data-decision'), 'published')
  assert.match(badge().textContent, /Published, not approved/)
  // Select the older revision: it keeps its own verdict, not the latest closure.
  const oldRev = [...page.container.querySelectorAll('button')].find((item) => item.textContent.includes('v0'))
  assert.ok(oldRev)
  await page.click(oldRev)
  assert.equal(badge().getAttribute('data-decision'), 'feedback')
  assert.match(badge().textContent, /Feedback/)
})

test('a saved review appears in history even when the snapshot refresh after it fails', async () => {
  let snapshotDown = false
  let saved = false
  const row = { id: 9, reviewer: 'ian', decision: 'feedback', note: 'just saved', time_s: null, created_utc: '' }
  const page = await mount({
    answer: (url, init) => {
      if (init.method === 'POST') { saved = true; return [{}] }
      if (snapshotDown && url.includes('/snapshot')) return [{ detail: 'down' }, 503]
      if (url.includes('/reviews?')) return [saved ? [row] : []]
      return null
    },
  })
  await page.openAsset('EP1')
  await page.type(page.$('textarea'), 'just saved')
  snapshotDown = true
  await page.click(page.button('Send Feedback'))
  await settle()
  assert.match(page.container.textContent, /just saved/)
})

test('an older history answer for the same revision list does not overwrite the newer one', async () => {
  let releaseFirst
  const first = new Promise((resolve) => { releaseFirst = resolve })
  let count = 0
  const row = (text) => ({ id: 1, reviewer: 'x', decision: 'feedback', note: text, time_s: null, created_utc: '' })
  const page = await mount({
    answer: (url) => {
      if (!url.includes('/reviews?')) return null
      count += 1
      return count === 1 ? first.then(() => [[row('stale first')]]) : [[row('fresh second')]]
    },
  })
  await page.openAsset('EP1')
  // Poll triggers a second loadReviews for the same revision list.
  await poll()
  assert.match(page.container.textContent, /fresh second/)
  releaseFirst()
  await settle()
  assert.match(page.container.textContent, /fresh second/)
  assert.doesNotMatch(page.container.textContent, /stale first/)
})

test('landscape lock fires on a phone but not on a non-phone layout', async (t) => {
  for (const phone of [true, false]) {
    const locks = []
    const page = await mount({ phone, globals: { __locks: locks } })
    await page.openAsset('EP1')
    const video = page.$('video')
    assert.ok(video)
    Object.defineProperties(video, { videoWidth: { value: 1920, configurable: true }, videoHeight: { value: 1080, configurable: true } })
    Object.defineProperty(window.document, 'fullscreenElement', { configurable: true, value: video })
    await act(async () => void video.dispatchEvent(new window.Event('loadedmetadata')))
    assert.deepEqual(locks, phone ? ['landscape'] : [])
    delete window.document.fullscreenElement
  }
})
