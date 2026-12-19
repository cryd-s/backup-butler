"""The two yes/no sensors of the app."""

from __future__ import annotations

from typing import Any

from homeassistant.components.binary_sensor import BinarySensorDeviceClass, BinarySensorEntity
from homeassistant.core import HomeAssistant

from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import HEALTH_STATES, map_level
from .coordinator import BackupButlerConfigEntry, BackupButlerCoordinator
from .entity import AppEntity

PARALLEL_UPDATES = 0


async def async_setup_entry(
    hass: HomeAssistant, entry: BackupButlerConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    coordinator = entry.runtime_data
    async_add_entities([ProblemSensor(coordinator), RunningSensor(coordinator)])


class ProblemSensor(AppEntity, BinarySensorEntity):
    _attr_device_class = BinarySensorDeviceClass.PROBLEM

    def __init__(self, coordinator: BackupButlerCoordinator) -> None:
        super().__init__(coordinator, "problem")

    @property
    def is_on(self) -> bool:
        return self.status.health in ("warning", "error")

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        # The same word as the status sensor shows.
        return {"level": map_level(self.status.health, HEALTH_STATES)}


class RunningSensor(AppEntity, BinarySensorEntity):
    _attr_device_class = BinarySensorDeviceClass.RUNNING

    def __init__(self, coordinator: BackupButlerCoordinator) -> None:
        super().__init__(coordinator, "running")

    @property
    def is_on(self) -> bool:
        return self.status.running is not None

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        running = self.status.running
        if running is None:
            return None
        return {"entry": running.entry, "destination": running.destination, "percent": running.percent}
