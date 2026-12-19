// The Home Assistant side of the app (Etappe 20): the names and addresses the settings part „Home Assistant" needs.
// They live here and never in the text files (a test forbids the publisher's name in texts).

/** The domain of the integration in Home Assistant (its folder under custom_components). */
export const HA_DOMAIN = 'backup_butler';

/** The repository the integration is published in, for the Marketplace of Home Assistant. */
export const HA_REPOSITORY_OWNER = 'cryd-s';
export const HA_REPOSITORY_NAME = 'backup-butler-homeassistant';

/** The address of the repository, for adding it by hand when the Marketplace does not find the integration. */
export const HA_REPOSITORY_URL = `https://github.com/${HA_REPOSITORY_OWNER}/${HA_REPOSITORY_NAME}`;

/** Opens the repository in the Marketplace of the person's own Home Assistant (a redirect page of Home Assistant). */
export const HA_MARKETPLACE_URL = `https://my.home-assistant.io/redirect/marketplace_repository/?owner=${HA_REPOSITORY_OWNER}&repository=${HA_REPOSITORY_NAME}&category=integration`;

/** Opens the setup of the integration in the person's own Home Assistant. */
export const HA_CONFIG_FLOW_URL = `https://my.home-assistant.io/redirect/config_flow_start/?domain=${HA_DOMAIN}`;

/** The ZIP of the integration, served by the app itself. */
export const HA_ZIP_PATH = '/api/ha/integration.zip';

/**
 * The code the person pastes into Home Assistant: „bb1." and the base64url (no padding) of the JSON with the address of
 * the app as the browser shows it and the key. It carries both, so there is one thing to paste.
 */
export function connectionCode(origin: string, key: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ u: origin, k: key }));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `bb1.${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

/** The command for the terminal of Home Assistant: fetches the integration from the app and unpacks it in place. */
export function installCommand(origin: string): string {
  return `mkdir -p /config/custom_components && curl -fsSL "${origin}/api/ha/integration.tar.gz" | tar -xz -C /config/custom_components`;
}
