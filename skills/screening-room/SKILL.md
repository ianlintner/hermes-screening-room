---
name: screening-room
description: Use when publishing media cuts or checking review gates.
author: Ian Lintner
version: 0.1.0
metadata:
  hermes:
    tags: [media, review, approval, dam, kanban, video]
    platforms: [linux, macos, windows]
---

# Hermes Screening Room

Publish rendered video, audio, or image cuts into the Screening Room DAM, inspect human review decisions, and share clickable review cards inline in chat.

## Core Rules

1. **Human gate authority:** Approvals and revision feedback belong exclusively to human reviewers in the Screening Room UI. Never fabricate approvals or bypass an unapproved gate.
2. **Always publish via `screening_publish_asset`:** Let the tool copy files atomically into `projects/<project>/episodes/<episode>/assets/`, auto-assign the next revision (`v1`, `v2`, ...), and update `asset.json`.
3. **Include the review card directive in chat:** Whenever you publish a new revision for review, include the returned `::screening{...}` directive on its own line so Hermes Desktop renders an inline review card with a one-click jump into Screening Room.
4. **Check existing feedback before re-rendering:** Call `screening_get_episode` and `screening_list_reviews` first so you address every timestamped note (`time_s`) on the previous revision.

## Common Workflows

### Publish a New Cut or Revision
1. Ensure the target episode exists (`screening_list_projects` or `screening_create_episode`).
2. Call `screening_publish_asset`:
   - `source_path`: local path to the finished `.mp4`, `.webm`, `.mp3`, `.wav`, `.png`, `.jpg`, or `.webp` file.
   - `project_id` / `episode_id`: target project and episode slugs.
   - `asset_slug`: stable slug shared across revisions (e.g. `main-cut`, `intro-audio`, `hero-thumb`).
   - `title`: clear human title.
   - `note`: brief summary of what changed in this revision.
   - `part`: set it when the file is one part of a longer cut (`scene_02`), so it fills that part's clip slot on the episode timeline. Part ids come from `screening_get_timeline`.
   - A Kanban worker that cannot go on without the verdict follows the returned `to_wait_for_verdict` (only emitted when review events are enabled and this episode is linked to the worker's board): check for a verdict, then `kanban_schedule` (not `kanban_block`, which goes to triage the second time) with the returned `SCREENING_ROOM_REVIEW:<video_id>` reason and **no deadline**, and end the turn. The dispatcher's review tick resumes the card when an authenticated owner verdict arrives — including a verdict given just before the park — so there is no deadline to re-check or re-park by hand. Only a park whose reason is the returned marker is resumed; cards parked for any other reason — including `OWNER HOLD` — are left alone and a follow-up card is created instead. A verdict submitted without host-verified owner authentication (or with only a reviewer display name / caller-supplied source string) never resumes a card; only the dedicated host-verified `admitted_by_host` ledger flag written by the authenticated request path can authorize it. A verdict is work, never a publish order.
3. Paste the returned `directive` (`::screening{project="..." episode="..." asset="..." video="..."}`) into your reply to the reviewer.

### Work From the Timeline
1. Call `screening_get_timeline(project_id=..., episode_id=...)` to see which part of the cut each note falls on, exact part times and frames, and which parts still have no clip.
2. Fix the parts named by open feedback, then publish each with `part=...`, and the new cut under its usual `asset_slug`.
3. To point the reviewer at a moment, add `t="<seconds>"` to the directive: `::screening{project="..." episode="..." asset="..." video="..." t="190"}` opens the timeline there.

### Check Gate Readiness Before Shipping
1. Call `screening_get_episode(project_id=..., episode_id=...)`.
2. Inspect `gate_decision`, `approved_assets`, `feedback_assets`, `unreviewed_assets`, and `kanban.gate_card`.
   - `review_state` says whether an asset still needs a verdict: `open` and `feedback` do. `published` and `episode_approved` do not, and they are not approvals: never report such a file as approved.
   - `release` is set once the episode is public. It comes from the packaging file, so set `privacy`, `video_id`, `url` and `published_at` there when you publish.
3. If any asset has `review_state == "feedback"`, call `screening_list_reviews(scope="assets", video_id=...)` to inspect exact timestamped feedback before starting the next revision.

### Sync Linked Kanban Boards
- Episode folders auto-provision on linked Kanban boards when new episode cards are created. Call `screening_sync_kanban` if you want to force an immediate read-only scan. Boards it could not read are listed under `failed`; report those instead of treating the sync as complete.

### Versioned Assembly Operations (writer-isolated only)
- The `assembly_get`, `assembly_diff`, `assembly_commit` and `assembly_attach_build` tools are registered only in a trusted isolated orchestration process with `HERMES_SCREENING_ASSEMBLY_WRITER=1` set in its own environment. Never try to unlock them with tool arguments or a caller identity; they are absent in normal profiles.
- Every call includes `project_id` and `episode_id`. Read a revision with `assembly_get` (omit `revision_id` for head), compare with `assembly_diff`, then commit a bounded operation batch with `assembly_commit`; the server assigns the revision ID. A retry with the same `operation_id` and payload is a no-op; a changed payload under that ID fails.
- Pins are verified by digest on ingestion. A changed version, changed hash, symlink, path escape or cross-scope pin fails closed even when file size is unchanged.
- Build receipts attach to one immutable revision with `assembly_attach_build`. Late builds never move the head. Human gate decisions remain exclusively in the UI; these tools never write approvals or gate history.
