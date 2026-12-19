"""What all entities share: the ids, the devices and the reading of the coordinator."""

from __future__ import annotations

from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import CONF_URL, DOMAIN
from .coordinator import BackupButlerCoordinator
from .model import Status


def app_identifier(app_id: str) -> str:
    return app_id


def destination_identifier(app_id: str, destination_id: str) -> str:
    return f"{app_id}_destination_{destination_id}"


def entry_unique_id(app_id: str, entry_id: str, key: str) -> str:
    return f"{app_id}_entry_{entry_id}_{key}"


def destination_unique_id(app_id: str, destination_id: str, key: str) -> str:
    return f"{app_id}_destination_{destination_id}_{key}"


def app_unique_id(app_id: str, key: str) -> str:
    return f"{app_id}_{key}"


def app_device_info(status: Status, url: str) -> DeviceInfo:
    return DeviceInfo(
        identifiers={(DOMAIN, app_identifier(status.app.id))},
        name="Backup Butler",
        manufacturer="Backup Butler",
        sw_version=status.app.version,
        configuration_url=url,
    )


def destination_device_info(hass: HomeAssistant, entry_id: str, status: Status, destination_id: str, name: str) -> DeviceInfo:
    # The app's device is made before any entity (see `_async_tidy`), so it can be found by its identifier.
    app_device = dr.async_get(hass).async_get_device_by_identifier((DOMAIN, app_identifier(status.app.id)), entry_id)
    info = DeviceInfo(
        identifiers={(DOMAIN, destination_identifier(status.app.id, destination_id))},
        name=name,
        manufacturer="Backup Butler",
    )
    if app_device is not None:
        info["via_device_id"] = app_device.id
    return info


def valid_unique_ids(status: Status) -> tuple[set[str], set[str]]:
    """The identifiers of devices and the unique ids of the entities that come and go, as the answer holds them."""
    app = status.app.id
    devices = {destination_identifier(app, d.id) for d in status.destinations}
    ids = {destination_unique_id(app, d.id, k) for d in status.destinations for k in ("status", "free", "used", "last_backup")}
    ids |= {entry_unique_id(app, e.id, k) for e in status.entries for k in ("status", "last_backup")}
    return devices, ids


class BackupButlerEntity(CoordinatorEntity[BackupButlerCoordinator]):
    _attr_has_entity_name = True

    @property
    def status(self) -> Status:
        return self.coordinator.data

    @property
    def url(self) -> str:
        return self.coordinator.config_entry.data[CONF_URL]


class AppEntity(BackupButlerEntity):
    """On the device of the app."""

    def __init__(self, coordinator: BackupButlerCoordinator, key: str) -> None:
        super().__init__(coordinator)
        self._attr_translation_key = key
        self._attr_unique_id = app_unique_id(coordinator.data.app.id, key)
        self._attr_device_info = app_device_info(coordinator.data, self.url)
