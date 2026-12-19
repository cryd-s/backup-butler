"""The small client for the app's one route. Neither an exception text nor a log line ever holds the key."""

from __future__ import annotations

import aiohttp

from .const import REQUEST_TIMEOUT
from .model import Status, StatusError, parse_status


class BackupButlerError(Exception):
    """Base of what the client raises."""


class CannotConnect(BackupButlerError):
    """The app cannot be reached (no route, refused, timeout)."""


class InvalidAuth(BackupButlerError):
    """The app refused the key (401)."""


class UnsupportedApp(BackupButlerError):
    """Something answered, but it is not this app, or it speaks another version."""


class BackupButlerClient:
    """Asks `GET <url>/api/ha/status` on Home Assistant's shared session."""

    def __init__(self, session: aiohttp.ClientSession, url: str, key: str) -> None:
        self._session = session
        self._url = url
        self._key = key

    def __repr__(self) -> str:
        return f"BackupButlerClient({self._url})"

    async def async_get_status(self) -> Status:
        try:
            async with self._session.get(
                f"{self._url}/api/ha/status",
                headers={"Authorization": f"Bearer {self._key}"},
                timeout=aiohttp.ClientTimeout(total=REQUEST_TIMEOUT),
            ) as response:
                if response.status == 401:
                    raise InvalidAuth("the key was refused")
                if response.status != 200:
                    raise UnsupportedApp(f"unexpected HTTP status {response.status}")
                payload = await response.json(content_type=None)
        except BackupButlerError:
            raise
        except (aiohttp.ClientError, TimeoutError):
            # `from None`: the original error may quote the request, and the request holds the key.
            raise CannotConnect("the app cannot be reached") from None
        except ValueError:
            raise UnsupportedApp("the answer is not JSON") from None
        try:
            return parse_status(payload)
        except StatusError as err:
            raise UnsupportedApp(f"the answer is not a status: {err}") from None
