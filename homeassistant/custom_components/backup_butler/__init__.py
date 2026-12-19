"""Backup Butler: shows what the app backs up, where, and whether all is well. Read-only."""

from __future__ import annotations

from homeassistant.const import Platform
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.typing import ConfigType

from .card import async_register_card
from .const import DOMAIN
from .coordinator import BackupButlerConfigEntry, BackupButlerCoordinator
from .entity import app_device_info, valid_unique_ids

PLATFORMS = [Platform.SENSOR, Platform.BINARY_SENSOR]
CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    await async_register_card(hass)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: BackupButlerConfigEntry) -> bool:
    coordinator = BackupButlerCoordinator(hass, entry)
    await coordinator.async_config_entry_first_refresh()
    entry.runtime_data = coordinator

    @callback
    def _tidy() -> None:
        _async_tidy(hass, entry, coordinator)

    _tidy()
    entry.async_on_unload(coordinator.async_add_listener(_tidy))
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


@callback
def _async_tidy(hass: HomeAssistant, entry: BackupButlerConfigEntry, coordinator: BackupButlerCoordinator) -> None:
    """Keep the registries as the answer says: a new app version on the device, nothing of what the app dropped."""
    status = coordinator.data
    devices = dr.async_get(hass)
    entities = er.async_get(hass)
    devices.async_get_or_create(config_entry_id=entry.entry_id, **app_device_info(status, entry.data["url"]))

    valid_devices, valid_ids = valid_unique_ids(status)
    prefixes = (f"{status.app.id}_entry_", f"{status.app.id}_destination_")
    for entity in er.async_entries_for_config_entry(entities, entry.entry_id):
        if entity.unique_id.startswith(prefixes) and entity.unique_id not in valid_ids:
            entities.async_remove(entity.entity_id)
    for device in dr.async_entries_for_config_entry(devices, entry.entry_id):
        identifiers = {i for domain, i in device.identifiers if domain == DOMAIN}
        if any(i.startswith(f"{status.app.id}_destination_") and i not in valid_devices for i in identifiers):
            devices.async_remove_device(device.id)


async def async_unload_entry(hass: HomeAssistant, entry: BackupButlerConfigEntry) -> bool:
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
