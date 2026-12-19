"""Serves the dashboard card and loads it into every dashboard, so nobody adds a resource by hand."""

from __future__ import annotations

from pathlib import Path

from homeassistant.components.frontend import add_extra_js_url
from homeassistant.components.http import StaticPathConfig
from homeassistant.core import HomeAssistant
from homeassistant.loader import async_get_integration

from .const import DOMAIN, LOGGER

FRONTEND_DIR = Path(__file__).parent / "frontend"
CARD_FILE = "backup-butler-card.js"
CARD_URL = f"/{DOMAIN}/{CARD_FILE}"
_DONE_KEY = f"{DOMAIN}_card_registered"


async def async_register_card(hass: HomeAssistant) -> None:
    """Once per start of Home Assistant, not once per config entry."""
    if hass.data.get(_DONE_KEY):
        return
    path = FRONTEND_DIR / CARD_FILE
    if not await hass.async_add_executor_job(path.is_file):
        LOGGER.debug("The card file is missing, the card is not registered")
        return
    hass.data[_DONE_KEY] = True
    version = (await async_get_integration(hass, DOMAIN)).version
    await hass.http.async_register_static_paths([StaticPathConfig(CARD_URL, str(path), cache_headers=False)])
    # The version in the address makes browsers fetch the new file after an update.
    add_extra_js_url(hass, f"{CARD_URL}?v={version}")
