"""Constants of the Backup Butler integration."""

from datetime import timedelta
import logging

DOMAIN = "backup_butler"
LOGGER = logging.getLogger(__package__)

# The app is asked once a minute; the app itself only reads what it already knows.
UPDATE_INTERVAL = timedelta(seconds=60)
REQUEST_TIMEOUT = 10

CONF_URL = "url"
CONF_KEY = "key"

# The card's sensor carries this attribute so the card finds it among all sensors.
ATTR_INTEGRATION = "integration"

# `error` of the app is called `problem` in Home Assistant (the word the app's own screens use).
HEALTH_STATES = ("ok", "warning", "problem", "waiting", "idle")
LEVEL_STATES = ("ok", "warning", "problem", "waiting")
ENTRY_STATES = ("ok", "warning", "problem", "waiting", "off")
_LEVEL_MAP = {"ok": "ok", "warning": "warning", "error": "problem", "problem": "problem", "waiting": "waiting",
              "idle": "idle", "off": "off"}  # fmt: skip


def map_level(level: str, allowed: tuple[str, ...]) -> str | None:
    """The state for a level of the app; None (unknown) for a word a newer app might add."""
    mapped = _LEVEL_MAP.get(level)
    return mapped if mapped in allowed else None
