"""The config flow, with the client mocked at its boundary."""

import base64
import json
from unittest.mock import AsyncMock, patch

import pytest

from custom_components.backup_butler.api import CannotConnect, InvalidAuth, UnsupportedApp
from custom_components.backup_butler.const import DOMAIN
from custom_components.backup_butler.model import parse_status
from homeassistant import config_entries
from homeassistant.data_entry_flow import FlowResultType

from .conftest import APP_ID, FIXTURE, KEY, URL

NEW_KEY = "N" * 43


def code(url: str = URL, key: str = KEY) -> str:
    raw = json.dumps({"u": url, "k": key}).encode()
    return "bb1." + base64.urlsafe_b64encode(raw).decode().rstrip("=")


@pytest.fixture(autouse=True)
def no_setup():
    """The flow's own result is tested here; setting the entry up is tested elsewhere."""
    with patch("custom_components.backup_butler.async_setup_entry", return_value=True) as mock:
        yield mock


async def start(hass):
    return await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})


async def test_happy_path(hass, mock_status) -> None:
    result = await start(hass)
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "user"
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"code": "  " + code() + "\n"})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == "Backup Butler (Tower)"
    assert result["data"] == {"url": URL, "key": KEY}
    assert result["result"].unique_id == APP_ID


async def test_title_without_a_server_name(hass, mock_status, status_json) -> None:
    status_json["app"]["server"] = ""
    mock_status.return_value = parse_status(status_json)
    result = await start(hass)
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"code": code()})
    assert result["title"] == "Backup Butler"


@pytest.mark.parametrize("pasted", ["hello", "bb1.@@@", ""])
async def test_bad_code(hass, mock_status, pasted) -> None:
    result = await start(hass)
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"code": pasted})
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"code": "invalid_code"}
    mock_status.assert_not_called()


async def test_cannot_connect_goes_to_the_address_step(hass, mock_status) -> None:
    mock_status.side_effect = CannotConnect
    result = await start(hass)
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"code": code()})
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "address"
    # The address from the code is the default of the field.
    assert result["data_schema"]({}) == {"url": URL}

    # Still no connection: the form stays, with an error.
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"url": "http://nas.home.arpa:8484"})
    assert result["step_id"] == "address"
    assert result["errors"] == {"url": "cannot_connect"}

    mock_status.side_effect = None
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"url": "http://nas.home.arpa:8484/"})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"] == {"url": "http://nas.home.arpa:8484", "key": KEY}


async def test_address_step_rejects_a_non_address(hass, mock_status) -> None:
    mock_status.side_effect = CannotConnect
    result = await start(hass)
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"code": code()})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"url": "tower"})
    assert result["errors"] == {"url": "invalid_url"}


async def test_key_refused(hass, mock_status) -> None:
    mock_status.side_effect = InvalidAuth
    result = await start(hass)
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"code": code()})
    assert result["step_id"] == "user"
    assert result["errors"] == {"code": "invalid_auth"}


async def test_not_this_app(hass, mock_status) -> None:
    mock_status.side_effect = UnsupportedApp
    result = await start(hass)
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"code": code()})
    assert result["errors"] == {"code": "unsupported"}


async def test_already_configured(hass, mock_status, config_entry) -> None:
    config_entry.add_to_hass(hass)
    result = await start(hass)
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"code": code()})
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "already_configured"


async def test_reauth(hass, mock_status, config_entry) -> None:
    config_entry.add_to_hass(hass)
    result = await config_entry.start_reauth_flow(hass)
    assert result["step_id"] == "reauth_confirm"

    mock_status.side_effect = InvalidAuth
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"code": code(key=NEW_KEY)})
    assert result["errors"] == {"code": "invalid_auth"}

    mock_status.side_effect = None
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"code": code(key=NEW_KEY)})
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "reauth_successful"
    assert config_entry.data == {"url": URL, "key": NEW_KEY}


async def test_reauth_with_another_app_is_refused(hass, mock_status, config_entry, status_json) -> None:
    config_entry.add_to_hass(hass)
    status_json["app"]["id"] = "another"
    mock_status.return_value = parse_status(status_json)
    result = await config_entry.start_reauth_flow(hass)
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"code": code(key=NEW_KEY)})
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "wrong_app"
    assert config_entry.data["key"] == KEY


async def test_reconfigure(hass, mock_status, config_entry) -> None:
    config_entry.add_to_hass(hass)
    result = await config_entry.start_reconfigure_flow(hass)
    assert result["step_id"] == "reconfigure"
    assert result["data_schema"]({}) == {"url": URL}

    mock_status.side_effect = CannotConnect
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"url": "http://other.home.arpa:8484"})
    assert result["errors"] == {"url": "cannot_connect"}

    mock_status.side_effect = None
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"url": "http://other.home.arpa:8484"})
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "reconfigure_successful"
    assert config_entry.data == {"url": "http://other.home.arpa:8484", "key": KEY}
    # The key is used for the check, the form never shows it.
    assert KEY not in json.dumps(result.get("description_placeholders") or {})
