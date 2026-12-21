"""Pure, dependency-free validator for the frozen assembly contract (assembly/v1).

The structural contract is frozen in ``schema/assembly.schema.json`` (JSON Schema
2020-12).  This module implements the same closed-object shapes plus the semantic
rules that JSON Schema cannot express, using only the Python standard library.

Scope is deliberately narrow: data types, a deterministic digest and pure
validators.  There is no IO, storage, network or API access here.
"""
from __future__ import annotations

import hashlib
import json
import re
from typing import Any, Mapping

MAX_N = 9007199254740991
MAX_ARRAY = 16384
# Sane production ceiling for a single assembled timeline.  Keeps validation
# work bounded on agent-generated input and caps canonical-receipt size.
MAX_FRAMES = 1000000

_ID_RE = re.compile(r"[a-z0-9][a-z0-9_-]{0,95}\Z")
_HEX16_RE = re.compile(r"[0-9a-f]{16}\Z")
_HASH_RE = re.compile(r"[0-9a-f]{64}\Z")
_REVISION_RE = re.compile(r"v[1-9][0-9]*\Z")
_VERSION_RE = re.compile(r"[0-9a-f]+-[0-9a-f]+\Z")

_PIN_FIELDS = frozenset(
    ("project_id", "episode_id", "asset_id", "video_id", "revision", "version", "sha256", "role")
)
_TAKE_FIELDS = frozenset(("id", "clip", "recipe_sha256", "audio", "mix_sha256", "inputs"))
_FRAME_FIELDS = frozenset(("role", "image", "offset", "take_id"))
_PRODUCER_FIELDS = frozenset(("board", "card"))
_PART_FIELDS = frozenset(
    ("id", "kind", "title", "group", "frames", "selected", "takes", "keyframes", "producers")
)
_ASSEMBLY_FIELDS = frozenset(
    ("schema", "project_id", "episode_id", "revision_id", "parent_id", "fps",
     "placements", "operation_id", "reason", "author_card")
)
_RUN_FIELDS = frozenset(("frame", "pts", "step"))
_RENDITION_FIELDS = frozenset(("media", "timescale", "origin_ticks", "runs"))
_RANGE_FIELDS = frozenset(("id", "start", "end", "input_sha256"))
_RECEIPT_FIELDS = frozenset(
    ("schema", "assembly_sha256", "job_id", "renderer", "frames", "ranges",
     "master", "review", "qa_sha256", "audio_sha256")
)

_PIN_ROLES = frozenset(("source", "image", "master", "review"))
_TAKE_ROLES = frozenset(("locked", "embedded", "silent"))
_FRAME_ROLES = frozenset(("reference", "start", "end", "poster", "sample"))
_PART_KINDS = frozenset(("intro", "scene", "card", "bumper", "outro"))


class _Failure(Exception):
    """Internal signal; converted to ValueError at the public boundary."""


def _bad(message: str) -> None:
    raise _Failure(message)


def _object(value: Any, fields: frozenset[str], where: str) -> Mapping[str, Any]:
    if not isinstance(value, dict):
        _bad(f"{where}: expected object")
    try:
        keys = frozenset(value)
    except TypeError:
        _bad(f"{where}: object keys must be strings")
    if any(not isinstance(key, str) for key in keys):
        _bad(f"{where}: object keys must be strings")
    if keys != fields:
        missing = sorted(fields - keys)
        extra = sorted(str(key) for key in keys - fields)
        _bad(f"{where}: field mismatch (missing={missing}, extra={extra})")
    return value


def _array(value: Any, where: str, *, min_items: int = 0) -> list[Any]:
    if not isinstance(value, list):
        _bad(f"{where}: expected array")
    if len(value) < min_items or len(value) > MAX_ARRAY:
        _bad(f"{where}: array length out of range")
    return value


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _nat(value: Any, where: str) -> int:
    if not _is_int(value) or not 0 <= value <= MAX_N:
        _bad(f"{where}: expected integer in 0..{MAX_N}")
    return value


def _positive(value: Any, where: str) -> int:
    if not _is_int(value) or not 1 <= value <= MAX_N:
        _bad(f"{where}: expected integer in 1..{MAX_N}")
    return value


def _id(value: Any, where: str) -> str:
    if not isinstance(value, str) or not _ID_RE.fullmatch(value):
        _bad(f"{where}: invalid identifier")
    return value


def _nullable_id(value: Any, where: str) -> str | None:
    if value is None:
        return None
    return _id(value, where)


def _text(value: Any, where: str) -> str:
    if not isinstance(value, str) or not 1 <= len(value) <= 240:
        _bad(f"{where}: expected nonempty text <= 240 chars")
    return value


def _hex16(value: Any, where: str) -> str:
    if not isinstance(value, str) or not _HEX16_RE.fullmatch(value):
        _bad(f"{where}: expected 16 lowercase hex chars")
    return value


def _hash(value: Any, where: str) -> str:
    if not isinstance(value, str) or not _HASH_RE.fullmatch(value):
        _bad(f"{where}: expected 64 lowercase hex chars")
    return value


def _nullable_hash(value: Any, where: str) -> str | None:
    if value is None:
        return None
    return _hash(value, where)


def _enum(value: Any, choices: frozenset[str], where: str) -> str:
    if not isinstance(value, str) or value not in choices:
        _bad(f"{where}: not an allowed literal")
    return value


def _check_pin(pin: Any, where: str) -> Mapping[str, Any]:
    obj = _object(pin, _PIN_FIELDS, where)
    _id(obj["project_id"], where + ".project_id")
    _id(obj["episode_id"], where + ".episode_id")
    _hex16(obj["asset_id"], where + ".asset_id")
    _hex16(obj["video_id"], where + ".video_id")
    if not isinstance(obj["revision"], str) or not _REVISION_RE.fullmatch(obj["revision"]):
        _bad(f"{where}.revision: invalid non-floating revision")
    if not isinstance(obj["version"], str) or not _VERSION_RE.fullmatch(obj["version"]):
        _bad(f"{where}.version: invalid version")
    _hash(obj["sha256"], where + ".sha256")
    _enum(obj["role"], _PIN_ROLES, where + ".role")
    return obj


def _check_nullable_pin(pin: Any, where: str) -> Mapping[str, Any] | None:
    if pin is None:
        return None
    return _check_pin(pin, where)


def _check_take(take: Any, where: str) -> Mapping[str, Any]:
    obj = _object(take, _TAKE_FIELDS, where)
    _id(obj["id"], where + ".id")
    clip = _check_nullable_pin(obj["clip"], where + ".clip")
    recipe = _nullable_hash(obj["recipe_sha256"], where + ".recipe_sha256")
    audio = _enum(obj["audio"], _TAKE_ROLES, where + ".audio")
    mix = _nullable_hash(obj["mix_sha256"], where + ".mix_sha256")
    inputs = _array(obj["inputs"], where + ".inputs")
    for i, value in enumerate(inputs):
        _hash(value, f"{where}.inputs[{i}]")

    # A source-role clip XOR a recipe is required, and non-silent audio needs a mix.
    if (clip is not None) == (recipe is not None):
        _bad(f"{where}: require exactly one of source clip and recipe_sha256")
    if clip is not None and clip["role"] != "source":
        _bad(f"{where}.clip: take clip must have source role")
    if audio != "silent" and mix is None:
        _bad(f"{where}: non-silent audio requires mix_sha256")
    if audio == "silent" and mix is not None:
        _bad(f"{where}: silent audio must not carry mix_sha256")
    return obj


def _check_frame(frame: Any, where: str) -> Mapping[str, Any]:
    obj = _object(frame, _FRAME_FIELDS, where)
    role = _enum(obj["role"], _FRAME_ROLES, where + ".role")
    image = _check_nullable_pin(obj["image"], where + ".image")
    if image is not None and image["role"] != "image":
        _bad(f"{where}.image: frame image must have image role")
    offset = obj["offset"]
    if offset is not None:
        _nat(offset, where + ".offset")
    take_id = _nullable_id(obj["take_id"], where + ".take_id")
    if role == "reference":
        if take_id is not None:
            _bad(f"{where}: reference frame must not name a take")
        if image is None and offset is not None:
            _bad(f"{where}: reference frame image/offset mismatch")
        if image is not None and offset is not None:
            _bad(f"{where}: reference frame image/offset mismatch")
        if image is None and offset is None:
            _bad(f"{where}: reference frame requires exactly one of image and offset")
    else:
        if image is None and offset is None:
            _bad(f"{where}: frame requires exactly one of image and offset")
        if image is not None and offset is not None:
            _bad(f"{where}: frame requires exactly one of image and offset")
        if offset is not None and take_id is None:
            _bad(f"{where}: offset frame requires take_id")
        if image is not None and take_id is not None:
            _bad(f"{where}: image frame must not name a take")
    return obj


def _check_producer(producer: Any, where: str) -> Mapping[str, Any]:
    obj = _object(producer, _PRODUCER_FIELDS, where)
    _id(obj["board"], where + ".board")
    _id(obj["card"], where + ".card")
    return obj


def _check_part(part: Any, where: str) -> Mapping[str, Any]:
    obj = _object(part, _PART_FIELDS, where)
    _id(obj["id"], where + ".id")
    _enum(obj["kind"], _PART_KINDS, where + ".kind")
    _text(obj["title"], where + ".title")
    _nullable_id(obj["group"], where + ".group")
    if obj["frames"] is not None:
        _positive(obj["frames"], where + ".frames")
    selected = _nullable_id(obj["selected"], where + ".selected")
    takes = _array(obj["takes"], where + ".takes")
    keyframes = _array(obj["keyframes"], where + ".keyframes")
    producers = _array(obj["producers"], where + ".producers")
    for i, take in enumerate(takes):
        _check_take(take, f"{where}.takes[{i}]")
    for i, frame in enumerate(keyframes):
        _check_frame(frame, f"{where}.keyframes[{i}]")
    for i, producer in enumerate(producers):
        _check_producer(producer, f"{where}.producers[{i}]")

    take_ids: set[str] = set()
    for take in takes:
        if take["id"] in take_ids:
            _bad(f"{where}: duplicate take id {take['id']}")
        take_ids.add(take["id"])
    if selected is not None and selected not in take_ids:
        _bad(f"{where}: selected take is not local")
    for frame in keyframes:
        tid = frame["take_id"]
        if tid is not None and tid not in take_ids:
            _bad(f"{where}: frame references unknown local take {tid}")
        if frame["offset"] is not None and frame["offset"] >= (obj["frames"] or 0):
            _bad(f"{where}: frame offset outside part duration")
    return obj


def _check_assembly_shape(doc: Any) -> Mapping[str, Any]:
    obj = _object(doc, _ASSEMBLY_FIELDS, "assembly")
    if obj["schema"] != "assembly/v1":
        _bad("assembly.schema: expected assembly/v1")
    _id(obj["project_id"], "assembly.project_id")
    _id(obj["episode_id"], "assembly.episode_id")
    _id(obj["revision_id"], "assembly.revision_id")
    parent = _nullable_id(obj["parent_id"], "assembly.parent_id")
    if parent == obj["revision_id"]:
        _bad("assembly.parent_id: revision cannot be its own parent")
    fps = _object(obj["fps"], frozenset(("num", "den")), "assembly.fps")
    _positive(fps["num"], "assembly.fps.num")
    _positive(fps["den"], "assembly.fps.den")
    placements = _array(obj["placements"], "assembly.placements")
    _id(obj["operation_id"], "assembly.operation_id")
    _text(obj["reason"], "assembly.reason")
    _id(obj["author_card"], "assembly.author_card")

    seen_parts: set[str] = set()
    for i, part in enumerate(placements):
        _check_part(part, f"assembly.placements[{i}]")
        if part["id"] in seen_parts:
            _bad(f"assembly.placements: duplicate part id {part['id']}")
        seen_parts.add(part["id"])
    return obj


def _check_pins_scoped(assembly: Mapping[str, Any]) -> None:
    """All pins in an assembly must belong to that project/episode."""
    project = assembly["project_id"]
    episode = assembly["episode_id"]

    def scoped(pin: Mapping[str, Any], where: str) -> None:
        if pin["project_id"] != project or pin["episode_id"] != episode:
            _bad(f"{where}: pin is not scoped to the assembly project/episode")

    for pi, part in enumerate(assembly["placements"]):
        for ti, take in enumerate(part["takes"]):
            if take["clip"] is not None:
                scoped(take["clip"], f"assembly.placements[{pi}].takes[{ti}].clip")
        for fi, frame in enumerate(part["keyframes"]):
            if frame["image"] is not None:
                scoped(frame["image"], f"assembly.placements[{pi}].keyframes[{fi}].image")


def assembly_is_complete(assembly: Mapping[str, Any]) -> bool:
    """True when every placement has a selected take and a positive duration."""
    return bool(assembly["placements"]) and all(
        part["selected"] is not None and part["frames"] is not None
        for part in assembly["placements"]
    )


def _check_run(run: Any, where: str) -> Mapping[str, Any]:
    obj = _object(run, _RUN_FIELDS, where)
    _nat(obj["frame"], where + ".frame")
    _nat(obj["pts"], where + ".pts")
    _positive(obj["step"], where + ".step")
    return obj


def _check_rendition(rendition: Any, where: str, *, role: str, assembly: Mapping[str, Any],
                     total: int) -> None:
    obj = _object(rendition, _RENDITION_FIELDS, where)
    pin = _check_pin(obj["media"], where + ".media")
    if pin["role"] != role:
        _bad(f"{where}.media: expected {role} role")
    if pin["project_id"] != assembly["project_id"] or pin["episode_id"] != assembly["episode_id"]:
        _bad(f"{where}.media: pin is not scoped to the assembly project/episode")
    timescale = _positive(obj["timescale"], where + ".timescale")
    origin = _nat(obj["origin_ticks"], where + ".origin_ticks")
    runs = _array(obj["runs"], where + ".runs", min_items=1)
    checked = [_check_run(run, f"{where}.runs[{i}]") for i, run in enumerate(runs)]
    if checked[0]["frame"] != 0:
        _bad(f"{where}.runs: first run must start at frame 0")
    for i in range(1, len(checked)):
        if checked[i]["frame"] <= checked[i - 1]["frame"]:
            _bad(f"{where}.runs: frame indices must strictly increase")

    # Within a run, ticks grow by a positive step on every frame, so seconds
    # strictly increase unless a run boundary regresses.  Track the previous
    # run's last tick in an accumulator: each run is visited once, making the
    # check O(runs), never O(runs^2) or O(total).
    for index, run in enumerate(checked):
        if run["frame"] >= total:
            _bad(f"{where}.runs: run frame outside the total frame count")
        if run["pts"] < origin:
            _bad(f"{where}: ticks before origin at run frame {run['frame']}")
        if index:
            previous = checked[index - 1]
            # The previous run governs every frame before this run starts.
            last_ticks = previous["pts"] + (
                run["frame"] - 1 - previous["frame"]
            ) * previous["step"]
            # timescale is positive, so strict increase of (ticks - origin) is
            # equivalent to strict increase of seconds; integers avoid drift.
            if run["pts"] <= last_ticks:
                _bad(f"{where}: seconds must strictly increase at run frame {run['frame']}")


def _check_receipt_shape(receipt: Any) -> Mapping[str, Any]:
    obj = _object(receipt, _RECEIPT_FIELDS, "receipt")
    if obj["schema"] != "build/v1":
        _bad("receipt.schema: expected build/v1")
    _hash(obj["assembly_sha256"], "receipt.assembly_sha256")
    _id(obj["job_id"], "receipt.job_id")
    _text(obj["renderer"], "receipt.renderer")
    _positive(obj["frames"], "receipt.frames")
    if obj["frames"] > MAX_FRAMES:
        _bad(f"receipt.frames: exceeds contract cap of {MAX_FRAMES}")
    ranges = _array(obj["ranges"], "receipt.ranges", min_items=1)
    for i, item in enumerate(ranges):
        entry = _object(item, _RANGE_FIELDS, f"receipt.ranges[{i}]")
        _id(entry["id"], f"receipt.ranges[{i}].id")
        _nat(entry["start"], f"receipt.ranges[{i}].start")
        _positive(entry["end"], f"receipt.ranges[{i}].end")
        _hash(entry["input_sha256"], f"receipt.ranges[{i}].input_sha256")
        if entry["end"] <= entry["start"]:
            _bad(f"receipt.ranges[{i}]: empty or inverted range")
    _hash(obj["qa_sha256"], "receipt.qa_sha256")
    _hash(obj["audio_sha256"], "receipt.audio_sha256")
    return obj


def canonical_digest(doc: Mapping[str, Any]) -> str:
    """SHA-256 of the UTF-8 canonical JSON form (sorted keys, compact separators).

    Integers only are accepted by the validators; no self-hash field exists, so
    the digest is deterministic and non-recursive.
    """
    try:
        encoded = json.dumps(
            doc, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
        ).encode("utf-8")
    except (TypeError, ValueError) as exc:
        raise ValueError(f"canonical_digest: document is not canonicalizable: {exc}") from None
    return hashlib.sha256(encoded).hexdigest()


def reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """``object_pairs_hook`` for json.loads: reject any duplicated JSON object key."""
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def validate_assembly(doc: Any) -> None:
    """Validate an assembly document; raise ValueError on any contract violation."""
    try:
        assembly = _check_assembly_shape(doc)
        _check_pins_scoped(assembly)
    except _Failure as exc:
        raise ValueError(str(exc)) from None


def validate_receipt(doc: Any, assembly: Any) -> None:
    """Validate a build receipt against a validated assembly document."""
    try:
        validate_assembly(assembly)
        receipt = _check_receipt_shape(doc)
        if not assembly_is_complete(assembly):
            _bad("receipt: assembly is a draft or empty")
        expected_digest = canonical_digest(assembly)
        if receipt["assembly_sha256"] != expected_digest:
            _bad("receipt.assembly_sha256: digest mismatch")
        total = receipt["frames"]
        placements = assembly["placements"]
        expected_total = sum(part["frames"] for part in placements)
        if total != expected_total:
            _bad("receipt.frames: does not match total placement duration")

        ranges = receipt["ranges"]
        if len(ranges) != len(placements):
            _bad("receipt.ranges: one range per placement required")
        expected_inputs: dict[str, str] = {}
        for part in placements:
            take = next(t for t in part["takes"] if t["id"] == part["selected"])
            expected_inputs[part["id"]] = (
                take["clip"]["sha256"] if take["clip"] is not None else take["recipe_sha256"]
            )
        cursor = 0
        seen: set[str] = set()
        for i, entry in enumerate(ranges):
            part_id = entry["id"]
            if part_id in seen or part_id not in expected_inputs:
                _bad(f"receipt.ranges[{i}]: unknown or repeated placement id")
            seen.add(part_id)
            if entry["start"] != cursor:
                _bad(f"receipt.ranges[{i}]: ranges must be contiguous from 0")
            expected_len = next(p["frames"] for p in placements if p["id"] == part_id)
            if entry["end"] - entry["start"] != expected_len:
                _bad(f"receipt.ranges[{i}]: range length does not match placement")
            if entry["input_sha256"] != expected_inputs[part_id]:
                _bad(f"receipt.ranges[{i}]: input hash mismatch")
            cursor = entry["end"]
        if cursor != total:
            _bad("receipt.ranges: ranges must cover every frame exactly once")

        _check_rendition(receipt["master"], "receipt.master", role="master",
                         assembly=assembly, total=total)
        _check_rendition(receipt["review"], "receipt.review", role="review",
                         assembly=assembly, total=total)
    except _Failure as exc:
        raise ValueError(str(exc)) from None
