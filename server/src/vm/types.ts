import type { StepCode, StepLevel, VmAccessState } from '../api-types.ts';

/** A UUID of libvirt as the app accepts it before every call: lower case only. */
export const UUID_PATTERN = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/** The states `domstate` and `dominfo` name. */
export type VmRunState = 'running' | 'idle' | 'blocked' | 'paused' | 'in shutdown' | 'shut off' | 'crashed' | 'pmsuspended' | 'no state' | 'unknown';

export interface VmInfo { uuid: string; name: string; state: VmRunState; persistent: boolean; autostart: boolean; managedSave: boolean }

export type VirshErrorKind =
  | 'no_socket' | 'no_access' | 'unreachable' | 'no_client' | 'not_found' | 'already_running' | 'not_running'
  | 'timeout' | 'failed' | 'bad_answer';

/** message ist nur `virsh <op>: <kind>`; detail bereinigt (VP4), höchstens 500 Zeichen, null ohne Text. */
export class VirshError extends Error {
  readonly op: string;
  readonly kind: VirshErrorKind;
  readonly detail: string | null;

  constructor(op: string, kind: VirshErrorKind, detail?: string | null) {
    super(`virsh ${op}: ${kind}`);
    this.name = 'VirshError';
    this.op = op;
    this.kind = kind;
    this.detail = detail ?? null;
  }
}

export interface TempPool { name: string; dir: string }
export interface VolInfo { name: string; type: 'file' | 'dir' | 'other'; sizeBytes: number; owner: number | null; group: number | null; mode: string | null }
export interface VolSpec { name: string; sizeBytes: number; owner: number | null; group: number | null; mode: string | null }

export interface VmEngine {
  access(signal?: AbortSignal): Promise<VmAccessState>;
  list(signal?: AbortSignal): Promise<string[]>;                         // UUIDs, klein
  info(uuid: string, signal?: AbortSignal): Promise<VmInfo>;            // VirshError not_found
  state(uuid: string, signal?: AbortSignal): Promise<VmRunState>;
  /** Die dauerhafte Beschreibung; secure nur für <META_ROOT>/vm/<uuid>/vm.xml. */
  describe(uuid: string, options: { secure: boolean }, signal?: AbortSignal): Promise<string>;
  snapshotNames(uuid: string, signal?: AbortSignal): Promise<string[]>;
  snapshotXml(uuid: string, name: string, signal?: AbortSignal): Promise<string>;
  shutdown(uuid: string, signal?: AbortSignal): Promise<'sent' | 'not_running'>;
  destroy(uuid: string, signal?: AbortSignal): Promise<'done' | 'not_running'>;
  start(uuid: string, signal?: AbortSignal): Promise<'started' | 'already_running'>;
  /** file: eine Datei unter META_ROOT (VP8). */
  define(file: string, signal?: AbortSignal): Promise<void>;
  setAutostart(uuid: string, on: boolean, signal?: AbortSignal): Promise<void>;
  removeManagedSave(uuid: string, signal?: AbortSignal): Promise<void>;
  /** pool-create-as ub-<8 hex> dir --target <dir>; VirshError failed, wenn der Ordner fehlt. */
  poolCreate(dir: string, signal?: AbortSignal): Promise<TempPool>;
  /** pool-define-as + pool-build + pool-start (nur Zurückspielen eines fehlenden TPM-Ordners, VD8). */
  poolDefineBuild(dir: string, signal?: AbortSignal): Promise<TempPool>;
  /** pool-destroy; mit undefine danach pool-undefine. Nie pool-delete. */
  poolRemove(pool: TempPool, options: { undefine: boolean }, signal?: AbortSignal): Promise<void>;
  /** VP5: entfernt jeden übrig gebliebenen Bereich ub-<8 hex>; Zahl der entfernten. */
  removeLeftoverPools(signal?: AbortSignal): Promise<number>;
  volList(pool: TempPool, signal?: AbortSignal): Promise<VolInfo[]>;
  volInfo(pool: TempPool, name: string, signal?: AbortSignal): Promise<VolInfo>;
  volDownload(pool: TempPool, name: string, toFile: string, signal?: AbortSignal): Promise<void>;
  volUpload(pool: TempPool, name: string, fromFile: string, signal?: AbortSignal): Promise<void>;
  /** spec als Datei unter META_ROOT (VP8). */
  volCreate(pool: TempPool, spec: VolSpec, signal?: AbortSignal): Promise<void>;
  volDelete(pool: TempPool, name: string, signal?: AbortSignal): Promise<void>;
}

/** Wohin die Halte-Schicht (Aufgabe 9) und der Wiederanlauf (Aufgabe 10) Schritte und Live-Stand schreiben. */
export interface VmHoldRecord {
  step(level: StepLevel, code: StepCode, itemName: string, data?: Record<string, string | number | null>, detail?: string | null): void;
  phase(phase: 'shutting_down' | 'starting' | null, itemName: string | null, progress?: { seconds: number; waitSeconds: number }): void;
}
