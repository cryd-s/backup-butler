import http from 'node:http';
import type { DockerAccessState } from '../api-types.ts';
import type { DockerLimits } from '../limits.ts';
import {
  CONTAINER_NAME, DockerError, redact,
  type ContainerDescription, type ContainerRunState, type ContainerSummary, type DockerMount, type InspectResult,
} from './types.ts';

// The access to Docker over its Engine API on the Unix socket, with Node's own http (Design 1, ED1). Docker's own
// message is only ever kept as the redacted `detail` of a DockerError; the log gets the operation, kind and status.

export const HIGHEST_TESTED_API = '1.47';
export const LOWEST_API = '1.41';

export interface DockerEngine {
  /** _ping, version, on ok once the list and the own id (findOwn); never throws. */
  access(signal?: AbortSignal): Promise<{ state: DockerAccessState; apiVersion: string | null }>;
  /** The id of the own container from the last access(); null: unknown. */
  ownId(): string | null;
  list(signal?: AbortSignal): Promise<ContainerSummary[]>;
  /** null: 404. */
  inspect(id: string, signal?: AbortSignal): Promise<InspectResult | null>;
  /** Never aborted by a signal; limit timeoutMs. Throws DockerError('own') for the own id or while the own id is unknown. */
  stop(id: string, waitSeconds: number, options: { secrets: readonly string[]; timeoutMs: number }): Promise<'stopped' | 'was_off' | 'gone'>;
  start(id: string, options: { secrets: readonly string[]; timeoutMs: number }): Promise<'started' | 'was_running' | 'gone'>;
}

/** [major, minor] of "1.43"; null when it is no version. */
function parseVersion(text: string): [number, number] | null {
  const found = /^(\d+)\.(\d+)$/.exec(text.trim());
  return found ? [Number(found[1]), Number(found[2])] : null;
}

function compareVersions(a: [number, number], b: [number, number]): number {
  return a[0] - b[0] || a[1] - b[1];
}

/** min(service, HIGHEST_TESTED_API); below LOWEST_API (or unreadable): too_old. */
export function chooseVersion(service: string): { version: string } | { state: 'too_old' } {
  const given = parseVersion(service);
  if (given === null || compareVersions(given, parseVersion(LOWEST_API)!) < 0) return { state: 'too_old' };
  const highest = parseVersion(HIGHEST_TESTED_API)!;
  return { version: compareVersions(given, highest) > 0 ? HIGHEST_TESTED_API : `${given[0]}.${given[1]}` };
}

/**
 * The description of a container from the body of `GET /containers/<id>/json`. Pure: nothing is logged or stored, and a
 * wrong body throws a `bad_answer` that names no value of the body (no environment value, command or label).
 */
export function descriptionOf(json: unknown): ContainerDescription {
  if (!isObject(json) || !isObject(json.Config)) throw new DockerError('inspect', 'bad_answer');
  const body = json;
  const config = json.Config;
  const state = isObject(body.State) ? body.State : {};
  const host = isObject(body.HostConfig) ? body.HostConfig : {};
  const network = isObject(body.NetworkSettings) ? body.NetworkSettings : {};
  const name = nameOf([body.Name]);
  const status = state.Status;
  if (typeof body.Id !== 'string' || name === null || typeof status !== 'string' || !RUN_STATES.includes(status)) {
    throw new DockerError('inspect', 'bad_answer');
  }
  const healthStatus = isObject(state.Health) ? state.Health.Status : undefined;
  const health = healthStatus === 'starting' || healthStatus === 'healthy' || healthStatus === 'unhealthy' ? healthStatus : 'none';
  const check = isObject(config.Healthcheck) ? config.Healthcheck : null;
  const test = check === null ? [] : strings(check.Test);
  const portKeys = isObject(network.Ports) ? Object.keys(network.Ports) : isObject(config.ExposedPorts) ? Object.keys(config.ExposedPorts) : [];
  return {
    id: body.Id,
    name,
    image: typeof config.Image === 'string' ? config.Image : '',
    state: status as ContainerRunState,
    labels: labelsOf(config.Labels),
    mounts: mountsOf(body.Mounts),
    ports: portNumbers(portKeys.map((key) => key.split('/')[0])),
    env: strings(config.Env),
    cmd: strings(config.Cmd),
    entrypoint: strings(config.Entrypoint),
    hasHealthcheck: check !== null && test.length > 0 && test[0] !== 'NONE',
    health,
    networkMode: typeof host.NetworkMode === 'string' ? host.NetworkMode : '',
    stopTimeout: typeof config.StopTimeout === 'number' ? config.StopTimeout : null,
  };
}

/** The state of the access that an error of a call means (the detail of `unreachable` is the error code). */
export function accessStateOfError(err: unknown): DockerAccessState {
  if (!(err instanceof DockerError)) return 'unreachable';
  if (err.kind === 'unreachable') {
    if (err.detail === 'ENOENT') return 'no_socket';
    if (err.detail === 'EACCES' || err.detail === 'EPERM') return 'no_access';
    return 'unreachable';
  }
  if (err.kind === 'refused' && err.status === 400) return 'api_unsupported';
  return 'unreachable';
}

const RUN_STATES: readonly string[] = ['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead'];
const MAX_BODY_BYTES = 64 * 1024 * 1024;
/** The id as the list and the description give it: 64 hex characters. */
const FULL_ID = /^[0-9a-f]{64}$/;

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function labelsOf(value: unknown): Record<string, string> {
  const labels: Record<string, string> = {};
  if (isObject(value)) for (const [key, text] of Object.entries(value)) if (typeof text === 'string') labels[key] = text;
  return labels;
}

function mountsOf(value: unknown): DockerMount[] {
  if (!Array.isArray(value)) return [];
  const mounts: DockerMount[] = [];
  for (const entry of value) {
    if (!isObject(entry)) continue;
    mounts.push({
      type: typeof entry.Type === 'string' ? entry.Type : '',
      source: typeof entry.Source === 'string' ? entry.Source : '',
      destination: typeof entry.Destination === 'string' ? entry.Destination : '',
      rw: entry.RW !== false,
    });
  }
  return mounts;
}

function portNumbers(values: Iterable<unknown>): number[] {
  const ports = new Set<number>();
  for (const value of values) {
    const port = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
    if (Number.isInteger(port) && port > 0 && port < 65536) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

/** The one name without a further "/" (the others are links to other containers: "/app/db"); null: none valid. */
function nameOf(names: unknown): string | null {
  for (const entry of strings(names)) {
    const bare = entry.startsWith('/') ? entry.slice(1) : entry;
    if (!bare.includes('/') && CONTAINER_NAME.test(bare)) return bare;
  }
  return null;
}

export function createEngine(options: {
  socketPath: string;
  limits: DockerLimits;
  findOwn: (ids: readonly string[]) => Promise<string | null>;
  /** What the search saw, as one line for the log; asked once each time the state turns to own_unknown. */
  explainOwn?: (ids: readonly string[]) => Promise<string>;
  log?: (line: string) => void;
}): DockerEngine {
  const { socketPath, limits } = options;
  const log = options.log ?? (() => undefined);
  let version: string | null = null;
  let own: string | null = null;
  /** The state was own_unknown at the last look and has been told in the log. */
  let ownUnknownTold = false;

  const fail = (op: string, kind: DockerError['kind'], status: number | null = null, detail: string | null = null): DockerError => {
    log(`docker ${op} ${kind}${status === null ? '' : ' ' + status}`);
    return new DockerError(op, kind, status, detail);
  };

  /** One call with its own limit; `signal` (if any) aborts it with the signal's reason. */
  function call(op: string, method: 'GET' | 'POST', path: string, timeoutMs: number, signal?: AbortSignal): Promise<Answer> {
    return new Promise<Answer>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      let settled = false;
      let timedOut = false;
      let req: http.ClientRequest | null = null;
      const finish = (action: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        action();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        req?.destroy();
        finish(() => reject(fail(op, 'timed_out')));
      }, timeoutMs);
      const onAbort = () => {
        req?.destroy();
        finish(() => reject(signal!.reason));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      req = http.request({ socketPath, path, method, agent: false, headers: { accept: 'application/json' } }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) {
            req?.destroy();
            finish(() => reject(fail(op, 'refused', res.statusCode ?? null)));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          finish(() => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') })),
        );
        res.on('error', (err: NodeJS.ErrnoException) => finish(() => reject(fail(op, timedOut ? 'timed_out' : 'unreachable', null, err.code ?? null))));
      });
      req.on('error', (err: NodeJS.ErrnoException) => finish(() => reject(fail(op, 'unreachable', null, err.code ?? null))));
      req.end();
    });
  }

  /** The text of a Docker error answer: its "message" (or the raw text), redacted. */
  function detailOf(answer: Answer, secrets: readonly string[]): string | null {
    let text = answer.body.trim();
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObject(parsed) && typeof parsed.message === 'string') text = parsed.message;
    } catch {
      // not JSON: the raw text is used
    }
    return text === '' ? null : redact(text, secrets);
  }

  function refusal(op: string, answer: Answer, secrets: readonly string[]): DockerError {
    return fail(op, 'refused', answer.status, detailOf(answer, secrets));
  }

  /** _ping: the version to speak; throws for every state but a usable version. */
  async function chooseFromPing(signal?: AbortSignal): Promise<{ version: string; service: string }> {
    const ping = await call('ping', 'GET', '/_ping', limits.requestMs, signal);
    if (ping.status !== 200) throw refusal('ping', ping, []);
    const header = ping.headers['api-version'];
    const service = Array.isArray(header) ? header[0] : header;
    if (service === undefined) throw fail('ping', 'refused', ping.status, 'no API-Version');
    const chosen = chooseVersion(service);
    if ('state' in chosen) throw Object.assign(fail('ping', 'refused', ping.status, 'too_old'), { service });
    return { version: chosen.version, service };
  }

  async function ensureVersion(signal?: AbortSignal): Promise<string> {
    if (version !== null) return version;
    const chosen = await chooseFromPing(signal);
    version = chosen.version;
    return version;
  }

  async function getJson(op: string, path: string, signal?: AbortSignal): Promise<unknown | null> {
    const v = await ensureVersion(signal);
    const answer = await call(op, 'GET', `/v${v}${path}`, limits.requestMs, signal);
    if (answer.status === 404) return null;
    if (answer.status !== 200) throw refusal(op, answer, []);
    try {
      return JSON.parse(answer.body) as unknown;
    } catch {
      throw fail(op, 'refused', answer.status);
    }
  }

  function summaryOf(entry: Json): ContainerSummary | null {
    const id = typeof entry.Id === 'string' ? entry.Id : null;
    if (id === null) return null;
    const name = nameOf(entry.Names);
    if (name === null) {
      log(`docker list skipped container ${id.slice(0, 12)}: no valid name`);
      return null;
    }
    const state = entry.State;
    if (typeof state !== 'string' || !RUN_STATES.includes(state)) {
      log(`docker list skipped container ${id.slice(0, 12)}: unknown state`);
      return null;
    }
    const ports = Array.isArray(entry.Ports) ? portNumbers(entry.Ports.map((port) => (isObject(port) ? port.PrivatePort : undefined))) : [];
    return {
      id, name, image: typeof entry.Image === 'string' ? entry.Image : '', state: state as ContainerRunState,
      labels: labelsOf(entry.Labels), mounts: mountsOf(entry.Mounts), ports,
    };
  }

  async function list(signal?: AbortSignal): Promise<ContainerSummary[]> {
    const body = await getJson('list', '/containers/json?all=1', signal);
    if (!Array.isArray(body)) throw fail('list', 'refused', 200);
    const containers: ContainerSummary[] = [];
    for (const entry of body) {
      if (!isObject(entry)) continue;
      const summary = summaryOf(entry);
      if (summary !== null) containers.push(summary);
    }
    return containers;
  }

  async function inspect(id: string, signal?: AbortSignal): Promise<InspectResult | null> {
    const v = await ensureVersion(signal);
    const answer = await call('inspect', 'GET', `/v${v}/containers/${encodeURIComponent(id)}/json`, limits.requestMs, signal);
    if (answer.status === 404) return null;
    if (answer.status !== 200) throw refusal('inspect', answer, []);
    let body: unknown;
    try {
      body = JSON.parse(answer.body);
    } catch {
      throw fail('inspect', 'refused', answer.status);
    }
    if (!isObject(body)) throw fail('inspect', 'refused', answer.status);
    const name = nameOf([body.Name]);
    const status = isObject(body.State) ? body.State.Status : undefined;
    if (typeof body.Id !== 'string' || name === null || typeof status !== 'string' || !RUN_STATES.includes(status)) {
      log(`docker inspect skipped container ${id.slice(0, 12)}: no valid name or state`);
      return null;
    }
    const description = descriptionOf(body);
    return { description, raw: answer.body };
  }

  function refuseOwn(op: string, id: string): void {
    // The second lock (the first is the list): the own id, or no own id known, never stops anything. Docker takes a
    // name or a short id in place of the id; only a full id can be told from the own one, so nothing else is stopped.
    if (!FULL_ID.test(id)) throw fail(op, 'own');
    if (own === null || own === id) throw fail(op, 'own');
  }

  async function stop(id: string, waitSeconds: number, opts: { secrets: readonly string[]; timeoutMs: number }): Promise<'stopped' | 'was_off' | 'gone'> {
    refuseOwn('stop', id);
    const v = await ensureVersion();
    const wait = Math.max(0, Math.floor(waitSeconds));
    const answer = await call('stop', 'POST', `/v${v}/containers/${encodeURIComponent(id)}/stop?t=${wait}`, opts.timeoutMs);
    if (answer.status === 204) return 'stopped';
    if (answer.status === 304) return 'was_off';
    if (answer.status === 404) return 'gone';
    throw refusal('stop', answer, opts.secrets);
  }

  async function start(id: string, opts: { secrets: readonly string[]; timeoutMs: number }): Promise<'started' | 'was_running' | 'gone'> {
    const v = await ensureVersion();
    const answer = await call('start', 'POST', `/v${v}/containers/${encodeURIComponent(id)}/start`, opts.timeoutMs);
    if (answer.status === 204) return 'started';
    if (answer.status === 304) return 'was_running';
    if (answer.status === 404) return 'gone';
    throw refusal('start', answer, opts.secrets);
  }

  async function tellOwnUnknown(ids: readonly string[]): Promise<void> {
    try {
      log(options.explainOwn === undefined ? 'Docker: Der eigene Container wurde nicht gefunden. Es wird kein Container gesichert.' : await options.explainOwn(ids));
    } catch {
      log('Docker: Der eigene Container wurde nicht gefunden. Es wird kein Container gesichert.');
    }
  }

  async function access(signal?: AbortSignal): Promise<{ state: DockerAccessState; apiVersion: string | null }> {
    // Version and own id are replaced only by a new answer: a call of a run in progress must not lose them meanwhile.
    let apiVersion: string | null = null;
    try {
      let chosen: { version: string; service: string };
      try {
        chosen = await chooseFromPing(signal);
      } catch (err) {
        const service = (err as { service?: unknown }).service;
        if (typeof service === 'string') return { state: 'too_old', apiVersion: service };
        throw err;
      }
      apiVersion = chosen.service;
      version = chosen.version;
      const answer = await call('version', 'GET', `/v${chosen.version}/version`, limits.requestMs, signal);
      if (answer.status !== 200) throw refusal('version', answer, []);
      const containers = await list(signal);
      const ids = containers.map((container) => container.id);
      own = await options.findOwn(ids);
      if (own !== null) ownUnknownTold = false;
      else if (!ownUnknownTold) {
        ownUnknownTold = true;
        await tellOwnUnknown(ids);
      }
      return { state: own === null ? 'own_unknown' : 'ok', apiVersion };
    } catch (err) {
      if (signal?.aborted) log('docker access aborted');
      // Another state than own_unknown: the next own_unknown is a new turn and is told again.
      ownUnknownTold = false;
      return { state: accessStateOfError(err), apiVersion };
    }
  }

  return { access, ownId: () => own, list, inspect, stop, start };
}
