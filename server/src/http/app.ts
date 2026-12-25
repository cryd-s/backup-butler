import fastifyCookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { ApiErrorBody } from '../api-types.ts';
import type { RestoreService } from '../app-restore/service.ts';
import type { LoginThrottle } from '../auth/throttle.ts';
import type { DockerCatalog } from '../docker/catalog.ts';
import type { SetAsideDeleter } from '../docker/set-aside.ts';
import type { SuggestionCache } from '../docker/suggestions.ts';
import type { GoogleClientStore } from '../google/client-store.ts';
import type { Limits } from '../limits.ts';
import type { OverviewProvider } from '../overview/provider.ts';
import { ResticError, type ResticClient } from '../restic/client.ts';
import type { ReadGate } from '../restore/gate.ts';
import type { PreviewStore } from '../restore/previews.ts';
import type { RunEvents } from '../runs/events.ts';
import type { RunQueue } from '../runs/queue.ts';
import type { EmergencyKeyPutBack } from '../secrets/put-back.ts';
import type { SecretStore } from '../secrets/store.ts';
import type { AccountStore } from '../store/account.ts';
import type { AreaStore } from '../store/areas.ts';
import type { ContainerStore } from '../store/containers.ts';
import type { ItemStore } from '../store/items.ts';
import type { PairStore } from '../store/pairs.ts';
import type { RunStore } from '../store/runs.ts';
import type { SessionStore } from '../store/sessions.ts';
import type { SettingsStore } from '../store/settings.ts';
import type { TargetKindStore } from '../store/target-kinds.ts';
import type { TargetStore } from '../store/targets.ts';
import type { VmStore } from '../store/vms.ts';
import type { GoogleSignIns } from '../targets/google-signins.ts';
import type { OneDriveSignIns } from '../targets/onedrive-signins.ts';
import type { TargetService } from '../targets/service.ts';
import type { VmCatalog } from '../vm/catalog.ts';
import { registerAppSettingsRoutes } from './app-settings-routes.ts';
import { registerConnectRoutes } from './connect-routes.ts';
import type { ConnectService } from '../app-settings/connect.ts';
import { createPasswordCheck, registerAuthRoutes } from './auth-routes.ts';
import { registerBulkRoutes } from './bulk-routes.ts';
import { isApiRequest, registerGuards, SECURITY_HEADERS } from './guards.ts';
import { registerHostCheck } from './host-check.ts';
import { registerLangRoute } from './lang-route.ts';
import { registerHaRoutes } from './ha-routes.ts';
import { registerDockerRoutes } from './docker-routes.ts';
import { registerItemRoutes } from './item-routes.ts';
import { registerNotifyRoutes, type NotifyRouteDeps } from './notify-routes.ts';
import { registerPingRoutes, type PingRouteDeps } from './ping-routes.ts';
import { registerOverviewRoutes } from './overview-routes.ts';
import { registerRestoreRoutes } from './restore-routes.ts';
import { registerRunRoutes, type SetRepeatingTimer } from './run-routes.ts';
import { registerSettingsRoutes } from './settings-routes.ts';
import { registerSizeRoutes } from './size-routes.ts';
import type { FolderSizes } from '../sizes/service.ts';
import { registerSetupRoutes } from './setup-routes.ts';
import { isPageRequest, registerWebUi, sendPage } from './static.ts';
import { registerTargetRoutes } from './target-routes.ts';
import { registerVmRoutes } from './vm-routes.ts';

export { REQUEST_HEADER, SESSION_COOKIE } from './guards.ts';

declare module 'fastify' {
  interface FastifyContextConfig {
    /**
     * Log the route's unexpected errors by their name only, a restic error
     * with its kind: their messages can name a secret file, and restic's
     * output can quote anything.
     */
    logErrorNameOnly?: boolean;
  }
}

export interface AppDeps {
  version: string;
  demo: boolean;
  /**
   * The code creating the account asks for, written to the log at the start;
   * null: no code asked for (the demo, or there was an account at the start).
   */
  setupCode: string | null;
  trustProxy: boolean;
  /** The server's name, in lower case; null when Unraid passed none. */
  hostName: string | null;
  /** More names the app answers to, in lower case. */
  allowedHosts: string[];
  accounts: AccountStore;
  sessions: SessionStore;
  ipThrottle: LoginThrottle;
  globalThrottle: LoginThrottle;
  overview: OverviewProvider;
  secrets: SecretStore;
  settings: SettingsStore;
  targets: TargetStore;
  /** Etappe 9 (Design 2): schedule and numbers per target and kind; the same database as `targets`. */
  targetKinds: TargetKindStore;
  areas: AreaStore;
  items: ItemStore;
  /** What the backups of each folder into each target left. */
  pairs: PairStore;
  /**
   * The containers of the server (Etappe 4); without it the routes of Docker answer as if Docker were not reachable.
   * `suggestions` (4c): without it `GET /api/docker/suggestions` is 409 docker_unreachable. `setAside` (4d): without it
   * the delete of a set-aside folder is 404. The catalog gets the same cache and deleter, and the settings for the
   * journal of a whole restore, in its own deps (main.ts makes both before the catalog).
   */
  docker?: { catalog: DockerCatalog; containers: ContainerStore; suggestions?: SuggestionCache; setAside?: SetAsideDeleter };
  /**
   * The VMs of the server (Etappe 5): what libvirt says of them (the catalog) and their rows. Without it the routes of the
   * VMs answer 503 libvirt_unreachable. The overview gets the same catalog in its own deps.
   */
  vm?: { catalog: VmCatalog; vms: VmStore };
  /**
   * Whether libvirt still has the VM with this UUID (Etappe 5); a VM that is switched on and still there is not removed.
   * Without it, `vm.catalog.present` when `vm` is given; without both every VM counts as gone.
   */
  vmPresent?: (uuid: string, signal?: AbortSignal) => Promise<boolean>;
  /** What a run does right now; the overview and the live stream show it. */
  events: RunEvents;
  /** The log of runs. */
  runs: RunStore;
  /** Takes the runs; one works at a time. */
  queue: RunQueue;
  /** Starts the keep-alive timer of a live stream; setInterval unless a test says otherwise. */
  pingTimer?: SetRepeatingTimer;
  targetService: TargetService;
  /** The sign-in at Microsoft that is under way (one at a time); a target is made from a finished one. */
  oneDriveSignIns: OneDriveSignIns;
  /** The sign-in at Google that is under way (one at a time); a target is made from a finished one. */
  googleSignIns: GoogleSignIns;
  /** The owner's own Google client (secrets/google-client.json); the API names only its client id. */
  googleClients: GoogleClientStore;
  /**
   * Only a test gives it: what the check of a Google client asks in place of Node's fetch (a stand-in for Google). Without
   * it the check goes to Google's own addresses, as every sign-in does.
   */
  googleFetch?: typeof fetch;
  /**
   * Deletes the states of an entry that is removed with its backups, cleans up a target by hand, and deletes single
   * states („Stände löschen“).
   */
  resticClient: Pick<ResticClient, 'forgetAll' | 'unlock' | 'prune' | 'usedBytes' | 'snapshots' | 'listStates' | 'forgetStates'>;
  /** „Wiederherstellen“: what can be restored from where, a state's folders, the search, the preview, a download. */
  restore: RestoreService;
  /** What a preview of the old place showed, under its previewId (the same store the service fills). */
  previews: PreviewStore;
  /** The gate of each target for readers (the same one the queue and the service use). */
  gate: ReadGate;
  /** The server's name as Unraid passed it (`unraid` without one); the host name of the states comes from it. */
  serverName: string;
  /**
   * The file system type of a folder, for the rule of „Neuer Ordner“ when a restore makes its folder; without it
   * no folder counts as in memory (the demo, most tests).
   */
  fileSystemType?: (dir: string) => Promise<number>;
  /** The time limits of the routes; without it, LIMITS. */
  limits?: Limits;
  /** Where targets may live, and the root of the server's folders to pick from. */
  dataRoot: string;
  /** Where the shares live, the root of the folders to back up. */
  sharesRoot: string;
  /** The built web UI. Without it the app serves only /api. */
  webDir: string | null;
  /** Receives every line the app logs. Without it the lines go to stdout. */
  logger?: (line: string) => void;
  /** „Benachrichtigungen" (Etappe 6): the store, the secrets, the senders and the notifier; without it no route under /api/notify. */
  notify?: NotifyRouteDeps;
  /** The sign of life (Etappe 21); without it no route under /api/ping. */
  ping?: PingRouteDeps;
  /** „Vorhandenes Backup verbinden" (Etappe 7, Design 3); without it no route under /api/setup/connect, and /api/state says false. */
  connect?: ConnectService;
  /** „Schlüssel vom Ausdruck zurücklegen" (Etappe 8); ohne: die Route antwortet 404 not_found. */
  emergencyKeyPutBack?: EmergencyKeyPutBack;
  /** „Ordner auslassen" (Etappe 16): how big each folder was in the newest stored backup; without it GET /api/sizes is 404. */
  sizes?: Pick<FolderSizes, 'has' | 'ask'>;
  /** Home Assistant (Etappe 20): the integration's folder; undefined: where the repository or the image keeps it, null: none. */
  haIntegrationDir?: string | null;
}

/**
 * The headers every answer carries; an API answer is also never stored, the
 * page and the assets keep their own cache rules (static.ts).
 */
function setCommonHeaders(request: FastifyRequest, reply: FastifyReply): void {
  reply.headers(SECURITY_HEADERS);
  if (isApiRequest(request)) reply.header('cache-control', 'no-store');
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' ? status : undefined;
}

// Name and message only, on one line: no stack, nothing from the request.
function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : `kein Error-Objekt (${typeof error})`;
  return text.replace(/\s+/g, ' ');
}

/** The name only, and the kind of a restic error: never a message, never restic's output. */
function errorName(error: unknown): string {
  if (error instanceof ResticError) return `${error.name} (${error.kind})`;
  const text = error instanceof Error ? error.name : `kein Error-Objekt (${typeof error})`;
  return text.replace(/\s+/g, ' ');
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const log = deps.logger ?? ((line: string) => console.log(line));

  function handleError(error: unknown, request: FastifyRequest, reply: FastifyReply): FastifyReply {
    const status = statusOf(error);
    if (status !== undefined && status >= 400 && status < 500) {
      // Not logged: the parser's message can quote the body.
      if (!isApiRequest(request)) {
        // The file handling: a refused path (403), a range it cannot serve (416).
        return reply.code(status).send();
      }
      // Malformed JSON, an empty or oversized body, an unknown content type.
      return reply.code(400).send({ error: { code: 'invalid_input' } } satisfies ApiErrorBody);
    }
    const route = request.routeOptions;
    log(
      route.config?.logErrorNameOnly === true
        ? `Unerwarteter Fehler bei ${String(route.method)} ${route.url}: ${errorName(error)}`
        : `Unerwarteter Fehler: ${describeError(error)}`,
    );
    return reply.code(500).send({ error: { code: 'internal_error' } } satisfies ApiErrorBody);
  }

  // Fastify's own logger stays off, so there is no request logging that
  // could carry cookies, tokens or bodies. The app logs its few lines itself.
  const app = Fastify({
    logger: false,
    // Only the directly connected peer, the one proxy, is trusted: the client
    // is the last address it appended to x-forwarded-for, whatever the client
    // itself put in front. Not `true` (that takes the leftmost, forgeable
    // entry) and not a hop count (this Fastify version reads a number as
    // "trust nothing").
    trustProxy: deps.trustProxy ? (_address: string, hop: number) => hop === 0 : false,
    // An address the router cannot decode is answered before any hook runs.
    frameworkErrors: (error, request, reply) => {
      setCommonHeaders(request, reply);
      handleError(error, request, reply);
    },
  });

  // First of all hooks, so that every answer carries the headers, also the
  // guards' refusals and the error handler's answers.
  app.addHook('onRequest', async (request, reply) => {
    setCommonHeaders(request, reply);
  });

  // Right after them and before everything else: a request for a name the
  // app does not know never reaches the session, a body or a route.
  registerHostCheck(app, deps, log);

  // Set before the routes, so a route's own error handler falls back to it.
  app.setErrorHandler(handleError);

  // Registered first: its onRequest hook parses cookies before the guards run.
  app.register(fastifyCookie);
  registerGuards(app, deps.sessions);

  app.get('/api/health', async () => ({ ok: true, version: deps.version }));
  // One check of the account password, with one throttle, for the login, the emergency key and deleting states.
  const checkPassword = createPasswordCheck(deps, log);
  registerAuthRoutes(app, deps, log, checkPassword);
  registerSetupRoutes(app, deps, log, checkPassword);
  registerTargetRoutes(app, deps, log);
  // „Hier weiter sichern" and „Der alte Server ist aus" (Etappe 7, Design 2.9, P5).
  registerAppSettingsRoutes(app, deps, log);
  // „Vorhandenes Backup verbinden" and its hint (Etappe 7, Design 3, P10).
  if (deps.connect !== undefined) registerConnectRoutes(app, deps.connect);
  // The removal of a VM asks the catalog whether libvirt still has it, unless the deps name their own way to ask.
  const vm = deps.vm;
  registerItemRoutes(
    app, deps.vmPresent === undefined && vm !== undefined ? { ...deps, vmPresent: (uuid, signal) => vm.catalog.present(uuid, signal) } : deps, log,
  );
  registerDockerRoutes(app, deps, log);
  registerVmRoutes(app, deps);
  registerBulkRoutes(app, deps, log);
  registerSettingsRoutes(app, deps);
  registerOverviewRoutes(app, deps);
  registerHaRoutes(app, deps);
  registerRunRoutes(app, deps, log);
  registerSizeRoutes(app, deps);
  // The same check of the password: a wrong one when deleting states counts in the throttle of the login.
  registerRestoreRoutes(app, deps, log, checkPassword);
  const notify = deps.notify;
  if (notify !== undefined) registerNotifyRoutes(app, { ...deps, notify }, log);
  const ping = deps.ping;
  if (ping !== undefined) registerPingRoutes(app, { ...deps, ping });

  // Before the static files and the page fallback: the page asks it for its language, without a session.
  registerLangRoute(app, deps);
  if (deps.webDir !== null) registerWebUi(app, deps.webDir);

  // Under /api/ the guards have already answered: 401 without a session, 404 with one.
  app.setNotFoundHandler((request, reply) => {
    if (deps.webDir !== null && isPageRequest(request)) return sendPage(reply);
    return reply.code(404).send({ error: { code: 'not_found' } } satisfies ApiErrorBody);
  });

  return app;
}
