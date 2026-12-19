"""Shared set-up for the tests of the Backup Butler integration."""

import copy
import json
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest

# Imported before any fixture mounts the framework's own custom_components folder: the integration must be found here.
import custom_components.backup_butler  # noqa: F401
from custom_components.backup_butler.const import DOMAIN
from custom_components.backup_butler.model import parse_status
from pytest_homeassistant_custom_component.common import MockConfigEntry

FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "status.json").read_text(encoding="utf-8"))
APP_ID = FIXTURE["app"]["id"]
URL = "http://tower:8484"
KEY = "K" * 43


@pytest.fixture(autouse=True)
def _enable_custom_integrations(enable_custom_integrations):
    """Let Home Assistant find `custom_components/backup_butler` of this repository."""


@pytest.fixture
def status_json() -> dict:
    return copy.deepcopy(FIXTURE)


@pytest.fixture
def mock_status(status_json):
    """The client's boundary: what the app answers, as parsed. Change `return_value` or set `side_effect` per test."""
    with patch(
        "custom_components.backup_butler.api.BackupButlerClient.async_get_status",
        AsyncMock(return_value=parse_status(status_json)),
    ) as mock:
        yield mock


@pytest.fixture
def config_entry() -> MockConfigEntry:
    return MockConfigEntry(
        domain=DOMAIN,
        unique_id=APP_ID,
        title="Backup Butler (Tower)",
        data={"url": URL, "key": KEY},
    )


@pytest.fixture(autouse=True)
def _no_frontend(hass):
    """`http` and `frontend` are dependencies of the integration, but the tests need neither a server nor the
    frontend package: they count as set up, and the card's registration (tested in test_card.py) is switched off."""
    hass.config.components.update({"http", "frontend"})
    with patch("custom_components.backup_butler.async_register_card", new=AsyncMock()):
        yield
