# Architecture

## Plan: freeze the assembly contract (assembly/v1)

This section freezes the data contract for agent-owned ordered assembly and the
human read-only timeline. It is a contract only: no IO, store, API, release,
approval write or gate-semantics change is included.

- **Structural layer** — `schema/assembly.schema.json`, JSON Schema draft
  2020-12. Closed objects, all fields required, `null` where marked, ordered
  arrays capped at 16384 entries. Primitives: `I` = `[a-z0-9][a-z0-9_-]{0,95}`,
  `X` = 16 lowercase hex, `H` = 64 lowercase hex, `T` = 1..240 chars,
  `N` = integer 0..9007199254740991 (bool excluded), `P` = positive `N`.
- **Semantic layer** — `screening_room/assembly_contract.py`, pure stdlib.
  `validate_assembly(doc)` and `validate_receipt(doc, assembly)` raise
  `ValueError` on any violation. No extra dependencies.
- **Digest** — SHA-256 over UTF-8 canonical JSON: sorted keys, compact
  separators, no ASCII escaping, integers only, no self-hash field. The digest
  is deterministic and independent of Python dict insertion order.
- **Parsing** — `reject_duplicate_keys` is a `json.loads` `object_pairs_hook`
  that rejects duplicate JSON object keys; references are IDs only, never
  paths or URLs.
- **Ownership** — agents own the ordered assembly and its receipt timeline;
  humans see a read-only timeline. Existing approval/gate semantics and the
  append-only review ledger are unchanged by this contract.
- **Fixtures/tests** — synthetic-only fixtures in `tests/fixtures/`, tests in
  `tests/test_assembly_contract.py` under existing `unittest` discovery. A
  smoke/parity test loads the JSON Schema and checks its closed-field sets
  against the Python validator so the two sources of truth cannot drift
  unnoticed.

### Frozen invariants

1. Unique part IDs; take IDs unique per part; `selected` names a local take.
2. The exact same pin may appear in multiple placements; every pin matches the
   assembly's project and episode. Revisions are never floating.
3. A take has a source-role clip XOR a recipe digest; non-silent audio requires
   a mix digest. Frame images have the image role; an offset names a known take
   and stays within its placement duration. Drafts may omit selection/duration.
4. A receipt only accompanies a complete, nonempty assembly: one contiguous
   `[start, end)` range per placement from 0 to `frames`, each range's length
   equal to its placement duration and its `input_sha256` equal to the selected
   clip hash or recipe hash. `assembly_sha256` must match the canonical digest.
5. Each rendition uses its own timing map: nonempty, strictly increasing runs
   starting at frame 0; the greatest `run.frame <= f` gives
   `ticks = pts + (f - frame) * step`; seconds =
   `(ticks - origin_ticks) / timescale` must be nonnegative and strictly
   increasing across all frames, including across run boundaries. Master and
   review renditions are evaluated independently. Validation work is bounded:
   the previous run's last tick is carried in an accumulator, so each run is
   visited once (O(runs), not O(runs^2) or O(frames)). `receipt.frames` is
   capped at `MAX_FRAMES` (1,000,000) in both the Python validator and the
   published schema, with a parity test enforcing the match.
6. Rejections are exhaustive and one-field-at-a-time in tests, including
   missing pin members, trailing junk, bool/float fields, duplicate IDs/keys,
   null selections, cross-episode and cross-project refs, broken timing runs,
   tampered receipts, and boundary values 59/60. Repeated valid pins remain
   valid.

No other slice is implemented here. Later slices may consume these types but
must not change this contract without a new versioned schema.
