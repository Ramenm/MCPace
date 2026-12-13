#!/usr/bin/env python3
"""Deterministic, fail-closed ZIP encoder for MCPace release artifacts."""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import sys
import tempfile
import unicodedata
import zipfile
from pathlib import Path
from typing import Any

REQUEST_SCHEMA = "mcpace.deterministicZipRequest.v1"
RESULT_SCHEMA = "mcpace.deterministicZipResult.v1"
REQUEST_FIELDS = {
    "schema",
    "sourceRoot",
    "archivePath",
    "timestamp",
    "maxFileBytes",
    "maxTotalUncompressedBytes",
    "entries",
}
ENTRY_FIELDS = {"sourcePath", "archivePath", "mode", "size", "sha256"}
WINDOWS_RESERVED = re.compile(r"^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$", re.I)
WINDOWS_INVALID = set('<>:"|?*')
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
MAX_CLASSIC_ZIP_ENTRIES = 0xFFFE
MAX_CLASSIC_ZIP_BYTES = 0xFFFFFFFF
READ_CHUNK_BYTES = 1024 * 1024


class EncoderError(RuntimeError):
    pass


def require_plain_object(value: Any, label: str, allowed: set[str]) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise EncoderError(f"{label} must be an object")
    unknown = sorted(set(value) - allowed)
    if unknown:
        raise EncoderError(f"{label} contains unknown fields: {', '.join(unknown)}")
    return value


def require_exact_fields(value: dict[str, Any], label: str, expected: set[str]) -> None:
    missing = sorted(expected - set(value))
    if missing:
        raise EncoderError(f"{label} is missing fields: {', '.join(missing)}")


def require_positive_int(value: Any, label: str, maximum: int = MAX_CLASSIC_ZIP_BYTES) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0 or value > maximum:
        raise EncoderError(f"{label} must be a positive integer no greater than {maximum}")
    return value


def validate_relative_posix_path(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value:
        raise EncoderError(f"{label} must be a non-empty string")
    if "\\" in value or value.startswith("/") or "\x00" in value:
        raise EncoderError(f"{label} must be a relative POSIX path")
    parts = value.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise EncoderError(f"{label} must not contain empty, . or .. segments")
    for part in parts:
        if any(ord(char) < 32 or ord(char) == 127 for char in part):
            raise EncoderError(f"{label} must not contain control characters")
        if any(char in WINDOWS_INVALID for char in part):
            raise EncoderError(f"{label} contains a Windows-invalid character")
        if part.endswith(" ") or part.endswith("."):
            raise EncoderError(f"{label} contains a trailing space or dot")
        if WINDOWS_RESERVED.fullmatch(part):
            raise EncoderError(f"{label} contains a Windows reserved device name")
        if len(part.encode("utf-8")) > 255:
            raise EncoderError(f"{label} segment exceeds 255 UTF-8 bytes")
    if len(value.encode("utf-8")) > 0xFFFF:
        raise EncoderError(f"{label} exceeds the classic ZIP name limit")
    return value


def portable_path_key(value: str) -> str:
    return "/".join(
        unicodedata.normalize("NFC", part).casefold()
        for part in value.split("/")
    )


def parse_timestamp(value: Any) -> tuple[int, int, int, int, int, int]:
    if not isinstance(value, list) or len(value) != 6:
        raise EncoderError("timestamp must be a six-integer ZIP date-time array")
    if any(isinstance(item, bool) or not isinstance(item, int) for item in value):
        raise EncoderError("timestamp must contain only integers")
    year, month, day, hour, minute, second = value
    if not 1980 <= year <= 2107:
        raise EncoderError("timestamp year must be between 1980 and 2107")
    if not 1 <= month <= 12 or not 1 <= day <= 31:
        raise EncoderError("timestamp date fields are out of range")
    if not 0 <= hour <= 23 or not 0 <= minute <= 59 or not 0 <= second <= 59:
        raise EncoderError("timestamp time fields are out of range")
    if second % 2:
        raise EncoderError("timestamp seconds must be representable by the ZIP two-second clock")
    return year, month, day, hour, minute, second


def stat_snapshot(value: os.stat_result) -> tuple[int, int, int, int, int, int]:
    return (
        value.st_dev,
        value.st_ino,
        value.st_mode,
        value.st_size,
        value.st_mtime_ns,
        value.st_ctime_ns,
    )


def read_fd_stable(fd: int, label: str, maximum: int) -> bytes:
    before = os.fstat(fd)
    if not stat.S_ISREG(before.st_mode):
        raise EncoderError(f"source entry is not a regular file: {label}")
    if before.st_size > maximum:
        raise EncoderError(f"source entry exceeds maximum size of {maximum} bytes: {label}")
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = os.read(fd, READ_CHUNK_BYTES)
        if not chunk:
            break
        total += len(chunk)
        if total > maximum:
            raise EncoderError(f"source entry exceeds maximum size of {maximum} bytes: {label}")
        chunks.append(chunk)
    after = os.fstat(fd)
    if stat_snapshot(before) != stat_snapshot(after) or total != after.st_size:
        raise EncoderError(f"source entry changed while it was being read: {label}")
    return b"".join(chunks)


def supports_secure_dir_fd() -> bool:
    return (
        os.name != "nt"
        and hasattr(os, "O_NOFOLLOW")
        and hasattr(os, "O_DIRECTORY")
        and os.open in os.supports_dir_fd
    )


def read_relative_file_secure(source_root: str, relative: str, maximum: int) -> bytes:
    parts = relative.split("/")
    if supports_secure_dir_fd():
        directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        file_flags = os.O_RDONLY | os.O_NOFOLLOW
        root_fd = os.open(source_root, directory_flags)
        current_fd = root_fd
        opened_dirs: list[int] = []
        try:
            for part in parts[:-1]:
                next_fd = os.open(part, directory_flags, dir_fd=current_fd)
                opened_dirs.append(next_fd)
                current_fd = next_fd
            file_fd = os.open(parts[-1], file_flags, dir_fd=current_fd)
            try:
                return read_fd_stable(file_fd, relative, maximum)
            finally:
                os.close(file_fd)
        except OSError as error:
            raise EncoderError(f"refusing symbolic, missing, or non-regular source entry {relative}: {error}") from error
        finally:
            for fd in reversed(opened_dirs):
                os.close(fd)
            os.close(root_fd)

    current = source_root
    for part in parts:
        current = os.path.join(current, part)
        try:
            metadata = os.lstat(current)
        except OSError as error:
            raise EncoderError(f"unable to inspect source entry {relative}: {error}") from error
        if stat.S_ISLNK(metadata.st_mode):
            raise EncoderError(f"refusing symbolic link source entry: {relative}")
    resolved_root = os.path.realpath(source_root)
    resolved_file = os.path.realpath(current)
    try:
        if os.path.commonpath((resolved_root, resolved_file)) != resolved_root:
            raise EncoderError(f"source entry escapes source root: {relative}")
    except ValueError as error:
        raise EncoderError(f"source entry escapes source root: {relative}") from error
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
    fd = os.open(resolved_file, flags)
    try:
        return read_fd_stable(fd, relative, maximum)
    finally:
        os.close(fd)


def validate_source_root(source_root: Any) -> str:
    if not isinstance(source_root, str) or not os.path.isabs(source_root):
        raise EncoderError("sourceRoot must be an absolute path")
    try:
        metadata = os.lstat(source_root)
    except OSError as error:
        raise EncoderError(f"sourceRoot cannot be inspected: {error}") from error
    if stat.S_ISLNK(metadata.st_mode) or not stat.S_ISDIR(metadata.st_mode):
        raise EncoderError("sourceRoot must be a real directory, not a symbolic link")
    return os.path.abspath(source_root)


def validate_archive_path(source_root: str, archive_path: Any) -> str:
    if not isinstance(archive_path, str) or not os.path.isabs(archive_path):
        raise EncoderError("archivePath must be an absolute path")
    archive = os.path.abspath(archive_path)
    source_real = os.path.realpath(source_root)
    archive_real = os.path.realpath(archive)
    try:
        if os.path.commonpath((source_real, archive_real)) == source_real:
            raise EncoderError("archive output must stay outside the source input tree")
    except ValueError:
        pass
    return archive


def parse_request(raw: Any) -> dict[str, Any]:
    request = require_plain_object(raw, "request", REQUEST_FIELDS)
    require_exact_fields(request, "request", REQUEST_FIELDS)
    if request["schema"] != REQUEST_SCHEMA:
        raise EncoderError(f"request schema must be {REQUEST_SCHEMA}")
    source_root = validate_source_root(request["sourceRoot"])
    archive_path = validate_archive_path(source_root, request["archivePath"])
    timestamp = parse_timestamp(request["timestamp"])
    max_file_bytes = require_positive_int(request["maxFileBytes"], "maxFileBytes")
    max_total_bytes = require_positive_int(
        request["maxTotalUncompressedBytes"],
        "maxTotalUncompressedBytes",
    )
    raw_entries = request["entries"]
    if not isinstance(raw_entries, list):
        raise EncoderError("entries must be an array")
    if len(raw_entries) > MAX_CLASSIC_ZIP_ENTRIES:
        raise EncoderError("entry count exceeds the classic ZIP limit; ZIP64 is not implemented")

    entries: list[dict[str, Any]] = []
    archive_names: set[str] = set()
    portable_archive_names: dict[str, str] = {}
    total = 0
    for index, raw_entry in enumerate(raw_entries):
        entry = require_plain_object(raw_entry, f"entries[{index}]", ENTRY_FIELDS)
        require_exact_fields(entry, f"entries[{index}]", ENTRY_FIELDS)
        source_path = validate_relative_posix_path(entry["sourcePath"], f"entries[{index}].sourcePath")
        archive_name = validate_relative_posix_path(entry["archivePath"], f"entries[{index}].archivePath")
        if archive_name in archive_names:
            raise EncoderError(f"duplicate ZIP entry path: {archive_name}")
        archive_names.add(archive_name)
        portable_key = portable_path_key(archive_name)
        previous_archive_name = portable_archive_names.get(portable_key)
        if previous_archive_name is not None:
            raise EncoderError(
                f"portable ZIP path collision: {previous_archive_name} and {archive_name}"
            )
        portable_archive_names[portable_key] = archive_name
        mode = entry["mode"]
        if isinstance(mode, bool) or not isinstance(mode, int):
            raise EncoderError(f"entries[{index}].mode must be an integer")
        if stat.S_IFMT(mode) != stat.S_IFREG or mode & ~0xFFFF:
            raise EncoderError(f"entries[{index}].mode must describe a classic Unix regular file")
        size = entry["size"]
        if isinstance(size, bool) or not isinstance(size, int) or size < 0 or size > max_file_bytes:
            raise EncoderError(f"entries[{index}].size exceeds the configured file limit")
        digest = entry["sha256"]
        if not isinstance(digest, str) or not SHA256_RE.fullmatch(digest):
            raise EncoderError(f"entries[{index}].sha256 must be a lowercase SHA-256 digest")
        total += size
        if total > max_total_bytes:
            raise EncoderError("entries exceed maxTotalUncompressedBytes")
        entries.append(
            {
                "sourcePath": source_path,
                "archivePath": archive_name,
                "mode": mode,
                "size": size,
                "sha256": digest,
            }
        )
    entries.sort(key=lambda item: item["archivePath"].encode("utf-8"))
    return {
        "sourceRoot": source_root,
        "archivePath": archive_path,
        "timestamp": timestamp,
        "maxFileBytes": max_file_bytes,
        "maxTotalUncompressedBytes": max_total_bytes,
        "entries": entries,
    }


def fsync_parent_best_effort(path_value: str) -> None:
    if os.name == "nt":
        return
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    try:
        fd = os.open(os.path.dirname(path_value), flags)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def encode(request: dict[str, Any]) -> dict[str, Any]:
    source_root = request["sourceRoot"]
    archive_path = request["archivePath"]
    parent = os.path.dirname(archive_path)
    os.makedirs(parent, exist_ok=True)
    temp_fd, temp_path = tempfile.mkstemp(prefix=f".{os.path.basename(archive_path)}.tmp-", dir=parent)
    committed = False
    total = 0
    try:
        with os.fdopen(temp_fd, "w+b", closefd=True) as raw_archive:
            with zipfile.ZipFile(
                raw_archive,
                mode="w",
                compression=zipfile.ZIP_DEFLATED,
                compresslevel=9,
                allowZip64=False,
                strict_timestamps=True,
            ) as archive:
                for entry in request["entries"]:
                    data = read_relative_file_secure(
                        source_root,
                        entry["sourcePath"],
                        request["maxFileBytes"],
                    )
                    if len(data) != entry["size"]:
                        raise EncoderError(f"source entry size changed: {entry['sourcePath']}")
                    digest = hashlib.sha256(data).hexdigest()
                    if digest != entry["sha256"]:
                        raise EncoderError(f"source entry SHA-256 changed or is stale: {entry['sourcePath']}")
                    total += len(data)
                    if total > request["maxTotalUncompressedBytes"]:
                        raise EncoderError("source entries exceed maxTotalUncompressedBytes")
                    info = zipfile.ZipInfo(entry["archivePath"], date_time=request["timestamp"])
                    info.create_system = 3
                    info.external_attr = (entry["mode"] & 0xFFFF) << 16
                    info.internal_attr = 0
                    info.extra = b""
                    info.comment = b""
                    archive.writestr(
                        info,
                        data,
                        compress_type=zipfile.ZIP_DEFLATED,
                        compresslevel=9,
                    )
            raw_archive.flush()
            os.fsync(raw_archive.fileno())
            if os.name != "nt":
                os.fchmod(raw_archive.fileno(), 0o644)
        os.replace(temp_path, archive_path)
        committed = True
        fsync_parent_best_effort(archive_path)
        with open(archive_path, "rb") as archive_file:
            archive_sha256 = hashlib.file_digest(archive_file, "sha256").hexdigest()
        return {
            "schema": RESULT_SCHEMA,
            "status": "pass",
            "archivePath": archive_path,
            "archiveSha256": archive_sha256,
            "entryCount": len(request["entries"]),
            "totalUncompressedBytes": total,
            "entries": [entry["archivePath"] for entry in request["entries"]],
        }
    finally:
        if not committed:
            try:
                os.unlink(temp_path)
            except FileNotFoundError:
                pass


def main() -> int:
    try:
        raw_text = sys.stdin.read()
        raw_request = json.loads(raw_text)
        request = parse_request(raw_request)
        result = encode(request)
        sys.stdout.write(json.dumps(result, sort_keys=True, separators=(",", ":")) + "\n")
        return 0
    except Exception as error:  # Fail closed at the process boundary.
        sys.stderr.write(f"deterministic ZIP encoder failed: {error.__class__.__name__}: {error}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
