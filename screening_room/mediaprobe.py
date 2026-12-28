"""Bounded, dependency-free media probe for ISO BMFF files (MP4, MOV, M4A).

The timeline needs a clip's duration, frame rate and picture size before any
player has loaded it. This reads only box headers and a few small fixed-size
payloads: it never loads sample data, never follows a symlink and never raises.
Anything it does not understand yields an empty result, and the caller falls
back to what the media element reports.

Other containers (WebM, Matroska, MP3, WAV, ...) are intentionally not parsed.
"""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import struct
import threading
from typing import Any

from . import kanban_sync

PROBE_SUFFIXES = frozenset((".mp4", ".m4v", ".mov", ".m4a"))

_MAX_TOP_LEVEL_BOXES = 4096
_MAX_CHILD_BOXES = 512
_MAX_TRACKS = 16
_CACHE_LIMIT = 4096

_cache: dict[tuple[Any, ...], dict[str, Any]] = {}
_prints: dict[tuple[Any, ...], str] = {}
_PRINT_SAMPLES = 16
_PRINT_SAMPLE_BYTES = 16384
_cache_lock = threading.Lock()


def _identity(path: Path, info: os.stat_result) -> tuple[Any, ...]:
    """Changes whenever the file is replaced, even by one of the same size and date."""
    return (str(path), info.st_dev, info.st_ino, info.st_ctime_ns, info.st_mtime_ns, info.st_size)


class _Reader:
    """Positional reads on one descriptor, bounded by the file size."""

    def __init__(self, fd: int, size: int) -> None:
        self.fd = fd
        self.size = size

    def read(self, offset: int, length: int) -> bytes:
        if offset < 0 or length <= 0 or offset + length > self.size:
            return b""
        if hasattr(os, "pread"):
            data = os.pread(self.fd, length, offset)
        else:  # Windows; nobody else reads from this descriptor
            os.lseek(self.fd, offset, os.SEEK_SET)
            data = os.read(self.fd, length)
        return data if len(data) == length else b""


def _boxes(reader: _Reader, start: int, end: int, limit: int):
    """Yield (type, payload_start, payload_end) for the boxes in [start, end)."""
    offset = start
    for _ in range(limit):
        header = reader.read(offset, 8)
        if not header:
            return
        size, kind = struct.unpack(">I4s", header)
        payload = offset + 8
        if size == 1:
            large = reader.read(offset + 8, 8)
            if not large:
                return
            size = struct.unpack(">Q", large)[0]
            payload = offset + 16
        elif size == 0:
            size = end - offset
        box_end = offset + size
        if size < payload - offset or box_end > end:
            return
        yield kind, payload, box_end
        offset = box_end
        if offset >= end:
            return


def _find(reader: _Reader, start: int, end: int, kind: bytes) -> tuple[int, int] | None:
    for found, payload, box_end in _boxes(reader, start, end, _MAX_CHILD_BOXES):
        if found == kind:
            return payload, box_end
    return None


def _timed_header(reader: _Reader, payload: int) -> tuple[int, int] | None:
    """(timescale, duration) from an mvhd or mdhd payload."""
    head = reader.read(payload, 4)
    if not head:
        return None
    if head[0] == 1:
        raw = reader.read(payload + 4 + 16, 12)
        if not raw:
            return None
        timescale, duration = struct.unpack(">IQ", raw)
        unknown = duration == 0xFFFFFFFFFFFFFFFF
    else:
        raw = reader.read(payload + 4 + 8, 8)
        if not raw:
            return None
        timescale, duration = struct.unpack(">II", raw)
        unknown = duration == 0xFFFFFFFF
    if timescale <= 0 or unknown:
        return None
    return timescale, duration


def _track(reader: _Reader, start: int, end: int) -> dict[str, Any]:
    out: dict[str, Any] = {}
    tkhd = _find(reader, start, end, b"tkhd")
    if tkhd:
        head = reader.read(tkhd[0], 4)
        if head:
            size_at = tkhd[0] + (88 if head[0] == 1 else 76)
            raw = reader.read(size_at, 8)
            if raw:
                width, height = struct.unpack(">II", raw)
                out["width"] = width >> 16
                out["height"] = height >> 16
                # A phone stores portrait video sideways and turns it with the
                # track matrix (a, b, u, c, d, v, x, y, w), just before the size.
                matrix = reader.read(size_at - 36, 20)
                if matrix:
                    a, b, _, c, d = struct.unpack(">5i", matrix)
                    if a == 0 and d == 0 and b and c:
                        out["width"], out["height"] = out["height"], out["width"]
    mdia = _find(reader, start, end, b"mdia")
    if not mdia:
        return out
    hdlr = _find(reader, mdia[0], mdia[1], b"hdlr")
    if hdlr:
        out["handler"] = reader.read(hdlr[0] + 8, 4)
    mdhd = _find(reader, mdia[0], mdia[1], b"mdhd")
    timing = _timed_header(reader, mdhd[0]) if mdhd else None
    if timing and timing[1] > 0:
        out["seconds"] = timing[1] / timing[0]
    minf = _find(reader, mdia[0], mdia[1], b"minf")
    stbl = _find(reader, minf[0], minf[1], b"stbl") if minf else None
    if stbl:
        stsz = _find(reader, stbl[0], stbl[1], b"stsz")
        if stsz:
            raw = reader.read(stsz[0] + 8, 4)
            if raw:
                out["samples"] = struct.unpack(">I", raw)[0]
        else:
            stz2 = _find(reader, stbl[0], stbl[1], b"stz2")
            raw = reader.read(stz2[0] + 8, 4) if stz2 else b""
            if raw:
                out["samples"] = struct.unpack(">I", raw)[0]
    return out


def _parse(reader: _Reader) -> dict[str, Any]:
    moov = None
    for kind, payload, box_end in _boxes(reader, 0, reader.size, _MAX_TOP_LEVEL_BOXES):
        if kind == b"moov":
            moov = (payload, box_end)
            break
    if not moov:
        return {}

    result: dict[str, Any] = {}
    mvhd = _find(reader, moov[0], moov[1], b"mvhd")
    timing = _timed_header(reader, mvhd[0]) if mvhd else None
    if timing and timing[1] > 0:
        result["duration_s"] = round(timing[1] / timing[0], 3)

    has_video = False
    has_audio = False
    tracks = 0
    for kind, payload, box_end in _boxes(reader, moov[0], moov[1], _MAX_CHILD_BOXES):
        if kind != b"trak":
            continue
        tracks += 1
        if tracks > _MAX_TRACKS:
            break
        track = _track(reader, payload, box_end)
        handler = track.get("handler")
        if handler == b"soun":
            has_audio = True
        if handler != b"vide" or has_video:
            continue
        has_video = True
        if track.get("width") and track.get("height"):
            result["width"] = track["width"]
            result["height"] = track["height"]
        samples = track.get("samples")
        seconds = track.get("seconds")
        if samples and seconds and seconds > 0:
            fps = samples / seconds
            # A still or a slideshow track is not a frame rate.
            if 1 <= fps <= 240:
                result["frames"] = int(samples)
                result["fps"] = round(fps, 3)
    if "duration_s" not in result:
        return {}
    result["has_video"] = has_video
    result["has_audio"] = has_audio
    return result


def probe_media(path: Path) -> dict[str, Any]:
    """``probe_fd`` for one file by name, wherever it is."""
    fd = kanban_sync.open_contained(path, path.parent)
    if fd is None:
        return {}
    try:
        return probe_fd(fd, path, os.fstat(fd))
    except OSError:
        return {}
    finally:
        os.close(fd)


def probe_fd(fd: int, path: Path, info: os.stat_result) -> dict[str, Any]:
    """Duration and picture facts of an open ISO BMFF file, or {}.

    Keys (all optional except duration_s when the result is non-empty):
    duration_s, width, height, fps, frames, has_video, has_audio.

    ``info`` is the descriptor's own ``fstat``. A file seen before is answered
    from the cache without reading it.
    """
    if path.suffix.lower() not in PROBE_SUFFIXES:
        return {}
    key = _identity(path, info)
    with _cache_lock:
        cached = _cache.get(key)
    if cached is not None:
        return dict(cached)
    try:
        result = _parse(_Reader(fd, info.st_size))
    except (OSError, struct.error, ValueError, OverflowError):
        result = {}
    with _cache_lock:
        if len(_cache) >= _CACHE_LIMIT:
            _cache.clear()
        _cache[key] = result
    return dict(result)


def fingerprint_fd(fd: int, path: Path, info: os.stat_result, *, fresh: bool = False) -> str:
    """Identify what an open file holds from evenly spaced samples of it, or ``""``.

    Tells two files of the same size and date apart without reading either in
    full. A small file is read whole. ``fresh=True`` skips the cache: the scan
    cached this identity's fingerprint, a later re-check must see new bytes
    written in place under the same inode, size and date.
    """
    key = _identity(path, info)
    if not fresh:
        with _cache_lock:
            cached = _prints.get(key)
        if cached is not None:
            return cached
    size = info.st_size
    digest = hashlib.sha256(str(size).encode("ascii"))
    if size <= _PRINT_SAMPLES * _PRINT_SAMPLE_BYTES:
        spans = [(0, size)]
    else:
        last = size - _PRINT_SAMPLE_BYTES
        spans = [(last * i // (_PRINT_SAMPLES - 1), _PRINT_SAMPLE_BYTES) for i in range(_PRINT_SAMPLES)]
    reader = _Reader(fd, size)
    try:
        for offset, length in spans:
            sample = reader.read(offset, length)
            if not sample:
                return ""
            digest.update(sample)
    except (OSError, ValueError):
        return ""
    result = digest.hexdigest()[:32]
    with _cache_lock:
        if len(_prints) >= _CACHE_LIMIT:
            _prints.clear()
        _prints[key] = result
    return result
