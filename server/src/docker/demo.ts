import path from 'node:path';
import type { StoppedUnitStore } from '../store/stopped-units.ts';
import { FakeDocker, type FakeContainerInit } from './fake.ts';

/** The one value in the environment of the demo's Nextcloud: a test looks for it in /config and in the log (P15). */
export const DEMO_SECRET = 'ub-demo-geheim-1';

/** The name of the demo's own container: shown as „diese App", never stopped. */
export const DEMO_OWN_NAME = 'unraid-backup';

/** The demo's containers that have a folder under `mnt/user/appdata` (the own one has none). */
export const DEMO_APPDATA_NAMES = ['Nextcloud', 'MariaDB', 'Paperless', 'Vaultwarden'] as const;

/** How long the stand-in takes for a stop and for a start, so that the live view shows „wird angehalten" for a moment. */
const DEMO_PAUSE_MS = 1500;

/**
 * The stand-in for Docker in demo mode (ED30): Nextcloud, MariaDB, Paperless, Vaultwarden and the app itself, their paths below
 * `<demoDir>/mnt/user/appdata/<Name>` (prepareDemo makes them). Nothing personal: invented names and values only.
 */
export function createDemoDocker(demoDir: string, stoppedUnits: StoppedUnitStore): FakeDocker {
  const appdata = (name: string): string => path.join(demoDir, 'mnt', 'user', 'appdata', name);
  const container = (name: string, image: string, destination: string, env: string[], ports: number[]): FakeContainerInit => ({
    name, image, state: 'running', env, ports,
    mounts: [{ type: 'bind', source: appdata(name), destination, rw: true }],
  });
  return new FakeDocker({
    containers: [
      container('Nextcloud', 'nextcloud:latest', '/var/www/html', [`NEXTCLOUD_ADMIN_PASSWORD=${DEMO_SECRET}`, 'MYSQL_HOST=MariaDB', 'TZ=Europe/Berlin'], [8080]),
      container('MariaDB', 'mariadb:latest', '/var/lib/mysql', ['MYSQL_ROOT_PASSWORD=demo-nur-zum-zeigen'], [3306]),
      container('Paperless', 'paperlessngx/paperless-ngx:latest', '/usr/src/paperless/data', ['PAPERLESS_DBHOST=MariaDB', 'PAPERLESS_TIME_ZONE=Europe/Berlin'], [8000]),
      container('Vaultwarden', 'vaultwarden/server:latest', '/data', ['ROCKET_PORT=80'], [8081]),
    ],
    ownName: DEMO_OWN_NAME,
    stoppedUnits,
    pauseMs: DEMO_PAUSE_MS,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}
