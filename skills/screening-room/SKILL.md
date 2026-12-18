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
3. Paste the returned `directive` (`::screening{project="..." episode="..." asset="..." video="..."}`) into your reply to the reviewer.

### Check Gate Readiness Before Shipping
1. Call `screening_get_episode(project_id=..., episode_id=...)`.
2. Inspect `gate_decision`, `approved_assets`, `feedback_assets`, `unreviewed_assets`, and `kanban.gate_card`.
3. If any asset has `latest_review == "feedback"`, call `screening_list_reviews(scope="assets", video_id=...)` to inspect exact timestamped feedback before starting the next revision.

### Sync Linked Kanban Boards
- Episode folders auto-provision on linked Kanban boards when new episode cards are created. Call `screening_sync_kanban` if you want to force an immediate read-only scan.
