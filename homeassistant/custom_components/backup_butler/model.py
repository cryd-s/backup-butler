"""What the app answers, and the connection code of its settings page.

No Home Assistant import in here, so the file can be tested plainly. The app only ever adds fields within `api: 1`,
so unknown fields are ignored; a missing or wrongly typed field that we need is an error.
"""

from __future__ import annotations

import base64
import binascii
import json
import re
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from urllib.parse import urlsplit

SUPPORTED_API = 1
CODE_PREFIX = "bb1."
_CODE_BODY = re.compile(r"[A-Za-z0-9_-]+")
_KEY = re.compile(r"[A-Za-z0-9_-]{43}")


class StatusError(ValueError):
    """The answer is not a status this integration understands."""


class ConnectionCodeError(ValueError):
    """The pasted text is not a connection code. The text never holds the code itself."""


# --- the status -------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class App:
    id: str
    name: str
    version: str
    server: str
    language: str


@dataclass(frozen=True)
class Reason:
    level: str
    text: str


@dataclass(frozen=True)
class Running:
    entry: str | None
    destination: str | None
    percent: float | None


@dataclass(frozen=True)
class Copy:
    destination_id: str
    destination: str
    state: str
    level: str
    last_success_at: datetime | None
    next_due_at: datetime | None


@dataclass(frozen=True)
class Entry:
    id: str
    kind: str
    name: str
    enabled: bool
    level: str
    size_bytes: int | None
    last_backup_at: datetime | None
    copies: tuple[Copy, ...]


@dataclass(frozen=True)
class Destination:
    id: str
    name: str
    kind: str
    level: str
    used_bytes: int | None
    free_bytes: int | None
    total_bytes: int | None
    last_success_at: datetime | None
    next_due_at: datetime | None
    entry_count: int


@dataclass(frozen=True)
class Status:
    app: App
    health: str
    reasons: tuple[Reason, ...]
    last_backup_at: datetime | None
    next_backup_at: datetime | None
    next_backup_destination: str | None
    protected_bytes: int
    running: Running | None
    entries: tuple[Entry, ...]
    destinations: tuple[Destination, ...]
    # The answer as the app sent it: the card's sensor shows these fields unchanged.
    raw: dict[str, Any]


def _fail(path: str, what: str) -> StatusError:
    return StatusError(f"{path}: {what}")


def _obj(value: Any, path: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise _fail(path, "expected an object")
    return value


def _list(value: Any, path: str) -> list[Any]:
    if not isinstance(value, list):
        raise _fail(path, "expected a list")
    return value


def _str(obj: dict[str, Any], key: str, path: str) -> str:
    value = obj.get(key)
    if not isinstance(value, str):
        raise _fail(f"{path}.{key}", "expected a string")
    return value


def _opt_str(obj: dict[str, Any], key: str, path: str) -> str | None:
    value = obj.get(key)
    if value is not None and not isinstance(value, str):
        raise _fail(f"{path}.{key}", "expected a string or null")
    return value


def _bool(obj: dict[str, Any], key: str, path: str) -> bool:
    value = obj.get(key)
    if not isinstance(value, bool):
        raise _fail(f"{path}.{key}", "expected a boolean")
    return value


def _number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _int(obj: dict[str, Any], key: str, path: str) -> int:
    value = obj.get(key)
    if not _number(value):
        raise _fail(f"{path}.{key}", "expected a number")
    return int(value)


def _opt_int(obj: dict[str, Any], key: str, path: str) -> int | None:
    value = obj.get(key)
    if value is None:
        return None
    if not _number(value):
        raise _fail(f"{path}.{key}", "expected a number or null")
    return int(value)


def _opt_time(obj: dict[str, Any], key: str, path: str) -> datetime | None:
    value = obj.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise _fail(f"{path}.{key}", "expected a time or null")
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        raise _fail(f"{path}.{key}", "not a time") from None
    if parsed.tzinfo is None:
        raise _fail(f"{path}.{key}", "time without a zone")
    return parsed


def _copy(raw: Any, path: str) -> Copy:
    obj = _obj(raw, path)
    return Copy(
        destination_id=_str(obj, "destinationId", path),
        destination=_str(obj, "destination", path),
        state=_str(obj, "state", path),
        level=_str(obj, "level", path),
        last_success_at=_opt_time(obj, "lastSuccessAt", path),
        next_due_at=_opt_time(obj, "nextDueAt", path),
    )


def _entry(raw: Any, path: str) -> Entry:
    obj = _obj(raw, path)
    return Entry(
        id=_str(obj, "id", path),
        kind=_str(obj, "kind", path),
        name=_str(obj, "name", path),
        enabled=_bool(obj, "enabled", path),
        level=_str(obj, "level", path),
        size_bytes=_opt_int(obj, "sizeBytes", path),
        last_backup_at=_opt_time(obj, "lastBackupAt", path),
        copies=tuple(_copy(c, f"{path}.copies[{i}]") for i, c in enumerate(_list(obj.get("copies"), f"{path}.copies"))),
    )


def _destination(raw: Any, path: str) -> Destination:
    obj = _obj(raw, path)
    return Destination(
        id=_str(obj, "id", path),
        name=_str(obj, "name", path),
        kind=_str(obj, "kind", path),
        level=_str(obj, "level", path),
        used_bytes=_opt_int(obj, "usedBytes", path),
        free_bytes=_opt_int(obj, "freeBytes", path),
        total_bytes=_opt_int(obj, "totalBytes", path),
        last_success_at=_opt_time(obj, "lastSuccessAt", path),
        next_due_at=_opt_time(obj, "nextDueAt", path),
        entry_count=_int(obj, "entryCount", path),
    )


def _running(raw: Any) -> Running | None:
    if raw is None:
        return None
    obj = _obj(raw, "running")
    percent = obj.get("percent")
    if percent is not None and not _number(percent):
        raise _fail("running.percent", "expected a number or null")
    return Running(
        entry=_opt_str(obj, "entry", "running"),
        destination=_opt_str(obj, "destination", "running"),
        percent=percent,
    )


def parse_status(payload: Any) -> Status:
    """Check one answer of `GET /api/ha/status` and turn it into dataclasses."""
    obj = _obj(payload, "status")
    api = obj.get("api")
    # `True == 1` in Python, so a boolean must not pass for the version.
    if isinstance(api, bool) or api != SUPPORTED_API or not isinstance(api, int):
        raise _fail("api", f"version {SUPPORTED_API} expected")
    app = _obj(obj.get("app"), "app")
    reasons = []
    for i, item in enumerate(_list(obj.get("reasons"), "reasons")):
        reason = _obj(item, f"reasons[{i}]")
        reasons.append(Reason(_str(reason, "level", f"reasons[{i}]"), _str(reason, "text", f"reasons[{i}]")))
    return Status(
        app=App(
            id=_str(app, "id", "app"),
            name=_str(app, "name", "app"),
            version=_str(app, "version", "app"),
            server=_str(app, "server", "app"),
            language=_str(app, "language", "app"),
        ),
        health=_str(obj, "health", "status"),
        reasons=tuple(reasons),
        last_backup_at=_opt_time(obj, "lastBackupAt", "status"),
        next_backup_at=_opt_time(obj, "nextBackupAt", "status"),
        next_backup_destination=_opt_str(obj, "nextBackupDestination", "status"),
        protected_bytes=_int(obj, "protectedBytes", "status"),
        running=_running(obj.get("running")),
        entries=tuple(_entry(e, f"entries[{i}]") for i, e in enumerate(_list(obj.get("entries"), "entries"))),
        destinations=tuple(
            _destination(d, f"destinations[{i}]") for i, d in enumerate(_list(obj.get("destinations"), "destinations"))
        ),
        raw=obj,
    )


# --- the connection code ----------------------------------------------------------------------------------------


@dataclass(frozen=True)
class ConnectionCode:
    url: str
    key: str


def normalize_url(text: str) -> str:
    """The origin of an address (`http://host:port`) without path, query or a trailing slash."""
    text = text.strip()
    try:
        parts = urlsplit(text)
        host = parts.hostname
        port = parts.port
    except ValueError:
        raise ValueError("not an address") from None
    if parts.scheme not in ("http", "https") or not host or any(c.isspace() for c in text):
        raise ValueError("not an address")
    shown_host = f"[{host}]" if ":" in host else host
    return f"{parts.scheme}://{shown_host}" + (f":{port}" if port else "")


def decode_connection_code(text: str) -> ConnectionCode:
    """Read the code of the app's settings ("bb1." + base64url of {"u": address, "k": key}).

    Pasting adds spaces and line breaks (also in the middle), so all white space goes first. The error texts say what
    is wrong, never what was pasted: the code holds the key.
    """
    code = "".join(text.split())
    if not code.startswith(CODE_PREFIX):
        raise ConnectionCodeError("the code does not start with bb1.")
    body = code[len(CODE_PREFIX) :]
    if not _CODE_BODY.fullmatch(body):
        raise ConnectionCodeError("the code holds characters that do not belong to it")
    try:
        data = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)).decode("utf-8"))
    except (binascii.Error, UnicodeDecodeError, ValueError):
        raise ConnectionCodeError("the code cannot be read") from None
    if not isinstance(data, dict):
        raise ConnectionCodeError("the code holds no address and key")
    address, key = data.get("u"), data.get("k")
    if not isinstance(address, str) or not isinstance(key, str):
        raise ConnectionCodeError("the code holds no address and key")
    try:
        url = normalize_url(address)
    except ValueError:
        raise ConnectionCodeError("the address in the code is not valid") from None
    if not _KEY.fullmatch(key):
        raise ConnectionCodeError("the key in the code is not valid")
    return ConnectionCode(url=url, key=key)
