// The real way to libvirt (design 1, VD1): the client `virsh` as a child process, started with execFile (never a
// shell), a fixed environment (LC_ALL=C, LANGUAGE empty), always `-c <URI>` and `-q`, a VM only by its UUID, checked
// against UUID_PATTERN before every call. Every file virsh reads or writes lies under META_ROOT and goes as a path,
// never as content. The app never calls pool-delete, undefine, vol-wipe or snapshot-delete.
//
// What virsh writes to stderr never reaches a message, a log line or a thrown text: VirshError.message is only
// `virsh <op>: <kind>`, the log gets the same line, and the text itself goes only into `detail`, scrubbed of every
// password the engine has seen in a description (VD12), then of every `passwd=` value (VP4), then cut to 500.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { VmAccessState } from '../api-types.ts';
import { DETAIL_MAX_CHARS } from '../docker/types.ts';
import { VM_DESCRIPTION_MAX_BYTES } from '../limits.ts';
import type { VmLimits } from '../limits.ts';
import { domainOf, scrub } from './domain.ts';
import { UUID_PATTERN, VirshError } from './types.ts';
import type { TempPool, VirshErrorKind, VmEngine, VmInfo, VmRunState, VolInfo, VolSpec } from './types.ts';
import { child, parseXml } from './xml.ts';
import type { XmlElement } from './xml.ts';

export interface VirshOptions {
  bin: string; binArgs: readonly string[];
  /** null: nach Socket wählen (VD2) unter runDir. */
  uri: string | null; runDir: string;
  /** META_ROOT; Dateien für vol-create unter <scratch>/vm-scratch (VP8). */
  scratchRoot: string;
  limits: VmLimits; log?: (line: string) => void;
}

/** The names of the temporary pools of the app (design 4, VP5). */
const TEMP_POOL = /^ub-[0-9a-f]{8}$/;
/** What virsh may write to stdout at most; a description has at most 1 MiB (design 2). */
const OUTPUT_MAX_BYTES = 4 * VM_DESCRIPTION_MAX_BYTES;
/** The folder under META_ROOT for the files vol-create reads (VP8). */
const SCRATCH_DIR = 'vm-scratch';

const RUN_STATES: readonly VmRunState[] = [
  'running', 'idle', 'blocked', 'paused', 'in shutdown', 'shut off', 'crashed', 'pmsuspended', 'no state', 'unknown',
];

/** Every `passwd=` value in single or double quotes, also XML-escaped, also cut off at the end of the text (VP4). */
const PASSWD_VALUE = /passwd\s*=\s*(?:'[^']*'?|"[^"]*"?|&apos;(?:(?!&apos;)[\s\S])*(?:&apos;)?|&quot;(?:(?!&quot;)[\s\S])*(?:&quot;)?)/g;

/** VP4: the collected values first, then every passwd value, then the cut to 500 characters; null without text. */
function detailOf(stderr: string, secrets: readonly string[]): string | null {
  const text = stderr.trim();
  if (text === '') return null;
  return scrub(text, secrets).replace(PASSWD_VALUE, "passwd='***'").slice(0, DETAIL_MAX_CHARS);
}

/** virsh's own frame line of a failed action, which quotes the real name of a VM (`error: Failed to start domain 'Windows 11'`). */
const FRAME_LINE = /^\s*error: Failed to [\w-]+ domain\b/;

/**
 * virsh's own line when it finds no VM for its argument, neither by UUID nor by name. virsh clears libvirt's error
 * before it prints this (tools/virsh-util.c, virshLookupDomainInternal), so libvirt's „Domain not found“ does not
 * come with it: this line alone is how a VM that is gone shows. The argument in it is the UUID the app passed.
 */
const NO_DOMAIN_LINE = /^\s*error: failed to get domain '/;

/**
 * „Not running“, as the qemu driver says it (`domain is not running`) and as libvirt's test driver says it for a
 * shutdown (`domain '<name>' not running`; the name is already left out here).
 */
const NOT_RUNNING = /\bdomain (?:'' )?(?:is )?not running\b/;

/**
 * The table of design 1, in LC_ALL=C. virsh's line „failed to get domain“ means there is no such VM. Otherwise only
 * libvirt's own lines decide: virsh's frame lines, which quote the name of the VM, are dropped first (no line left:
 * `failed`), and parts in single quotes on the remaining lines (a name, a path) are left out, so that a VM called
 * „Bob's already running PC“ cannot change what an error means.
 */
export function virshErrorKind(stderr: string): VirshErrorKind {
  const all = stderr.split('\n').filter((line) => line.trim() !== '');
  if (all.some((line) => NO_DOMAIN_LINE.test(line))) return 'not_found';
  const lines = all.filter((line) => !FRAME_LINE.test(line));
  if (lines.length === 0) return 'failed';
  const text = lines.join('\n').replace(/'[^'\n]*'/g, "''");
  const has = (part: string): boolean => text.includes(part);
  if (has('Failed to connect socket') && has('No such file or directory')) return 'no_socket';
  if (has('Failed to connect socket') && has('Connection refused')) return 'unreachable';
  if (has('Permission denied') || has('authentication')) return 'no_access';
  if (has('Domain not found') || has('no domain with matching')) return 'not_found';
  if (has('already active') || has('already running')) return 'already_running';
  if (NOT_RUNNING.test(text)) return 'not_running';
  return 'failed';
}

/** The kind of an error of one call: `already_running` only for start, `not_running` only for shutdown and destroy. */
function kindOf(op: string, stderr: string): VirshErrorKind {
  const kind = virshErrorKind(stderr);
  if (kind === 'already_running') return op === 'start' ? kind : 'failed';
  if (kind === 'not_running') return op === 'shutdown' || op === 'destroy' ? kind : 'failed';
  return kind;
}

/** VD2: libvirt-sock first, virtqemud-sock only without it; null: no socket (access no_socket). */
export function uriFor(runDir: string, exists: (p: string) => boolean): string | null {
  const dir = runDir.replace(/[\\/]+$/, '');
  for (const name of ['libvirt-sock', 'virtqemud-sock']) {
    const socket = `${dir}/${name}`;
    if (exists(socket)) return `qemu+unix:///system?socket=${socket}`;
  }
  return null;
}

/** The first word of the call, for the message and the log (a contract test may pass `"destroy <uuid>; …"`). */
function opOf(args: readonly string[]): string {
  return (args[0] ?? '').trim().split(/\s+/)[0] ?? '';
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('aborted');
}

function call(
  options: VirshOptions, args: readonly string[], timeoutMs: number, signal: AbortSignal | undefined,
  secrets: () => readonly string[],
): Promise<string> {
  const op = opOf(args);
  const fail = (kind: VirshErrorKind, stderr: string | null): VirshError => {
    options.log?.(`virsh ${op}: ${kind}`);
    return new VirshError(op, kind, stderr === null ? null : detailOf(stderr, secrets()));
  };
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  const uri = options.uri ?? uriFor(options.runDir, fs.existsSync);
  if (uri === null) return Promise.reject(fail('no_socket', null));

  return new Promise<string>((resolve, reject) => {
    let timedOut = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof execFile> | undefined;
    const onAbort = (): void => { aborted = true; child?.kill('SIGKILL'); };
    try {
      child = execFile(
        options.bin,
        [...options.binArgs, '-c', uri, '-q', ...args],
        {
          env: { ...process.env, LC_ALL: 'C', LANGUAGE: '' },
          encoding: 'utf8',
          maxBuffer: OUTPUT_MAX_BYTES,
          windowsHide: true,
          shell: false,
        },
        (err, stdout, stderr) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (aborted && signal) { reject(abortReason(signal)); return; }
          if (timedOut) { reject(fail('timeout', null)); return; }
          if (err === null) { resolve(stdout); return; }
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') { reject(fail('no_client', null)); return; }
          if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') { reject(fail('bad_answer', null)); return; }
          // An exit code other than 0 (or a start that failed otherwise): only stderr counts, never err.message,
          // which repeats the command line and the text.
          reject(fail(typeof code === 'number' ? kindOf(op, stderr) : 'failed', typeof code === 'number' ? stderr : null));
        },
      );
    } catch {
      // execFile refused its arguments before starting anything; its text would repeat them.
      reject(fail('failed', null));
      return;
    }
    timer = setTimeout(() => { timedOut = true; child?.kill('SIGKILL'); }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Ein Aufruf: execFile(bin, [...binArgs, '-c', uri, '-q', ...args]), env { ...process.env, LC_ALL: 'C', LANGUAGE: '' }, Zeitgrenze → SIGKILL, VirshError timeout. */
export function runVirsh(options: VirshOptions, args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return call(options, args, timeoutMs, signal, () => []);
}

/** The lines `Key: value` of dominfo and pool-info; the first of a key counts. */
function fieldsOf(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    if (!fields.has(key)) fields.set(key, line.slice(colon + 1).trim());
  }
  return fields;
}

function runStateOf(text: string): VmRunState {
  const state = text.trim().toLowerCase();
  return (RUN_STATES as readonly string[]).includes(state) ? state as VmRunState : 'unknown';
}

/**
 * Name, UUID, State and Persistent must be there; Autostart (virsh leaves the line out when libvirt cannot say) and
 * Managed save (virsh prints `unknown` then) count as no when missing or unknown. A state libvirt names otherwise is
 * `unknown` (VD5).
 */
export function parseDominfo(text: string): VmInfo {
  const bad = (): VirshError => new VirshError('dominfo', 'bad_answer');
  const fields = fieldsOf(text);
  const name = fields.get('Name');
  const uuid = fields.get('UUID')?.toLowerCase();
  const state = fields.get('State');
  const persistent = fields.get('Persistent');
  const autostart = fields.get('Autostart') ?? 'disable';
  const managedSaveText = fields.get('Managed save') ?? 'no';
  const managedSave = managedSaveText === 'unknown' ? 'no' : managedSaveText;
  if (name === undefined || name === '' || uuid === undefined || !UUID_PATTERN.test(uuid)) throw bad();
  if (state === undefined || state === '') throw bad();
  if (persistent !== 'yes' && persistent !== 'no') throw bad();
  if (autostart !== 'enable' && autostart !== 'disable') throw bad();
  if (managedSave !== 'yes' && managedSave !== 'no') throw bad();
  return {
    uuid, name, state: runStateOf(state),
    persistent: persistent === 'yes', autostart: autostart === 'enable', managedSave: managedSave === 'yes',
  };
}

/** The lines of a list, without empty ones. */
function linesOf(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.trim() !== '');
}

/** `list --all --uuid`: one UUID per line; empty lines are skipped, upper case is lowered, anything else dropped. */
function uuidsOf(text: string): string[] {
  const uuids = new Set<string>();
  for (const line of linesOf(text)) {
    const uuid = line.trim().toLowerCase();
    if (UUID_PATTERN.test(uuid)) uuids.add(uuid);
  }
  return [...uuids];
}

/**
 * The rows of `vol-list --details` (name, path, type, capacity, allocation). A name in a folder holds no `/`, so the
 * path starts at the first `/`; the type is the word before the two sizes at the end. A head line, if any, is skipped.
 */
function volRowsOf(text: string): { name: string; type: string }[] {
  const rows: { name: string; type: string }[] = [];
  for (const line of linesOf(text)) {
    const slash = line.indexOf('/');
    if (slash <= 0) continue;
    const name = line.slice(0, slash).trim();
    const tail = /\s(\S+)\s+(?:[\d.]+\s+\S+|-)\s+(?:[\d.]+\s+\S+|-)\s*$/.exec(line.slice(slash));
    if (name === '' || tail === null) continue;
    rows.push({ name, type: tail[1]! });
  }
  return rows;
}

/** A whole number of an element's text, or null. */
function wholeOf(el: XmlElement | null): number | null {
  const text = el?.text.trim() ?? '';
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/** VP6: size from `<capacity>`, owner, group and mode from `<target><permissions>`, missing null. */
function volInfoOf(xml: string, name: string): VolInfo {
  const bad = (): VirshError => new VirshError('vol-dumpxml', 'bad_answer');
  let root: XmlElement;
  try { root = parseXml(xml); } catch { throw bad(); }
  if (root.name !== 'volume') throw bad();
  const capacity = child(root, 'capacity');
  const unit = capacity?.attrs.unit;
  const sizeBytes = wholeOf(capacity);
  if (sizeBytes === null || (unit !== undefined && unit !== 'bytes')) throw bad();
  const target = child(root, 'target');
  const permissions = target === null ? null : child(target, 'permissions');
  const modeText = (permissions === null ? null : child(permissions, 'mode'))?.text.trim() ?? '';
  const kind = root.attrs.type;
  return {
    name,
    type: kind === 'file' ? 'file' : kind === 'dir' ? 'dir' : 'other',
    sizeBytes,
    owner: wholeOf(permissions === null ? null : child(permissions, 'owner')),
    group: wholeOf(permissions === null ? null : child(permissions, 'group')),
    mode: /^[0-7]{3,4}$/.test(modeText) ? modeText : null,
  };
}

function xmlText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** The description of a new volume for vol-create: raw, empty (allocation 0), with owner, group and mode if known. */
function volXmlOf(spec: VolSpec): string {
  const permissions = [
    spec.mode === null ? null : `      <mode>${spec.mode}</mode>`,
    spec.owner === null ? null : `      <owner>${spec.owner}</owner>`,
    spec.group === null ? null : `      <group>${spec.group}</group>`,
  ].filter((line) => line !== null);
  return [
    "<volume type='file'>",
    `  <name>${xmlText(spec.name)}</name>`,
    `  <capacity unit='bytes'>${spec.sizeBytes}</capacity>`,
    "  <allocation unit='bytes'>0</allocation>",
    '  <target>',
    "    <format type='raw'/>",
    ...(permissions.length > 0 ? ['    <permissions>', ...permissions, '    </permissions>'] : []),
    '  </target>',
    '</volume>',
    '',
  ].join('\n');
}

/** The real engine over virsh; see the head of this file. */
export class VirshEngine implements VmEngine {
  private readonly options: VirshOptions;
  /** Every password seen in a description read with --security-info, per UUID; only for scrubbing. */
  private readonly secretsByUuid = new Map<string, Set<string>>();

  constructor(options: VirshOptions) {
    this.options = options;
  }

  private readonly secrets = (): string[] => [...this.secretsByUuid.values()].flatMap((set) => [...set]);

  private run(args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
    return call(this.options, args, timeoutMs, signal, this.secrets);
  }

  private get callMs(): number { return this.options.limits.virshCallMs; }

  /** A call refused before virsh runs: `failed` without text, logged like every error. */
  private refused(op: string): VirshError {
    this.options.log?.(`virsh ${op}: failed`);
    return new VirshError(op, 'failed');
  }

  /** A text of virsh the engine cannot read: `bad_answer`, logged. */
  private parsed<T>(op: string, read: () => T): T {
    try {
      return read();
    } catch {
      this.options.log?.(`virsh ${op}: bad_answer`);
      throw new VirshError(op, 'bad_answer');
    }
  }

  /** A VM only by its UUID, checked before every call (design 1). */
  private uuid(op: string, uuid: string): string {
    if (!UUID_PATTERN.test(uuid)) throw this.refused(op);
    return uuid;
  }

  private pool(op: string, pool: TempPool): string {
    if (!TEMP_POOL.test(pool.name)) throw this.refused(op);
    return pool.name;
  }

  private vol(op: string, name: string): string {
    if (!goodVolName(name)) throw this.refused(op);
    return name;
  }

  /** A folder of the server: absolute, without `.` or `..` parts and without a line end. */
  private serverDir(op: string, dir: string): string {
    const parts = dir.split('/');
    if (!dir.startsWith('/') || /[\n\r\0]/.test(dir) || parts.some((p) => p === '.' || p === '..')) throw this.refused(op);
    return dir;
  }

  /** A file of the app that virsh reads or writes: absolute and under META_ROOT; the resolved path goes to virsh. */
  private localFile(op: string, file: string): string {
    const root = path.resolve(this.options.scratchRoot);
    const resolved = path.resolve(file);
    if (!path.isAbsolute(file) || /[\n\r\0]/.test(file) || !resolved.startsWith(root + path.sep)) throw this.refused(op);
    return resolved;
  }

  private forgetAllBut(uuids: readonly string[]): void {
    const listed = new Set(uuids);
    for (const uuid of [...this.secretsByUuid.keys()]) if (!listed.has(uuid)) this.secretsByUuid.delete(uuid);
  }

  async access(signal?: AbortSignal): Promise<VmAccessState> {
    try {
      await this.list(signal);
      return 'ok';
    } catch (err) {
      if (!(err instanceof VirshError)) throw err;
      switch (err.kind) {
        case 'no_socket': case 'no_access': case 'unreachable': case 'no_client': return err.kind;
        default: return 'unreachable';
      }
    }
  }

  async list(signal?: AbortSignal): Promise<string[]> {
    const uuids = uuidsOf(await this.run(['list', '--all', '--uuid'], this.callMs, signal));
    this.forgetAllBut(uuids);
    return uuids;
  }

  async info(uuid: string, signal?: AbortSignal): Promise<VmInfo> {
    const out = await this.run(['dominfo', this.uuid('dominfo', uuid)], this.callMs, signal);
    const info = this.parsed('dominfo', () => parseDominfo(out));
    if (info.uuid !== uuid) {
      this.options.log?.('virsh dominfo: bad_answer');
      throw new VirshError('dominfo', 'bad_answer');
    }
    return info;
  }

  async state(uuid: string, signal?: AbortSignal): Promise<VmRunState> {
    const out = await this.run(['domstate', this.uuid('domstate', uuid)], this.callMs, signal);
    const line = linesOf(out)[0];
    if (line === undefined) {
      this.options.log?.('virsh domstate: bad_answer');
      throw new VirshError('domstate', 'bad_answer');
    }
    return runStateOf(line);
  }

  async describe(uuid: string, options: { secure: boolean }, signal?: AbortSignal): Promise<string> {
    const id = this.uuid('dumpxml', uuid);
    const args = options.secure ? ['dumpxml', '--inactive', '--security-info', id] : ['dumpxml', '--inactive', id];
    const xml = await this.run(args, this.callMs, signal);
    if (options.secure) {
      try {
        const found = domainOf(xml).secrets;
        const known = this.secretsByUuid.get(uuid) ?? new Set<string>();
        for (const value of found) known.add(value);
        this.secretsByUuid.set(uuid, known);
      } catch {
        // An unreadable description gives no values; the caller finds it unreadable itself and backs nothing up.
      }
    }
    return xml;
  }

  async snapshotNames(uuid: string, signal?: AbortSignal): Promise<string[]> {
    const out = await this.run(['snapshot-list', this.uuid('snapshot-list', uuid), '--name'], this.callMs, signal);
    return linesOf(out);
  }

  async snapshotXml(uuid: string, name: string, signal?: AbortSignal): Promise<string> {
    const id = this.uuid('snapshot-dumpxml', uuid);
    if (name.trim() === '' || /[\n\r\0]/.test(name)) throw this.refused('snapshot-dumpxml');
    return this.run(['snapshot-dumpxml', id, '--snapshotname', name], this.callMs, signal);
  }

  /**
   * Before shutdown, destroy and start: dominfo must answer about exactly this UUID. virsh looks a domain up by UUID
   * and, when none has it, by NAME; so a VM named like a vanished UUID would otherwise be hit. info() throws
   * `bad_answer` for an answer about another UUID and `not_found` without a VM; that error is thrown as it is.
   */
  private async confirm(op: string, uuid: string, signal?: AbortSignal): Promise<string> {
    const id = this.uuid(op, uuid);
    await this.info(id, signal);
    return id;
  }

  async shutdown(uuid: string, signal?: AbortSignal): Promise<'sent' | 'not_running'> {
    const id = await this.confirm('shutdown', uuid, signal);
    try {
      await this.run(['shutdown', id], this.callMs, signal);
      return 'sent';
    } catch (err) {
      if (err instanceof VirshError && err.kind === 'not_running') return 'not_running';
      throw err;
    }
  }

  async destroy(uuid: string, signal?: AbortSignal): Promise<'done' | 'not_running'> {
    const id = await this.confirm('destroy', uuid, signal);
    try {
      await this.run(['destroy', id], this.options.limits.virshDestroyMs, signal);
      return 'done';
    } catch (err) {
      if (err instanceof VirshError && err.kind === 'not_running') return 'not_running';
      throw err;
    }
  }

  async start(uuid: string, signal?: AbortSignal): Promise<'started' | 'already_running'> {
    const id = await this.confirm('start', uuid, signal);
    try {
      await this.run(['start', id], this.options.limits.virshStartMs, signal);
      return 'started';
    } catch (err) {
      if (err instanceof VirshError && err.kind === 'already_running') return 'already_running';
      throw err;
    }
  }

  /** The caller's file under META_ROOT goes as a path; the engine neither copies nor reads it (VP8, VD12). */
  async define(file: string, signal?: AbortSignal): Promise<void> {
    await this.run(['define', this.localFile('define', file)], this.callMs, signal);
  }

  async setAutostart(uuid: string, on: boolean, signal?: AbortSignal): Promise<void> {
    const id = this.uuid('autostart', uuid);
    await this.run(on ? ['autostart', id] : ['autostart', '--disable', id], this.callMs, signal);
  }

  async removeManagedSave(uuid: string, signal?: AbortSignal): Promise<void> {
    await this.run(['managedsave-remove', this.uuid('managedsave-remove', uuid)], this.callMs, signal);
  }

  async poolCreate(dir: string, signal?: AbortSignal): Promise<TempPool> {
    const target = this.serverDir('pool-create-as', dir);
    const name = newPoolName();
    await this.run(['pool-create-as', name, 'dir', '--target', target], this.callMs, signal);
    return { name, dir: target };
  }

  async poolDefineBuild(dir: string, signal?: AbortSignal): Promise<TempPool> {
    const target = this.serverDir('pool-define-as', dir);
    const name = newPoolName();
    await this.run(['pool-define-as', name, 'dir', '--target', target], this.callMs, signal);
    try {
      await this.run(['pool-build', name], this.callMs, signal);
      await this.run(['pool-start', name], this.callMs, signal);
    } catch (err) {
      // The pool must not stay defined; if this fails too, removeLeftoverPools takes it at the next start (VP5).
      await this.run(['pool-undefine', name], this.callMs).catch(() => undefined);
      throw err;
    }
    return { name, dir: target };
  }

  async poolRemove(pool: TempPool, options: { undefine: boolean }, signal?: AbortSignal): Promise<void> {
    const name = this.pool('pool-destroy', pool);
    try {
      await this.run(['pool-destroy', name], this.callMs, signal);
    } catch (err) {
      // A defined pool that is not active cannot be destroyed, but is still undefined.
      if (!options.undefine || !(err instanceof VirshError) || (await this.poolInfo(name, signal)).active) throw err;
    }
    if (options.undefine) await this.run(['pool-undefine', name], this.callMs, signal);
  }

  private async poolInfo(name: string, signal?: AbortSignal): Promise<{ active: boolean; persistent: boolean }> {
    const out = await this.run(['pool-info', name], this.callMs, signal);
    return this.parsed('pool-info', () => {
      const fields = fieldsOf(out);
      const state = fields.get('State');
      const persistent = fields.get('Persistent');
      if (state === undefined || state === '' || (persistent !== 'yes' && persistent !== 'no')) throw new Error('bad');
      return { active: state !== 'inactive', persistent: persistent === 'yes' };
    });
  }

  async removeLeftoverPools(signal?: AbortSignal): Promise<number> {
    const out = await this.run(['pool-list', '--all', '--name'], this.callMs, signal);
    const names = linesOf(out).map((line) => line.trim()).filter((name) => TEMP_POOL.test(name));
    let removed = 0;
    let first: unknown = null;
    for (const name of names) {
      try {
        const info = await this.poolInfo(name, signal);
        if (info.active) await this.run(['pool-destroy', name], this.callMs, signal);
        if (info.persistent) await this.run(['pool-undefine', name], this.callMs, signal);
        removed += 1;
      } catch (err) {
        if (signal?.aborted) throw err;
        first ??= err;
      }
    }
    if (first !== null) throw first;
    return removed;
  }

  /** VP6: the list names the type; size, owner, group and mode of each file come from vol-dumpxml. */
  async volList(pool: TempPool, signal?: AbortSignal): Promise<VolInfo[]> {
    const name = this.pool('vol-list', pool);
    const out = await this.run(['vol-list', '--pool', name, '--details'], this.callMs, signal);
    const vols: VolInfo[] = [];
    for (const row of volRowsOf(out)) {
      // A name the engine would refuse is listed as „other“ (never read), so one odd file does not hide the rest.
      if (row.type !== 'file' || !goodVolName(row.name)) {
        vols.push({ name: row.name, type: row.type === 'dir' ? 'dir' : 'other', sizeBytes: 0, owner: null, group: null, mode: null });
        continue;
      }
      vols.push(await this.volInfo(pool, row.name, signal));
    }
    return vols;
  }

  async volInfo(pool: TempPool, name: string, signal?: AbortSignal): Promise<VolInfo> {
    const args = ['vol-dumpxml', '--pool', this.pool('vol-dumpxml', pool), '--vol', this.vol('vol-dumpxml', name)];
    const xml = await this.run(args, this.callMs, signal);
    return this.parsed('vol-dumpxml', () => volInfoOf(xml, name));
  }

  /**
   * The file is made first with mode 0600, so that virsh, which opens an existing file to truncate it, keeps that
   * mode; on a failure it is removed again (a part of an NVRAM must not stay).
   */
  async volDownload(pool: TempPool, name: string, toFile: string, signal?: AbortSignal): Promise<void> {
    const poolName = this.pool('vol-download', pool);
    const vol = this.vol('vol-download', name);
    const file = this.localFile('vol-download', toFile);
    await fsp.writeFile(file, '', { mode: 0o600 });
    await fsp.chmod(file, 0o600);
    try {
      await this.run(['vol-download', '--pool', poolName, '--vol', vol, '--file', file], this.options.limits.virshTransferMs, signal);
    } catch (err) {
      await fsp.rm(file, { force: true });
      throw err;
    }
  }

  async volUpload(pool: TempPool, name: string, fromFile: string, signal?: AbortSignal): Promise<void> {
    const args = [
      'vol-upload', '--pool', this.pool('vol-upload', pool), '--vol', this.vol('vol-upload', name),
      '--file', this.localFile('vol-upload', fromFile),
    ];
    await this.run(args, this.options.limits.virshTransferMs, signal);
  }

  /** VP8: the description of the volume goes to a file under <META_ROOT>/vm-scratch (0700, 0600, wx), removed afterwards. */
  async volCreate(pool: TempPool, spec: VolSpec, signal?: AbortSignal): Promise<void> {
    const poolName = this.pool('vol-create', pool);
    this.vol('vol-create', spec.name);
    const goodId = (n: number | null): boolean => n === null || (Number.isSafeInteger(n) && n >= 0);
    if (!Number.isSafeInteger(spec.sizeBytes) || spec.sizeBytes < 0 || !goodId(spec.owner) || !goodId(spec.group)
      || (spec.mode !== null && !/^[0-7]{3,4}$/.test(spec.mode))) throw this.refused('vol-create');
    const dir = path.join(this.options.scratchRoot, SCRATCH_DIR);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsp.chmod(dir, 0o700);
    const file = path.join(dir, `${randomBytes(8).toString('hex')}.xml`);
    await fsp.writeFile(file, volXmlOf(spec), { flag: 'wx', mode: 0o600 });
    try {
      await this.run(['vol-create', '--pool', poolName, '--file', file], this.callMs, signal);
    } finally {
      await fsp.rm(file, { force: true });
    }
  }

  async volDelete(pool: TempPool, name: string, signal?: AbortSignal): Promise<void> {
    await this.run(['vol-delete', '--pool', this.pool('vol-delete', pool), '--vol', this.vol('vol-delete', name)], this.callMs, signal);
  }
}

/** The name of a volume in a folder: not empty, no `/` or `\`, not `.` or `..`, no line end, no NUL. */
function goodVolName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[\\/\n\r\0]/.test(name);
}

function newPoolName(): string {
  return `ub-${randomBytes(4).toString('hex')}`;
}
