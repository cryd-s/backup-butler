import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { RestoreService } from '../app-restore/service.ts';
import { GLOBAL, LoginThrottle, PER_IP } from '../auth/throttle.ts';
import { DockerCatalog } from '../docker/catalog.ts';
import { FakeDocker, type FakeContainerInit } from '../docker/fake.ts';
import { PREVIEW_VALID_MS, READS_PER_TARGET } from '../limits.ts';
import { GoogleClientStore } from '../google/client-store.ts';
import { DRIVE_FILE_SCOPE } from '../google/device-flow.ts';
import { createRealOverview } from '../overview/real.ts';
import { AuthorizeError, type AuthorizeHandle, type startAuthorize } from '../rclone/authorize.ts';
import { type ConfigQuestion, RcloneClient, RcloneError } from '../rclone/client.ts';
import { TEST_CLIENT } from '../rclone/test-google.test-helper.ts';
import { ResticClient } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { restorePlaces } from '../restore/destination.ts';
import { ReadGate } from '../restore/gate.ts';
import { PreviewStore } from '../restore/previews.ts';
import { RunEvents } from '../runs/events.ts';
import { RunQueue } from '../runs/queue.ts';
import { cleanUpHeldBack, locksSuspect, type RunnerDeps } from '../runs/runner.ts';
import { createEmergencyKeyPutBack } from '../secrets/put-back.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { AccountStore } from '../store/account.ts';
import { ContainerStore } from '../store/containers.ts';
import { LegacyAreaStore } from '../store/legacy-areas.test-helper.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SessionStore } from '../store/sessions.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetKindStore } from '../store/target-kinds.ts';
import { TargetStore } from '../store/targets.ts';
import { GoogleSignIns } from '../targets/google-signins.ts';
import { OneDriveSignIns } from '../targets/onedrive-signins.ts';
import { TargetService } from '../targets/service.ts';
import { type AppDeps, REQUEST_HEADER, buildApp } from './app.ts';

export interface TestApp {
  app: FastifyInstance;
  accounts: AccountStore;
  sessions: SessionStore;
  ipThrottle: LoginThrottle;
  globalThrottle: LoginThrottle;
  secrets: SecretStore;
  settings: SettingsStore;
  targets: TargetStore;
  /** Schedule and numbers per target and kind (Etappe 9): the store the routes use. */
  targetKinds: TargetKindStore;
  areas: LegacyAreaStore;
  items: ItemStore;
  pairs: PairStore;
  events: RunEvents;
  runs: RunStore;
  queue: RunQueue;
  targetService: TargetService;
  /** The sign-ins at Microsoft the routes use: made with the stand-in for rclone authorize (F21), never the real one. */
  signIns: OneDriveSignIns;
  /** What the stand-in handed out: the handles of the sign-ins started so far, oldest first. */
  standIn: StandInAuthorize;
  /** The owner's Google client, in <configDir>/secrets/google-client.json as in the app. */
  googleClients: GoogleClientStore;
  /** The sign-ins at Google the routes use: made with the stand-in for Google (`google`), never the real one. */
  googleSignIns: GoogleSignIns;
  /** The stand-in for Google's sign-in that the sign-ins and the check of the client ask. */
  google: StandInGoogle;
  /** The stand-in for Docker; null without `docker` in the options. */
  fakeDocker: FakeDocker | null;
  /** The containers the routes and the catalog use; null without `docker`. */
  containers: ContainerStore | null;
  /** The catalog of the containers; null without `docker`. */
  dockerCatalog: DockerCatalog | null;
  /** The crash list of the runs. */
  stoppedUnits: StoppedUnitStore;
  /** The service „Wiederherstellen" the routes and nothing else use. */
  restore: RestoreService;
  /** The gate of each target for readers, shared by the routes and the queue. */
  gate: ReadGate;
  /** The previews of the old place, by previewId. */
  previews: PreviewStore;
  /** The app's data folder: database, secrets, restic's cache. */
  configDir: string;
  /** Where targets may live; holds `sharesRoot`, as /mnt holds /mnt/user. */
  dataRoot: string;
  /** Where the shares live. */
  sharesRoot: string;
  /** Every line the app logged. */
  lines: string[];
  /** Stops the queue, closes the app and the database and removes the temp folder. */
  close(): Promise<void>;
}

/** Docker as the stand-in: its containers (a function gets the roots of the app, for mounts that lie in them) and the app's own. */
export interface StandInDocker {
  containers: FakeContainerInit[] | ((roots: { dataRoot: string; sharesRoot: string }) => FakeContainerInit[]);
  ownName?: string;
}

export interface TestAppOptions extends Partial<Omit<AppDeps, 'docker'>> {
  /**
   * Docker as the stand-in: its containers (a function gets the roots of this app, for mounts that lie in them), and the
   * name of the app's own container. Without it there is no Docker in the app, as in most tests.
   */
  docker?: AppDeps['docker'] | StandInDocker;
  /**
   * Drive the real restic, found with testResticBinary(), also in the runs.
   * Without it restic is a program that does not exist: nothing looks for
   * restic, and a call that needs it fails as not installed.
   */
  restic?: boolean;
  /** The file system type of a place for a target; without it the target service asks none, as in the demo. */
  fileSystemType?: (dir: string) => Promise<number>;
  /** What the runs of the queue call instead of restic; without it the same restic as the routes without a stand-in. */
  runRestic?: RunnerDeps['restic'];
}

let resticBinary: string | undefined;

/** The access the stand-in for rclone authorize hands out for the code GOOD (made-up values). */
export const STAND_IN_TOKEN = '{"access_token":"A1","token_type":"Bearer","refresh_token":"R1","expiry":"2026-12-02T03:00:00Z"}';

/** A handle of rclone authorize that needs no program: the code GOOD gives the access, every other code is refused. */
export class StandInHandle implements AuthorizeHandle {
  readonly loginUrl: string;
  readonly state: string;
  readonly token: Promise<string>;
  /** The codes forwarded to it. */
  readonly forwards: string[] = [];
  stops = 0;
  private done = false;
  private resolveToken!: (token: string) => void;
  private rejectToken!: (err: unknown) => void;

  constructor(n: number) {
    this.state = `STATE${n}`;
    this.loginUrl = `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?state=${this.state}`;
    this.token = new Promise<string>((resolve, reject) => {
      this.resolveToken = resolve;
      this.rejectToken = reject;
    });
    this.token.catch(() => {});
  }

  forward(code: string): Promise<void> {
    this.forwards.push(code);
    if (code === 'GOOD') this.end(STAND_IN_TOKEN);
    else this.end(new AuthorizeError('code_refused', 2));
    return Promise.resolve();
  }

  stop(): Promise<void> {
    this.stops += 1;
    this.end(new AuthorizeError('cancelled'));
    return Promise.resolve();
  }

  private end(result: string | AuthorizeError): void {
    if (this.done) return;
    this.done = true;
    if (typeof result === 'string') this.resolveToken(result);
    else this.rejectToken(result);
  }
}

/** The dep startAuthorize of the sign-ins in tests (F21): no program, no port 53682. */
export class StandInAuthorize {
  readonly handles: StandInHandle[] = [];
  /** The next start fails so. */
  failNext: AuthorizeError | null = null;

  readonly start = (async (): Promise<AuthorizeHandle> => {
    const failure = this.failNext;
    this.failNext = null;
    if (failure !== null) throw failure;
    const handle = new StandInHandle(this.handles.length + 1);
    this.handles.push(handle);
    return handle;
  }) as typeof startAuthorize;
}

/** rclone's questions for the drive with the answers for one personal drive `abc123`, written into the file as rclone does. */
const standInDriveQuestions = async (file: string, state: string): Promise<ConfigQuestion> => {
  if (state === 'choose_type_done') {
    return { state: 'driveid_final', option: { name: 'config_driveid', choices: [{ value: 'abc123', help: 'OneDrive (personal)' }] }, error: '' };
  }
  if (state === 'driveid_final') return { state: 'driveid_final_end', option: null, error: '' };
  fs.appendFileSync(file, 'drive_id = abc123\ndrive_type = personal\n');
  return { state: '', option: null, error: '' };
};

/** Made-up values of the stand-in for Google, each one unmistakable in a text that is searched for it. */
export const STAND_IN_GOOGLE = {
  /** The device code of the n-th code it hands out. */
  deviceCode: (n: number) => `AH-1Dc-geheimer-geraetecode-${n}`,
  userCode: 'WDJB-MJHT',
  verificationUrl: 'https://www.google.com/device',
  access: 'geheimer-zugang-erfunden-1',
  refresh: 'geheimer-erneuerungsschluessel-erfunden-0',
};

/** An answer given in place of the stand-in: a status with a body, or an error fetch throws. */
export type GoogleAnswer = { status: number; json: unknown } | Error;

/**
 * Google's sign-in (device/code and token) in place of Node's fetch, for the sign-ins and the check of the client in the
 * tests: no socket, no address of the network is ever asked. It knows the client TEST_CLIENT (its id; secrets in
 * `secrets`) and answers as Google does (probe P3): an unknown client id 401 invalid_client „The OAuth client was not
 * found.“; `clientType` desktop „Invalid client type.“ at device/code and „This client is not allowed to use the device
 * flow.“ at token; a wrong secret 401 invalid_client; an unknown device code 400 invalid_grant (so the check of the
 * client passes); a known one `pendingPolls` times authorization_pending, then the access. Google says interval 1, the
 * shortest it can: a sign-in is finished about a second after its start.
 */
export class StandInGoogle {
  /** Every address it was handed, in order. */
  readonly urls: string[] = [];
  /** Answers in place of the stand-in for the next questions, in order, whatever they ask. */
  readonly next: GoogleAnswer[] = [];
  /** The secrets it takes for TEST_CLIENT's id. */
  readonly secrets = new Set([TEST_CLIENT.clientSecret]);
  clientType: 'tv' | 'desktop' = 'tv';
  pendingPolls = 0;
  /**
   * While set: a question for the access of a code it handed out gets its answer only once this settles, and heeds no
   * signal (the answer comes late). The check of the client asks with an invented code and is never held.
   */
  heldTokens: Promise<void> | null = null;
  private readonly codes = new Map<string, number>();

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    this.urls.push(url);
    const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
    if (this.heldTokens !== null && url.endsWith('/token') && this.codes.has(form.get('device_code') ?? '')) await this.heldTokens;
    const canned = this.next.shift();
    if (canned instanceof Error) throw canned;
    const { status, json } = canned ?? this.answer(url, form);
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  private answer(url: string, form: URLSearchParams): { status: number; json: unknown } {
    const notFound = { status: 401, json: { error: 'invalid_client', error_description: 'The OAuth client was not found.' } };
    if (form.get('client_id') !== TEST_CLIENT.clientId) return notFound;
    if (url.endsWith('/device/code')) {
      if (this.clientType === 'desktop') return { status: 401, json: { error: 'invalid_client', error_description: 'Invalid client type.' } };
      const deviceCode = STAND_IN_GOOGLE.deviceCode(this.codes.size + 1);
      this.codes.set(deviceCode, 0);
      return {
        status: 200,
        json: {
          device_code: deviceCode, user_code: STAND_IN_GOOGLE.userCode, verification_url: STAND_IN_GOOGLE.verificationUrl,
          expires_in: 1800, interval: 1,
        },
      };
    }
    if (this.clientType === 'desktop') {
      return { status: 401, json: { error: 'invalid_client', error_description: 'This client is not allowed to use the device flow.' } };
    }
    if (!this.secrets.has(form.get('client_secret') ?? '')) return { status: 401, json: { error: 'invalid_client', error_description: 'Unauthorized' } };
    const deviceCode = form.get('device_code') ?? '';
    const polls = this.codes.get(deviceCode);
    if (polls === undefined) return { status: 400, json: { error: 'invalid_grant', error_description: 'Malformed auth code.' } };
    this.codes.set(deviceCode, polls + 1);
    if (polls < this.pendingPolls) return { status: 428, json: { error: 'authorization_pending', error_description: 'Precondition Required' } };
    return {
      status: 200,
      json: {
        access_token: STAND_IN_GOOGLE.access, expires_in: 3599, refresh_token: STAND_IN_GOOGLE.refresh, scope: DRIVE_FILE_SCOPE,
        token_type: 'Bearer',
      },
    };
  }
}

/** The times of the gate in the tests: short, so that no test waits long for a read or a close. */
export const TEST_GATE_MS = { drainMs: 1000, waitMs: 1000, abortWaitMs: 1000 };

/**
 * Builds the app on a database in a fresh folder, with the real stores, the
 * secret store, restic, the target service, the run events, the real
 * overview, the service „Wiederherstellen" with its gate (short times) and
 * previews, and a real run queue on the server named `unraid` that can
 * restore, and its own data and share roots in that folder. Both throttles
 * get a standing clock, so waits do not depend on how long the test runs.
 */
export function makeApp(options: TestAppOptions = {}): TestApp {
  const { restic = false, fileSystemType, runRestic, docker: dockerGiven, ...overrides } = options;
  const dockerOption = dockerGiven !== undefined && !('catalog' in dockerGiven) ? dockerGiven : undefined;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-http-'));
  const configDir = path.join(dir, 'config');
  const dataRoot = path.join(dir, 'mnt');
  const sharesRoot = path.join(dataRoot, 'user');
  fs.mkdirSync(sharesRoot, { recursive: true });
  const db = openDatabase(configDir);
  const frozen = Date.now();
  const clock = () => frozen;
  const lines: string[] = [];
  const log = (line: string) => {
    lines.push(line);
  };
  const secrets = new SecretStore(configDir);
  const targetSecrets = new TargetSecrets(configDir);
  const standIn = new StandInAuthorize();
  const google = new StandInGoogle();
  const googleClients = new GoogleClientStore(path.join(configDir, 'secrets', 'google-client.json'));
  const rcloneDir = path.join(configDir, 'cache', 'rclone');
  const targets = new TargetStore(db);
  const areas = new LegacyAreaStore(db);
  const client = new ResticClient({
    binary: restic ? (resticBinary ??= testResticBinary()) : path.join(dir, 'restic-gibt-es-nicht'),
    cacheDir: path.join(configDir, 'cache'),
    log,
  });
  const gate = new ReadGate({
    ...TEST_GATE_MS,
    // Asked only once the app runs: the store the test passed, if it passed one.
    readsPerTarget: (id) => READS_PER_TARGET[given.targets.get(id)?.kind ?? 'local'],
    log,
  });
  const given: Omit<AppDeps, 'overview' | 'queue' | 'restore'> & Partial<AppDeps> = {
    version: '0.1.0',
    demo: false,
    // No code asked for, so the tests create the account as before; the code's own tests pass one.
    setupCode: null,
    trustProxy: false,
    hostName: null,
    allowedHosts: [],
    accounts: new AccountStore(db),
    sessions: new SessionStore(db),
    ipThrottle: new LoginThrottle(PER_IP, clock),
    globalThrottle: new LoginThrottle(GLOBAL, clock),
    secrets,
    settings: new SettingsStore(db),
    targets,
    // Etappe 9: as main.ts builds it, over the same database.
    targetKinds: new TargetKindStore(db),
    areas,
    items: new ItemStore(db),
    pairs: new PairStore(db),
    events: new RunEvents(),
    runs: new RunStore(db),
    targetService: new TargetService({
      targets, secrets, restic: client, dataRoot, configDir, fileSystemType, limits: overrides.limits, log,
      // Stand-ins: rclone is a program that does not exist, and ssh-keyscan finds no server.
      rclone: new RcloneClient({ binary: path.join(dir, 'rclone-gibt-es-nicht'), cacheDir: rcloneDir, log }),
      targetSecrets,
      scanHostKeys: async () => {
        throw new RcloneError('ssh-keyscan', 'not_found', 1, '');
      },
    }),
    // The stand-in for rclone authorize and for rclone's questions for the drive; the folders under secrets/tmp are real.
    oneDriveSignIns: new OneDriveSignIns({
      rclone: { configUpdate: standInDriveQuestions } as unknown as RcloneClient,
      binary: path.join(dir, 'rclone-gibt-es-nicht'), cacheDir: rcloneDir, targetSecrets, log, startAuthorize: standIn.start,
    }),
    googleClients,
    // The stand-in for Google's sign-in; the folders under secrets/tmp are real. Google's own pause (interval 1) counts.
    googleSignIns: new GoogleSignIns({
      clients: googleClients, targetSecrets, fetchImpl: google.fetch, log,
      times: { signInMs: 60_000, keepMs: 60_000, pollMinMs: 0, slowDownMs: 0 },
    }),
    googleFetch: google.fetch,
    resticClient: client,
    gate,
    previews: new PreviewStore(PREVIEW_VALID_MS),
    serverName: 'unraid',
    fileSystemType,
    dataRoot,
    sharesRoot,
    webDir: null,
    logger: log,
    // „Schlüssel vom Ausdruck zurücklegen" (Etappe 8) as main.ts builds it: the same stores, restic and limits.
    emergencyKeyPutBack: createEmergencyKeyPutBack({
      targets, secrets, restic: client, access: (target) => given.targetService.access(target), targetSecrets,
      limits: overrides.limits, log,
      nasReachable: async (target, signal) => (await given.targetService.check(target.id, signal)).reachable,
    }),
    ...overrides,
    ...(dockerGiven !== undefined && 'catalog' in dockerGiven ? { docker: dockerGiven } : {}),
  };
  const stoppedUnits = new StoppedUnitStore(db);
  let fakeDocker: FakeDocker | null = null;
  let containers: ContainerStore | null = null;
  if (dockerOption !== undefined) {
    const roots = { dataRoot: given.dataRoot, sharesRoot: given.sharesRoot };
    const inits = typeof dockerOption.containers === 'function' ? dockerOption.containers(roots) : dockerOption.containers;
    fakeDocker = new FakeDocker({ containers: inits, ownName: dockerOption.ownName, stoppedUnits });
    containers = new ContainerStore(db);
    given.docker = {
      containers,
      catalog: new DockerCatalog({
        engine: fakeDocker, containers, items: given.items, dataRoot: given.dataRoot, templatesDir: path.join(dir, 'templates-user'),
        // The data folder of the app and the places of the targets on disk are marked, as main.ts marks them.
        marked: () => [configDir, ...given.targets.list().flatMap((target) => (target.location === null ? [] : [target.location]))],
        settings: given.settings,
      }),
    };
  }
  // Built from what the test passed, so the overview, the runs and the restore use the same stores and roots as the routes.
  const queue =
    given.queue ??
    new RunQueue({
      items: given.items, pairs: given.pairs, targets: given.targets, runs: given.runs,
      targetService: given.targetService, restic: runRestic ?? client,
      serverName: given.serverName, configDir, sharesRoot: given.sharesRoot, events: given.events, log,
      // Etappe 9 (R16): as main.ts gives it, the same store as the routes.
      targetKinds: given.targetKinds,
      // As main.ts gives it.
      shrinkExpected: given.settings,
      removeAllLocks: () => locksSuspect(given.settings, new Date()),
      cleanUpHeldBack: () => cleanUpHeldBack(given.settings, new Date()),
      limits: given.limits,
      places: restorePlaces({
        sharesRoot: given.sharesRoot, dataRoot: given.dataRoot, fileSystemType: given.fileSystemType, refuse: false,
      }),
      gate: given.gate,
      restoreRestic: client,
      docker: fakeDocker === null || containers === null ? undefined : {
        engine: fakeDocker, stoppedUnits, containers, dataRoot: given.dataRoot, metaRoot: path.join(dir, 'meta'),
        templatesDir: path.join(dir, 'templates-user'), checkTmpfs: false, log,
      },
    });
  const restore = given.restore ?? new RestoreService({
    items: given.items, pairs: given.pairs, targets: given.targets, restic: client, targetService: given.targetService,
    gate: given.gate, events: given.events, sharesRoot: given.sharesRoot, dataRoot: given.dataRoot, serverName: given.serverName, limits: given.limits,
    previews: given.previews, targetKinds: given.targetKinds,
  });
  const deps: AppDeps = { ...given, overview: given.overview ?? createRealOverview({ ...given, docker: given.docker?.catalog, notify: given.notify?.store }), queue, restore };
  const app = buildApp(deps);
  return {
    app,
    accounts: deps.accounts,
    sessions: deps.sessions,
    ipThrottle: deps.ipThrottle,
    globalThrottle: deps.globalThrottle,
    secrets: deps.secrets,
    settings: deps.settings,
    targets: deps.targets,
    targetKinds: deps.targetKinds,
    areas,
    items: deps.items,
    pairs: deps.pairs,
    events: deps.events,
    runs: deps.runs,
    queue: deps.queue,
    targetService: deps.targetService,
    signIns: deps.oneDriveSignIns,
    standIn,
    googleClients: deps.googleClients,
    googleSignIns: deps.googleSignIns,
    google,
    fakeDocker,
    containers,
    dockerCatalog: deps.docker?.catalog ?? null,
    stoppedUnits,
    restore: deps.restore,
    gate: deps.gate,
    previews: deps.previews,
    configDir,
    dataRoot: deps.dataRoot,
    sharesRoot: deps.sharesRoot,
    lines,
    async close() {
      // A run still working writes to the database; it ends first.
      await deps.queue.stop();
      await deps.oneDriveSignIns.close();
      await deps.googleSignIns.close();
      await app.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function send(
  method: 'POST' | 'PUT' | 'PATCH',
  app: FastifyInstance,
  url: string,
  body: object | undefined,
  cookie: string | undefined,
): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = { [REQUEST_HEADER]: '1' };
  if (cookie !== undefined) headers['cookie'] = cookie;
  if (body === undefined) return app.inject({ method, url, headers });
  return app.inject({ method, url, headers, payload: body });
}

/** POST with the request header. Without a body it sends no content type. */
export function post(
  app: FastifyInstance,
  url: string,
  body?: object,
  cookie?: string,
): Promise<LightMyRequestResponse> {
  return send('POST', app, url, body, cookie);
}

/** PUT with the request header. Without a body it sends no content type. */
export function put(
  app: FastifyInstance,
  url: string,
  body?: object,
  cookie?: string,
): Promise<LightMyRequestResponse> {
  return send('PUT', app, url, body, cookie);
}

/** PATCH with the request header. Without a body it sends no content type. */
export function patch(
  app: FastifyInstance,
  url: string,
  body?: object,
  cookie?: string,
): Promise<LightMyRequestResponse> {
  return send('PATCH', app, url, body, cookie);
}

/** DELETE with the request header, without a body and without a content type. */
export function del(app: FastifyInstance, url: string, cookie?: string): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = { [REQUEST_HEADER]: '1' };
  if (cookie !== undefined) headers['cookie'] = cookie;
  return app.inject({ method: 'DELETE', url, headers });
}

/** GET, with the cookie when one is given. */
export function get(app: FastifyInstance, url: string, cookie?: string): Promise<LightMyRequestResponse> {
  return app.inject({ method: 'GET', url, headers: cookie === undefined ? {} : { cookie } });
}

export function setup(app: FastifyInstance): Promise<LightMyRequestResponse> {
  return post(app, '/api/setup/account', { username: 'chef', password: 'langes-passwort-1' });
}

/** Creates the account `chef` / `langes-passwort-1` and returns the cookie of its session. */
export async function signedIn(app: FastifyInstance): Promise<string> {
  return cookieOf(await setup(app));
}

export interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * Sends one request with the target exactly as written, over a real socket.
 * inject() parses the URL first, which turns backslashes into slashes,
 * resolves dot segments and drops the scheme and host of an absolute-form
 * target. Starts the app on a free port if it is not listening yet. The
 * Host header is 127.0.0.1 unless `headers` gives another `host`.
 */
export async function rawRequest(
  app: FastifyInstance,
  method: string,
  target: string,
  headers: Record<string, string> = {},
): Promise<RawResponse> {
  if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  const { host = '127.0.0.1', ...others } = headers;
  const head = [
    `${method} ${target} HTTP/1.1`,
    `host: ${host}`,
    'connection: close',
    ...Object.entries(others).map(([name, value]) => `${name}: ${value}`),
  ];
  const text = await new Promise<string>((resolve, reject) => {
    let data = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(head.join('\r\n') + '\r\n\r\n'));
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      data += chunk;
    });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
  const end = text.indexOf('\r\n\r\n');
  const [statusLine = '', ...headerLines] = text.slice(0, end).split('\r\n');
  const parsed: Record<string, string> = {};
  for (const line of headerLines) {
    const colon = line.indexOf(':');
    parsed[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status: Number(statusLine.split(' ')[1]), headers: parsed, body: text.slice(end + 4) };
}

/** The `ub_session=<value>` pair of the response's cookie. */
export function cookieOf(res: LightMyRequestResponse): string {
  const header = res.headers['set-cookie'];
  const first = Array.isArray(header) ? header[0] : header;
  if (typeof first !== 'string') throw new Error('The response sets no cookie');
  return first.split(';', 1)[0]!;
}
