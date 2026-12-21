"""The sensors: the app as a whole, its destinations and its entries."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorEntityDescription,
    SensorStateClass,
)
from homeassistant.const import EntityCategory, UnitOfInformation
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import ATTR_INTEGRATION, DOMAIN, ENTRY_STATES, HEALTH_STATES, LEVEL_STATES, map_level
from .coordinator import BackupButlerConfigEntry, BackupButlerCoordinator
from .entity import (
    AppEntity,
    BackupButlerEntity,
    app_device_info,
    destination_device_info,
    destination_unique_id,
    entry_unique_id,
)
from .model import Destination, Entry, Status

PARALLEL_UPDATES = 0

# The keys of the answer the card reads, unchanged in name and shape.
CARD_KEYS = (
    "health", "reasons", "lastBackupAt", "nextBackupAt", "nextBackupDestination", "protectedBytes", "running",
    "entries", "destinations",
)  # fmt: skip

_SIZE = {
    "device_class": SensorDeviceClass.DATA_SIZE,
    "native_unit_of_measurement": UnitOfInformation.BYTES,
    "suggested_unit_of_measurement": UnitOfInformation.GIGABYTES,
    "suggested_display_precision": 1,
    "state_class": SensorStateClass.MEASUREMENT,
}


@dataclass(frozen=True, kw_only=True)
class AppSensorDescription(SensorEntityDescription):
    value_fn: Callable[[Status], Any]


APP_SENSORS = (
    AppSensorDescription(
        key="last_backup", translation_key="last_backup", device_class=SensorDeviceClass.TIMESTAMP,
        value_fn=lambda s: s.last_backup_at,
    ),
    AppSensorDescription(
        key="next_backup", translation_key="next_backup", device_class=SensorDeviceClass.TIMESTAMP,
        value_fn=lambda s: s.next_backup_at,
    ),
    AppSensorDescription(key="protected", translation_key="protected", value_fn=lambda s: s.protected_bytes, **_SIZE),
)  # fmt: skip


async def async_setup_entry(
    hass: HomeAssistant, entry: BackupButlerConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    coordinator = entry.runtime_data
    async_add_entities(
        [AppStatusSensor(coordinator)] + [AppSensor(coordinator, d) for d in APP_SENSORS]
    )

    known: set[str] = set()

    @callback
    def _add_new() -> None:
        status = coordinator.data
        wanted: dict[str, BackupButlerEntity] = {}
        for dest in status.destinations:
            for key in ("status", "free", "used", "last_backup"):
                wanted[destination_unique_id(status.app.id, dest.id, key)] = DestinationSensor(coordinator, dest.id, key)
        for item in status.entries:
            for key in ("status", "last_backup"):
                wanted[entry_unique_id(status.app.id, item.id, key)] = EntrySensor(coordinator, item.id, key)
        # What the app dropped is removed from the registry elsewhere; forget it here so it can come back.
        known.intersection_update(wanted)
        new = [entity for uid, entity in wanted.items() if uid not in known]
        known.update(wanted)
        if new:
            async_add_entities(new)

    _add_new()
    entry.async_on_unload(coordinator.async_add_listener(_add_new))


class AppStatusSensor(AppEntity, SensorEntity):
    """The one sensor that carries everything the card shows."""

    _attr_device_class = SensorDeviceClass.ENUM
    _attr_options = list(HEALTH_STATES)
    # Large and changing: the database must not store them every minute.
    _unrecorded_attributes = frozenset({"entries", "destinations", "reasons", "running", "recent"})

    def __init__(self, coordinator: BackupButlerCoordinator) -> None:
        super().__init__(coordinator, "status")

    @property
    def native_value(self) -> str | None:
        return map_level(self.status.health, HEALTH_STATES)

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        status = self.status
        attrs: dict[str, Any] = {ATTR_INTEGRATION: DOMAIN}
        attrs.update({key: status.raw.get(key) for key in CARD_KEYS})
        # The runs as the model read them (a malformed one is left out). An older app sends none: the attribute stays
        # null then, and the card leaves its history out; a list, even an empty one, is a history.
        attrs["recent"] = [run.to_card() for run in status.recent] if isinstance(status.raw.get("recent"), list) else None
        attrs["server"] = status.app.server
        attrs["appVersion"] = status.app.version
        return attrs


class AppSensor(AppEntity, SensorEntity):
    entity_description: AppSensorDescription

    def __init__(self, coordinator: BackupButlerCoordinator, description: AppSensorDescription) -> None:
        super().__init__(coordinator, description.key)
        self.entity_description = description

    @property
    def native_value(self) -> Any:
        return self.entity_description.value_fn(self.status)


def _destination(status: Status, destination_id: str) -> Destination | None:
    return next((d for d in status.destinations if d.id == destination_id), None)


def _entry(status: Status, entry_id: str) -> Entry | None:
    return next((e for e in status.entries if e.id == entry_id), None)


class DestinationSensor(BackupButlerEntity, SensorEntity):
    """On the device of one destination."""

    def __init__(self, coordinator: BackupButlerCoordinator, destination_id: str, key: str) -> None:
        super().__init__(coordinator)
        status = coordinator.data
        dest = _destination(status, destination_id)
        assert dest is not None
        self._destination_id = destination_id
        self._key = key
        self._attr_translation_key = f"destination_{key}"
        self._attr_unique_id = destination_unique_id(status.app.id, destination_id, key)
        self._attr_device_info = destination_device_info(
            coordinator.hass, coordinator.config_entry.entry_id, status, destination_id, dest.name)
        if key == "status":
            self._attr_device_class = SensorDeviceClass.ENUM
            self._attr_options = list(LEVEL_STATES)
        elif key == "last_backup":
            self._attr_device_class = SensorDeviceClass.TIMESTAMP
        else:
            for attr, value in _SIZE.items():
                setattr(self, f"_attr_{attr}", value)

    @property
    def native_value(self) -> Any:
        dest = _destination(self.status, self._destination_id)
        if dest is None:
            return None
        match self._key:
            case "status":
                return map_level(dest.level, LEVEL_STATES)
            case "free":
                return dest.free_bytes
            case "used":
                return dest.used_bytes
            case _:
                return dest.last_success_at

    @property
    def available(self) -> bool:
        return super().available and _destination(self.status, self._destination_id) is not None


class EntrySensor(BackupButlerEntity, SensorEntity):
    """On the device of the app: one folder, container or VM."""

    def __init__(self, coordinator: BackupButlerCoordinator, entry_id: str, key: str) -> None:
        super().__init__(coordinator)
        status = coordinator.data
        item = _entry(status, entry_id)
        assert item is not None
        self._entry_id = entry_id
        self._key = key
        self._attr_translation_key = f"entry_{key}"
        self._attr_unique_id = entry_unique_id(status.app.id, entry_id, key)
        self._attr_device_info = app_device_info(status, self.url)
        if key == "status":
            self._attr_device_class = SensorDeviceClass.ENUM
            self._attr_options = list(ENTRY_STATES)
        else:
            self._attr_device_class = SensorDeviceClass.TIMESTAMP

    @property
    def translation_placeholders(self) -> dict[str, str]:
        item = _entry(self.status, self._entry_id)
        return {"name": item.name if item else ""}

    @property
    def native_value(self) -> Any:
        item = _entry(self.status, self._entry_id)
        if item is None:
            return None
        if self._key == "status":
            return map_level(item.level, ENTRY_STATES)
        return item.last_backup_at

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        item = _entry(self.status, self._entry_id)
        if item is None or self._key != "status":
            return None
        return {"kind": item.kind, "destinations": [c.destination for c in item.copies]}
