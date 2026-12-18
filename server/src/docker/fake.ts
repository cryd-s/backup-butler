import { createHash } from 'node:crypto';
import type { DockerAccessState } from '../api-types.ts';
import { DOCKER_LIMITS } from '../limits.ts';
import type { StoppedUnitStore } from '../store/stopped-units.ts';
import type { DockerEngine } from './engine.ts';
import type { ContainerDescription, ContainerRunState, ContainerSummary, DockerMount, InspectResult } from './types.ts';
import { DockerError } from './types.ts';

// The stand-in for Docker that every test of the layers above uses (Design 11). The same interface as engine.ts; errors
// on order, the clock (`sleep`) from outside. Nothing here waits for real unless the caller gives a real `sleep`.

export interface FakeContainerInit {
  name: string;
  id?: string;
  image?: string;
  state?: ContainerRunState;
  env?: string[];
  mounts?: DockerMount[];
  labels?: Record<string, string>;
  healthcheck?: boolean;
  ports?: number[];
  cmd?: string[];
  entrypoint?: string[];
  networkMode?: string;
}

interface Fake {
  id: string;
  name: string;
  image: string;
  state: ContainerRunState;
  env: string[];
  mounts: DockerMount[];
  labels: Record<string, string>;
  healthcheck: boolean;
  ports: number[];
  cmd: string[];
  entrypoint: string[];
  networkMode: string;
  health: ContainerDescription['health'];
}

type Op = 'list' | 'inspect' | 'stop' | 'start';
interface Failure { failure: DockerError | 'hang'; times: number }

const API_VERSION = '1.43';

export class FakeDocker implements DockerEngine {
  /** What the layers above called, in order: list (id ''), inspect, stop, start. */
  readonly calls: { op: string; id: string }[] = [];
  /** The names of the containers a stop ended hard (it took longer than the wait): the base of `container_killed`. */
  readonly hardKilled: string[] = [];

  private readonly containers: Fake[] = [];
  private readonly ownName: string | undefined;
  private readonly stoppedUnits: Pick<StoppedUnitStore, 'has'> | undefined;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pauseMs: number;
  private readonly failures = new Map<Op, Failure[]>();
  private readonly takes = new Map<string, number>();
  private state: DockerAccessState = 'ok';
  private apiVersion: string;
  private counter = 0;

  constructor(options: {
    containers: FakeContainerInit[];
    ownName?: string;
    apiVersion?: string;
    /** Given: stop throws Error('stopped without crash entry') when the container is not on the list. */
    stoppedUnits?: Pick<StoppedUnitStore, 'has'>;
    /** What the stand-in waits with at stop and start (demo: short pauses); the default is at once. */
    sleep?: (ms: number) => Promise<void>;
    pauseMs?: number;
  }) {
    this.apiVersion = options.apiVersion ?? API_VERSION;
    this.ownName = options.ownName;
    this.stoppedUnits = options.stoppedUnits;
    this.sleep = options.sleep ?? (() => Promise.resolve());
    this.pauseMs = options.pauseMs ?? 0;
    const inits = [...options.containers];
    if (this.ownName !== undefined && !inits.some((init) => init.name === this.ownName)) inits.push({ name: this.ownName });
    for (const init of inits) this.containers.push(this.make(init));
  }

  private newId(): string {
    this.counter += 1;
    return createHash('sha256').update(`fake-container-${this.counter}`).digest('hex');
  }

  private make(init: FakeContainerInit): Fake {
    return {
      id: init.id ?? this.newId(),
      name: init.name,
      image: init.image ?? 'fake/image:latest',
      state: init.state ?? 'running',
      env: init.env ?? [],
      mounts: init.mounts ?? [],
      labels: init.labels ?? {},
      healthcheck: init.healthcheck ?? false,
      ports: init.ports ?? [],
      cmd: init.cmd ?? [],
      entrypoint: init.entrypoint ?? [],
      networkMode: init.networkMode ?? 'bridge',
      health: init.healthcheck ? 'healthy' : 'none',
    };
  }

  private byName(name: string): Fake {
    const found = this.containers.find((container) => container.name === name);
    if (found === undefined) throw new Error(`No fake container ${name}`);
    return found;
  }

  private own(): Fake | undefined {
    return this.ownName === undefined ? undefined : this.containers.find((container) => container.name === this.ownName);
  }

  // --- the interface of the engine ---

  async access(): Promise<{ state: DockerAccessState; apiVersion: string | null }> {
    return { state: this.state, apiVersion: this.state === 'no_socket' || this.state === 'no_access' || this.state === 'unreachable' ? null : this.apiVersion };
  }

  ownId(): string | null {
    if (this.state === 'own_unknown') return null;
    return this.own()?.id ?? null;
  }

  async list(signal?: AbortSignal): Promise<ContainerSummary[]> {
    this.calls.push({ op: 'list', id: '' });
    await this.begin('list', signal);
    return this.containers.map((container) => this.summary(container));
  }

  async inspect(id: string, signal?: AbortSignal): Promise<InspectResult | null> {
    this.calls.push({ op: 'inspect', id });
    await this.begin('inspect', signal);
    const found = this.containers.find((container) => container.id === id);
    return found === undefined ? null : this.describe(found);
  }

  async stop(id: string, waitSeconds: number, options: { secrets: readonly string[]; timeoutMs: number }): Promise<'stopped' | 'was_off' | 'gone'> {
    this.calls.push({ op: 'stop', id });
    // As the real engine: only a full id is stopped, never a name or a short id.
    if (!/^[0-9a-f]{64}$/.test(id)) throw new DockerError('stop', 'own');
    if (this.state === 'own_unknown' || (this.own() !== undefined && this.own()!.id === id)) throw new DockerError('stop', 'own');
    if (this.stoppedUnits !== undefined && !this.stoppedUnits.has('container', id)) throw new Error('stopped without crash entry');
    await this.begin('stop', undefined, options.timeoutMs);
    const found = this.containers.find((container) => container.id === id);
    if (found === undefined) return 'gone';
    if (found.state === 'exited' || found.state === 'created' || found.state === 'dead') return 'was_off';
    const takes = this.takes.get(found.name) ?? this.pauseMs;
    if (takes > options.timeoutMs) {
      await this.sleep(options.timeoutMs);
      found.state = 'exited';
      throw new DockerError('stop', 'timed_out');
    }
    if (takes > 0) await this.sleep(takes);
    const now = this.containers.find((container) => container.id === id);
    if (now === undefined) return 'gone';
    if (takes > waitSeconds * 1000) this.hardKilled.push(now.name);
    now.state = 'exited';
    return 'stopped';
  }

  async start(id: string, options: { secrets: readonly string[]; timeoutMs: number }): Promise<'started' | 'was_running' | 'gone'> {
    this.calls.push({ op: 'start', id });
    await this.begin('start', undefined, options.timeoutMs);
    const found = this.containers.find((container) => container.id === id);
    if (found === undefined || found.state === 'removing') return 'gone';
    if (found.state === 'running' || found.state === 'restarting' || found.state === 'paused') return 'was_running';
    if (this.pauseMs > 0) await this.sleep(this.pauseMs);
    const now = this.containers.find((container) => container.id === id);
    if (now === undefined) return 'gone';
    now.state = 'running';
    return 'started';
  }

  // --- orders for the tests ---

  setAccess(state: DockerAccessState, apiVersion?: string): void {
    this.state = state;
    if (apiVersion !== undefined) this.apiVersion = apiVersion;
  }

  /** The next `times` (default 1) calls of `op` fail; 'hang' waits for the limit of the call (or the signal) and then times out. */
  failNext(op: Op, failure: DockerError | 'hang', times = 1): void {
    const queue = this.failures.get(op) ?? [];
    queue.push({ failure, times });
    this.failures.set(op, queue);
  }

  /** stop answers only after ms; ms > waitSeconds × 1000: the container counts as ended hard (`hardKilled`). */
  stopTakes(name: string, ms: number): void {
    this.byName(name);
    this.takes.set(name, ms);
  }

  remove(name: string): void {
    this.containers.splice(this.containers.indexOf(this.byName(name)), 1);
  }

  rename(name: string, newName: string): void {
    this.byName(name).name = newName;
  }

  /** The same container with a new id (the old id is gone). */
  recreate(name: string): void {
    this.byName(name).id = this.newId();
  }

  startOutside(name: string): void {
    this.byName(name).state = 'running';
  }

  pause(name: string): void {
    this.byName(name).state = 'paused';
  }

  setHealth(name: string, health: ContainerDescription['health']): void {
    this.byName(name).health = health;
  }

  stateOf(name: string): ContainerRunState | undefined {
    return this.containers.find((container) => container.name === name)?.state;
  }

  // --- inside ---

  /** The failure of the access, the failure on order, and the pause; every call starts here. */
  private async begin(op: Op, signal?: AbortSignal, timeoutMs?: number): Promise<void> {
    if (signal?.aborted) throw signal.reason;
    if (this.state === 'no_socket' || this.state === 'no_access' || this.state === 'unreachable') {
      const code = this.state === 'no_socket' ? 'ENOENT' : this.state === 'no_access' ? 'EACCES' : 'ECONNREFUSED';
      throw new DockerError(op, 'unreachable', null, code);
    }
    const queue = this.failures.get(op);
    const next = queue?.[0];
    if (next === undefined) return;
    next.times -= 1;
    if (next.times <= 0) queue!.shift();
    if (next.failure !== 'hang') throw next.failure;
    const limit = timeoutMs ?? DOCKER_LIMITS.requestMs;
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal!.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.sleep(limit).then(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, reject);
    });
    throw new DockerError(op, 'timed_out');
  }

  private summary(container: Fake): ContainerSummary {
    return {
      id: container.id, name: container.name, image: container.image, state: container.state,
      labels: { ...container.labels }, mounts: container.mounts.map((mount) => ({ ...mount })), ports: [...container.ports],
    };
  }

  private describe(container: Fake): InspectResult {
    const description: ContainerDescription = {
      ...this.summary(container),
      env: [...container.env], cmd: [...container.cmd], entrypoint: [...container.entrypoint], hasHealthcheck: container.healthcheck,
      health: container.health, networkMode: container.networkMode, stopTimeout: null,
    };
    const raw = JSON.stringify({
      Id: container.id, Name: `/${container.name}`,
      Mounts: container.mounts.map((mount) => ({ Type: mount.type, Source: mount.source, Destination: mount.destination, RW: mount.rw })),
      Config: { Image: container.image, Env: container.env, Cmd: container.cmd, Entrypoint: container.entrypoint, Labels: container.labels, ...(container.healthcheck ? { Healthcheck: { Test: ['CMD', 'true'] } } : {}) },
      State: { Status: container.state, ...(container.healthcheck ? { Health: { Status: container.health } } : {}) },
      HostConfig: { NetworkMode: container.networkMode },
      NetworkSettings: { Ports: Object.fromEntries(container.ports.map((port) => [`${port}/tcp`, null])) },
    });
    return { description, raw };
  }
}
