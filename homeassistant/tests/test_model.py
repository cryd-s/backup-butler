"""The model has no Home Assistant import, so it is tested plainly."""

import base64
import copy
import json
from datetime import UTC, datetime
from pathlib import Path

import pytest

from custom_components.backup_butler.model import (
    ConnectionCodeError,
    StatusError,
    decode_connection_code,
    normalize_url,
    parse_status,
)

FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "status.json").read_text(encoding="utf-8"))
KEY = "A" * 43


def make_code(payload: object) -> str:
    raw = json.dumps(payload).encode("utf-8")
    return "bb1." + base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def test_fixture_parses() -> None:
    status = parse_status(FIXTURE)
    assert status.app.id == "5f2b6c0e9d3a47b18c4e7a1f0b2d6e93"
    assert status.app.server == "Tower"
    assert status.health == "warning"
    assert status.protected_bytes == 1_320_000_000_000
    assert status.last_backup_at == datetime(2026, 12, 19, 2, 12, 40, tzinfo=UTC)
    assert status.running is not None and status.running.percent == 42
    assert [e.name for e in status.entries] == ["Dokumente", "Fotos", "Plex", "Kometa", "Linux-VM"]
    assert status.entries[1].copies[1].destination == "OneDrive"
    assert status.entries[3].size_bytes is None
    assert status.entries[3].last_backup_at is None
    assert status.destinations[2].free_bytes is None
    assert status.raw == FIXTURE


def test_recent_runs_of_the_fixture() -> None:
    status = parse_status(FIXTURE)
    assert [r.what for r in status.recent] == ["Storage Box", "Fotos", "alles", "Prüfen"]
    first = status.recent[0]
    assert (first.kind, first.trigger, first.result, first.new_bytes, first.item_count) == ("backup", "schedule", "ok", 1_200_000_000, 3)
    assert [(d.entry, d.destination, d.new_bytes) for d in first.done] == [
        ("Nextcloud", "Storage Box", 840_000_000),
        ("Paperless", "Storage Box", 360_000_000),
        ("Dokumente", "Storage Box", 0),
    ]
    assert status.recent[2].more == 11
    assert [r.to_card() for r in status.recent] == FIXTURE["recent"]


def test_recent_missing_or_malformed_is_an_empty_list() -> None:
    for value in ("missing", None, "x", 5, {"a": 1}):
        data = copy.deepcopy(FIXTURE)
        if value == "missing":
            del data["recent"]
        else:
            data["recent"] = value
        assert parse_status(data).recent == ()


def test_recent_skips_a_malformed_run_and_keeps_the_rest() -> None:
    data = copy.deepcopy(FIXTURE)
    data["recent"] = ["kaputt", {"kind": 5}, FIXTURE["recent"][1]]
    status = parse_status(data)
    assert [r.what for r in status.recent] == ["Fotos"]


def test_recent_is_tolerant_inside_a_run() -> None:
    data = copy.deepcopy(FIXTURE)
    run = copy.deepcopy(FIXTURE["recent"][0])
    run["startedAt"] = "gestern"
    run["newBytes"] = "viel"
    run["areas"] = "folders"
    run["more"] = None
    run["done"] = [{"entry": "A", "destination": 5, "newBytes": "x"}, {"destination": "T"}, "kaputt"]
    data["recent"] = [run]
    parsed = parse_status(data).recent[0]
    assert parsed.started_at is None
    assert parsed.new_bytes == 0
    assert parsed.areas == ()
    assert parsed.more == 0
    assert [(d.entry, d.destination, d.new_bytes) for d in parsed.done] == [("A", None, None)]


def test_running_may_be_null() -> None:
    data = copy.deepcopy(FIXTURE)
    data["running"] = None
    assert parse_status(data).running is None


def test_unknown_extra_fields_are_ignored() -> None:
    data = copy.deepcopy(FIXTURE)
    data["newTopLevel"] = {"a": 1}
    data["app"]["extra"] = True
    data["entries"][0]["extra"] = "x"
    data["entries"][0]["copies"][0]["extra"] = 1
    data["destinations"][0]["extra"] = 1
    assert parse_status(data).entries[0].id == "item-dokumente"


@pytest.mark.parametrize("api", [2, 0, "1", None])
def test_wrong_api_is_rejected(api: object) -> None:
    data = copy.deepcopy(FIXTURE)
    data["api"] = api
    with pytest.raises(StatusError, match="api"):
        parse_status(data)


def test_missing_api_is_rejected() -> None:
    data = copy.deepcopy(FIXTURE)
    del data["api"]
    with pytest.raises(StatusError):
        parse_status(data)


@pytest.mark.parametrize("payload", [[], "text", None, 5])
def test_non_object_is_rejected(payload: object) -> None:
    with pytest.raises(StatusError):
        parse_status(payload)


@pytest.mark.parametrize(
    "mutate",
    [
        lambda d: d.pop("app"),
        lambda d: d["app"].pop("id"),
        lambda d: d.update(health=None),
        lambda d: d.update(entries="nope"),
        lambda d: d.update(destinations=None),
        lambda d: d["entries"][0].pop("id"),
        lambda d: d["entries"][0].update(copies=None),
        lambda d: d["entries"][0]["copies"][0].pop("destinationId"),
        lambda d: d["destinations"][0].update(usedBytes="many"),
        lambda d: d.update(protectedBytes="big"),
        lambda d: d.update(lastBackupAt="not a date"),
        lambda d: d.update(running={"entry": 5, "destination": None, "percent": None}),
        lambda d: d["entries"][0].update(enabled="yes"),
    ],
)
def test_wrong_shape_is_rejected(mutate) -> None:
    data = copy.deepcopy(FIXTURE)
    mutate(data)
    with pytest.raises(StatusError):
        parse_status(data)


def test_connection_code_decodes() -> None:
    code = make_code({"u": "http://nas.home.arpa:8484", "k": KEY})
    decoded = decode_connection_code(code)
    assert decoded.url == "http://nas.home.arpa:8484"
    assert decoded.key == KEY


def test_connection_code_tolerates_pasted_whitespace() -> None:
    code = make_code({"u": "http://tower:8484/", "k": KEY})
    pasted = "  \n" + code[:20] + "\r\n" + code[20:] + " \t\n"
    decoded = decode_connection_code(pasted)
    assert decoded.url == "http://tower:8484"
    assert decoded.key == KEY


@pytest.mark.parametrize(
    "code",
    [
        "",
        "   ",
        "hello",
        "bb2." + base64.urlsafe_b64encode(b'{"u":"http://a:1","k":"x"}').decode().rstrip("="),
        "bb1.",
        "bb1.!!!!",
        "bb1." + base64.urlsafe_b64encode(b"not json").decode().rstrip("="),
        make_code(["http://a:1", KEY]),
        make_code({"u": "http://a:1"}),
        make_code({"k": KEY}),
        make_code({"u": 5, "k": KEY}),
        make_code({"u": "ftp://a:1", "k": KEY}),
        make_code({"u": "not a url", "k": KEY}),
        make_code({"u": "http://a:1", "k": "short"}),
        make_code({"u": "http://a:1", "k": "ä" * 43}),
    ],
)
def test_connection_code_garbage_is_rejected(code: str) -> None:
    with pytest.raises(ConnectionCodeError):
        decode_connection_code(code)


def test_error_texts_never_hold_the_key() -> None:
    bad = make_code({"u": "ftp://a:1", "k": KEY})
    with pytest.raises(ConnectionCodeError) as info:
        decode_connection_code(bad)
    assert KEY not in str(info.value)


@pytest.mark.parametrize(
    ("given", "expected"),
    [
        ("http://tower:8484", "http://tower:8484"),
        ("  http://tower:8484/  ", "http://tower:8484"),
        ("https://backup.example.org/", "https://backup.example.org"),
        ("http://nas.home.arpa:8484/some/path?x=1", "http://nas.home.arpa:8484"),
    ],
)
def test_normalize_url(given: str, expected: str) -> None:
    assert normalize_url(given) == expected


@pytest.mark.parametrize("given", ["", "tower:8484", "ftp://tower", "http://", "http://a b"])
def test_normalize_url_rejects(given: str) -> None:
    with pytest.raises(ValueError):
        normalize_url(given)
