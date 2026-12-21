"""The entry set up from the fixture: entities, states, attributes, change, reauth, unload."""

import copy
from datetime import timedelta
from unittest.mock import AsyncMock, patch

import pytest

from custom_components.backup_butler.api import CannotConnect, InvalidAuth
from custom_components.backup_butler.const import DOMAIN
from custom_components.backup_butler.model import parse_status
from homeassistant.config_entries import SOURCE_REAUTH, ConfigEntryState
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.util import dt as dt_util
from pytest_homeassistant_custom_component.common import async_fire_time_changed

from .conftest import APP_ID, FIXTURE

ALL_ENTITY_IDS = {
    "sensor.backup_butler_status",
    "binary_sensor.backup_butler_problem",
    "binary_sensor.backup_butler_running",
    "sensor.backup_butler_last_backup",
    "sensor.backup_butler_next_backup",
    "sensor.backup_butler_protected_data",
    "sensor.storage_box_status",
    "sensor.storage_box_free_space",
    "sensor.storage_box_used_space",
    "sensor.storage_box_last_backup",
    "sensor.onedrive_status",
    "sensor.onedrive_free_space",
    "sensor.onedrive_used_space",
    "sensor.onedrive_last_backup",
    "sensor.usb_platte_status",
    "sensor.usb_platte_free_space",
    "sensor.usb_platte_used_space",
    "sensor.usb_platte_last_backup",
    "sensor.backup_butler_dokumente_status",
    "sensor.backup_butler_dokumente_last_backup",
    "sensor.backup_butler_fotos_status",
    "sensor.backup_butler_fotos_last_backup",
    "sensor.backup_butler_plex_status",
    "sensor.backup_butler_plex_last_backup",
    "sensor.backup_butler_kometa_status",
    "sensor.backup_butler_kometa_last_backup",
    "sensor.backup_butler_linux_vm_status",
    "sensor.backup_butler_linux_vm_last_backup",
}


async def setup(hass, entry) -> None:
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()


async def refresh(hass, entry) -> None:
    await entry.runtime_data.async_refresh()
    await hass.async_block_till_done()


def entity_ids(hass, entry) -> set[str]:
    return {e.entity_id for e in er.async_entries_for_config_entry(er.async_get(hass), entry.entry_id)}


async def test_entities_of_the_fixture(hass, mock_status, config_entry) -> None:
    await setup(hass, config_entry)
    assert config_entry.state is ConfigEntryState.LOADED
    assert entity_ids(hass, config_entry) == ALL_ENTITY_IDS


async def test_status_sensor_carries_the_fixture(hass, mock_status, config_entry) -> None:
    await setup(hass, config_entry)
    state = hass.states.get("sensor.backup_butler_status")
    assert state.state == "warning"
    attrs = state.attributes
    assert attrs["integration"] == "backup_butler"
    for key in (
        "health", "reasons", "lastBackupAt", "nextBackupAt", "nextBackupDestination",
        "protectedBytes", "running", "entries", "destinations", "recent",
    ):  # fmt: skip
        assert attrs[key] == FIXTURE[key], key
    assert attrs["server"] == "Tower"
    assert attrs["appVersion"] == "0.1.0+abc1234"
    assert attrs["options"] == ["ok", "warning", "problem", "waiting", "idle"]


async def test_error_health_is_problem(hass, mock_status, config_entry, status_json) -> None:
    status_json["health"] = "error"
    mock_status.return_value = parse_status(status_json)
    await setup(hass, config_entry)
    assert hass.states.get("sensor.backup_butler_status").state == "problem"
    problem = hass.states.get("binary_sensor.backup_butler_problem")
    assert problem.state == "on"
    assert problem.attributes["level"] == "problem"
    # The attribute `health` stays as the app said it.
    assert hass.states.get("sensor.backup_butler_status").attributes["health"] == "error"


async def test_status_sensor_keeps_big_attributes_out_of_the_database(hass, mock_status, config_entry) -> None:
    await setup(hass, config_entry)
    entity = hass.data["sensor"].get_entity("sensor.backup_butler_status")
    assert {"entries", "destinations", "reasons", "running", "recent"} <= entity._Entity__combined_unrecorded_attributes


async def test_status_sensor_leaves_recent_out_for_an_older_app(hass, mock_status, config_entry, status_json) -> None:
    del status_json["recent"]
    mock_status.return_value = parse_status(status_json)
    await setup(hass, config_entry)
    assert hass.states.get("sensor.backup_butler_status").attributes.get("recent") is None


async def test_status_sensor_tells_an_empty_history_as_a_list(hass, mock_status, config_entry, status_json) -> None:
    status_json["recent"] = []
    mock_status.return_value = parse_status(status_json)
    await setup(hass, config_entry)
    assert hass.states.get("sensor.backup_butler_status").attributes["recent"] == []


@pytest.mark.parametrize(("health", "problem"), [("ok", "off"), ("idle", "off"), ("waiting", "off"),
                                                 ("warning", "on"), ("error", "on")])  # fmt: skip
async def test_problem_binary_sensor(hass, mock_status, config_entry, status_json, health, problem) -> None:
    status_json["health"] = health
    mock_status.return_value = parse_status(status_json)
    await setup(hass, config_entry)
    state = hass.states.get("binary_sensor.backup_butler_problem")
    assert state.state == problem
    assert state.attributes["device_class"] == "problem"


async def test_app_sensors(hass, mock_status, config_entry) -> None:
    await setup(hass, config_entry)
    running = hass.states.get("binary_sensor.backup_butler_running")
    assert running.state == "on"
    assert running.attributes["device_class"] == "running"
    assert hass.states.get("sensor.backup_butler_last_backup").state == "2026-12-19T02:12:40+00:00"
    assert hass.states.get("sensor.backup_butler_next_backup").state == "2026-12-19T20:00:00+00:00"
    protected = hass.states.get("sensor.backup_butler_protected_data")
    assert protected.attributes["device_class"] == "data_size"
    assert float(protected.state) == pytest.approx(1320.0)  # shown in GB, the app counts bytes
    assert protected.attributes["unit_of_measurement"] == "GB"


async def test_nothing_running_and_nothing_planned(hass, mock_status, config_entry, status_json) -> None:
    status_json["running"] = None
    status_json["nextBackupAt"] = None
    status_json["lastBackupAt"] = None
    mock_status.return_value = parse_status(status_json)
    await setup(hass, config_entry)
    assert hass.states.get("binary_sensor.backup_butler_running").state == "off"
    assert hass.states.get("sensor.backup_butler_next_backup").state == "unknown"
    assert hass.states.get("sensor.backup_butler_last_backup").state == "unknown"


async def test_destination_sensors(hass, mock_status, config_entry) -> None:
    await setup(hass, config_entry)
    assert hass.states.get("sensor.storage_box_status").state == "ok"
    assert hass.states.get("sensor.onedrive_status").state == "warning"
    assert float(hass.states.get("sensor.storage_box_free_space").state) == pytest.approx(388.0)
    assert float(hass.states.get("sensor.storage_box_used_space").state) == pytest.approx(612.0)
    assert hass.states.get("sensor.storage_box_last_backup").state == "2026-12-19T02:12:40+00:00"
    # The app does not know the free space of the USB drive.
    assert hass.states.get("sensor.usb_platte_free_space").state == "unknown"
    assert float(hass.states.get("sensor.usb_platte_used_space").state) == pytest.approx(21.5)


async def test_entry_sensors(hass, mock_status, config_entry) -> None:
    await setup(hass, config_entry)
    fotos = hass.states.get("sensor.backup_butler_fotos_status")
    assert fotos.state == "warning"
    assert fotos.attributes["kind"] == "folders"
    assert fotos.attributes["destinations"] == ["Storage Box", "OneDrive"]
    assert fotos.attributes["friendly_name"] == "Backup Butler Fotos status"
    assert hass.states.get("sensor.backup_butler_kometa_status").state == "waiting"
    assert hass.states.get("sensor.backup_butler_kometa_last_backup").state == "unknown"
    vm = hass.states.get("sensor.backup_butler_linux_vm_status")
    assert vm.state == "off"
    assert vm.attributes["kind"] == "vms"
    assert vm.attributes["destinations"] == []
    assert hass.states.get("sensor.backup_butler_plex_status").attributes["kind"] == "docker"
    assert hass.states.get("sensor.backup_butler_plex_last_backup").state == "2026-12-18T03:30:00+00:00"


async def test_devices(hass, mock_status, config_entry) -> None:
    await setup(hass, config_entry)
    registry = dr.async_get(hass)
    app = registry.async_get_device_by_identifier((DOMAIN, APP_ID), config_entry.entry_id)
    assert app.name == "Backup Butler"
    assert app.manufacturer == "Backup Butler"
    assert app.sw_version == "0.1.0+abc1234"
    assert app.configuration_url == "http://tower:8484"
    onedrive = registry.async_get_device_by_identifier(
        (DOMAIN, f"{APP_ID}_destination_dest-onedrive"), config_entry.entry_id
    )
    assert onedrive.name == "OneDrive"
    assert onedrive.via_device_id == app.id
    assert len(dr.async_entries_for_config_entry(registry, config_entry.entry_id)) == 4


async def test_unique_ids_never_use_names(hass, mock_status, config_entry) -> None:
    await setup(hass, config_entry)
    registry = er.async_get(hass)
    entity = registry.async_get("sensor.backup_butler_fotos_status")
    assert entity.unique_id == f"{APP_ID}_entry_item-fotos_status"
    entity = registry.async_get("sensor.onedrive_free_space")
    assert entity.unique_id == f"{APP_ID}_destination_dest-onedrive_free"


async def test_new_entry_and_destination_arrive(hass, mock_status, config_entry, status_json) -> None:
    await setup(hass, config_entry)
    status_json["destinations"].append(
        {**copy.deepcopy(status_json["destinations"][0]), "id": "dest-new", "name": "NAS"}
    )
    status_json["entries"].append(
        {**copy.deepcopy(status_json["entries"][2]), "id": "item-new", "name": "Sonarr"}
    )
    mock_status.return_value = parse_status(status_json)
    await refresh(hass, config_entry)
    assert hass.states.get("sensor.nas_status") is not None
    assert hass.states.get("sensor.backup_butler_sonarr_status") is not None
    assert hass.states.get("sensor.backup_butler_sonarr_last_backup") is not None
    assert len(entity_ids(hass, config_entry)) == len(ALL_ENTITY_IDS) + 4 + 2


async def test_gone_entry_and_destination_are_removed(hass, mock_status, config_entry, status_json) -> None:
    await setup(hass, config_entry)
    status_json["entries"] = [e for e in status_json["entries"] if e["id"] != "item-fotos"]
    status_json["destinations"] = [d for d in status_json["destinations"] if d["id"] != "dest-onedrive"]
    mock_status.return_value = parse_status(status_json)
    await refresh(hass, config_entry)

    ids = entity_ids(hass, config_entry)
    assert "sensor.backup_butler_fotos_status" not in ids
    assert "sensor.backup_butler_fotos_last_backup" not in ids
    assert not any(i.startswith("sensor.onedrive_") for i in ids)
    assert hass.states.get("sensor.backup_butler_fotos_status") is None
    assert hass.states.get("sensor.onedrive_status") is None
    gone = (DOMAIN, f"{APP_ID}_destination_dest-onedrive")
    assert dr.async_get(hass).async_get_device_by_identifier(gone, config_entry.entry_id) is None
    assert hass.states.get("sensor.storage_box_status") is not None
    assert len(ids) == len(ALL_ENTITY_IDS) - 2 - 4

    # It comes back, and its entities with it.
    status_json["entries"].append(copy.deepcopy(FIXTURE["entries"][1]))
    mock_status.return_value = parse_status(status_json)
    await refresh(hass, config_entry)
    assert hass.states.get("sensor.backup_butler_fotos_status") is not None


async def test_no_connection_makes_entities_unavailable(hass, mock_status, config_entry) -> None:
    await setup(hass, config_entry)
    mock_status.side_effect = CannotConnect
    await refresh(hass, config_entry)
    assert hass.states.get("sensor.backup_butler_status").state == "unavailable"
    assert not list(config_entry.async_get_active_flows(hass, {SOURCE_REAUTH}))
    mock_status.side_effect = None
    await refresh(hass, config_entry)
    assert hass.states.get("sensor.backup_butler_status").state == "warning"


async def test_key_refused_during_an_update_starts_reauth(hass, mock_status, config_entry) -> None:
    await setup(hass, config_entry)
    mock_status.side_effect = InvalidAuth
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=61))
    await hass.async_block_till_done()
    flows = list(config_entry.async_get_active_flows(hass, {SOURCE_REAUTH}))
    assert len(flows) == 1


async def test_key_refused_at_setup_starts_reauth(hass, mock_status, config_entry) -> None:
    mock_status.side_effect = InvalidAuth
    config_entry.add_to_hass(hass)
    assert not await hass.config_entries.async_setup(config_entry.entry_id)
    await hass.async_block_till_done()
    assert config_entry.state is ConfigEntryState.SETUP_ERROR
    assert len(list(config_entry.async_get_active_flows(hass, {SOURCE_REAUTH}))) == 1


async def test_no_connection_at_setup_retries(hass, mock_status, config_entry) -> None:
    mock_status.side_effect = CannotConnect
    config_entry.add_to_hass(hass)
    assert not await hass.config_entries.async_setup(config_entry.entry_id)
    assert config_entry.state is ConfigEntryState.SETUP_RETRY


async def test_unload(hass, mock_status, config_entry) -> None:
    await setup(hass, config_entry)
    assert await hass.config_entries.async_unload(config_entry.entry_id)
    await hass.async_block_till_done()
    assert config_entry.state is ConfigEntryState.NOT_LOADED
    assert hass.states.get("sensor.backup_butler_status").state == "unavailable"


async def test_diagnostics_redact_the_key(hass, hass_client, mock_status, config_entry) -> None:
    from custom_components.backup_butler.diagnostics import async_get_config_entry_diagnostics

    await setup(hass, config_entry)
    result = await async_get_config_entry_diagnostics(hass, config_entry)
    assert result["entry"]["data"]["key"] == "**REDACTED**"
    assert result["entry"]["data"]["url"] == "http://tower:8484"
    assert result["status"] == FIXTURE
    assert config_entry.data["key"] not in str(result)
