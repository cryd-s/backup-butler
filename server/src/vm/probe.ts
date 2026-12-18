// The one-time probe against a real libvirtd (design 12, VD36; started by hand with .github/workflows/vm-probe.yml).
// It runs inside the image on a machine that is NOT the owner's server and answers what the unit tests cannot:
// U1 (root over the real socket), U2 (the real error texts), U4 (the test driver), U6 (the TPM in a description),
// U7 (snapshots), U9 (temporary pools, vol-*, owner and mode). It touches only its own VM `ub-probe` (by its own
// UUID) and its own folder, never anything else of libvirt, and it ends with 1 when a step fails, but always prints
// the whole report: a step that cannot run because an earlier one failed is `skipped`, not `failed`.
//
// The folder and the VM of the probe hold no secret, so the text of virsh may be printed in the report (first 200
// characters); this is the only place that does.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LIMITS, QCOW2_HEADER_READ_BYTES } from '../limits.ts';
import { domainOf } from './domain.ts';
import { VirshEngine, parseDominfo, runVirsh } from './engine.ts';
import type { VirshOptions } from './engine.ts';
import { chainOf, ChainError } from './qcow2.ts';
import type { TempPool } from './types.ts';
import { VirshError } from './types.ts';

// ---- the pure parts: report, comparison of owner and mode, the runner of steps ----

export type StepStatus = 'ok' | 'failed' | 'skipped';

export interface ProbeStep {
  id: string;
  /** The open questions of the design (U1, U2, ...) this step answers. */
  question: string;
  status: StepStatus;
  /** The kind of a VirshError, or `differs` / `missing` for a check of the probe itself; null when ok or skipped. */
  kind: string | null;
  detail: string | null;
  /** What the step found out, also when it is ok. */
  note: string | null;
}

export interface ProbeReport {
  version: 1;
  ok: boolean;
  steps: ProbeStep[];
  /** The raw texts of virsh, for the examples of the unit tests. */
  raw: Record<string, string>;
  /** Every error text of virsh the probe provoked: call, kind, first 500 characters. */
  errors: { call: string; kind: string; detail: string | null }[];
  facts: Record<string, string | number | boolean | null>;
}

export interface Rights { uid: number; gid: number; mode: string }

/** The differences between the rights before and after, as short texts; empty when they are the same. */
export function sameRights(before: Rights, after: Rights): string[] {
  const differences: string[] = [];
  if (before.uid !== after.uid) differences.push(`owner ${before.uid} -> ${after.uid}`);
  if (before.gid !== after.gid) differences.push(`group ${before.gid} -> ${after.gid}`);
  if (before.mode !== after.mode) differences.push(`mode ${before.mode} -> ${after.mode}`);
  return differences;
}

export interface StepResult { note?: string }

export interface StepSpec {
  id: string;
  question: string;
  /** Ids of steps that must be ok; otherwise this one is skipped. */
  needs?: readonly string[];
  run: () => Promise<StepResult | void>;
}

/** A check of the probe itself that failed (not an error of virsh). */
export class ProbeCheckError extends Error {
  readonly kind: string;
  constructor(kind: string, message: string) {
    super(message);
    this.name = 'ProbeCheckError';
    this.kind = kind;
  }
}

function oneLine(text: string, max: number): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

/** One line per step: its state, its id, its questions and what it found. */
export function stepLine(step: ProbeStep): string {
  const state = step.status === 'ok' ? 'ok     ' : step.status === 'failed' ? 'FAILED ' : 'skipped';
  const head = `${state} ${step.id} [${step.question}]`;
  if (step.status === 'ok') return step.note === null ? head : `${head}: ${step.note}`;
  if (step.status === 'skipped') return `${head}: ${step.detail ?? ''}`.trimEnd();
  const why = `kind=${step.kind ?? 'failed'}${step.detail === null ? '' : `: ${step.detail}`}`;
  return `${head}: ${why}`;
}

export function exitCodeOf(report: ProbeReport): 0 | 1 {
  return report.steps.some((step) => step.status === 'failed') ? 1 : 0;
}

export function buildReport(
  steps: ProbeStep[], extras: { raw?: Record<string, string>; errors?: ProbeReport['errors']; facts?: ProbeReport['facts'] } = {},
): ProbeReport {
  const report: ProbeReport = {
    version: 1, ok: true, steps, raw: extras.raw ?? {}, errors: extras.errors ?? [], facts: extras.facts ?? {},
  };
  report.ok = exitCodeOf(report) === 0;
  return report;
}

export function summaryLine(steps: readonly ProbeStep[]): string {
  const count = (status: StepStatus): number => steps.filter((s) => s.status === status).length;
  const failed = count('failed');
  return `${failed === 0 ? 'RESULT: ok' : 'RESULT: FAILED'} (${count('ok')} ok, ${failed} failed, ${count('skipped')} skipped)`;
}

/** Runs the steps one after the other; every one is reported when it ends. A throwing step is `failed`, never fatal. */
export async function runSteps(specs: readonly StepSpec[], write: (line: string) => void): Promise<ProbeStep[]> {
  const steps: ProbeStep[] = [];
  const status = new Map<string, StepStatus>();
  for (const spec of specs) {
    const blocked = (spec.needs ?? []).filter((id) => status.get(id) !== 'ok');
    let step: ProbeStep;
    if (blocked.length > 0) {
      step = {
        id: spec.id, question: spec.question, status: 'skipped', kind: null, detail: `needs ${blocked.join(', ')}`, note: null,
      };
    } else {
      try {
        const result = await spec.run();
        step = {
          id: spec.id, question: spec.question, status: 'ok', kind: null, detail: null,
          note: result?.note === undefined ? null : oneLine(result.note, 600),
        };
      } catch (err) {
        const kind = err instanceof VirshError || err instanceof ProbeCheckError ? err.kind : 'failed';
        const detail = err instanceof VirshError ? err.detail : err instanceof Error ? err.message : null;
        step = {
          id: spec.id, question: spec.question, status: 'failed', kind,
          detail: detail === null ? null : oneLine(detail, 500), note: null,
        };
      }
    }
    status.set(spec.id, step.status);
    steps.push(step);
    write(stepLine(step));
  }
  return steps;
}

// ---- the real probe ----

const PROBE_NAME = 'ub-probe';
/** The made-up UUID of the probe's own VM; every call that names the VM names it by this. */
const PROBE_UUID = '5d1b1f0e-0b7a-4c47-9a53-7a1c6a2e9b01';
const UNKNOWN_UUID = '00000000-0000-4000-8000-000000000000';
const PROBE_BYTES = Buffer.from('UB-PROBE-NVRAM-BYTES-0123456789abcdef-0123456789abcdef');
const SOME_OWNER = 99;
const SOME_GROUP = 100;
const TEXT_MAX = 200;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const hex8 = (): string => Math.random().toString(16).slice(2, 10).padEnd(8, '0');
const xmlText = (v: string): string => v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll("'", '&apos;');

async function rightsOf(folder: string): Promise<Rights> {
  const st = await fsp.stat(folder);
  return { uid: st.uid, gid: st.gid, mode: (st.mode & 0o7777).toString(8) };
}

/** Makes a folder with a known owner and mode (the owner only when the probe runs as root). */
async function prepareFolder(folder: string, mode: number): Promise<void> {
  await fsp.mkdir(folder, { recursive: true });
  try { await fsp.chown(folder, SOME_OWNER, SOME_GROUP); } catch { /* not root: the owner stays whoever made it */ }
  await fsp.chmod(folder, mode);
}

async function readHead(file: string): Promise<Uint8Array> {
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(QCOW2_HEADER_READ_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

type Attempt = { ok: true; out: string } | { ok: false; kind: string; text: string };

/** The texts of virsh as a note: `refused kind=<kind> "<first 200 characters>"` or `accepted`. */
function attemptNote(label: string, a: Attempt): string {
  return a.ok ? `${label}: accepted` : `${label}: refused kind=${a.kind} "${a.text}"`;
}

/** The description of the probe VM (UEFI over pflash, one raw disk, a TPM when asked). */
export function probeVmXml(dir: string, withTpm: boolean): string {
  const vm = path.join(dir, 'vm');
  return [
    "<domain type='qemu'>",
    `  <name>${PROBE_NAME}</name>`,
    `  <uuid>${PROBE_UUID}</uuid>`,
    "  <memory unit='KiB'>65536</memory>",
    '  <vcpu>1</vcpu>',
    '  <os>',
    "    <type arch='x86_64' machine='q35'>hvm</type>",
    `    <loader readonly='yes' type='pflash'>${xmlText(path.join(vm, 'ub-probe_CODE.fd'))}</loader>`,
    `    <nvram>${xmlText(path.join(vm, 'ub-probe_VARS.fd'))}</nvram>`,
    '  </os>',
    // libvirt refuses UEFI without ACPI on x86 („UEFI requires ACPI on this architecture“); Unraid's own VMs have it.
    '  <features>',
    '    <acpi/>',
    '  </features>',
    '  <devices>',
    "    <disk type='file' device='disk'>",
    "      <driver name='qemu' type='raw'/>",
    `      <source file='${xmlText(path.join(vm, 'ub-probe.img'))}'/>`,
    "      <target dev='vda' bus='virtio'/>",
    '    </disk>',
    ...(withTpm ? ["    <tpm model='tpm-crb'>", "      <backend type='emulator' version='2.0'/>", '    </tpm>'] : []),
    '  </devices>',
    '</domain>',
    '',
  ].join('\n');
}

const CHAIN_CASES: { name: string; expect: 'chain' | 'external_data' }[] = [
  { name: 'v3-empty', expect: 'chain' },
  { name: 'v2-empty', expect: 'chain' },
  { name: 'base', expect: 'chain' },
  { name: 'over-rel', expect: 'chain' },
  { name: 'over-abs', expect: 'chain' },
  { name: 'three', expect: 'chain' },
  { name: 'ext-data', expect: 'external_data' },
];

interface QemuImgInfo { filename: string; format: string; 'virtual-size': number }

/** The probe; the report is also returned (the entry prints it as JSON). */
export async function runProbeReport(options: VirshOptions & { dir: string }, write: (line: string) => void): Promise<ProbeReport> {
  const dir = path.resolve(options.dir);
  const base: VirshOptions = { ...options, scratchRoot: dir };
  const engine = new VirshEngine(base);
  const ms = options.limits.virshCallMs;
  const raw: Record<string, string> = {};
  const errors: ProbeReport['errors'] = [];
  const facts: ProbeReport['facts'] = {};
  const ownPools = new Set<string>();

  const virsh = (args: readonly string[], uri?: string): Promise<string> => runVirsh(uri === undefined ? base : { ...base, uri }, args, ms);
  const attempt = async (args: readonly string[], uri?: string): Promise<Attempt> => {
    try {
      return { ok: true, out: await virsh(args, uri) };
    } catch (err) {
      if (!(err instanceof VirshError)) throw err;
      errors.push({ call: args.join(' '), kind: err.kind, detail: err.detail });
      return { ok: false, kind: err.kind, text: oneLine(err.detail ?? '', TEXT_MAX) };
    }
  };
  const keep = async (name: string, args: readonly string[]): Promise<string> => {
    const out = await virsh(args);
    raw[name] = out.slice(0, 4000);
    return out;
  };
  const expectKind = (call: string, got: Attempt, kind: string): string => {
    if (got.ok) throw new ProbeCheckError('differs', `${call}: no error, expected ${kind}`);
    if (got.kind !== kind) throw new ProbeCheckError('differs', `${call}: kind ${got.kind}, expected ${kind}: "${got.text}"`);
    return `${call}: kind=${got.kind} "${got.text}"`;
  };

  const vmDir = path.join(dir, 'vm');
  const scratch = path.join(dir, 'scratch');
  const poolDir = path.join(dir, 'pool-existing');
  let rightsBefore: Rights | null = null;
  let pool: TempPool | null = null;
  const poolIsOurs = (p: TempPool): TempPool => { ownPools.add(p.name); return p; };

  const removeProbeVm = async (): Promise<void> => {
    const listed = (await virsh(['list', '--all', '--uuid'])).toLowerCase();
    if (!listed.includes(PROBE_UUID)) return;
    await attempt(['destroy', PROBE_UUID]);
    const flags = ['--snapshots-metadata', '--keep-nvram', '--managed-save'];
    const first = await attempt(['undefine', PROBE_UUID, ...flags, '--keep-tpm']);
    if (!first.ok) await virsh(['undefine', PROBE_UUID, ...flags]);
  };

  const steps = await runSteps([
    { id: 'connect', question: 'U1', run: async () => {
      const access = await engine.access();
      if (access !== 'ok') throw new ProbeCheckError(access, `access is ${access}`);
      facts.uid = typeof process.getuid === 'function' ? process.getuid() : null;
      const version = await attempt(['version']);
      if (version.ok) raw.version = version.out.slice(0, 1000);
      return { note: `real socket, uid ${String(facts.uid)}, no login; ${oneLine(version.ok ? version.out : 'version failed', 300)}` };
    } },
    { id: 'test_driver', question: 'U4', run: async () => {
      const out = await virsh(['list', '--all', '--uuid'], 'test:///default');
      return { note: `the test driver answers: ${oneLine(out, 80)}` };
    } },
    ...CHAIN_CASES.map((c): StepSpec => ({ id: `chain_${c.name}`, question: 'VP33', run: async () => {
      const file = path.join(dir, 'qcow2', `${c.name}.qcow2`);
      let links;
      try {
        links = await chainOf(file, 'qcow2', readHead);
      } catch (err) {
        if (err instanceof ChainError && c.expect === 'external_data' && err.reason === 'external_data') return { note: 'refused: external_data' };
        if (err instanceof ChainError) throw new ProbeCheckError('differs', `chain reader refused: ${err.reason}`);
        throw new ProbeCheckError('missing', 'file not readable');
      }
      if (c.expect !== 'chain') throw new ProbeCheckError('differs', 'expected external_data, the reader accepted the file');
      let info: QemuImgInfo[];
      try {
        info = JSON.parse(await fsp.readFile(path.join(dir, 'qcow2', `${c.name}.info.json`), 'utf8')) as QemuImgInfo[];
      } catch {
        throw new ProbeCheckError('missing', `${c.name}.info.json missing or not JSON`);
      }
      if (info.length !== links.length) throw new ProbeCheckError('differs', `${links.length} links, qemu-img says ${info.length}`);
      links.forEach((link, i) => {
        const expected = info[i]!;
        if (path.basename(link.path) !== path.basename(expected.filename) || link.format !== expected.format) {
          throw new ProbeCheckError('differs', `link ${i}: ${path.basename(link.path)} ${link.format}, qemu-img says ${path.basename(expected.filename)} ${expected.format}`);
        }
        if (link.format === 'qcow2' && link.virtualBytes !== expected['virtual-size']) {
          throw new ProbeCheckError('differs', `link ${i}: size ${String(link.virtualBytes)}, qemu-img says ${expected['virtual-size']}`);
        }
      });
      return { note: `${links.length} link(s) as qemu-img` };
    } })),
    { id: 'not_found', question: 'U2', needs: ['connect'], run: async () => {
      const got = await attempt(['dominfo', UNKNOWN_UUID]);
      return { note: expectKind('dominfo of an unknown UUID', got, 'not_found') };
    } },
    { id: 'preflight', question: 'U9', needs: ['connect'], run: async () => {
      const names = (await virsh(['list', '--all', '--name'])).split(/\r?\n/).map((n) => n.trim());
      const uuids = (await virsh(['list', '--all', '--uuid'])).toLowerCase();
      if (names.includes(PROBE_NAME) && !uuids.includes(PROBE_UUID)) {
        throw new ProbeCheckError('name_taken', `a VM named ${PROBE_NAME} exists that is not the probe's; nothing was touched`);
      }
      await removeProbeVm();
      await fsp.mkdir(vmDir, { recursive: true });
      await fsp.mkdir(scratch, { recursive: true });
      await fsp.mkdir(path.join(dir, 'define'), { recursive: true });
      for (const [file, size] of [['ub-probe.img', 1 << 20], ['ub-probe_CODE.fd', 4 << 20], ['ub-probe_VARS.fd', 4 << 20]] as const) {
        const handle = await fsp.open(path.join(vmDir, file), 'w');
        try { await handle.truncate(size); } finally { await handle.close(); }
      }
      return { note: 'no foreign VM of that name; files made' };
    } },
    { id: 'define', question: 'U1, U9', needs: ['preflight'], run: async () => {
      const file = path.join(dir, 'define', 'ub-probe.xml');
      await fsp.writeFile(file, probeVmXml(dir, false), { mode: 0o600 });
      await engine.define(file);
      const info = await engine.info(PROBE_UUID);
      raw.dominfo_off = (await virsh(['dominfo', PROBE_UUID])).slice(0, 2000);
      if (info.name !== PROBE_NAME || info.state !== 'shut off' || !info.persistent) {
        throw new ProbeCheckError('differs', `dominfo: ${info.name} ${info.state} persistent=${info.persistent}`);
      }
      return { note: 'defined, shut off, persistent' };
    } },
    { id: 'dominfo_same_uuid', question: 'U2 (engine refuses an answer about another UUID)', needs: ['define'], run: async () => {
      const info = parseDominfo(await virsh(['dominfo', PROBE_UUID]));
      if (info.uuid !== PROBE_UUID) throw new ProbeCheckError('differs', `dominfo answered about ${info.uuid}`);
      return { note: 'dominfo of the probe VM names the same UUID' };
    } },
    { id: 'describe', question: 'U2', needs: ['define'], run: async () => {
      const xml = await engine.describe(PROBE_UUID, { secure: true });
      raw.dumpxml = xml.slice(0, 4000);
      const facts2 = domainOf(xml, PROBE_UUID);
      const disk = facts2.disks[0]?.source ?? null;
      const nvram = facts2.nvram !== null && 'path' in facts2.nvram ? facts2.nvram.path : null;
      if (disk !== path.join(vmDir, 'ub-probe.img') || nvram !== path.join(vmDir, 'ub-probe_VARS.fd')) {
        throw new ProbeCheckError('differs', `disk ${String(disk)}, nvram ${String(nvram)}`);
      }
      return { note: 'dumpxml --inactive --security-info read by domainOf: disk and nvram as defined' };
    } },
    { id: 'start', question: 'U1', needs: ['define'], run: async () => {
      const result = await engine.start(PROBE_UUID);
      raw.domstate_running = (await virsh(['domstate', PROBE_UUID])).slice(0, 200);
      const state = await engine.state(PROBE_UUID);
      if (result !== 'started' || state !== 'running') throw new ProbeCheckError('differs', `start gave ${result}, state ${state}`);
      return { note: 'started, running (qemu without KVM)' };
    } },
    { id: 'start_again', question: 'U2', needs: ['start'], run: async () => {
      const got = await attempt(['start', PROBE_UUID]);
      return { note: expectKind('start of a running VM', got, 'already_running') };
    } },
    { id: 'shutdown_ignored', question: 'U1', needs: ['start'], run: async () => {
      const sent = await engine.shutdown(PROBE_UUID);
      let state = await engine.state(PROBE_UUID);
      for (let i = 0; i < 6 && state === 'running'; i += 1) {
        await sleep(1000);
        state = await engine.state(PROBE_UUID);
      }
      return { note: `shutdown ${sent}; after at most 6 s the state is "${state}" (a VM without an operating system should stay running)` };
    } },
    { id: 'destroy', question: 'U1, U2', needs: ['start'], run: async () => {
      const result = await engine.destroy(PROBE_UUID);
      const state = await engine.state(PROBE_UUID);
      if (state !== 'shut off') throw new ProbeCheckError('differs', `after destroy the state is ${state}`);
      return { note: `destroy ${result}, shut off` };
    } },
    { id: 'stopped_errors', question: 'U2', needs: ['destroy'], run: async () => {
      const shut = await attempt(['shutdown', PROBE_UUID]);
      const dest = await attempt(['destroy', PROBE_UUID]);
      return { note: `${expectKind('shutdown of a stopped VM', shut, 'not_running')}; ${expectKind('destroy of a stopped VM', dest, 'not_running')}` };
    } },
    { id: 'pool_create', question: 'U9', needs: ['connect'], run: async () => {
      await prepareFolder(poolDir, 0o2770);
      rightsBefore = await rightsOf(poolDir);
      pool = poolIsOurs(await engine.poolCreate(poolDir));
      raw.pool_info = (await virsh(['pool-info', pool.name])).slice(0, 1000);
      return { note: `transient pool on a folder with owner ${rightsBefore.uid}:${rightsBefore.gid} mode ${rightsBefore.mode}` };
    } },
    { id: 'pool_missing_dir', question: 'U9 (the app takes a failed pool-create-as as: the place is missing)', needs: ['connect'], run: async () => {
      const name = `ub-${hex8()}`;
      ownPools.add(name);
      const got = await attempt(['pool-create-as', name, 'dir', '--target', path.join(dir, 'does-not-exist')]);
      const left = (await virsh(['pool-list', '--all', '--name'])).split(/\r?\n/).map((n) => n.trim()).includes(name);
      if (got.ok) await attempt(['pool-destroy', name]);
      return { note: `${attemptNote('pool-create-as on a missing folder', got)}; pool left afterwards: ${left ? 'yes' : 'no'}` };
    } },
    { id: 'pool_second_active', question: 'U9', needs: ['pool_create'], run: async () => {
      const name = `ub-${hex8()}`;
      ownPools.add(name);
      const got = await attempt(['pool-create-as', name, 'dir', '--target', poolDir]);
      if (got.ok) await attempt(['pool-destroy', name]);
      return { note: attemptNote('second transient pool on the same folder', got) };
    } },
    { id: 'vol_create', question: 'U9', needs: ['pool_create'], run: async () => {
      if (pool === null) throw new ProbeCheckError('missing', 'no pool');
      await engine.volCreate(pool, { name: 'probe.nvram', sizeBytes: PROBE_BYTES.length, owner: SOME_OWNER, group: SOME_GROUP, mode: '0640' });
      const info = await engine.volInfo(pool, 'probe.nvram');
      const st = await fsp.stat(path.join(poolDir, 'probe.nvram'));
      const real = `${st.uid}:${st.gid} ${(st.mode & 0o7777).toString(8)}`;
      const asked = `${SOME_OWNER}:${SOME_GROUP} 640`;
      const says = `${String(info.owner)}:${String(info.group)} ${String(info.mode)}`;
      if (real !== asked || info.type !== 'file' || info.sizeBytes !== PROBE_BYTES.length) {
        throw new ProbeCheckError('differs', `asked ${asked}, the file has ${real}, vol-dumpxml says ${says}, size ${info.sizeBytes}`);
      }
      return { note: `volume with owner, group and mode as asked; vol-dumpxml says ${says}` };
    } },
    { id: 'vol_upload', question: 'U9', needs: ['vol_create'], run: async () => {
      if (pool === null) throw new ProbeCheckError('missing', 'no pool');
      await fsp.writeFile(path.join(scratch, 'up.bin'), PROBE_BYTES, { mode: 0o600 });
      await engine.volUpload(pool, 'probe.nvram', path.join(scratch, 'up.bin'));
      return { note: `${PROBE_BYTES.length} bytes uploaded` };
    } },
    { id: 'vol_download', question: 'U9', needs: ['vol_upload'], run: async () => {
      if (pool === null) throw new ProbeCheckError('missing', 'no pool');
      const file = path.join(scratch, 'down.bin');
      await engine.volDownload(pool, 'probe.nvram', file);
      const back = await fsp.readFile(file);
      if (!back.equals(PROBE_BYTES)) throw new ProbeCheckError('differs', `downloaded ${back.length} bytes that are not the uploaded ones`);
      return { note: 'the downloaded bytes are the uploaded ones' };
    } },
    { id: 'download_mode', question: 'U9 (vol-download into an existing file of mode 0600)', needs: ['vol_upload'], run: async () => {
      if (pool === null) throw new ProbeCheckError('missing', 'no pool');
      const file = path.join(scratch, 'existing.bin');
      await fsp.writeFile(file, 'old', { mode: 0o600 });
      await fsp.chmod(file, 0o600);
      const out = await attempt(['vol-download', '--pool', pool.name, '--vol', 'probe.nvram', '--file', file]);
      if (!out.ok) throw new ProbeCheckError(out.kind, out.text);
      const mode = ((await fsp.stat(file)).mode & 0o777).toString(8);
      if (mode !== '600') throw new ProbeCheckError('differs', `mode of the existing file is ${mode} afterwards, not 600`);
      return { note: 'mode stays 600' };
    } },
    { id: 'vol_list', question: 'U9, U2', needs: ['vol_create'], run: async () => {
      if (pool === null) throw new ProbeCheckError('missing', 'no pool');
      await keep('vol_list_details', ['vol-list', '--pool', pool.name, '--details']);
      const list = await engine.volList(pool);
      const found = list.find((v) => v.name === 'probe.nvram');
      if (found === undefined || found.type !== 'file') throw new ProbeCheckError('differs', 'volList does not show probe.nvram as a file');
      return { note: `volList shows probe.nvram: ${found.sizeBytes} bytes ${String(found.owner)}:${String(found.group)} ${String(found.mode)}` };
    } },
    { id: 'missing_names', question: 'U2 (texts for a volume and a pool that are not there)', needs: ['pool_create'], run: async () => {
      if (pool === null) throw new ProbeCheckError('missing', 'no pool');
      const none = path.join(scratch, 'none.bin');
      const dump = await attempt(['vol-dumpxml', '--pool', pool.name, '--vol', 'not-there.fd']);
      const down = await attempt(['vol-download', '--pool', pool.name, '--vol', 'not-there.fd', '--file', none]);
      await fsp.rm(none, { force: true });
      const info = await attempt(['pool-info', 'ub-00000000']);
      return { note: [attemptNote('vol-dumpxml', dump), attemptNote('vol-download', down), attemptNote('pool-info', info)].join('; ') };
    } },
    { id: 'vol_delete', question: 'U9', needs: ['vol_create'], run: async () => {
      if (pool === null) throw new ProbeCheckError('missing', 'no pool');
      await engine.volDelete(pool, 'probe.nvram');
      return { note: 'volume deleted' };
    } },
    { id: 'pool_remove', question: 'U9', needs: ['pool_create'], run: async () => {
      if (pool === null) throw new ProbeCheckError('missing', 'no pool');
      await engine.poolRemove(pool, { undefine: false });
      ownPools.delete(pool.name);
      return { note: 'pool destroyed' };
    } },
    { id: 'pool_rights', question: 'U9', needs: ['pool_remove'], run: async () => {
      if (rightsBefore === null) throw new ProbeCheckError('missing', 'no rights taken');
      const differences = sameRights(rightsBefore, await rightsOf(poolDir));
      if (differences.length > 0) throw new ProbeCheckError('differs', `the folder changed: ${differences.join(', ')}`);
      return { note: 'owner and mode of the folder are the same after the pool' };
    } },
    { id: 'pool_build', question: 'U9', needs: ['connect'], run: async () => {
      const target = path.join(dir, 'pool-build', 'new');
      const made = await engine.poolDefineBuild(target);
      ownPools.add(made.name);
      const st = await fsp.stat(target);
      await engine.poolRemove(made, { undefine: true });
      ownPools.delete(made.name);
      return { note: `pool-build made the missing folder: owner ${st.uid}:${st.gid} mode ${(st.mode & 0o7777).toString(8)}` };
    } },
    { id: 'pool_define_existing', question: 'U9 (pool-define-as, pool-build, pool-start on an existing folder 0750)', needs: ['connect'], run: async () => {
      const target = path.join(dir, 'pool-define');
      await prepareFolder(target, 0o750);
      const before = await rightsOf(target);
      const made = await engine.poolDefineBuild(target);
      ownPools.add(made.name);
      await engine.poolRemove(made, { undefine: true });
      ownPools.delete(made.name);
      const differences = sameRights(before, await rightsOf(target));
      if (differences.length > 0) throw new ProbeCheckError('differs', `the folder changed: ${differences.join(', ')}`);
      return { note: `owner ${before.uid}:${before.gid} and mode ${before.mode} are the same afterwards` };
    } },
    { id: 'snapshot', question: 'U7 (what libvirt itself does; Unraid keeps its own place)', needs: ['define'], run: async () => {
      const overlay = path.join(vmDir, 'ub-probe-snap.qcow2');
      await virsh(['snapshot-create-as', '--domain', PROBE_UUID, '--name', 'ub-snap', '--disk-only', '--diskspec', `vda,snapshot=external,file=${overlay}`]);
      const names = await engine.snapshotNames(PROBE_UUID);
      const snapXml = await engine.snapshotXml(PROBE_UUID, 'ub-snap');
      raw.snapshot_xml = snapXml.slice(0, 3000);
      const links = await chainOf(overlay, 'qcow2', readHead);
      const second = links[1];
      if (!names.includes('ub-snap') || links.length !== 2 || second === undefined || path.basename(second.path) !== 'ub-probe.img' || second.format !== 'raw') {
        throw new ProbeCheckError('differs', `snapshots ${names.join(',')}, chain ${links.map((l) => `${path.basename(l.path)}(${l.format})`).join(' -> ')}`);
      }
      return { note: 'external disk-only snapshot listed; its chain is overlay -> raw disk' };
    } },
    { id: 'tpm', question: 'U6 (the description only: where the state lies cannot be seen from the container)', needs: ['define'], run: async () => {
      const file = path.join(dir, 'define', 'ub-probe-tpm.xml');
      await fsp.writeFile(file, probeVmXml(dir, true), { mode: 0o600 });
      await engine.define(file);
      const facts3 = domainOf(await engine.describe(PROBE_UUID, { secure: false }), PROBE_UUID);
      if (facts3.tpm === null) throw new ProbeCheckError('differs', 'the description of the VM lost its tpm element');
      const source = facts3.tpm.source === null ? 'none' : `${facts3.tpm.source.type} ${facts3.tpm.source.path}`;
      return { note: `tpm backend=${facts3.tpm.backend} version=${facts3.tpm.version} source=${source}` };
    } },
    { id: 'cleanup', question: 'U9', needs: ['connect'], run: async () => {
      await removeProbeVm();
      for (const name of ownPools) {
        await attempt(['pool-destroy', name]);
        await attempt(['pool-undefine', name]);
      }
      const uuids = (await virsh(['list', '--all', '--uuid'])).toLowerCase();
      if (uuids.includes(PROBE_UUID)) throw new ProbeCheckError('differs', 'the probe VM is still defined');
      const pools = (await virsh(['pool-list', '--all', '--name'])).split(/\r?\n/).map((n) => n.trim());
      const left = [...ownPools].filter((n) => pools.includes(n));
      if (left.length > 0) throw new ProbeCheckError('differs', `pools of the probe left: ${left.join(', ')}`);
      return { note: 'the probe VM and its pools are gone' };
    } },
  ], write);

  const report = buildReport(steps, { raw, errors, facts });
  write(summaryLine(steps));
  return report;
}

export async function runProbe(options: VirshOptions & { dir: string }, write: (line: string) => void): Promise<0 | 1> {
  return exitCodeOf(await runProbeReport(options, write));
}

// ---- the entry: node server/dist/vm/probe.js, started in the image by vm-probe.yml ----

async function main(): Promise<void> {
  const dir = process.env.UB_PROBE_DIR;
  if (dir === undefined || dir === '' || !path.isAbsolute(dir)) {
    process.stderr.write('UB_PROBE_DIR must name the folder of the probe (an absolute path)\n');
    process.exitCode = 1;
    return;
  }
  const options: VirshOptions & { dir: string } = {
    bin: process.env.VIRSH_BIN ?? 'virsh', binArgs: [],
    uri: process.env.VIRSH_URI === undefined || process.env.VIRSH_URI === '' ? null : process.env.VIRSH_URI,
    runDir: process.env.LIBVIRT_RUN_DIR ?? '/var/run/libvirt',
    scratchRoot: dir, limits: LIMITS.vm, dir,
  };
  // The readable lines go to stderr (the log), the report as one line of JSON to stdout (the artifact).
  const report = await runProbeReport(options, (line) => process.stderr.write(`${line}\n`));
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exitCode = exitCodeOf(report);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { process.stderr.write('the probe itself failed\n'); process.exitCode = 1; });
}
