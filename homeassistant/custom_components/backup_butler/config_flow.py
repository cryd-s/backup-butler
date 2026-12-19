"""Connect with the code of the app's settings; if the address in it does not work from here, ask for another."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

import voluptuous as vol

from homeassistant.config_entries import ConfigFlow, ConfigFlowResult
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .api import BackupButlerClient, CannotConnect, InvalidAuth, UnsupportedApp
from .const import CONF_KEY, CONF_URL, DOMAIN
from .model import ConnectionCodeError, Status, decode_connection_code, normalize_url

CONF_CODE = "code"


class BackupButlerConfigFlow(ConfigFlow, domain=DOMAIN):
    VERSION = 1

    _url: str = ""
    _key: str = ""

    async def _async_check(self, url: str, key: str) -> Status:
        return await BackupButlerClient(async_get_clientsession(self.hass), url, key).async_get_status()

    @staticmethod
    def _error_for(err: Exception) -> str:
        if isinstance(err, InvalidAuth):
            return "invalid_auth"
        if isinstance(err, CannotConnect):
            return "cannot_connect"
        return "unsupported"

    async def _async_create(self, status: Status) -> ConfigFlowResult:
        await self.async_set_unique_id(status.app.id)
        self._abort_if_unique_id_configured()
        title = f"Backup Butler ({status.app.server})" if status.app.server else "Backup Butler"
        return self.async_create_entry(title=title, data={CONF_URL: self._url, CONF_KEY: self._key})

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            try:
                code = decode_connection_code(user_input[CONF_CODE])
            except ConnectionCodeError:
                errors[CONF_CODE] = "invalid_code"
            else:
                self._url, self._key = code.url, code.key
                try:
                    return await self._async_create(await self._async_check(self._url, self._key))
                except CannotConnect:
                    # The address in the code is the one the browser used; from here another may be needed.
                    return await self.async_step_address()
                except (InvalidAuth, UnsupportedApp) as err:
                    errors[CONF_CODE] = self._error_for(err)
        return self.async_show_form(
            step_id="user", data_schema=vol.Schema({vol.Required(CONF_CODE): str}), errors=errors
        )

    async def async_step_address(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        default = self._url
        if user_input is not None:
            default = user_input[CONF_URL]
            try:
                url = normalize_url(user_input[CONF_URL])
            except ValueError:
                errors[CONF_URL] = "invalid_url"
            else:
                self._url = url
                try:
                    return await self._async_create(await self._async_check(url, self._key))
                except (CannotConnect, InvalidAuth, UnsupportedApp) as err:
                    errors[CONF_URL] = self._error_for(err)
        return self.async_show_form(
            step_id="address",
            data_schema=vol.Schema({vol.Required(CONF_URL, default=default): str}),
            errors=errors,
            description_placeholders={"url": self._url},
        )

    async def async_step_reauth(self, entry_data: Mapping[str, Any]) -> ConfigFlowResult:
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        entry = self._get_reauth_entry()
        if user_input is not None:
            try:
                code = decode_connection_code(user_input[CONF_CODE])
            except ConnectionCodeError:
                errors[CONF_CODE] = "invalid_code"
            else:
                # The address stays the entry's: it may be one the owner chose in the reconfigure step.
                try:
                    status = await self._async_check(entry.data[CONF_URL], code.key)
                except (CannotConnect, InvalidAuth, UnsupportedApp) as err:
                    errors[CONF_CODE] = self._error_for(err)
                else:
                    await self.async_set_unique_id(status.app.id)
                    self._abort_if_unique_id_mismatch(reason="wrong_app")
                    return self.async_update_reload_and_abort(entry, data_updates={CONF_KEY: code.key})
        return self.async_show_form(
            step_id="reauth_confirm", data_schema=vol.Schema({vol.Required(CONF_CODE): str}), errors=errors
        )

    async def async_step_reconfigure(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        entry = self._get_reconfigure_entry()
        default = entry.data[CONF_URL]
        if user_input is not None:
            default = user_input[CONF_URL]
            try:
                url = normalize_url(user_input[CONF_URL])
            except ValueError:
                errors[CONF_URL] = "invalid_url"
            else:
                try:
                    status = await self._async_check(url, entry.data[CONF_KEY])
                except (CannotConnect, InvalidAuth, UnsupportedApp) as err:
                    errors[CONF_URL] = self._error_for(err)
                else:
                    await self.async_set_unique_id(status.app.id)
                    self._abort_if_unique_id_mismatch(reason="wrong_app")
                    return self.async_update_reload_and_abort(entry, data_updates={CONF_URL: url})
        return self.async_show_form(
            step_id="reconfigure",
            data_schema=vol.Schema({vol.Required(CONF_URL, default=default): str}),
            errors=errors,
        )
