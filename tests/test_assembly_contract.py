"""Contract tests for the frozen assembly/v1 data model.

Every rejection case starts from a valid synthetic fixture and mutates exactly
one field, so the failure can be attributed to that field alone.  No private
project data, paths, cards or infrastructure are used.
"""
from __future__ import annotations

import copy
import json
from pathlib import Path
import re
import unittest

from screening_room import assembly_contract as ac

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def _load(name: str) -> dict:
    with (FIXTURES / f"{name}.json").open(encoding="utf-8") as handle:
        return json.load(handle, object_pairs_hook=ac.reject_duplicate_keys)


def _assembly() -> dict:
    return _load("assembly")


def _receipt(assembly: dict | None = None) -> dict:
    doc = _load("receipt")
    if assembly is not None:
        doc["assembly_sha256"] = ac.canonical_digest(assembly)
    return doc


class AssemblyContractTests(unittest.TestCase):
    def setUp(self) -> None:
        self.assembly = _assembly()
        self.draft = _load("draft")
        self.receipt = _receipt(self.assembly)

    # ---- valid baselines -------------------------------------------------
    def test_valid_assembly(self) -> None:
        ac.validate_assembly(self.assembly)

    def test_valid_draft(self) -> None:
        ac.validate_assembly(self.draft)
        self.assertFalse(ac.assembly_is_complete(self.draft))

    def test_valid_receipt(self) -> None:
        ac.validate_receipt(self.receipt, self.assembly)

    def test_canonical_digest_is_stable_and_sorted(self) -> None:
        digest = ac.canonical_digest(self.assembly)
        self.assertEqual(digest, ac.canonical_digest(copy.deepcopy(self.assembly)))
        shuffled = copy.deepcopy(self.assembly)
        shuffled = dict(reversed(list(shuffled.items())))
        self.assertEqual(digest, ac.canonical_digest(shuffled))
        self.assertEqual(len(digest), 64)

    def test_repeated_pins_across_slots_are_valid(self) -> None:
        first = self.assembly["placements"][0]
        second = self.assembly["placements"][1]
        self.assertEqual(first["takes"][0]["clip"], second["takes"][0]["clip"])
        self.assertEqual(first["keyframes"][0]["image"], second["keyframes"][0]["image"])
        ac.validate_assembly(self.assembly)

    # ---- schema shapes and primitives -----------------------------------
    def test_missing_required_member(self) -> None:
        doc = copy.deepcopy(self.assembly)
        del doc["episode_id"]
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_extra_property(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["surprise"] = "x"
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_missing_pin_member(self) -> None:
        doc = copy.deepcopy(self.assembly)
        del doc["placements"][0]["takes"][0]["clip"]["version"]
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_trailing_junk_in_identifier(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["project_id"] = "demo!"
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_bool_field_rejected(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["fps"]["num"] = True
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_float_field_rejected(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["frames"] = 60.0
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_wrong_schema_literal(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["schema"] = "assembly/v2"
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_uppercase_hash_rejected(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["takes"][0]["clip"]["sha256"] = "A" * 64
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_empty_text_rejected(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["reason"] = ""
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_oversize_text_rejected(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["reason"] = "x" * 241
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_invalid_revision_rejected(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["takes"][0]["clip"]["revision"] = "v0"
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_parent_self_rejected(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["parent_id"] = doc["revision_id"]
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    # ---- semantic assembly rules ----------------------------------------
    def test_duplicate_part_ids(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][1]["id"] = doc["placements"][0]["id"]
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_duplicate_take_ids_within_part(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["takes"].append(copy.deepcopy(doc["placements"][0]["takes"][0]))
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_selected_must_reference_local_take(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["selected"] = "missing"
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_null_selection_allowed_in_draft(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["selected"] = None
        ac.validate_assembly(doc)

    def test_take_with_both_clip_and_recipe(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["takes"][0]["recipe_sha256"] = "a" * 64
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_take_with_neither_clip_nor_recipe(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["takes"][0]["clip"] = None
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_non_silent_needs_mix(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["takes"][0]["mix_sha256"] = None
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_silent_forbids_mix(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["takes"][0]["audio"] = "silent"
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_frame_image_must_have_image_role(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["keyframes"][0]["image"] = copy.deepcopy(
            doc["placements"][0]["takes"][0]["clip"]
        )
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_null_selection_in_receipt_assembly_rejected(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["selected"] = None
        with self.assertRaises(ValueError):
            ac.validate_receipt(self.receipt, doc)

    def test_cross_project_pin_rejected(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["takes"][0]["clip"]["project_id"] = "other"
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_cross_episode_pin_rejected(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][1]["takes"][0]["clip"]["episode_id"] = "other"
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_floating_revision_rejected(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["takes"][0]["clip"]["revision"] = "v1-floating"
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_frame_unknown_take_rejected(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["keyframes"][0]["take_id"] = "nope"
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    # ---- receipt rules ---------------------------------------------------
    def test_tampered_receipt_digest(self) -> None:
        doc = copy.deepcopy(self.receipt)
        doc["assembly_sha256"] = "0" * 64
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_tampered_receipt_range(self) -> None:
        doc = copy.deepcopy(self.receipt)
        doc["ranges"][1]["start"] = 61
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_tampered_receipt_input_hash(self) -> None:
        doc = copy.deepcopy(self.receipt)
        doc["ranges"][0]["input_sha256"] = "f" * 64
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_wrong_receipt_schema(self) -> None:
        doc = copy.deepcopy(self.receipt)
        doc["schema"] = "build/v2"
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_duplicate_range_ids(self) -> None:
        doc = copy.deepcopy(self.receipt)
        doc["ranges"][1]["id"] = "a"
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_wrong_range_count(self) -> None:
        doc = copy.deepcopy(self.receipt)
        doc["ranges"].pop()
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_receipt_against_draft_rejected(self) -> None:
        with self.assertRaises(ValueError):
            ac.validate_receipt(self.receipt, self.draft)

    def test_rendition_role_mismatch(self) -> None:
        doc = copy.deepcopy(self.receipt)
        doc["master"]["media"]["role"] = "review"
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_rendition_cross_project_pin(self) -> None:
        doc = copy.deepcopy(self.receipt)
        doc["review"]["media"]["project_id"] = "other"
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_runs_must_start_at_zero(self) -> None:
        doc = copy.deepcopy(self.receipt)
        doc["master"]["runs"][0]["frame"] = 1
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_runs_must_strictly_increase(self) -> None:
        doc = copy.deepcopy(self.receipt)
        doc["review"]["runs"][1]["frame"] = 0
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_runs_broken_timing_seconds(self) -> None:
        doc = copy.deepcopy(self.receipt)
        # Frame 59 of run 0 lands at 177000 ticks; make frame 60 land earlier.
        doc["review"]["runs"][1]["pts"] = 176000
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_broken_contiguous_runs_across_renditions(self) -> None:
        doc = copy.deepcopy(self.receipt)
        # Runs are independent per rendition: the master stays valid while the
        # review's second run regresses against its own first run.
        ac.validate_receipt(doc, self.assembly)
        doc["review"]["runs"][1]["pts"] = 100000
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_runs_before_origin_rejected(self) -> None:
        doc = copy.deepcopy(self.receipt)
        doc["master"]["origin_ticks"] = 1
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_empty_runs_rejected(self) -> None:
        doc = copy.deepcopy(self.receipt)
        doc["master"]["runs"] = []
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    # ---- boundaries ------------------------------------------------------
    def test_fps_boundaries_59_and_60(self) -> None:
        """60-frame parts at 30/1 and 59-frame parts at 59/60 share a second."""
        doc = copy.deepcopy(self.assembly)
        doc["fps"] = {"num": 60, "den": 1}
        doc["placements"][0]["frames"] = 59
        doc["placements"][1]["frames"] = 59
        receipt = _receipt(doc)
        receipt["frames"] = 118
        receipt["ranges"][0]["end"] = 59
        receipt["ranges"][1]["start"] = 59
        receipt["ranges"][1]["end"] = 118
        receipt["review"]["runs"][1]["frame"] = 59
        receipt["review"]["runs"][1]["pts"] = 180000
        for run in receipt["master"]["runs"] + receipt["review"]["runs"]:
            run["step"] = 3000
        ac.validate_assembly(doc)
        ac.validate_receipt(receipt, doc)

    def test_frame_offset_boundary_59_and_60(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["keyframes"][0]["offset"] = 59
        ac.validate_assembly(doc)
        doc["placements"][0]["keyframes"][0]["offset"] = 60
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    # ---- duplicate JSON keys ---------------------------------------------
    def test_duplicate_json_keys_rejected_by_hook(self) -> None:
        raw = '{"schema": "assembly/v1", "schema": "assembly/v1"}'
        with self.assertRaises(ValueError):
            json.loads(raw, object_pairs_hook=ac.reject_duplicate_keys)


class ContractHardeningTests(unittest.TestCase):
    """Regressions for bounded work, error boundaries and schema parity."""

    def setUp(self) -> None:
        self.assembly = _assembly()
        self.receipt = _receipt(self.assembly)

    def test_frames_cap_rejects_hostile_receipt(self) -> None:
        doc = copy.deepcopy(self.receipt)
        doc["frames"] = ac.MAX_FRAMES + 1
        with self.assertRaises(ValueError):
            ac.validate_receipt(doc, self.assembly)

    def test_large_but_capped_timeline_validates_in_bounded_time(self) -> None:
        """A 1M-frame receipt must not be validated one frame at a time."""
        import time

        doc = copy.deepcopy(self.assembly)
        doc["placements"] = [
            dict(doc["placements"][0], id="only", frames=ac.MAX_FRAMES)
        ]
        receipt = _receipt(doc)
        receipt["frames"] = ac.MAX_FRAMES
        receipt["ranges"] = [
            {"id": "only", "start": 0, "end": ac.MAX_FRAMES,
             "input_sha256": "1" * 64}
        ]
        receipt["review"]["runs"] = [{"frame": 0, "pts": 0, "step": 3000}]
        started = time.monotonic()
        ac.validate_receipt(receipt, doc)
        self.assertLess(time.monotonic() - started, 1.0)

    def test_many_runs_validate_in_time_independent_of_run_count(self) -> None:
        """Timing checks are O(runs), not O(runs^2) or O(frames)."""
        import time

        doc = copy.deepcopy(self.assembly)
        doc["placements"] = [
            dict(doc["placements"][0], id="only", frames=ac.MAX_FRAMES)
        ]
        receipt = _receipt(doc)
        receipt["frames"] = ac.MAX_FRAMES
        receipt["ranges"] = [
            {"id": "only", "start": 0, "end": ac.MAX_FRAMES,
             "input_sha256": "1" * 64}
        ]
        count = ac.MAX_ARRAY
        receipt["review"]["runs"] = [
            {"frame": i * 61, "pts": i * 61 * 3000, "step": 3000}
            for i in range(count)
        ]
        started = time.monotonic()
        ac.validate_receipt(receipt, doc)
        self.assertLess(time.monotonic() - started, 1.0)

    def test_last_run_boundary_regression_is_caught_with_many_runs(self) -> None:
        """The analytical boundary check still tests every run transition."""
        doc = copy.deepcopy(self.assembly)
        doc["placements"] = [
            dict(doc["placements"][0], id="only", frames=ac.MAX_FRAMES)
        ]
        receipt = _receipt(doc)
        receipt["frames"] = ac.MAX_FRAMES
        receipt["ranges"] = [
            {"id": "only", "start": 0, "end": ac.MAX_FRAMES,
             "input_sha256": "1" * 64}
        ]
        count = 512
        runs = [
            {"frame": i * 1000, "pts": i * 1000 * 3000, "step": 3000}
            for i in range(count)
        ]
        receipt["review"]["runs"] = runs
        ac.validate_receipt(receipt, doc)
        # Regress only the final transition: the previous run's last tick is
        # (511*1000 + 999)*3000 = 1532997000, so 1 is behind it.
        runs[-1]["pts"] = 1
        with self.assertRaises(ValueError):
            ac.validate_receipt(receipt, doc)

    def test_canonical_digest_wraps_type_error(self) -> None:
        with self.assertRaises(ValueError):
            ac.canonical_digest({"x": object()})

    def test_canonical_digest_wraps_nan_value_error(self) -> None:
        with self.assertRaises(ValueError):
            ac.canonical_digest({"x": float("nan")})

    def test_schema_is_loadable_and_draft_2020_12(self) -> None:
        schema = _schema()
        self.assertIn("draft/2020-12", schema["$schema"])
        self.assertIn("oneOf", schema)

    def test_schema_frames_cap_matches_python_cap(self) -> None:
        """The published schema must reject the same oversized frames as Python."""
        schema = _schema()
        frames = schema["$defs"]["receipt"]["properties"]["frames"]
        self.assertEqual(frames.get("maximum"), ac.MAX_FRAMES)
        doc = copy.deepcopy(self.receipt)
        doc["frames"] = ac.MAX_FRAMES + 1
        self.assertNotEqual(_schema_errors(doc, schema), [])

    def test_non_string_object_keys_are_value_errors(self) -> None:
        """Malformed Python mappings fail at the same ValueError boundary."""
        doc = copy.deepcopy(self.assembly)
        doc[("extra",)] = 1
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)
        doc = copy.deepcopy(self.assembly)
        doc["fps"][("extra",)] = 1
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)

    def test_schema_required_sets_match_python_field_sets(self) -> None:
        schema = _schema()
        defs = schema["$defs"]
        pairs = {
            "pin": ac._PIN_FIELDS,
            "take": ac._TAKE_FIELDS,
            "frame": ac._FRAME_FIELDS,
            "producer": ac._PRODUCER_FIELDS,
            "part": ac._PART_FIELDS,
            "assembly": ac._ASSEMBLY_FIELDS,
            "run": ac._RUN_FIELDS,
            "rendition": ac._RENDITION_FIELDS,
            "range": ac._RANGE_FIELDS,
            "receipt": ac._RECEIPT_FIELDS,
        }
        for name, python_fields in pairs.items():
            with self.subTest(definition=name):
                self.assertEqual(frozenset(defs[name]["required"]), python_fields)
                self.assertIs(defs[name]["additionalProperties"], False)

    def test_schema_structural_matcher_accepts_fixtures(self) -> None:
        schema = _schema()
        for name in ("assembly", "draft", "receipt"):
            with self.subTest(fixture=name):
                self.assertEqual(_schema_errors(_load(name), schema), [])

    def test_schema_structural_matcher_catches_structural_drift(self) -> None:
        schema = _schema()
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["takes"][0]["clip"]["version"] = "v1"
        self.assertNotEqual(_schema_errors(doc, schema), [])
        doc = copy.deepcopy(self.assembly)
        doc["fps"]["num"] = True
        self.assertNotEqual(_schema_errors(doc, schema), [])
        doc = copy.deepcopy(self.receipt)
        doc["surprise"] = "x"
        self.assertNotEqual(_schema_errors(doc, schema), [])

    def test_python_rejects_structural_drift_cases(self) -> None:
        doc = copy.deepcopy(self.assembly)
        doc["placements"][0]["takes"][0]["clip"]["version"] = "v1"
        with self.assertRaises(ValueError):
            ac.validate_assembly(doc)


def _schema() -> dict:
    with (FIXTURES.parent.parent / "schema" / "assembly.schema.json").open(
        encoding="utf-8"
    ) as handle:
        return json.load(handle)


def _schema_errors(doc: object, schema: dict, at: str = "$", root: dict | None = None) -> list[str]:
    """Minimal draft-2020-12 subset matcher: refs, objects, arrays, primitives.

    This is intentionally small but exercises the frozen schema's structural
    truth (closed objects, required fields, enums, patterns and bounds) so a
    drift between the JSON file and the Python validator is caught.
    """
    root = root if root is not None else schema
    if "$ref" in schema:
        pointer = schema["$ref"].split("/")[1:]
        target: object = root
        for part in pointer:
            target = target[part.replace("~1", "/")]  # type: ignore[index]
        return _schema_errors(doc, target, at, root)  # type: ignore[arg-type]
    if "const" in schema:
        return [] if doc == schema["const"] else [f"{at}: const mismatch"]
    if "enum" in schema:
        return [] if doc in schema["enum"] else [f"{at}: not in enum"]
    if "anyOf" in schema:
        errors = [_schema_errors(doc, branch, at, root) for branch in schema["anyOf"]]
        return [] if any(not branch_errors for branch_errors in errors) else [f"{at}: anyOf mismatch"]
    if "oneOf" in schema:
        matches = sum(not _schema_errors(doc, branch, at, root) for branch in schema["oneOf"])
        return [] if matches == 1 else [f"{at}: oneOf matched {matches}"]
    expected = schema.get("type")
    if expected == "object":
        if not isinstance(doc, dict):
            return [f"{at}: not an object"]
        errors: list[str] = []
        required = set(schema.get("required", []))
        errors += [f"{at}: missing {key}" for key in required - set(doc)]
        if schema.get("additionalProperties") is False:
            errors += [f"{at}: extra {key}" for key in set(doc) - required]
        for key, value in doc.items():
            child = schema.get("properties", {}).get(key)
            if child is not None:
                errors += _schema_errors(value, child, f"{at}.{key}", root)
        return errors
    if expected == "array":
        if not isinstance(doc, list):
            return [f"{at}: not an array"]
        errors = []
        if len(doc) < schema.get("minItems", 0) or len(doc) > schema.get("maxItems", ac.MAX_ARRAY):
            errors.append(f"{at}: bad length")
        for i, item in enumerate(doc):
            errors += _schema_errors(item, schema["items"], f"{at}[{i}]", root)
        return errors
    if expected == "null":
        return [] if doc is None else [f"{at}: not null"]
    if expected == "string":
        if not isinstance(doc, str):
            return [f"{at}: not a string"]
        errors = []
        if "pattern" in schema and not re.fullmatch(schema["pattern"], doc):
            errors.append(f"{at}: pattern mismatch")
        if len(doc) < schema.get("minLength", 0):
            errors.append(f"{at}: too short")
        if len(doc) > schema.get("maxLength", float("inf")):
            errors.append(f"{at}: too long")
        return errors
    if expected == "integer":
        if not isinstance(doc, int) or isinstance(doc, bool):
            return [f"{at}: not an integer"]
        errors = []
        if doc < schema.get("minimum", -float("inf")):
            errors.append(f"{at}: below minimum")
        if doc > schema.get("maximum", float("inf")):
            errors.append(f"{at}: above maximum")
        return errors
    return []


if __name__ == "__main__":
    unittest.main()
