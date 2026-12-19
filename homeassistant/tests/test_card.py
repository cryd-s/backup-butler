"""The card file is served and loaded into every dashboard, once."""

from pathlib import Path
from unittest.mock import AsyncMock, patch

from custom_components.backup_butler import card
from custom_components.backup_butler.const import DOMAIN
from homeassistant.setup import async_setup_component


async def test_card_is_registered_once(hass, tmp_path, monkeypatch) -> None:
    folder = tmp_path / "frontend"
    folder.mkdir()
    (folder / "backup-butler-card.js").write_text("// card", encoding="utf-8")
    monkeypatch.setattr(card, "FRONTEND_DIR", folder)

    http = type("Http", (), {"async_register_static_paths": AsyncMock()})()
    with patch.object(hass, "http", http, create=True), patch.object(card, "add_extra_js_url") as add:
        await card.async_register_card(hass)
        await card.async_register_card(hass)

    http.async_register_static_paths.assert_awaited_once()
    config = http.async_register_static_paths.await_args.args[0][0]
    assert config.url_path == "/backup_butler/backup-butler-card.js"
    assert config.path == str(folder / "backup-butler-card.js")
    add.assert_called_once()
    assert add.call_args.args[1] == "/backup_butler/backup-butler-card.js?v=0.1.0"


async def test_missing_card_file_is_skipped(hass, tmp_path, monkeypatch, caplog) -> None:
    monkeypatch.setattr(card, "FRONTEND_DIR", tmp_path / "nowhere")
    http = type("Http", (), {"async_register_static_paths": AsyncMock()})()
    with patch.object(hass, "http", http, create=True), patch.object(card, "add_extra_js_url") as add:
        await card.async_register_card(hass)
    http.async_register_static_paths.assert_not_awaited()
    add.assert_not_called()


async def test_setup_of_the_domain_registers_the_card(hass) -> None:
    with patch("custom_components.backup_butler.async_register_card", new=AsyncMock()) as register:
        assert await async_setup_component(hass, DOMAIN, {})
    register.assert_awaited_once()


async def test_the_real_card_file_is_served(hass, hass_client_no_auth) -> None:
    """With Home Assistant's real web server and the shipped file: the address answers with the card's JavaScript."""
    # conftest counts `http` as set up (with a plain set update); this test wants the real one.
    set.discard(hass.config.components, "http")
    assert await async_setup_component(hass, "http", {})
    with patch.object(card, "add_extra_js_url") as add:
        await card.async_register_card(hass)
    add.assert_called_once()

    client = await hass_client_no_auth()
    response = await client.get(card.CARD_URL)
    assert response.status == 200
    text = await response.text()
    assert "customElements.define" in text and "backup-butler-card" in text
