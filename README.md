# Hermes Screening Room

A private media review and approval room plugin for **Hermes Desktop**, **Hermes Web Dashboard**, and **Hermes Agent**.

Organize rendered **video**, **audio**, and **image** deliverables into **Projects → Episodes / Gates → Assets → Revisions**, review cuts with timestamped feedback in an append-only SQLite ledger, surface inline review cards in chat (`::screening{...}`), and enrich episodes with strictly read-only **Hermes Kanban** pipeline state.

## Verdicts become work

When you approve or send feedback on an episode whose project has a `kanban_board`, Screening Room hands it to Kanban at once:

- If the card that published the revision is parked on it (`kanban_schedule` with reason `SCREENING_ROOM_REVIEW:<video_id>`, no deadline), a review submitted from an authenticated owner session gets the verdict as a comment and is resumed. A verdict processed just before the card parks is applied on the next dispatcher tick. Cards parked for any other reason are left alone. A verdict covers a specific revision version: if the file changed after review, no work is activated until that version is reviewed.
- Otherwise a follow-up card is created for `review_assignee` (default `default`), and the episode's gate card gets a comment. The chat or card that published the revision is notified when it finishes: a follow-up created from a card inherits that card's session and notification subscriptions, and the publisher's recorded chat is subscribed explicitly. If subscribing fails transiently (for example a locked database), the card still exists and the subscription is retried on later dispatcher ticks until it lands.

`OWNER HOLD` cards are never unblocked, and a follow-up card is not a publish order. The `reviewer` field and request `source` are only display/provenance labels: an anonymous submission still records a verdict and creates a follow-up, but it cannot resume work. Host admission is stored in a dedicated `admitted_by_host` ledger flag that only the authenticated request path writes; direct DB/CLI writers cannot grant it by setting `source`. Duplicated submissions are suppressed only when the caller supplies the same `client_idempotency_key`; otherwise every submission is a distinct verdict. A verdict the backend could not act on right away (its board DB or asset not resolvable yet) stays at the cursor and is retried on dispatcher ticks, at most once every 30 seconds, for as long as the condition lasts — it is never dropped, and later verdicts on other cards still process meanwhile. If the dispatcher's cursor state file is corrupted or lost, it is quarantined (kept as `review_events.json.corrupt-<ts>`) and rebuilt from the ledger without re-baselining past unhandled verdicts: already-handled ones are re-verified against the idempotent card/comment/resume paths and not re-emitted, while unhandled ones are still acted on. A notification subscription failure after the card is created is logged, does not block the verdict, and is retried on later ticks until it lands. Set `review_events: false` to turn this off.

## When an episode is out, review closes

Assets nobody approved leave the review queue once their episode no longer needs them. Nothing is written to the ledger, so they are never recorded as approved; each asset has a `review_state` worked out from the episode:

| `review_state` | Meaning |
| --- | --- |
| `approved`, `feedback`, `open` | The latest revision's own verdict, or none yet. |
| `published` | The episode is public; this file was never approved. |
| `episode_approved` | The whole episode was approved, not this file. |

- An episode counts as published when its packaging file (`<meta_dir>/<episode>_youtube_meta.json`) has a `video_id` and `"privacy": "public"`, or a `replaced_by_video_id`.
- The release date comes from `published_at`, `publish.published_at` or the first date in `status`. With no date the episode shows as published, but nothing is closed.
- Only what existed at the time is closed, going by when the file was modified (`screening_publish_asset` stamps its arrival): up to the end of the release day, or the moment of the episode approval. A later cut, or later feedback with a note, stays in the queue.
- `latest_review` still holds the file's own last verdict. `closed_assets` counts both closed states.
- The timeline payload (`/timeline`, `screening_get_timeline`) carries the same `review_state` on each cut, clip and revision, so a timeline view agrees with the asset list about what still needs a verdict.

## Highlights

- **Native Hermes Desktop surface (`desktop/plugin.js`)**: Single-file uncompiled ESM built purely on `@hermes/plugin-sdk` primitives and `--ui-*` design tokens — adapts automatically to Classic and Portal Redesign shells as well as Light, Dark, and custom themes.
- **Projects → Episodes (Gates) → Assets → Revisions**:
  - **Projects & Episodes Home**: Progress bars (`approved / feedback / open`), gate decision badges, and live Kanban pipeline summaries.
  - **Episode Gate View**: Episode-level `Approve Episode` / `Request Changes` approval ledger, canonical drop folder quick-reveal, and read-only Kanban gate & upstream dependency status.
  - **Episode Timeline**: Opening an episode that has a cut shows it on a time axis: a monitor, an inspector (Part, Notes, Cut) and a dock with ruler, chapters, parts with filmstrip, one clip slot per part, and the notes pinned to the cut. See [Episode timeline](#episode-timeline).
  - **Asset Review Viewer**: Seekable `<video>` / `<audio>` streaming (`hermes-media://` on Electron with Range-capable HTTP fallback), inline image preview, playback speed controls (`0.5x`–`1.5x`), revision switcher (`v1`, `v2`, …), keyboard asset navigation (`←` / `→`), **Stamp time** button, and clickable timestamp pills in review history that seek the player directly.
- **Deep Hermes Integrations**:
  - **Status bar badge**: Shows count of assets awaiting review or with pending feedback; clicks straight into Screening Room.
  - **Kanban Card Badges**: Decorates linked Hermes Kanban cards with live screening status (`EP01 OUT`, `EP01 OK`, `EP01 FB`, `2/3 rev`).
  - **Inline Chat Review Cards**: Emit `::screening{project="..." episode="..." asset="..." video="..."}` in chat to render an interactive review card with a one-click jump into the asset viewer. Add `t="190"` to open the episode timeline at that second.
  - **Command Palette & Hotkey**: `Mod+Alt+S` opens Screening Room; palette actions for opening the latest timeline, creating episodes and syncing Kanban boards.
  - **Settings ▸ Plugins**: Native configuration form backed by `plugin.yaml`'s `config_schema` plus local reviewer name preferences.
- **Hermes Web Dashboard tab (`dashboard/dist/index.js`)**: Browser review with a compact version of the timeline, backed by the same FastAPI router (`/api/plugins/screening-room/`). It follows the dashboard theme. Reviews show up live; files published by agents show up within a minute. On a loopback dashboard a file over 64 MB loads on request, because a media element cannot send the session header there; behind a sign-in it streams.
- **Agent Tools & Bundled Skill (`skills/screening-room/SKILL.md`)**: Agents can publish revisions atomically, create episode drop folders, sync Kanban boards, and read human feedback — while human approval authority remains strictly in the UI.

## Installation

### Hermes Desktop (One-Click Deep Link)

```text
hermes://plugin/install?url=https://github.com/ianlintner/hermes-screening-room
```

### Hermes CLI

```bash
hermes plugins install https://github.com/ianlintner/hermes-screening-room
hermes plugins enable screening-room
```

Or clone and symlink for local development:

```bash
git clone https://github.com/ianlintner/hermes-screening-room.git
ln -s "$PWD/hermes-screening-room" ~/.hermes/plugins/screening-room
hermes plugins validate ~/.hermes/plugins/screening-room
hermes plugins doctor ~/.hermes/plugins/screening-room
```

## Configuration

All settings are optional and configurable in **Settings ▸ Plugins ▸ Screening Room ▸ Agent settings** (or via environment variables):

| Setting (`config_schema`) | Environment Variable | Default | Description |
| --- | --- | --- | --- |
| `library_root` | `HERMES_SCREENING_LIBRARY_ROOT` | `<hermes_home>/plugin-data/screening-room/library` | Root directory containing `projects/<project>/episodes/<episode>/assets/`. |
| `reviews_db` | `HERMES_SCREENING_REVIEWS_DB` | `<hermes_home>/plugin-data/screening-room/reviews.sqlite3` | Append-only SQLite WAL database storing asset & episode gate reviews. |
| `kanban_boards_dir` | `HERMES_SCREENING_KANBAN_BOARDS_DIR` | `<hermes_home>/kanban/boards` | Hermes Kanban boards directory for read-only gate enrichment & episode auto-provisioning. |
| `default_project` | `HERMES_SCREENING_DEFAULT_PROJECT` | `""` | Default project slug when creating episodes or publishing assets. |
| `default_reviewer` | `HERMES_SCREENING_DEFAULT_REVIEWER` | `"owner"` | Default reviewer display label pre-filled in review forms. |
| `auto_sync_kanban` | `HERMES_SCREENING_AUTO_SYNC_KANBAN` | `true` | Auto-provision episode drop folders when new episode cards appear on linked Kanban boards. |
| `scan_legacy_globs` | `HERMES_SCREENING_SCAN_LEGACY_GLOBS` | `false` | Optionally scan legacy `ep*-r*/review/*`, `ep*-look-*/reel/*`, and `spikes/*/cut/*` folders under `library_root`. |

## Library Layout

```text
<library_root>/
  projects/
    <project_id>/
      project.json                  # { "project_id", "title", "description", "kanban_board" }
      episodes/
        <episode_id>/
          episode.json              # { "project_id", "episode_id", "code", "title", "description" }
          assets/
            main-cut-v1.mp4
            main-cut-v2.mp4
            asset.json              # optional sidecar metadata & per-file notes
            thumbnails/
              hero-v1.png
```

Supported media formats:
- **Video**: `.mp4`, `.webm`, `.mov`, `.mkv`
- **Audio**: `.mp3`, `.wav`, `.m4a`, `.ogg`, `.flac`, `.opus`
- **Image**: `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`

## Agent Tools & Inline Chat Cards

| Tool | Purpose |
| --- | --- |
| `screening_list_projects` | List projects, episodes, asset counts, and approval progress. |
| `screening_get_episode` | Inspect one episode's assets, revisions, gate history, and Kanban pipeline. |
| `screening_get_timeline` | Read an episode's cut as parts with exact times, each part's own clip, and the notes that fall on it. |
| `screening_list_reviews` | Read timestamped asset feedback or episode gate decisions from SQLite. |
| `screening_publish_asset` | Atomically copy a media file as the next revision (`v1`, `v2`, …) and return a `::screening{...}` chat card directive. `part` binds the asset to one part of the cut, as that part's clip. |
| `screening_create_episode` | Create or update an episode drop folder and `episode.json` manifest. |
| `screening_sync_kanban` | Trigger an immediate read-only scan of linked Hermes Kanban boards. A board that could not be read is listed under `failed`. |

When an agent publishes a new revision with `screening_publish_asset`, it returns an inline directive:

```text
::screening{project="my-show" episode="ep01" asset="a1b2c3d4e5f60708" video="9f8e7d6c5b4a3210"}
```

Paste that line in chat and Hermes Desktop renders an interactive review card that jumps directly to the revision in Screening Room.

## Episode timeline

The timeline is a viewer: it never trims, reorders or renders. It is built from what the review
surface already has, so nothing extra needs to be authored.

- **Parts** come from `timeline` in the episode's `episode.json`, or from the project's packaging
  metadata (parts, a chapters file, or chapter lines in the description), and are checked against
  the length of the cut. Without a usable manifest the cut is shown as a single part.
- **Clips** fill in as they are published. `screening_publish_asset(part="scene_02")` binds an asset
  to a part explicitly; otherwise a file whose stem is the part id (`scene-02-v3.mp4`,
  `ep19-scene02-v1.mp4`) is matched. A part without a clip plays as an excerpt of the cut.
- **Notes** are ordinary review rows. A note made on the timeline is filed against the cut revision on
  screen, at the playhead.
- **Kanban cards** that name a part are listed with it, read-only.

| Key | Action |
| --- | --- |
| `Space` / `K` | Play or pause |
| `←` / `→`, `J` / `L` | 5 s, 10 s back or forward (`Shift` + arrow: 1 s) |
| `,` / `.` | One frame back or forward |
| `↑` / `↓` | Previous or next part |
| `N` | Note at the playhead |
| `P` | Loop the part |
| `+` / `−`, `\` or `Shift+Z` | Zoom in or out, fit |
| `Esc` | Back from a clip to the cut, then clear the selection |

The same data is served at `GET /api/plugins/screening-room/timeline?project=…&episode=…`.

## Assembly contract (frozen)

A deterministic, read-only **assembly contract** defines the ordered cut that agents
own and the timeline that humans review. It is intentionally pure data: the JSON
Schema in `schema/assembly.schema.json` (draft 2020-12) freezes the structural
shapes, and `screening_room/assembly_contract.py` implements the semantic rules and
a canonical SHA-256 digest using only the standard library. There is no IO, store
or API surface in the contract layer.

- `validate_assembly(doc)` and `validate_receipt(doc, assembly)` raise `ValueError`
  on any contract violation (closed objects, scoped pins, local take references,
  contiguous ranges, monotonic rendition timing, and digest agreement).
- Agents own the ordered assembly; the human surface receives a **read-only
  timeline** derived from build receipts. No gate semantics or approval authority
  change.
- Synthetic fixtures (`tests/fixtures/assembly.json`, `receipt.json`, `draft.json`)
  exercise the contract without any real episode data.

See `ARCHITECTURE.md` for the frozen plan and invariants.

### Guarded versioned operations

The assembly store (`screening_room/assembly_store.py`) persists immutable
revisions in `<hermes_home>/plugin-data/screening-room/assemblies.sqlite3`,
always resolved dynamically via `resolve_hermes_home()` and kept separate from
`reviews.sqlite3`. It is available only to trusted isolated orchestration
processes: writes require `HERMES_SCREENING_ASSEMBLY_WRITER=1` in that process
environment, checked both when registering the toolset and inside each write
handler. Caller arguments cannot grant write access. Normal profiles get no
assembly tools at all; read handlers open SQLite with `mode=ro` and never
create a database or schema.

`assembly_get`, `assembly_diff`, `assembly_commit` and `assembly_attach_build`
all take `project_id` and `episode_id`. The server assigns each revision ID.
Commits apply at most 128 tagged operations (`insert`, `replace`, `move`,
`remove`, `set_take`, `set_frames`) in one immediate SQLite transaction, with
compare-and-swap on the base revision, idempotent replay by `operation_id` and
full rollback on stale parents or invalid batches. Pins are verified on
controlled ingestion using a catalog scan and a safe regular file descriptor
with before/after `stat` checks; version, hash, scope, symlinks and path escapes
fail closed. Build receipts bind to one revision and never advance the head.
No HTTP mutator was added and approval/gate semantics are unchanged.

### Read-only assembly view (host token)

The four `/api/plugins/screening-room/assemblies*` GET routes are a human-facing,
read-only timeline over immutable revisions. They require the host to inject
`X-Hermes-Assembly-Token` (and optionally `X-Hermes-Assembly-Profile` as metadata):

```bash
hermes screening-room view-token   # prints the capability for host injection
```

The plugin provisions a 0600 token in the owner profile's private data dir at
registration time; the CLI prints the same token for the host to inject. GETs
only read it. A profile name alone is never a credential, and the authenticated
home is bound to the store path that the read handlers use.

### Read-only episode timeline

Hosts can deep-link directly into a pinned, human read-only timeline without
touching the native review surface or its snapshot:

```text
/screening-room?panel=timeline&project_id=<project>&episode_id=<episode>&rev=<revision>&assembly_token=<capability>
```

The host injects the CLI-printed capability into the deep link under
`assembly_token` (a host SDK may also expose it as `sdk.assemblyToken` or
`sdk.config.assemblyToken`). On plugin load a well-formed value is promoted
once into the in-memory SDK session and removed from the address and history
immediately, before any read. No request, revision switch or subsequent
navigation URL ever carries the bearer token, so it cannot leak through
history, Referer or proxy logs. A missing or malformed capability renders an
auth-required state without requests. Revision history/diff switches the pinned
revision in place, with no document reload. Because a native
`<video src>` cannot carry custom headers, authorized preview bytes are fetched
with the same header and played from a short-lived object URL that is revoked
on revision change and unmount.

The timeline renders only the selected rendition of the pinned revision: an
independent source preview in a muted dark 16:9 well, the exact timing map
(`pts`, `step`, `origin_ticks` and `timescale`) in monospace timecodes, keyframe
roles, pinned revisions and producer identifiers from the closed contract
fields. Tiny cards use 44px native buttons with keyboard and touch navigation;
previous/next and revision history/diff are GET-only. Alternates can be
inspected without changing the selected take, and a draft, partial, empty or
error revision shows a bounded-excerpt fallback rather than a source clip.
Stale responses from older drafts are discarded, so an old cut never follows a
new draft.

This path performs no editing, upload, review writes or snapshot auto-sync:
its browser trace contains only GET requests to the `/assemblies*` read routes.
Approval and gate semantics remain in the native review UI. See
`tests/test_assembly_ui.mjs` for the synthetic-input contract.

## Security & Architecture Invariants

- **Human creative gate authority**: Agent tools never write human approvals; all decisions are recorded explicitly by reviewers in the UI into an append-only SQLite WAL ledger.
- **Strict containment**: Media scanning and streaming reject symlinks and paths resolving outside `library_root`. Every file is opened folder by folder from the library root and checked on the open file, not on its name. Review submissions name the watched file by version and content fingerprint (`409 Conflict` if another one is there by now).
- **A review belongs to one file**: a file that takes the place of a reviewed one is a new version without that review, even when its size and date are the same. The ledger keeps a fingerprint (samples of the content) of every reviewed file to tell them apart.
- **Read-only Kanban access**: Kanban SQLite databases are opened strictly with `?mode=ro` and only for explicitly declared board slugs.
- **SDK-clean Desktop surface**: Zero raw `window.hermesDesktop` bridge access, zero `eval`/script injection, zero app-internal DOM scraping.

## Development & Testing

```bash
# Python tests (core, SQLite ledger, Kanban read-only sync, FastAPI router & Range 206)
python3 -m unittest discover -s tests -p "test_*.py" -v

# Node syntax & Desktop/Dashboard surface tests
node --check desktop/plugin.js
node --check dashboard/dist/index.js
node --test tests/test_desktop_plugin.mjs

# Official Hermes catalog & runtime validation
hermes plugins validate .
hermes plugins doctor .

# Inside a real dashboard, without and with a sign-in (needs an installed Hermes; not run by CI)
<hermes-agent>/venv/bin/python tests/host/check_dashboard.py
```

## License

[MIT](LICENSE)