"""The client talks to the app's one route; every failure gets its own exception, none shows the key."""

import json
from pathlib import Path

import pytest

from custom_components.backup_butler.api import (
    BackupButlerClient,
    CannotConnect,
    InvalidAuth,
    UnsupportedApp,
)
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .conftest import FIXTURE, KEY, URL


@pytest.fixture
async def client(hass, aioclient_mock):
    # The mock must exist before the shared session is made, hence it is a parameter here.
    return BackupButlerClient(async_get_clientsession(hass), URL, KEY)


async def test_status_is_read_with_the_bearer_key(hass, client, aioclient_mock) -> None:
    aioclient_mock.get(f"{URL}/api/ha/status", json=FIXTURE)
    status = await client.async_get_status()
    assert status.app.server == "Tower"
    assert aioclient_mock.mock_calls[0][3]["Authorization"] == f"Bearer {KEY}"


async def test_401_is_invalid_auth(hass, client, aioclient_mock) -> None:
    aioclient_mock.get(f"{URL}/api/ha/status", status=401, json={"error": {"code": "ha_key_invalid"}})
    with pytest.raises(InvalidAuth) as info:
        await client.async_get_status()
    assert KEY not in str(info.value)


async def test_no_connection(hass, client, aioclient_mock) -> None:
    import aiohttp

    aioclient_mock.get(f"{URL}/api/ha/status", exc=aiohttp.ClientConnectionError(f"Bearer {KEY}"))
    with pytest.raises(CannotConnect) as info:
        await client.async_get_status()
    assert KEY not in str(info.value)
    assert KEY not in repr(info.value.__cause__)


async def test_timeout(hass, client, aioclient_mock) -> None:
    aioclient_mock.get(f"{URL}/api/ha/status", exc=TimeoutError())
    with pytest.raises(CannotConnect):
        await client.async_get_status()


@pytest.mark.parametrize("status", [404, 500, 403])
async def test_other_http_status_is_unsupported(hass, client, aioclient_mock, status) -> None:
    aioclient_mock.get(f"{URL}/api/ha/status", status=status, text="x")
    with pytest.raises(UnsupportedApp):
        await client.async_get_status()


async def test_html_answer_is_unsupported(hass, client, aioclient_mock) -> None:
    aioclient_mock.get(f"{URL}/api/ha/status", text="<html>router</html>")
    with pytest.raises(UnsupportedApp):
        await client.async_get_status()


async def test_other_api_version_is_unsupported(hass, client, aioclient_mock) -> None:
    aioclient_mock.get(f"{URL}/api/ha/status", json={**FIXTURE, "api": 2})
    with pytest.raises(UnsupportedApp):
        await client.async_get_status()


async def test_wrong_shape_is_unsupported(hass, client, aioclient_mock) -> None:
    aioclient_mock.get(f"{URL}/api/ha/status", json={"api": 1})
    with pytest.raises(UnsupportedApp):
        await client.async_get_status()


def test_client_repr_hides_the_key(hass) -> None:
    assert KEY not in repr(BackupButlerClient(None, URL, KEY))
