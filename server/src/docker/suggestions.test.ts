import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SuggestionView } from '../api-types.ts';
import { DOCKER_LIMITS, SUGGESTIONS_PARALLEL } from '../limits.ts';
import type { Item } from '../store/items.ts';
import { descriptionOf, type DockerEngine } from './engine.ts';
import { FakeDocker, type FakeContainerInit } from './fake.ts';
import { isSecretName, openSuggestions, publishedPorts, SuggestionCache, suggestionsOf, type SuggestionInput } from './suggestions.ts';
import { DockerError } from './types.ts';

// Hand-written Engine-API bodies with invented values (ED27); the secret is always ub-test-geheim-1.
const SECRET = 'ub-test-geheim-1';
const FIXTURES = [
  'nextcloud', 'mariadb', 'paperless', 'redis', 'postgres', 'qbittorrent', 'gluetun', 'immich-server', 'immich-db', 'app-by-address', 'own',
] as const;
type Fixture = (typeof FIXTURES)[number];
type Body = Record<string, any>;

function body(name: Fixture): Body {
  return JSON.parse(readFileSync(new URL(`./fixtures/suggestions/${name}.json`, import.meta.url), 'utf8')) as Body;
}

function inputOf(json: Body, own = false): SuggestionInput {
  const description = descriptionOf(json);
  return { name: description.name, description, ports: publishedPorts(json), own };
}

function all(change: Partial<Record<Fixture, (json: Body) => void>> = {}): SuggestionInput[] {
  return FIXTURES.map((name) => {
    const json = body(name);
    change[name]?.(json);
    return inputOf(json, name === 'own');
  });
}

/** A further container with the given environment (and more), named `name`. */
function extra(name: string, config: { env?: string[]; cmd?: string[]; networkMode?: string; labels?: Record<string, string>; ports?: number[]; id?: string }): SuggestionInput {
  const id = config.id ?? `${'0'.repeat(56)}${Buffer.from(name).toString('hex').padEnd(8, '0').slice(0, 8)}`;
  const json: Body = {
    Id: id, Name: `/${name}`, State: { Status: 'running' },
    Config: { Image: 'example/extra:1', Env: config.env ?? [], Cmd: config.cmd ?? null, Entrypoint: null, Labels: config.labels ?? {} },
    HostConfig: { NetworkMode: config.networkMode ?? 'bridge' },
    NetworkSettings: { Ports: Object.fromEntries((config.ports ?? []).map((port) => [`${port}/tcp`, [{ HostIp: '0.0.0.0', HostPort: String(port) }]])) },
  };
  return inputOf(json);
}

const ADDRESSES = { hostNames: ['tower'] };
const of = (views: SuggestionView[], name: string) => views.filter((view) => view.name === name);
const sortViews = (views: SuggestionView[]) => [...views].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));

describe('suggestionsOf with the stored examples', () => {
  it('Nextcloud needs MariaDB: env MYSQL_HOST', () => {
    expect(of(suggestionsOf(all(), ADDRESSES), 'Nextcloud')).toEqual([{ name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST' }]);
  });

  it('Paperless needs Redis (env) and Postgres (env)', () => {
    expect(of(suggestionsOf(all(), ADDRESSES), 'Paperless')).toEqual([
      { name: 'Paperless', needs: 'Redis', reason: 'env', variable: 'PAPERLESS_REDIS' },
      { name: 'Paperless', needs: 'postgres', reason: 'env', variable: 'PAPERLESS_DBHOST' },
    ]);
  });

  it('qBittorrent needs Gluetun: network', () => {
    expect(of(suggestionsOf(all(), ADDRESSES), 'qBittorrent')).toEqual([{ name: 'qBittorrent', needs: 'gluetun', reason: 'network' }]);
  });

  it('network by id: container:<id> and container:<short id>', () => {
    const gluetunId = body('gluetun').Id as string;
    for (const mode of [`container:${gluetunId}`, `container:${gluetunId.slice(0, 12)}`]) {
      const views = suggestionsOf(all({ qbittorrent: (json) => { json.HostConfig.NetworkMode = mode; } }), ADDRESSES);
      expect(of(views, 'qBittorrent')).toEqual([{ name: 'qBittorrent', needs: 'gluetun', reason: 'network' }]);
    }
  });

  it('immich: one direction by name without depends_on', () => {
    const views = suggestionsOf(all(), ADDRESSES).filter((view) => view.name.startsWith('immich'));
    // P44: A before B by name (localeCompare de); the direction may be wrong, the owner refuses it.
    expect(views).toEqual([{ name: 'immich-db', needs: 'immich-server', reason: 'compose' }]);
  });

  it('immich with depends_on label: the named service', () => {
    const views = suggestionsOf(all({
      'immich-server': (json) => { json.Config.Labels['com.docker.compose.depends_on'] = 'database:service_started:false,cache:service_healthy:true'; },
      'immich-db': (json) => { json.Config.Labels['com.docker.compose.depends_on'] = ''; },
    }), ADDRESSES).filter((view) => view.name.startsWith('immich'));
    expect(views).toEqual([{ name: 'immich-server', needs: 'immich-db', reason: 'compose' }]);
  });

  it('compose: another project, or none, is no sign', () => {
    const views = suggestionsOf([
      ...all({ 'immich-db': (json) => { json.Config.Labels['com.docker.compose.project'] = 'fotos'; } }),
      extra('loose', { labels: { 'com.docker.compose.project': '' } }),
    ], ADDRESSES);
    expect(views.filter((view) => view.reason === 'compose')).toEqual([]);
  });

  it('address with port 3306 of the server: port', () => {
    const views = of(suggestionsOf(all(), ADDRESSES), 'app-by-address');
    expect(views).toContainEqual({ name: 'app-by-address', needs: 'MariaDB', reason: 'port', port: 3306 });
    // the server by its host name, as the browser or HOST_HOSTNAME give it, any case
    const byName = suggestionsOf([...all(), extra('by-name', { env: ['DB=TOWER:3306', 'CACHE=http://tower:6379/0'] })], ADDRESSES);
    expect(of(byName, 'by-name')).toEqual([
      { name: 'by-name', needs: 'MariaDB', reason: 'port', port: 3306 },
      { name: 'by-name', needs: 'Redis', reason: 'port', port: 6379 },
    ]);
  });

  it('the port sign: no server address, no published port, or no port is no sign', () => {
    const views = suggestionsOf([...all(), extra('other', {
      env: ['A=127.0.0.1:3306', 'B=nas.example:3306', 'C=192.168.1.20:5433', 'D=192.168.1.20', 'E=192.168.1.300:3306', 'F=192.168.1.20:2283x'],
    })], ADDRESSES);
    expect(of(views, 'other')).toEqual([]);
    // the immich database has 5432 only inside: not published, so Postgres alone publishes 5432
    expect(publishedPorts(body('immich-db'))).toEqual([]);
    expect(of(suggestionsOf([...all(), extra('pg', { env: ['PG=192.168.1.20:5432'] })], ADDRESSES), 'pg'))
      .toEqual([{ name: 'pg', needs: 'postgres', reason: 'port', port: 5432 }]);
  });

  it('the published port is the port on the server, not the one inside', () => {
    expect(publishedPorts(body('own'))).toEqual([8099]);
    expect(publishedPorts(body('gluetun'))).toEqual([8080]);
    expect(publishedPorts({ HostConfig: { NetworkMode: 'host' }, Config: { ExposedPorts: { '53/udp': {} } }, NetworkSettings: { Ports: {} } })).toEqual([53]);
    const views = suggestionsOf([...all(), extra('proxy', { env: ['UPSTREAM=192.168.1.20:8080'] })], ADDRESSES);
    expect(of(views, 'proxy')).toEqual([{ name: 'proxy', needs: 'gluetun', reason: 'port', port: 8080 }]);
  });

  it('a stopped container publishes its configured ports (HostConfig.PortBindings)', () => {
    // app-by-address is exited: Docker gives no NetworkSettings.Ports, only its configured binding
    const stopped = body('app-by-address');
    expect(stopped.State.Status).toBe('exited');
    expect(stopped.NetworkSettings.Ports).toEqual({});
    expect(publishedPorts(stopped)).toEqual([9000]);
    // a binding without a host port (Docker picks one at start) is no port
    expect(publishedPorts({ HostConfig: { PortBindings: { '80/tcp': [{ HostIp: '', HostPort: '' }] } }, NetworkSettings: { Ports: {} } })).toEqual([]);
    // MariaDB stopped (during a backup): the port sign to it stays
    const views = suggestionsOf(all({
      mariadb: (json) => { json.State = { Status: 'exited', Running: false }; json.NetworkSettings.Ports = {}; },
    }), ADDRESSES);
    expect(of(views, 'app-by-address')).toContainEqual({ name: 'app-by-address', needs: 'MariaDB', reason: 'port', port: 3306 });
  });

  it('hostname with dot in the start command: cmd', () => {
    const views = of(suggestionsOf(all(), ADDRESSES), 'app-by-address');
    expect(views).toEqual([
      { name: 'app-by-address', needs: 'MariaDB', reason: 'cmd' },
      { name: 'app-by-address', needs: 'MariaDB', reason: 'port', port: 3306 },
    ]);
    // the entrypoint counts as part of the start command
    const entry = suggestionsOf([...all(), extra('entry', {})].map((input) => input.name === 'entry'
      ? { ...input, description: { ...input.description, entrypoint: ['/wait-for', 'redis:6379', '--'] } } : input), ADDRESSES);
    expect(of(entry, 'entry')).toEqual([{ name: 'entry', needs: 'Redis', reason: 'cmd' }]);
  });

  it('the program of the start command is no sign (M6): only what follows it', () => {
    // a second Postgres started as `postgres -c …` beside a container named postgres
    const program = suggestionsOf([...all(), extra('immich_postgres', { cmd: ['postgres', '-c', 'shared_preload_libraries=vectors.so'] })], ADDRESSES);
    expect(of(program, 'immich_postgres')).toEqual([]);
    // the first part of the entrypoint as well
    const entry = suggestionsOf([...all(), extra('cache-tool', {})].map((input) => input.name === 'cache-tool'
      ? { ...input, description: { ...input.description, entrypoint: ['redis', '--port', '7000'] } } : input), ADDRESSES);
    expect(of(entry, 'cache-tool')).toEqual([]);
    // a name after the program still counts, in Cmd and in Entrypoint
    const after = suggestionsOf([...all(), extra('waiter', { cmd: ['sh', '-c', 'wait-for redis'] })], ADDRESSES);
    expect(of(after, 'waiter')).toEqual([{ name: 'waiter', needs: 'Redis', reason: 'cmd' }]);
  });

  it('of two variables naming the same container, one with an address-like name is the sign shown', () => {
    const views = suggestionsOf([...all(), extra('client', { env: ['APP_NAME=mariadb', 'DB_HOST=mariadb', 'DB_URL=mariadb'] })], ADDRESSES);
    expect(of(views, 'client')).toEqual([{ name: 'client', needs: 'MariaDB', reason: 'env', variable: 'DB_HOST' }]);
  });

  it('a variable named like a secret is never searched', () => {
    const secretNamed = [
      'OPENVPN_PASSWORD=gluetun', 'my_token=gluetun', 'API_KEY=gluetun:8000', 'DB_PWD=x@gluetun', 'CREDENTIALS_HOST=gluetun',
      'AUTH_SERVER=gluetun', 'Secret_Host=gluetun', 'PASSHOST=192.168.1.20:3306', 'oauth_url=http://gluetun/',
    ];
    const views = suggestionsOf([...all(), extra('vpn-client', { env: secretNamed })], ADDRESSES);
    expect(of(views, 'vpn-client')).toEqual([]);
    for (const entry of secretNamed) expect(isSecretName(entry.slice(0, entry.indexOf('=')))).toBe(true);
    // the same value in a variable with a harmless name is found
    const control = suggestionsOf([...all(), extra('vpn-client', { env: ['VPN_HOST=gluetun'] })], ADDRESSES);
    expect(of(control, 'vpn-client')).toEqual([{ name: 'vpn-client', needs: 'gluetun', reason: 'env', variable: 'VPN_HOST' }]);
    // Gluetun itself has OPENVPN_PASSWORD=ub-test-geheim-1 and suggests nothing
    expect(of(suggestionsOf(all(), ADDRESSES), 'gluetun')).toEqual([]);
  });

  it('a name inside a word is no match', () => {
    const views = suggestionsOf([...all(), extra('words', {
      env: ['A=mariadb2', 'B=nomariadb', 'C=mariadb_x', 'D=mariadb-x', 'E=xmariadb.', 'F=mariadb.lan'], cmd: ['--host=mariadb2', 'nomariadb'],
    })], ADDRESSES);
    expect(of(views, 'words')).toEqual([]);
  });

  it('a whole name in any case and between separators is a match', () => {
    for (const value of ['MARIADB', 'mysql://u@MariaDB:3306/db', 'x;mariadb', 'a mariadb b', '"mariadb"', "'mariadb'", 'h=mariadb&p=1', 'mariadb.', 'q?mariadb', 'a,mariadb', 'tab\tmariadb']) {
      const views = suggestionsOf([...all(), extra('finder', { env: [`DB=${value}`] })], ADDRESSES);
      expect(of(views, 'finder'), value).toEqual([{ name: 'finder', needs: 'MariaDB', reason: 'env', variable: 'DB' }]);
    }
  });

  it('two containers with the same port: no port suggestion', () => {
    const views = suggestionsOf([...all(), extra('MariaDB-2', { ports: [3306] })], ADDRESSES);
    expect(of(views, 'app-by-address')).toEqual([{ name: 'app-by-address', needs: 'MariaDB', reason: 'cmd' }]);
  });

  it('own, self, and missing containers are never suggested', () => {
    // the own container names MariaDB in a variable and in its start command: A is „diese App"
    expect(of(suggestionsOf(all(), ADDRESSES), 'unraid-backup')).toEqual([]);
    const views = suggestionsOf([...all(), extra('tester', {
      env: ['TARGET=unraid-backup', 'ME=tester', 'VAULT=vaultwarden', 'APP=192.168.1.20:8099'], cmd: ['--self', 'tester.'],
      networkMode: 'container:unraid-backup', labels: {},
    })], ADDRESSES);
    expect(of(views, 'tester')).toEqual([]);
    expect(views.some((view) => view.needs === 'unraid-backup' || view.name === view.needs)).toBe(false);
    // compose: the own container in a project is neither A nor B
    const compose = suggestionsOf([
      ...all({ own: (json) => { json.Config.Labels['com.docker.compose.project'] = 'immich'; } }),
    ], ADDRESSES).filter((view) => view.reason === 'compose');
    expect(compose).toEqual([{ name: 'immich-db', needs: 'immich-server', reason: 'compose' }]);
    // a network of a container that is not there
    expect(of(suggestionsOf(all({ qbittorrent: (json) => { json.HostConfig.NetworkMode = 'container:wireguard'; } }), ADDRESSES), 'qBittorrent')).toEqual([]);
  });

  it('every sign of one pair is in the raw list once, in the order of the table', () => {
    const views = suggestionsOf([...all(), extra('many', {
      env: ['A=mariadb', 'B=mariadb', 'C=192.168.1.20:3306', 'D=192.168.1.21:3306'], cmd: ['mariadb', 'mariadb.'], networkMode: 'container:MariaDB',
    })], ADDRESSES);
    expect(of(views, 'many')).toEqual([
      { name: 'many', needs: 'MariaDB', reason: 'env', variable: 'A' },
      { name: 'many', needs: 'MariaDB', reason: 'cmd' },
      { name: 'many', needs: 'MariaDB', reason: 'port', port: 3306 },
      { name: 'many', needs: 'MariaDB', reason: 'network' },
    ]);
  });

  it('all suggestions of the stored examples, and nothing else', () => {
    expect(suggestionsOf(all(), ADDRESSES)).toEqual([
      { name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST' },
      { name: 'Paperless', needs: 'Redis', reason: 'env', variable: 'PAPERLESS_REDIS' },
      { name: 'Paperless', needs: 'postgres', reason: 'env', variable: 'PAPERLESS_DBHOST' },
      { name: 'qBittorrent', needs: 'gluetun', reason: 'network' },
      { name: 'immich-db', needs: 'immich-server', reason: 'compose' },
      { name: 'app-by-address', needs: 'MariaDB', reason: 'cmd' },
      { name: 'app-by-address', needs: 'MariaDB', reason: 'port', port: 3306 },
    ]);
  });
});

/** A store with rows for `rows`, the needs `needs` and the refused pairs `refused` (pairs of names). */
function storeOf(rows: string[], needs: [string, string][] = [], refused: [string, string][] = []) {
  const pairs = (list: [string, string][]) => new Set(list.map(([a, b]) => `${a}\n${b}`));
  return {
    byName: (name: string) => (rows.includes(name) ? ({ id: `id-${name}`, ref: name } as unknown as Item) : null),
    needPairs: () => pairs(needs),
    refusedPairs: () => pairs(refused),
    needs: (id: string) => needs.filter(([a]) => `id-${a}` === id).map(([, b]) => `id-${b}`),
  };
}

describe('openSuggestions', () => {
  it('openSuggestions hides: no row on either side, already needs, refused, would close a circle; one per pair, first reason', () => {
    const raw: SuggestionView[] = [
      { name: 'app-by-address', needs: 'MariaDB', reason: 'port', port: 3306 },
      { name: 'app-by-address', needs: 'MariaDB', reason: 'cmd' },
      { name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST' },
      { name: 'Paperless', needs: 'Redis', reason: 'env', variable: 'PAPERLESS_REDIS' },
      { name: 'Paperless', needs: 'postgres', reason: 'env', variable: 'PAPERLESS_DBHOST' },
      { name: 'qBittorrent', needs: 'gluetun', reason: 'network' },
      { name: 'immich-db', needs: 'immich-server', reason: 'compose' },
      { name: 'Redis', needs: 'Paperless', reason: 'env', variable: 'X' },
    ];
    const store = storeOf(
      ['app-by-address', 'Nextcloud', 'MariaDB', 'Paperless', 'Redis', 'postgres', 'qBittorrent'],
      [['Paperless', 'postgres'], ['postgres', 'Redis']],
      [['qBittorrent', 'gluetun']],
    );
    expect(openSuggestions(raw, store)).toEqual([
      // one per pair, the first reason of the table (cmd before port), whatever the order of the raw list
      { name: 'app-by-address', needs: 'MariaDB', reason: 'cmd' },
      // a row on one side is enough (immich-db and immich-server have none: hidden)
      { name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST' },
      { name: 'Paperless', needs: 'Redis', reason: 'env', variable: 'PAPERLESS_REDIS' },
      // Paperless → postgres: already needs; qBittorrent → gluetun: refused;
      // Redis → Paperless: Paperless needs postgres needs Redis, a circle over three
    ]);
  });

  it('openSuggestions: a row on either side, and a view never carries more than its fields', () => {
    const raw = [
      { name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST', value: SECRET } as SuggestionView,
      { name: 'Paperless', needs: 'Redis', reason: 'env', variable: 'PAPERLESS_REDIS' } as SuggestionView,
      { name: 'Paperless', needs: 'Paperless', reason: 'cmd' } as SuggestionView,
    ];
    const open = openSuggestions(raw, storeOf(['MariaDB', 'Paperless']));
    expect(open).toEqual([
      { name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST' },
      { name: 'Paperless', needs: 'Redis', reason: 'env', variable: 'PAPERLESS_REDIS' },
    ]);
    expect(JSON.stringify(open)).not.toContain(SECRET);
    // a direct circle: MariaDB already needs Nextcloud
    expect(openSuggestions(raw.slice(0, 1), storeOf(['MariaDB', 'Nextcloud'], [['MariaDB', 'Nextcloud']]))).toEqual([]);
  });
});

describe('openSuggestions: both directions of a pair (I5)', () => {
  /** MariaDB filled as the usual Unraid template is: the database and its user are named after Nextcloud. */
  const usualPair = (json: Body) => {
    json.Config.Env = (json.Config.Env as string[]).map((entry) => entry
      .replace(/^MYSQL_DATABASE=.*$/, 'MYSQL_DATABASE=nextcloud').replace(/^MYSQL_USER=.*$/, 'MYSQL_USER=nextcloud'));
  };
  const both = ['Nextcloud', 'MariaDB', 'qBittorrent', 'gluetun', 'app-by-address', 'a', 'b'];

  it('the usual pair: only „Nextcloud braucht wohl MariaDB“ stays open', () => {
    const raw = suggestionsOf(all({ mariadb: usualPair }), ADDRESSES);
    // both directions are signs of the raw list …
    expect(of(raw, 'MariaDB')).toEqual([{ name: 'MariaDB', needs: 'Nextcloud', reason: 'env', variable: 'MYSQL_DATABASE' }]);
    // … the one whose variable names an address is the one offered
    const open = openSuggestions(raw, storeOf(both)).filter((view) => [view.name, view.needs].every((name) => ['Nextcloud', 'MariaDB'].includes(name)));
    expect(open).toEqual([{ name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST' }]);
    expect(JSON.stringify(openSuggestions(raw, storeOf(both)))).not.toContain(SECRET);
  });

  it('a sign from the network beats a sign from a variable, an address-like one too', () => {
    for (const variable of ['WEBUI_CLIENT', 'PROXY_HOST']) {
      const raw = suggestionsOf(all({ gluetun: (json) => { json.Config.Env.push(`${variable}=qbittorrent`); } }), ADDRESSES);
      expect(of(raw, 'gluetun'), variable).toEqual([{ name: 'gluetun', needs: 'qBittorrent', reason: 'env', variable }]);
      const open = openSuggestions(raw, storeOf(both)).filter((view) => view.name === 'gluetun' || view.name === 'qBittorrent');
      expect(open, variable).toEqual([{ name: 'qBittorrent', needs: 'gluetun', reason: 'network' }]);
    }
  });

  it('a port of the server in a variable beats a plain variable of the other side', () => {
    const raw = suggestionsOf(all({ mariadb: (json) => { json.Config.Env.push('MYSQL_DATABASE=app-by-address'); } }), ADDRESSES);
    const open = openSuggestions(raw, storeOf(both)).filter((view) => view.name === 'app-by-address' || view.needs === 'app-by-address');
    // the pair is shown by its first sign (cmd), but its port sign makes it the stronger direction
    expect(open).toEqual([{ name: 'app-by-address', needs: 'MariaDB', reason: 'cmd' }]);
  });

  it('when neither direction is stronger, both stay', () => {
    const pair = (aEnv: string[], bEnv: string[], aCmd: string[] = []) => openSuggestions(
      suggestionsOf([...all(), extra('a', { env: aEnv, cmd: aCmd }), extra('b', { env: bEnv })], ADDRESSES), storeOf(both),
    ).filter((view) => view.name === 'a' || view.name === 'b');
    // two plain variables
    expect(pair(['X=b'], ['Y=a'])).toEqual([
      { name: 'a', needs: 'b', reason: 'env', variable: 'X' },
      { name: 'b', needs: 'a', reason: 'env', variable: 'Y' },
    ]);
    // two address-like variables
    expect(pair(['X_HOST=b'], ['Y_URI=a'])).toEqual([
      { name: 'a', needs: 'b', reason: 'env', variable: 'X_HOST' },
      { name: 'b', needs: 'a', reason: 'env', variable: 'Y_URI' },
    ]);
    // the start command against a variable: neither is stronger
    expect(pair([], ['Y=a'], ['run', 'b'])).toEqual([
      { name: 'a', needs: 'b', reason: 'cmd' },
      { name: 'b', needs: 'a', reason: 'env', variable: 'Y' },
    ]);
  });

  it('only when both are open: a refused or stored stronger one leaves the weaker as it was', () => {
    const raw = suggestionsOf(all({ mariadb: usualPair }), ADDRESSES);
    const pairOnly = (views: SuggestionView[]) => views.filter((view) => [view.name, view.needs].every((name) => ['Nextcloud', 'MariaDB'].includes(name)));
    // „Stimmt nicht“ on the stronger: the weaker is offered
    expect(pairOnly(openSuggestions(raw, storeOf(both, [], [['Nextcloud', 'MariaDB']])))).toEqual([
      { name: 'MariaDB', needs: 'Nextcloud', reason: 'env', variable: 'MYSQL_DATABASE' },
    ]);
    // the stronger is stored: the weaker would close a circle and stays hidden
    expect(pairOnly(openSuggestions(raw, storeOf(both, [['Nextcloud', 'MariaDB']])))).toEqual([]);
    // the weaker refused: the stronger stays
    expect(pairOnly(openSuggestions(raw, storeOf(both, [], [['MariaDB', 'Nextcloud']])))).toEqual([
      { name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST' },
    ]);
  });
});

/** The stored examples as containers of the stand-in for Docker. */
function fakeContainers(): FakeContainerInit[] {
  return FIXTURES.map((name) => {
    const json = body(name);
    const description = descriptionOf(json);
    return {
      name: description.name, id: description.id, env: description.env, labels: description.labels, cmd: description.cmd,
      entrypoint: description.entrypoint, networkMode: description.networkMode, ports: publishedPorts(json),
    };
  });
}

function cacheWith(engine: DockerEngine, options: { now?: () => Date; hostNames?: string[] } = {}) {
  const lines: string[] = [];
  const cache = new SuggestionCache({
    engine, limits: DOCKER_LIMITS, hostNames: () => options.hostNames ?? [], log: (line) => lines.push(line), now: options.now,
  });
  return { cache, lines };
}

/** Lets the promises of a background refresh run (setImmediate is never faked). */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe('SuggestionCache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fresh reads every description and keeps only the views', async () => {
    const fake = new FakeDocker({ containers: fakeContainers(), ownName: 'unraid-backup' });
    const { cache, lines } = cacheWith(fake);
    const views = await cache.fresh(new AbortController().signal);
    // the stand-in's raw answer has no host port bindings: no port sign here (that is tested above)
    expect(views).toEqual([
      { name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST' },
      { name: 'Paperless', needs: 'Redis', reason: 'env', variable: 'PAPERLESS_REDIS' },
      { name: 'Paperless', needs: 'postgres', reason: 'env', variable: 'PAPERLESS_DBHOST' },
      { name: 'qBittorrent', needs: 'gluetun', reason: 'network' },
      { name: 'immich-db', needs: 'immich-server', reason: 'compose' },
      { name: 'app-by-address', needs: 'MariaDB', reason: 'cmd' },
    ]);
    expect(cache.cached()).toEqual(views);
    expect(fake.calls.filter((call) => call.op === 'inspect')).toHaveLength(FIXTURES.length);
    expect(lines).toEqual([]);
  });

  it(`fresh inspects at most ${SUGGESTIONS_PARALLEL} at the same time`, async () => {
    const fake = new FakeDocker({ containers: fakeContainers(), ownName: 'unraid-backup' });
    let open = 0;
    let most = 0;
    const engine: DockerEngine = {
      access: () => fake.access(),
      ownId: () => fake.ownId(),
      list: (signal) => fake.list(signal),
      inspect: async (id, signal) => {
        open += 1;
        most = Math.max(most, open);
        await new Promise((resolve) => setImmediate(resolve));
        open -= 1;
        return fake.inspect(id, signal);
      },
      stop: () => Promise.reject(new Error('no stop here')),
      start: () => Promise.reject(new Error('no start here')),
    };
    await cacheWith(engine).cache.fresh(new AbortController().signal);
    expect(most).toBe(SUGGESTIONS_PARALLEL);
  });

  it('fresh throws a DockerError when the access is not ok, and keeps the memory', async () => {
    const fake = new FakeDocker({ containers: fakeContainers(), ownName: 'unraid-backup' });
    const { cache } = cacheWith(fake);
    const before = await cache.fresh(new AbortController().signal);
    for (const state of ['no_socket', 'own_unknown', 'too_old'] as const) {
      fake.setAccess(state);
      const err = await cache.fresh(new AbortController().signal).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(DockerError);
      expect((err as DockerError).detail).toBe(state);
    }
    expect(cache.cached()).toEqual(before);
  });

  it('the port sign by the host name of the last request', async () => {
    const containers = fakeContainers();
    // the stand-in publishes no bindings in its raw answer; a container in the host's network publishes its ports
    containers.find((container) => container.name === 'MariaDB')!.networkMode = 'host';
    containers.push({ name: 'by-host', env: ['DB=nas.example:3306'] });
    const fake = new FakeDocker({ containers, ownName: 'unraid-backup' });
    const original = fake.inspect.bind(fake);
    fake.inspect = async (id, signal) => {
      const result = await original(id, signal);
      if (result === null || result.description.name !== 'MariaDB') return result;
      const raw = JSON.parse(result.raw) as Body;
      raw.Config.ExposedPorts = { '3306/tcp': {} };
      return { description: result.description, raw: JSON.stringify(raw) };
    };
    const { cache } = cacheWith(fake);
    expect(of(await cache.fresh(new AbortController().signal), 'by-host')).toEqual([]);
    cache.seenHost('NAS.example:8099');
    expect(of(await cache.fresh(new AbortController().signal), 'by-host')).toEqual([{ name: 'by-host', needs: 'MariaDB', reason: 'port', port: 3306 }]);
    cache.seenHost('[::1]:8099'); // no IPv4 and no name: the last name stays
    expect(of(await cache.fresh(new AbortController().signal), 'by-host')).toHaveLength(1);
  });

  it('the page opened as localhost: a loopback is never an address of the server', async () => {
    const containers = fakeContainers();
    containers.find((container) => container.name === 'MariaDB')!.networkMode = 'host';
    containers.push({ name: 'by-loop', env: ['DB=localhost:3306', 'DB2=127.0.0.1:3306', 'DB3=LOCALHOST:3306'] });
    const fake = new FakeDocker({ containers, ownName: 'unraid-backup' });
    const original = fake.inspect.bind(fake);
    fake.inspect = async (id, signal) => {
      const result = await original(id, signal);
      if (result === null || result.description.name !== 'MariaDB') return result;
      const raw = JSON.parse(result.raw) as Body;
      raw.Config.ExposedPorts = { '3306/tcp': {} };
      return { description: result.description, raw: JSON.stringify(raw) };
    };
    const { cache } = cacheWith(fake, { hostNames: ['localhost'] });
    for (const host of ['localhost:8099', 'LOCALHOST', '127.0.0.1:8099', 'app.localhost']) {
      cache.seenHost(host);
      expect(of(await cache.fresh(new AbortController().signal), 'by-loop'), host).toEqual([]);
    }
    // in the pure function as well, whatever names are given
    const views = suggestionsOf([...all(), extra('by-loop', { env: ['DB=localhost:3306', 'DB2=127.0.0.2:3306', 'DB3=0.0.0.0:3306'] })],
      { hostNames: ['localhost', '127.0.0.2', '0.0.0.0'] });
    expect(of(views, 'by-loop')).toEqual([]);
  });

  it('a refresh that could not read some descriptions keeps their old suggestions', async () => {
    const fake = new FakeDocker({ containers: fakeContainers(), ownName: 'unraid-backup' });
    const { cache, lines } = cacheWith(fake);
    const good = await cache.fresh(new AbortController().signal);
    expect(good).toHaveLength(6);

    // every inspect times out: the list stays as it was
    fake.failNext('inspect', new DockerError('inspect', 'timed_out'), FIXTURES.length);
    expect(sortViews(await cache.fresh(new AbortController().signal))).toEqual(sortViews(good));
    expect(sortViews(cache.cached())).toEqual(sortViews(good));

    // one fails (the first inspected: Nextcloud): its old suggestion stays; the others are new (Redis is gone)
    fake.remove('Redis');
    fake.failNext('inspect', new DockerError('inspect', 'timed_out'));
    const mixed = sortViews(await cache.fresh(new AbortController().signal));
    expect(mixed).toEqual(sortViews(good.filter((view) => view.needs !== 'Redis')));
    expect(mixed).toContainEqual({ name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST' });

    // an old suggestion of an unread container to one that is gone is not kept
    fake.remove('MariaDB');
    fake.failNext('inspect', new DockerError('inspect', 'timed_out'));
    expect(of(await cache.fresh(new AbortController().signal), 'Nextcloud')).toEqual([]);
    expect(lines).toHaveLength(3);
  });

  it('two loads at the same time: the one started later decides the memory', async () => {
    const fake = new FakeDocker({ containers: fakeContainers(), ownName: 'unraid-backup' });
    const gates: (() => void)[] = [];
    let calls = 0;
    const engine: DockerEngine = {
      access: () => fake.access(),
      ownId: () => fake.ownId(),
      list: async (signal) => {
        calls += 1;
        const first = calls === 1;
        const result = await fake.list(signal);
        await new Promise<void>((resolve) => gates.push(resolve));
        // the first load does not see Redis
        return first ? result.filter((summary) => summary.name !== 'Redis') : result;
      },
      inspect: (id, signal) => fake.inspect(id, signal),
      stop: () => Promise.reject(new Error('no stop here')),
      start: () => Promise.reject(new Error('no start here')),
    };
    const { cache } = cacheWith(engine);
    const earlier = cache.fresh(new AbortController().signal);
    await settle();
    const later = cache.fresh(new AbortController().signal);
    await settle();
    expect(gates).toHaveLength(2);
    gates[1]!();
    const laterViews = await later;
    expect(of(laterViews, 'Paperless')).toHaveLength(2);
    gates[0]!();
    const earlierViews = await earlier;
    expect(of(earlierViews, 'Paperless')).toHaveLength(1);
    // the earlier load finished last, but the memory is the later one's
    expect(cache.cached()).toEqual(laterViews);
  });

  it('no value appears in any output', async () => {
    const leaky = `Fehler mit ${SECRET}, nc.example und redis://redis:6379`;
    // a harmless-looking variable that carries the secret AND names a container: the sign is found, the value never shown
    const harmless = `DATABASE_URL=mysql://ncuser:${SECRET}@mariadb:3306/ncdb`;
    expect(body('nextcloud').Config.Env).toContain(harmless);
    const pure = suggestionsOf(all(), ADDRESSES);
    const fake = new FakeDocker({ containers: [...fakeContainers(), { name: 'nc-cron', env: [harmless] }], ownName: 'unraid-backup' });
    fake.failNext('inspect', new DockerError('inspect', 'refused', 500, leaky), 2);
    fake.failNext('inspect', 'hang');
    const { cache, lines } = cacheWith(fake, { hostNames: ['tower'] });
    const views = await cache.fresh(new AbortController().signal);
    expect(lines).toEqual([`Docker: Vorschläge ohne 3 von ${FIXTURES.length + 1} Beschreibungen gerechnet (refused 500, timed_out)`]);
    // a container whose description could not be read can still be needed (it is in the list)
    expect(views.length).toBeGreaterThan(0);
    expect(of(views, 'nc-cron')).toEqual([{ name: 'nc-cron', needs: 'MariaDB', reason: 'env', variable: 'DATABASE_URL' }]);

    // a failing list and a failing access give errors without a value
    const errors: unknown[] = [];
    fake.failNext('list', new DockerError('list', 'refused', 500, leaky));
    errors.push(await cache.fresh(new AbortController().signal).catch((caught: unknown) => caught));
    fake.setAccess('unreachable');
    errors.push(await cache.fresh(new AbortController().signal).catch((caught: unknown) => caught));
    fake.setAccess('ok');

    // a background refresh that fails logs only the kind
    let now = Date.parse('2026-12-03T10:00:00Z');
    const background = cacheWith(fake, { now: () => new Date(now) });
    fake.setAccess('no_access');
    background.cache.cached();
    await settle();
    fake.setAccess('ok');
    now += DOCKER_LIMITS.suggestionsCacheMs;
    background.cache.cached();
    await settle();

    const everything = JSON.stringify({
      pure, views, cached: cache.cached(), lines, background: [background.lines, background.cache.cached()],
      errors: errors.map((err) => [String(err), (err as Error).message, (err as DockerError).detail, (err as Error).stack]),
    });
    for (const value of [SECRET, 'nc.example', 'redis://', 'mysql://', 'ncuser', 'ub-test-nutzer', '/mnt/user']) expect(everything).not.toContain(value);
    expect(errors.every((err) => err instanceof DockerError && err.detail === 'unreachable')).toBe(true);
    expect(background.lines).toEqual(['Docker: Vorschläge im Hintergrund nicht gerechnet (unreachable)']);
    expect(background.cache.cached().length).toBeGreaterThan(0);
  });

  it('cached never waits and starts at most one refresh', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = new FakeDocker({ containers: fakeContainers(), ownName: 'unraid-backup' });
    let release: () => void = () => undefined;
    let gate = new Promise<void>((resolve) => { release = resolve; });
    const engine: DockerEngine = {
      access: () => fake.access(),
      ownId: () => fake.ownId(),
      list: async (signal) => {
        const result = fake.list(signal);
        await gate;
        return result;
      },
      inspect: (id, signal) => fake.inspect(id, signal),
      stop: () => Promise.reject(new Error('no stop here')),
      start: () => Promise.reject(new Error('no start here')),
    };
    let now = Date.parse('2026-12-03T10:00:00Z');
    const { cache } = cacheWith(engine, { now: () => new Date(now) });
    const lists = () => fake.calls.filter((call) => call.op === 'list').length;

    // never computed: empty at once, one refresh in the background
    expect(cache.cached()).toEqual([]);
    await settle();
    expect(lists()).toBe(1);
    expect(cache.cached()).toEqual([]);
    expect(cache.cached()).toEqual([]);
    await settle();
    expect(lists()).toBe(1);

    release();
    await settle();
    const first = cache.cached();
    expect(first.length).toBe(6);
    expect(lists()).toBe(1);

    // young memory: no refresh; old memory: the old views at once, and one refresh
    gate = new Promise<void>((resolve) => { release = resolve; });
    now += DOCKER_LIMITS.suggestionsCacheMs - 1;
    expect(cache.cached()).toEqual(first);
    await settle();
    expect(lists()).toBe(1);
    now += 1;
    fake.remove('Redis');
    expect(cache.cached()).toEqual(first);
    expect(cache.cached()).toEqual(first);
    await settle();
    expect(lists()).toBe(2);
    expect(cache.cached()).toEqual(first);

    // a route's fresh meanwhile is not a second background refresh either
    const routeFresh = cache.fresh(new AbortController().signal);
    expect(cache.cached()).toEqual(first);
    await settle();
    expect(lists()).toBe(3);
    release();
    await routeFresh;
    await settle();
    const second = cache.cached();
    expect(of(second, 'Paperless')).toEqual([{ name: 'Paperless', needs: 'postgres', reason: 'env', variable: 'PAPERLESS_DBHOST' }]);
    expect(lists()).toBe(3);

    // a refresh that takes longer than the memory lives: still no second one beside it
    gate = new Promise<void>((resolve) => { release = resolve; });
    now += DOCKER_LIMITS.suggestionsCacheMs;
    expect(cache.cached()).toEqual(second);
    await settle();
    expect(lists()).toBe(4);
    now += DOCKER_LIMITS.suggestionsCacheMs;
    expect(cache.cached()).toEqual(second);
    await settle();
    expect(lists()).toBe(4);
    release();
    await settle();

    // old memory, no background try for long, but a route's fresh under way: no background refresh beside it
    gate = new Promise<void>((resolve) => { release = resolve; });
    now += 2 * DOCKER_LIMITS.suggestionsCacheMs;
    const slowRoute = cache.fresh(new AbortController().signal);
    await settle();
    expect(lists()).toBe(5);
    expect(cache.cached()).toEqual(second);
    await settle();
    expect(lists()).toBe(5);
    release();
    await slowRoute;
  });

  it('an aborted fresh throws the reason and keeps the memory', async () => {
    const fake = new FakeDocker({ containers: fakeContainers(), ownName: 'unraid-backup' });
    const { cache, lines } = cacheWith(fake);
    const before = await cache.fresh(new AbortController().signal);
    const controller = new AbortController();
    const reason = new Error('abgebrochen');
    const running = cache.fresh(controller.signal).catch((caught: unknown) => caught);
    controller.abort(reason);
    expect(await running).toBe(reason);
    expect(cache.cached()).toEqual(before);
    expect(lines).toEqual([]);
  });
});
