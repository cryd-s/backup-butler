import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { VmAccessState } from '../api-types.ts';
import { VirshError } from './types.ts';
import type { TempPool, VirshErrorKind, VmEngine, VmInfo, VmRunState, VolInfo, VolSpec } from './types.ts';

export interface FakeVmInit {
  uuid: string; name: string; state: VmRunState; persistent?: boolean; autostart?: boolean; managedSave?: boolean;
  /** Die Beschreibung mit Kennwörtern; describe({secure:false}) entfernt jedes Attribut passwd. */
  xml: string; snapshots?: Record<string, string>;
  /** ms nach shutdown bis 'shut off'; 'never' überhört jedes shutdown (Stur). Vorgabe 0. */
  shutdownAfterMs?: number | 'never';
  /** So viele start scheitern (VirshError failed), dann gelingt er. */
  startFails?: number;
}

export interface FakeVmOptions {
  vms: FakeVmInit[];
  /** Die Sicht des Servers: ein Pfad `/etc/libvirt/x` ist `<serverRoot>/etc/libvirt/x` (VP32). */
  serverRoot: string;
  now?: () => Date;
  access?: VmAccessState;
  requireListed?: { has(kind: 'vm', unitId: string): boolean };
  /** Like the real engine's scratchRoot (META_ROOT): when set, define, vol-download and vol-upload refuse a local file outside it. */
  scratchRoot?: string;
}

interface Entry { init: FakeVmInit; offAt: number | null }
interface FileMeta { owner: number | null; group: number | null; mode: string | null }

const ACCESS_KIND: Record<Exclude<VmAccessState, 'ok'>, VirshErrorKind> = {
  no_socket: 'no_socket', no_access: 'no_access', unreachable: 'unreachable', no_client: 'no_client',
};
const TEMP_POOL = /^ub-[0-9a-f]{8}$/;

/** Removes every attribute passwd, whatever its quotes. */
function dropPasswords(xml: string): string {
  return xml.replace(/\s+passwd\s*=\s*(?:'[^']*'|"[^"]*")/g, '');
}

/**
 * libvirt as a stand-in for tests and the demo: the same interface as the real engine, with
 * a clock from outside (`advance`), errors on order (`failNext`), calls that never answer
 * (`hangNext`) and a VM that ignores every shutdown.
 *
 * `calls` lists the changing calls and every call on a pool or a volume, not the plain reads
 * (access, list, info, state, describe, snapshots). `failNext` and `hangNext` know every op.
 */
export class FakeVm implements VmEngine {
  readonly calls: string[] = [];
  private readonly vms = new Map<string, Entry>();
  private readonly activePools = new Map<string, string>();
  private readonly fileMeta = new Map<string, FileMeta>();
  private readonly failures = new Map<string, { kind: VirshErrorKind; detail?: string }[]>();
  private readonly hangs = new Map<string, number>();
  private accessState: VmAccessState;
  private offset = 0;

  private readonly options: FakeVmOptions;

  constructor(options: FakeVmOptions) {
    this.options = options;
    this.accessState = options.access ?? 'ok';
    for (const init of options.vms) this.vms.set(init.uuid, { init: { ...init }, offAt: null });
  }

  // --- Steuerung für Tests und Demo ---

  failNext(op: string, kind: VirshErrorKind, detail?: string): void {
    const list = this.failures.get(op) ?? [];
    list.push({ kind, detail });
    this.failures.set(op, list);
  }

  hangNext(op: string): void { this.hangs.set(op, (this.hangs.get(op) ?? 0) + 1); }

  setAccess(access: VmAccessState): void { this.accessState = access; }

  set(uuid: string, change: Partial<FakeVmInit> | 'gone'): void {
    if (change === 'gone') { this.remove(uuid); return; }
    const entry = this.vms.get(uuid);
    if (!entry) throw new Error(`fake: no VM ${uuid}`);
    this.settle(entry);
    Object.assign(entry.init, change);
    if (change.state !== undefined) entry.offAt = null;
  }

  remove(uuid: string): void { this.vms.delete(uuid); }

  vm(uuid: string): FakeVmInit & { state: VmRunState } {
    const entry = this.vms.get(uuid);
    if (!entry) throw new Error(`fake: no VM ${uuid}`);
    this.settle(entry);
    return { ...entry.init, snapshots: entry.init.snapshots ? { ...entry.init.snapshots } : undefined };
  }

  /** Names of the active pools. */
  pools(): string[] { return [...this.activePools.keys()]; }

  /** A pool that was left over (a name of any kind), for the tests of `removeLeftoverPools`. */
  addPool(name: string, dir: string): TempPool {
    this.activePools.set(name, dir);
    return { name, dir };
  }

  advance(ms: number): void { this.offset += ms; }

  /** The path on the server's side of a path of the server. */
  serverPath(p: string): string {
    const rest = p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '');
    return path.join(this.options.serverRoot, ...rest.split('/').filter((part) => part !== ''));
  }

  // --- VmEngine ---

  async access(signal?: AbortSignal): Promise<VmAccessState> {
    await this.enter('access', signal, false);
    return this.accessState;
  }

  async list(signal?: AbortSignal): Promise<string[]> {
    await this.enter('list', signal, true);
    return [...this.vms.keys()].sort();
  }

  async info(uuid: string, signal?: AbortSignal): Promise<VmInfo> {
    await this.enter('info', signal, true);
    const init = this.find('info', uuid).init;
    return {
      uuid: init.uuid, name: init.name, state: init.state,
      persistent: init.persistent ?? true, autostart: init.autostart ?? false, managedSave: init.managedSave ?? false,
    };
  }

  async state(uuid: string, signal?: AbortSignal): Promise<VmRunState> {
    await this.enter('state', signal, true);
    return this.find('state', uuid).init.state;
  }

  async describe(uuid: string, options: { secure: boolean }, signal?: AbortSignal): Promise<string> {
    await this.enter('describe', signal, true);
    const xml = this.find('describe', uuid).init.xml;
    return options.secure ? xml : dropPasswords(xml);
  }

  async snapshotNames(uuid: string, signal?: AbortSignal): Promise<string[]> {
    await this.enter('snapshot-list', signal, true);
    return Object.keys(this.find('snapshot-list', uuid).init.snapshots ?? {});
  }

  async snapshotXml(uuid: string, name: string, signal?: AbortSignal): Promise<string> {
    await this.enter('snapshot-xml', signal, true);
    const xml = this.find('snapshot-xml', uuid).init.snapshots?.[name];
    if (xml === undefined) throw new VirshError('snapshot-xml', 'not_found');
    return xml;
  }

  async shutdown(uuid: string, signal?: AbortSignal): Promise<'sent' | 'not_running'> {
    this.requireOnList(uuid);
    await this.enter('shutdown', signal, true, uuid);
    const entry = this.find('shutdown', uuid);
    const { init } = entry;
    if (init.state === 'shut off' || init.state === 'crashed') return 'not_running';
    if (init.shutdownAfterMs === 'never' || init.state === 'paused' || init.state === 'pmsuspended') return 'sent';
    if (entry.offAt === null) {
      const after = init.shutdownAfterMs ?? 0;
      if (after <= 0) init.state = 'shut off';
      else entry.offAt = this.clock() + after;
    }
    return 'sent';
  }

  async destroy(uuid: string, signal?: AbortSignal): Promise<'done' | 'not_running'> {
    this.requireOnList(uuid);
    await this.enter('destroy', signal, true, uuid);
    const entry = this.find('destroy', uuid);
    if (entry.init.state === 'shut off') return 'not_running';
    entry.init.state = 'shut off';
    entry.offAt = null;
    return 'done';
  }

  async start(uuid: string, signal?: AbortSignal): Promise<'started' | 'already_running'> {
    await this.enter('start', signal, true, uuid);
    const entry = this.find('start', uuid);
    if (entry.init.state !== 'shut off' && entry.init.state !== 'crashed') return 'already_running';
    if ((entry.init.startFails ?? 0) > 0) {
      entry.init.startFails = (entry.init.startFails ?? 0) - 1;
      throw new VirshError('start', 'failed', 'internal error: the fake was told to fail');
    }
    entry.init.state = 'running';
    entry.init.managedSave = false;
    return 'started';
  }

  async define(file: string, signal?: AbortSignal): Promise<void> {
    await this.enter('define', signal, true, undefined, 'define');
    this.requireScratch('define', file);
    let xml: string;
    try { xml = fs.readFileSync(file, 'utf8'); } catch { throw new VirshError('define', 'failed', 'cannot read the file'); }
    const uuid = /<uuid>\s*([0-9a-fA-F-]{36})\s*<\/uuid>/.exec(xml)?.[1]?.toLowerCase();
    const name = /<name>([^<]*)<\/name>/.exec(xml)?.[1];
    if (!uuid || name === undefined) throw new VirshError('define', 'failed', 'the description has no name or uuid');
    const entry = this.vms.get(uuid);
    if (entry) {
      entry.init.xml = xml; entry.init.name = name; entry.init.persistent = true;
    } else {
      this.vms.set(uuid, { init: { uuid, name, state: 'shut off', persistent: true, xml }, offAt: null });
    }
  }

  async setAutostart(uuid: string, on: boolean, signal?: AbortSignal): Promise<void> {
    await this.enter('autostart', signal, true, uuid, `autostart ${uuid} ${on ? 'on' : 'off'}`);
    this.find('autostart', uuid).init.autostart = on;
  }

  async removeManagedSave(uuid: string, signal?: AbortSignal): Promise<void> {
    await this.enter('managedsave-remove', signal, true, uuid, `managedsave-remove ${uuid}`);
    this.find('managedsave-remove', uuid).init.managedSave = false;
  }

  async poolCreate(dir: string, signal?: AbortSignal): Promise<TempPool> {
    await this.enter('pool-create', signal, true, undefined, `pool-create ${dir}`);
    let isDir = false;
    try { isDir = fs.statSync(this.serverPath(dir)).isDirectory(); } catch { /* missing */ }
    if (!isDir) throw new VirshError('pool-create', 'failed', 'the target path does not exist');
    return this.newPool(dir);
  }

  async poolDefineBuild(dir: string, signal?: AbortSignal): Promise<TempPool> {
    await this.enter('pool-define-build', signal, true, undefined, `pool-define-build ${dir}`);
    fs.mkdirSync(this.serverPath(dir), { recursive: true });
    return this.newPool(dir);
  }

  async poolRemove(pool: TempPool, options: { undefine: boolean }, signal?: AbortSignal): Promise<void> {
    await this.enter('pool-remove', signal, true, undefined, `pool-remove ${pool.name}${options.undefine ? ' undefine' : ''}`);
    if (!this.activePools.delete(pool.name)) throw new VirshError('pool-remove', 'not_found');
  }

  async removeLeftoverPools(signal?: AbortSignal): Promise<number> {
    await this.enter('pool-cleanup', signal, true, undefined, 'pool-cleanup');
    let removed = 0;
    for (const name of [...this.activePools.keys()]) {
      if (TEMP_POOL.test(name)) { this.activePools.delete(name); removed += 1; }
    }
    return removed;
  }

  async volList(pool: TempPool, signal?: AbortSignal): Promise<VolInfo[]> {
    await this.enter('vol-list', signal, true, undefined, `vol-list ${pool.name}`);
    const dir = this.poolDir('vol-list', pool);
    return fs.readdirSync(dir).sort().map((name) => this.describeVol(dir, name));
  }

  async volInfo(pool: TempPool, name: string, signal?: AbortSignal): Promise<VolInfo> {
    await this.enter('vol-info', signal, true, undefined, `vol-info ${pool.name} ${name}`);
    return this.describeVol(this.poolDir('vol-info', pool), this.volName('vol-info', name));
  }

  async volDownload(pool: TempPool, name: string, toFile: string, signal?: AbortSignal): Promise<void> {
    await this.enter('vol-download', signal, true, undefined, `vol-download ${pool.name} ${name}`);
    this.requireScratch('vol-download', toFile);
    const file = this.volPath('vol-download', pool, name);
    this.requireFile('vol-download', file);
    fs.copyFileSync(file, toFile);
  }

  async volUpload(pool: TempPool, name: string, fromFile: string, signal?: AbortSignal): Promise<void> {
    await this.enter('vol-upload', signal, true, undefined, `vol-upload ${pool.name} ${name}`);
    this.requireScratch('vol-upload', fromFile);
    const file = this.volPath('vol-upload', pool, name);
    this.requireFile('vol-upload', file);
    fs.writeFileSync(file, fs.readFileSync(fromFile));
  }

  async volCreate(pool: TempPool, spec: VolSpec, signal?: AbortSignal): Promise<void> {
    await this.enter('vol-create', signal, true, undefined, `vol-create ${pool.name} ${spec.name}`);
    const file = this.volPath('vol-create', pool, spec.name);
    try { fs.writeFileSync(file, '', { flag: 'wx' }); } catch {
      throw new VirshError('vol-create', 'failed', 'the volume exists already');
    }
    this.fileMeta.set(file, { owner: spec.owner, group: spec.group, mode: spec.mode });
  }

  async volDelete(pool: TempPool, name: string, signal?: AbortSignal): Promise<void> {
    await this.enter('vol-delete', signal, true, undefined, `vol-delete ${pool.name} ${name}`);
    const file = this.volPath('vol-delete', pool, name);
    this.requireFile('vol-delete', file);
    fs.rmSync(file);
    this.fileMeta.delete(file);
  }

  // --- inside ---

  private clock(): number { return (this.options.now?.() ?? new Date()).getTime() + this.offset; }

  private settle(entry: Entry): void {
    if (entry.offAt !== null && this.clock() >= entry.offAt) {
      entry.init.state = 'shut off';
      entry.offAt = null;
    }
  }

  private requireOnList(uuid: string): void {
    const list = this.options.requireListed;
    if (list && !list.has('vm', uuid)) throw new Error('not on the crash list');
  }

  /** Records the call, then hangs, fails or throws for a lost connection, as ordered. */
  private async enter(op: string, signal: AbortSignal | undefined, needsAccess: boolean, uuid?: string, record?: string): Promise<void> {
    const recorded = record ?? (uuid !== undefined ? `${op} ${uuid}` : undefined);
    if (recorded !== undefined) this.calls.push(recorded);
    const hangs = this.hangs.get(op) ?? 0;
    if (hangs > 0) {
      this.hangs.set(op, hangs - 1);
      await new Promise<never>((_resolve, reject) => {
        if (!signal) return;
        const abort = (): void => reject(signal.reason ?? new Error('aborted'));
        if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
      });
    }
    const failure = this.failures.get(op)?.shift();
    if (failure) throw new VirshError(op, failure.kind, failure.detail);
    if (needsAccess && this.accessState !== 'ok') throw new VirshError(op, ACCESS_KIND[this.accessState]);
    for (const entry of this.vms.values()) this.settle(entry);
  }

  private find(op: string, uuid: string): Entry {
    const entry = this.vms.get(uuid);
    if (!entry) throw new VirshError(op, 'not_found');
    return entry;
  }

  private newPool(dir: string): TempPool {
    const name = `ub-${randomBytes(4).toString('hex')}`;
    this.activePools.set(name, dir);
    return { name, dir };
  }

  private poolDir(op: string, pool: TempPool): string {
    const dir = this.activePools.get(pool.name);
    if (dir === undefined) throw new VirshError(op, 'not_found');
    return this.serverPath(dir);
  }

  private volName(op: string, name: string): string {
    if (name === '' || name === '.' || name === '..' || /[\\/]/.test(name)) throw new VirshError(op, 'failed', 'bad volume name');
    return name;
  }

  private volPath(op: string, pool: TempPool, name: string): string {
    return path.join(this.poolDir(op, pool), this.volName(op, name));
  }

  /** With scratchRoot set, a local file outside it is refused as the real engine refuses it. */
  private requireScratch(op: string, file: string): void {
    const scratch = this.options.scratchRoot;
    if (scratch === undefined) return;
    const root = path.resolve(scratch);
    if (!path.isAbsolute(file) || !path.resolve(file).startsWith(root + path.sep)) throw new VirshError(op, 'failed');
  }

  private requireFile(op: string, file: string): void {
    let ok = false;
    try { ok = fs.statSync(file).isFile(); } catch { /* missing */ }
    if (!ok) throw new VirshError(op, 'not_found');
  }

  private describeVol(dir: string, name: string): VolInfo {
    const file = path.join(dir, name);
    let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch { throw new VirshError('vol-info', 'not_found'); }
    const meta = this.fileMeta.get(file);
    return {
      name,
      type: stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'other',
      sizeBytes: stat.isFile() ? stat.size : 0,
      owner: meta?.owner ?? null, group: meta?.group ?? null, mode: meta?.mode ?? null,
    };
  }
}
