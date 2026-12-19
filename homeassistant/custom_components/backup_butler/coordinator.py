"""One coordinator for the whole app: it asks once a minute, every entity reads from its answer."""

from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .api import BackupButlerClient, CannotConnect, InvalidAuth, UnsupportedApp
from .const import CONF_KEY, CONF_URL, DOMAIN, LOGGER, UPDATE_INTERVAL
from .model import Status

type BackupButlerConfigEntry = ConfigEntry[BackupButlerCoordinator]


class BackupButlerCoordinator(DataUpdateCoordinator[Status]):
    config_entry: BackupButlerConfigEntry

    def __init__(self, hass: HomeAssistant, entry: BackupButlerConfigEntry) -> None:
        super().__init__(hass, LOGGER, config_entry=entry, name=DOMAIN, update_interval=UPDATE_INTERVAL)
        self.client = BackupButlerClient(async_get_clientsession(hass), entry.data[CONF_URL], entry.data[CONF_KEY])

    async def _async_update_data(self) -> Status:
        try:
            return await self.client.async_get_status()
        except InvalidAuth:
            raise ConfigEntryAuthFailed(translation_domain=DOMAIN, translation_key="invalid_auth") from None
        except CannotConnect:
            raise UpdateFailed(translation_domain=DOMAIN, translation_key="cannot_connect") from None
        except UnsupportedApp:
            raise UpdateFailed(translation_domain=DOMAIN, translation_key="unsupported") from None
