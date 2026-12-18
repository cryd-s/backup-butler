import type { SuggestionView } from '../api-types.ts';
import { limitSignal, SUGGESTIONS_PARALLEL, TimeLimitError, type DockerLimits } from '../limits.ts';
import type { ContainerStore } from '../store/containers.ts';
import { accessStateOfError, type DockerEngine } from './engine.ts';
import { findCircle } from './groups.ts';
import { DockerError, type ContainerDescription, type ContainerSummary, type InspectResult } from './types.ts';

// Suggestions „A braucht B" (Design 5, P42–P44). The descriptions of all containers are read in memory only: no value
// of an environment variable, no start command, no label value ever leaves this file. What leaves it is a
// SuggestionView: two container names, the NAME of a variable, a port number, and the kind of sign. The memory of
// SuggestionCache holds only such views; a log line holds only counts and the kind and status of a DockerError.

export interface SuggestionInput { name: string; description: ContainerDescription; ports: number[]; own: boolean }

/** The signs in the order of the table of Design 5: the first of a pair is the one shown (P44). */
const REASONS: readonly SuggestionView['reason'][] = ['env', 'cmd', 'port', 'network', 'compose'];
/** A variable whose name holds one of these (any case) is never read (ED21). */
const SECRET_WORDS: readonly string[] = ['PASS', 'SECRET', 'TOKEN', 'KEY', 'PWD', 'CREDENTIAL', 'AUTH'];
/** Design 5: a value is cut at `,;= :/@?&"'` and white space. */
const NAME_SEPARATORS = /[,;= :/@?&"'\s]+/;
/** The same without `:`, so that `<address>:<port>` stays one piece. */
const ADDRESS_SEPARATORS = /[,;= /@?&"'\s]+/;
const ADDRESS_WITH_PORT = /^(.+):(\d{1,5})$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
/** Only a variable with a plain name is read: its name is the one thing a suggestion may show of it. */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const HOST_NAME = /^[a-z0-9][a-z0-9.-]{0,252}$/;
const PROJECT = 'com.docker.compose.project';
const SERVICE = 'com.docker.compose.service';
const DEPENDS_ON = 'com.docker.compose.depends_on';

/** True when the variable's name says it holds a secret (ED21): such a variable is never searched. */
export function isSecretName(variable: string): boolean {
  const upper = variable.toUpperCase();
  return SECRET_WORDS.some((word) => upper.includes(word));
}

/**
 * The ports a container publishes on the server (Design 5: `NetworkSettings.Ports` of the Engine-API body, the
 * `HostPort` of each binding). A stopped container has none there: then its configured bindings
 * (`HostConfig.PortBindings`) count. A container in the host's network has no bindings; its own ports are the server's.
 */
export function publishedPorts(json: unknown): number[] {
  if (!isObject(json)) return [];
  const host = isObject(json.HostConfig) ? json.HostConfig : {};
  const network = isObject(json.NetworkSettings) ? json.NetworkSettings : {};
  const ports = new Set<number>();
  const take = (bound: unknown) => {
    if (!isObject(bound)) return;
    for (const bindings of Object.values(bound)) {
      if (!Array.isArray(bindings)) continue;
      for (const binding of bindings) if (isObject(binding)) addPort(ports, binding.HostPort);
    }
  };
  take(network.Ports);
  if (ports.size === 0) take(host.PortBindings);
  if (host.NetworkMode === 'host' && isObject(json.Config) && isObject(json.Config.ExposedPorts)) {
    for (const key of Object.keys(json.Config.ExposedPorts)) addPort(ports, key.split('/')[0]);
  }
  return [...ports].sort((a, b) => a - b);
}

/** Rein. Jeder Vorschlag A braucht B nach Design 5 und P44 (ohne die Filter der Datenbank). Nie ein Wert. */
export function suggestionsOf(containers: readonly SuggestionInput[], addresses: { hostNames: readonly string[] }): SuggestionView[] {
  const byName = new Map<string, SuggestionInput[]>();
  const byPort = new Map<number, SuggestionInput[]>();
  for (const container of containers) {
    const key = container.name.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), container]);
    for (const port of new Set(container.ports)) byPort.set(port, [...(byPort.get(port) ?? []), container]);
  }
  const hostNames = new Set(addresses.hostNames.map((name) => name.toLowerCase()));
  const compose = composeNeeds(containers);
  const views: SuggestionView[] = [];

  for (const a of containers) {
    if (a.own) continue;
    /** The index in `views` of each sign of A, by B and the kind of sign. */
    const found = new Map<string, number>();
    const add = (b: SuggestionInput, view: SuggestionView) => {
      if (b === a || b.own) return;
      const key = `${b.name}\n${view.reason}`;
      const at = found.get(key);
      if (at === undefined) {
        found.set(key, views.length);
        views.push(view);
        return;
      }
      // I5: of two variables that name B, one whose name says it holds an address is the sign (and the stronger one).
      const there = views[at];
      if (view.reason === 'env' && there !== undefined && !addressLike(there.variable) && addressLike(view.variable)) views[at] = view;
    };
    const variables = searchable(a.description.env);

    // 1. The name of B in a variable of A.
    for (const { variable, value } of variables) {
      for (const b of namedIn(value, byName)) add(b, { name: a.name, needs: b.name, reason: 'env', variable });
    }
    // 2. The name of B in the start command of A, after its program (M6: `postgres -c …` names no container postgres).
    for (const part of [...a.description.cmd.slice(1), ...a.description.entrypoint.slice(1)]) {
      for (const b of namedIn(part, byName)) add(b, { name: a.name, needs: b.name, reason: 'cmd' });
    }
    // 3. An address of the server with a port that exactly one container publishes.
    for (const { value } of variables) {
      for (const piece of value.split(ADDRESS_SEPARATORS)) {
        const match = ADDRESS_WITH_PORT.exec(piece);
        if (match === null || !isServerAddress(match[1] ?? '', hostNames)) continue;
        const port = Number(match[2]);
        const publishers = byPort.get(port) ?? [];
        const b = publishers[0];
        if (publishers.length === 1 && b !== undefined) add(b, { name: a.name, needs: b.name, reason: 'port', port });
      }
    }
    // 4. The network stack of B.
    for (const b of networkOf(a, containers)) add(b, { name: a.name, needs: b.name, reason: 'network' });
    // 5. The same Docker Compose project.
    for (const b of compose.get(a) ?? []) add(b, { name: a.name, needs: b.name, reason: 'compose' });
  }
  return views;
}

/** I5: a variable whose name holds one of these (any case) names an address: the one who connects is the one who needs. */
const ADDRESS_WORDS: readonly string[] = ['HOST', 'SERVER', 'ADDR', 'URL', 'URI'];

function addressLike(variable: string | undefined): boolean {
  const upper = (variable ?? '').toUpperCase();
  return ADDRESS_WORDS.some((word) => upper.includes(word));
}

/**
 * I5: how strong a sign tells the direction. 3: the network of B (container:…). From a variable: 2 when it names an
 * address (a variable named like one, or an address of the server with a port), 1 otherwise. 0: a sign that is not
 * weighed against another (start command, Compose).
 */
function strengthOf(view: SuggestionView): number {
  if (view.reason === 'network') return 3;
  if (view.reason === 'port') return 2;
  if (view.reason === 'env') return addressLike(view.variable) ? 2 : 1;
  return 0;
}

/** Die Filter von P44 gegen die Datenbank: Zeilen, schon braucht, abgelehnt, Kreis; von zwei offenen Richtungen die stärkere (I5). */
export function openSuggestions(
  raw: readonly SuggestionView[],
  store: Pick<ContainerStore, 'byName' | 'needPairs' | 'refusedPairs' | 'needs'>,
): SuggestionView[] {
  // One per pair, with the first reason of the table; the strength of a pair is that of its strongest sign.
  const best = new Map<string, SuggestionView>();
  const strength = new Map<string, number>();
  for (const view of raw) {
    const key = `${view.name}\n${view.needs}`;
    const there = best.get(key);
    if (there === undefined || REASONS.indexOf(view.reason) < REASONS.indexOf(there.reason)) best.set(key, view);
    strength.set(key, Math.max(strength.get(key) ?? 0, strengthOf(view)));
  }
  const needs = store.needPairs();
  const refused = store.refusedPairs();
  const open: SuggestionView[] = [];
  for (const [key, view] of best) {
    if (view.name === view.needs || needs.has(key) || refused.has(key)) continue;
    const a = store.byName(view.name);
    const b = store.byName(view.needs);
    if (a === null && b === null) continue;
    // A needing B closes a circle when B already reaches A over „braucht".
    if (a !== null && b !== null && findCircle((id) => store.needs(id), a.id, b.id) !== null) continue;
    open.push(copyView(view));
  }
  // I5: when both directions of a pair are open, only the stronger stays; when neither is stronger, both stay. (A sign
  // that is not weighed, 0, is never stronger nor weaker.)
  const openKeys = new Set(open.map((view) => `${view.name}\n${view.needs}`));
  const kept = open.filter((view) => {
    const reverse = `${view.needs}\n${view.name}`;
    if (!openKeys.has(reverse)) return true;
    const mine = strength.get(`${view.name}\n${view.needs}`) ?? 0;
    const theirs = strength.get(reverse) ?? 0;
    return mine === 0 || theirs === 0 || mine >= theirs;
  });
  return kept.sort((x, y) => x.name.localeCompare(y.name, 'de') || x.needs.localeCompare(y.needs, 'de'));
}

export class SuggestionCache {
  private readonly deps: { engine: DockerEngine; limits: DockerLimits; hostNames: () => string[]; log: (line: string) => void; now: () => Date };
  /** Only views, the time they were made and the number of the refresh that made them: never a description. */
  private memory: { at: number; run: number; views: SuggestionView[] } | null = null;
  /** When the overview last started a refresh in the background. */
  private triedAt: number | null = null;
  /** Refreshes under way (fresh of a route and the background one). */
  private running = 0;
  /** The number of the last refresh started; a refresh started earlier never replaces the memory of a later one. */
  private started = 0;
  /** The host name of the last request that asked (P43), only here in memory. */
  private host: string | null = null;

  constructor(deps: { engine: DockerEngine; limits: DockerLimits; hostNames: () => string[]; log: (line: string) => void; now?: () => Date }) {
    this.deps = { ...deps, now: deps.now ?? (() => new Date()) };
  }

  /** Frisch: liest alle Beschreibungen (SUGGESTIONS_PARALLEL gleichzeitig), ersetzt den Speicher. Wirft DockerError bei Zugang nicht ok. */
  async fresh(signal: AbortSignal): Promise<SuggestionView[]> {
    this.running += 1;
    this.started += 1;
    const run = this.started;
    try {
      const found = await this.compute(signal);
      let views = found.views;
      if (found.unread.size > 0) {
        // A container whose description could not be read keeps the suggestions it had (as the one that needs), as
        // long as the needed one is still there; its new ones (it named nothing) are not taken.
        const kept = (this.memory?.views ?? []).filter((view) => found.unread.has(view.name) && found.present.has(view.needs));
        views = [...views.filter((view) => !found.unread.has(view.name)), ...kept];
      }
      // Two refreshes at the same time: the one started later decides.
      if (this.memory === null || run > this.memory.run) {
        this.memory = { at: this.deps.now().getTime(), run, views: views.map(copyView) };
      }
      return views.map(copyView);
    } finally {
      this.running -= 1;
    }
  }

  /** Für die Übersicht: der Speicher (leer, wenn nie gerechnet); ist er alt, eine Rechnung im Hintergrund, nie wartend, nie zwei zugleich. */
  cached(): SuggestionView[] {
    const now = this.deps.now().getTime();
    const limit = this.deps.limits.suggestionsCacheMs;
    const memory = this.memory;
    const old = memory === null || now - memory.at >= limit;
    // A refresh that failed is tried again only after the same time, so that an absent Docker fills no log.
    const tried = this.triedAt !== null && now - this.triedAt < limit;
    if (old && !tried && this.running === 0) {
      this.triedAt = now;
      this.fresh(new AbortController().signal).catch((err: unknown) => {
        this.deps.log(`Docker: Vorschläge im Hintergrund nicht gerechnet (${errorKind(err)})`);
      });
    }
    return memory === null ? [] : memory.views.map(copyView);
  }

  /** The Host header of a request (P43): its name counts as an address of the server for the port sign. */
  seenHost(host: string): void {
    const name = hostNameOf(host);
    if (name !== null) this.host = name;
  }

  /** views: from what could be read; unread: names whose description could not be read; present: names in the list. */
  private async compute(signal: AbortSignal): Promise<{ views: SuggestionView[]; unread: Set<string>; present: Set<string> }> {
    const { engine, limits, log } = this.deps;
    const access = await engine.access(signal);
    if (signal.aborted) throw signal.reason;
    if (access.state !== 'ok') throw new DockerError('suggestions', 'unreachable', null, access.state);
    let summaries: ContainerSummary[];
    try {
      summaries = await engine.list(signal);
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      // A new error: the one of the list may carry Docker's text as its detail.
      throw new DockerError('suggestions', 'unreachable', null, accessStateOfError(err));
    }
    const ownId = engine.ownId();
    if (ownId === null) throw new DockerError('suggestions', 'unreachable', null, 'own_unknown');

    // The descriptions live in this array until suggestionsOf has run; the raw text of Docker is dropped at once.
    const inputs: (SuggestionInput | null)[] = summaries.map(() => null);
    const failures: string[] = [];
    const unread = new Set<string>();
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < summaries.length) {
        const at = next;
        next += 1;
        const summary = summaries[at];
        if (summary === undefined) continue;
        let result: InspectResult | null;
        try {
          result = await engine.inspect(summary.id, limitSignal(limits.requestMs, signal));
        } catch (err) {
          if (signal.aborted) throw signal.reason;
          failures.push(errorKind(err));
          unread.add(summary.name);
          // Still there (it is in the list): it can be needed, but it names nothing and publishes nothing known.
          inputs[at] = { name: summary.name, description: emptyDescription(summary), ports: [], own: summary.id === ownId };
          continue;
        }
        if (result === null) continue; // gone since the list
        inputs[at] = { name: result.description.name, description: result.description, ports: portsOfRaw(result), own: result.description.id === ownId };
      }
    };
    await Promise.all(Array.from({ length: Math.min(SUGGESTIONS_PARALLEL, summaries.length) }, () => worker()));
    if (failures.length > 0) {
      log(`Docker: Vorschläge ohne ${failures.length} von ${summaries.length} Beschreibungen gerechnet (${[...new Set(failures)].join(', ')})`);
    }
    const hostNames = [...this.deps.hostNames(), ...(this.host === null ? [] : [this.host])];
    const listed = inputs.filter((input): input is SuggestionInput => input !== null);
    return { views: suggestionsOf(listed, { hostNames }), unread, present: new Set(listed.map((input) => input.name)) };
  }
}

// --- inside ---

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function addPort(ports: Set<number>, value: unknown): void {
  const port = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (Number.isInteger(port) && port > 0 && port < 65536) ports.add(port);
}

/** The variables that may be read: a plain name without a secret word, and a value. */
function searchable(env: readonly string[]): { variable: string; value: string }[] {
  const out: { variable: string; value: string }[] = [];
  for (const entry of env) {
    const at = entry.indexOf('=');
    if (at <= 0) continue;
    const variable = entry.slice(0, at);
    if (!VARIABLE_NAME.test(variable) || isSecretName(variable)) continue;
    out.push({ variable, value: entry.slice(at + 1) });
  }
  return out;
}

/** The containers whose name is a whole piece of the text (any case), or the name with a `.` after it. */
function namedIn(text: string, byName: ReadonlyMap<string, SuggestionInput[]>): SuggestionInput[] {
  const found: SuggestionInput[] = [];
  for (const piece of text.toLowerCase().split(NAME_SEPARATORS)) {
    if (piece === '') continue;
    for (const b of byName.get(piece) ?? []) if (!found.includes(b)) found.push(b);
    if (piece.endsWith('.')) for (const b of byName.get(piece.slice(0, -1)) ?? []) if (!found.includes(b)) found.push(b);
  }
  return found;
}

/**
 * Inside a container `localhost`, `127.*` and `::1` are the container itself, never the server (and `0.0.0.0` is no
 * address one connects to): they never count, whatever name the page was opened with.
 */
function isLoopback(host: string): boolean {
  const lower = host.toLowerCase().replace(/^\[|\]$/g, '');
  return lower === 'localhost' || lower.endsWith('.localhost') || /^127\./.test(lower) || lower === '::1' || lower === '0.0.0.0';
}

/** P43: a host name the server is known by, or a private IPv4 (10/8, 172.16/12, 192.168/16); never a loopback. */
function isServerAddress(host: string, hostNames: ReadonlySet<string>): boolean {
  if (isLoopback(host)) return false;
  if (hostNames.has(host.toLowerCase())) return true;
  const match = IPV4.exec(host);
  if (match === null) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  const [first = 0, second = 0] = octets;
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

/** The container whose network stack A uses: `HostConfig.NetworkMode` is `container:<name or id>`. */
function networkOf(a: SuggestionInput, containers: readonly SuggestionInput[]): SuggestionInput[] {
  const mode = a.description.networkMode;
  if (!mode.startsWith('container:')) return [];
  const target = mode.slice('container:'.length);
  if (target === '') return [];
  const lower = target.toLowerCase();
  const isIdPart = /^[0-9a-f]{12,64}$/.test(target);
  return containers.filter((b) => b.name.toLowerCase() === lower || b.description.id === target || (isIdPart && b.description.id.startsWith(target)));
}

/**
 * Compose (ED37, P44): within one project, when any member carries `com.docker.compose.depends_on`, A needs the members
 * whose service A names there; else each pair once, the one first by name needs the other.
 */
function composeNeeds(containers: readonly SuggestionInput[]): Map<SuggestionInput, SuggestionInput[]> {
  const projects = new Map<string, SuggestionInput[]>();
  for (const container of containers) {
    const project = container.description.labels[PROJECT];
    if (project === undefined || project === '') continue;
    projects.set(project, [...(projects.get(project) ?? []), container]);
  }
  const needs = new Map<SuggestionInput, SuggestionInput[]>();
  for (const members of projects.values()) {
    if (members.length < 2) continue;
    if (members.some((member) => DEPENDS_ON in member.description.labels)) {
      for (const a of members) {
        const services = servicesOf(a.description.labels[DEPENDS_ON] ?? '');
        const named = members.filter((b) => b !== a && services.includes(b.description.labels[SERVICE] ?? ''));
        if (named.length > 0) needs.set(a, named);
      }
    } else {
      const sorted = [...members].sort((x, y) => x.name.localeCompare(y.name, 'de'));
      sorted.forEach((a, at) => needs.set(a, sorted.slice(at + 1)));
    }
  }
  return needs;
}

/** `db:service_started:false,redis:service_healthy:true` → the service names. */
function servicesOf(label: string): string[] {
  return label.split(',').map((entry) => (entry.split(':')[0] ?? '').trim()).filter((service) => service !== '');
}

/** The view with exactly the fields of SuggestionView, nothing else. */
function copyView(view: SuggestionView): SuggestionView {
  const copy: SuggestionView = { name: view.name, needs: view.needs, reason: view.reason };
  if (view.variable !== undefined) copy.variable = view.variable;
  if (view.port !== undefined) copy.port = view.port;
  return copy;
}

/** The published ports from Docker's raw answer; parsed here and dropped, nothing of it kept. */
function portsOfRaw(result: InspectResult): number[] {
  try {
    return publishedPorts(JSON.parse(result.raw));
  } catch {
    return [];
  }
}

function emptyDescription(summary: ContainerSummary): ContainerDescription {
  return {
    ...summary, env: [], cmd: [], entrypoint: [], hasHealthcheck: false, health: 'none', networkMode: '', stopTimeout: null,
  };
}

/** For the log: the kind and status of a DockerError, never its detail; a time limit; else only „other". */
function errorKind(err: unknown): string {
  if (err instanceof DockerError) return err.status === null ? err.kind : `${err.kind} ${err.status}`;
  if (err instanceof TimeLimitError) return 'timed_out';
  return 'other';
}

/** The name of a Host header without its port; null for anything that is no plain host name or IPv4, and for a loopback. */
function hostNameOf(header: string): string | null {
  let text = header.trim().toLowerCase();
  if (text.startsWith('[')) return null;
  const colon = text.indexOf(':');
  if (colon >= 0) text = text.slice(0, colon);
  if (text.endsWith('.')) text = text.slice(0, -1);
  if (isLoopback(text)) return null;
  return HOST_NAME.test(text) ? text : null;
}
