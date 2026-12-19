"""What a user may attach to a bug report: the answer of the app and the entry, without the key."""

from __future__ import annotations

from typing import Any

from homeassistant.components.diagnostics import async_redact_data
from homeassistant.core import HomeAssistant

from .const import CONF_KEY
from .coordinator import BackupButlerConfigEntry

TO_REDACT = {CONF_KEY}


async def async_get_config_entry_diagnostics(hass: HomeAssistant, entry: BackupButlerConfigEntry) -> dict[str, Any]:
    return {
        "entry": async_redact_data(entry.as_dict(), TO_REDACT),
        "status": entry.runtime_data.data.raw,
    }
