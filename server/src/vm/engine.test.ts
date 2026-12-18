import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VM_LIMITS } from '../limits.ts';
import type { VmLimits } from '../limits.ts';
import { VirshEngine, parseDominfo, runVirsh, uriFor, virshErrorKind } from './engine.ts';
import type { VirshOptions } from './engine.ts';
import { VirshError } from './types.ts';
import type { TempPool, VirshErrorKind } from './types.ts';

const SCRIPT = fileURLToPath(new URL('./test-virsh.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const fixture = (name: string): string => fs.readFileSync(path.join(FIXTURES, 'virsh', name), 'utf8');
const description = (name: string): string => fs.readFileSync(path.join(FIXTURES, 'descriptions', name), 'utf8');

/** Windows 11 of the fixtures (windows11.xml, dominfo-running.txt). */
const W = '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a';
/** The VM of secrets.xml: ub-test-geheim-1 (passwd), -2 (secret), -3 (passphrase), ub&geheim<5 (passwd). */
const S = '8e6a4c2b-7f9d-4e1a-b3c5-0d1e2f3a4b5c';
/** dominfo of a running VM with this UUID (shutdown, destroy and start look at it first). */
const dominfoOf = (uuid: string): string => fixture('dominfo-running.txt').replace(W, uuid);
const URI = 'test:///ub';
const POOL: TempPool = { name: 'ub-1a2b3c4d', dir: '/etc/libvirt/qemu/nvram' };
const NVRAM = `${W}_VARS-pure-efi-tpm.fd`;
const SECRETS = ['ub-test-geheim-1', 'ub-test-geheim-2', 'ub-test-geheim-3', 'ub&geheim<5', 'ub&amp;geheim&lt;5'];
const linux = process.platform === 'linux';

interface Answer { out?: string; err?: string; code?: number; sleepMs?: number; writeLast?: string }
interface Call { args: string[]; lcAll: string | null; language: string | null; files: Record<string, { mode: string; content: string }> }

let dir: string;
let meta: string;
let logs: string[];
const saved = { log: process.env.UB_VIRSH_LOG, script: process.env.UB_VIRSH_SCRIPT, lcAll: process.env.LC_ALL };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-virsh-'));
  meta = path.join(dir, 'meta');
  fs.mkdirSync(meta);
  logs = [];
  process.env.UB_VIRSH_LOG = path.join(dir, 'calls.jsonl');
  process.env.UB_VIRSH_SCRIPT = path.join(dir, 'script.json');
  script({});
});

afterEach(() => {
  for (const [key, value] of [['UB_VIRSH_LOG', saved.log], ['UB_VIRSH_SCRIPT', saved.script], ['LC_ALL', saved.lcAll]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function script(answers: Record<string, Answer>): void {
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify(answers));
}

function calls(): Call[] {
  const file = path.join(dir, 'calls.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Call);
}

/** The arguments of each call without `-c <uri> -q`, joined like the keys of the script. */
function keys(): string[] {
  return calls().map((c) => c.args.slice(3).join(' '));
}

function options(more: Partial<VirshOptions> = {}, limits: Partial<VmLimits> = {}): VirshOptions {
  return {
    bin: process.execPath, binArgs: [SCRIPT], uri: URI, runDir: dir, scratchRoot: meta,
    limits: { ...VM_LIMITS, ...limits }, log: (line) => logs.push(line), ...more,
  };
}

const engine = (more: Partial<VirshOptions> = {}, limits: Partial<VmLimits> = {}): VirshEngine => new VirshEngine(options(more, limits));

async function failure(promise: Promise<unknown>): Promise<VirshError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(VirshError);
    return err as VirshError;
  }
  throw new Error('expected a VirshError');
}

describe('VirshEngine: calls', () => {
  it('every call has -c, -q and LC_ALL=C, no shell', async () => {
    process.env.LC_ALL = 'de_DE.UTF-8';
    const snapshot = 'vor dem Update; echo $(id) > x';
    script({
      [`dominfo ${W}`]: { out: fixture('dominfo-running.txt') },
      [`snapshot-dumpxml ${W} --snapshotname ${snapshot}`]: { out: '<domainsnapshot/>' },
      'list --all --uuid': { out: fixture('list.txt') },
    });
    const e = engine();
    expect((await e.info(W)).name).toBe('Windows 11');
    expect(await e.snapshotXml(W, snapshot)).toBe('<domainsnapshot/>');
    await e.list();
    const seen = calls();
    expect(seen).toHaveLength(3);
    for (const call of seen) {
      expect(call.args.slice(0, 3)).toEqual(['-c', URI, '-q']);
      expect(call.lcAll).toBe('C');
      // An empty variable is passed as empty; Windows may drop it from the environment block.
      expect(call.language === '' || (!linux && call.language === null)).toBe(true);
      expect(call.args.join('\n')).not.toContain('Windows 11');
    }
    // Without a shell the name arrives as one argument, with its spaces and signs, and nothing ran.
    expect(seen[1]!.args.slice(3)).toEqual(['snapshot-dumpxml', W, '--snapshotname', snapshot]);
    expect(fs.existsSync(path.join(process.cwd(), 'x'))).toBe(false);
    expect(seen[0]!.args.slice(3)).toEqual(['dominfo', W]);
  });

  it('a uuid that does not match is refused before virsh runs', async () => {
    script({ '*': { out: '' } });
    const e = engine();
    const bad = ['Windows 11', W.toUpperCase(), `${W} `, '../etc', '--all', '', `${W};reboot`];
    const attempts: [string, (u: string) => Promise<unknown>][] = [
      ['dominfo', (u) => e.info(u)],
      ['domstate', (u) => e.state(u)],
      ['dumpxml', (u) => e.describe(u, { secure: true })],
      ['snapshot-list', (u) => e.snapshotNames(u)],
      ['snapshot-dumpxml', (u) => e.snapshotXml(u, 'a')],
      ['shutdown', (u) => e.shutdown(u)],
      ['destroy', (u) => e.destroy(u)],
      ['start', (u) => e.start(u)],
      ['autostart', (u) => e.setAutostart(u, true)],
      ['managedsave-remove', (u) => e.removeManagedSave(u)],
    ];
    for (const [op, attempt] of attempts) {
      for (const uuid of bad) {
        const err = await failure(attempt(uuid));
        expect(err.kind).toBe('failed');
        expect(err.message).toBe(`virsh ${op}: failed`);
        expect(err.detail).toBeNull();
      }
    }
    expect(calls()).toEqual([]);
  });

  it('uri: libvirt-sock first, virtqemud-sock only without it, none → no_socket', async () => {
    const run = path.join(dir, 'run');
    fs.mkdirSync(run);
    const exists = (p: string): boolean => fs.existsSync(p);
    expect(uriFor(run, exists)).toBeNull();
    fs.writeFileSync(path.join(run, 'virtqemud-sock'), '');
    expect(uriFor(run, exists)).toBe(`qemu+unix:///system?socket=${run}/virtqemud-sock`);
    fs.writeFileSync(path.join(run, 'libvirt-sock'), '');
    expect(uriFor(run, exists)).toBe(`qemu+unix:///system?socket=${run}/libvirt-sock`);
    expect(uriFor('/var/run/libvirt/', (p) => p === '/var/run/libvirt/libvirt-sock'))
      .toBe('qemu+unix:///system?socket=/var/run/libvirt/libvirt-sock');

    script({ 'list --all --uuid': { out: '' } });
    expect(await engine({ uri: null, runDir: run }).access()).toBe('ok');
    expect(calls()[0]!.args.slice(0, 2)).toEqual(['-c', `qemu+unix:///system?socket=${run}/libvirt-sock`]);

    const none = path.join(dir, 'none');
    fs.mkdirSync(none);
    const e = engine({ uri: null, runDir: none });
    expect(await e.access()).toBe('no_socket');
    expect((await failure(e.start(W))).kind).toBe('no_socket');
    expect(calls()).toHaveLength(1);
    // start looks at dominfo first; that look already finds no socket.
    expect(logs).toEqual(['virsh list: no_socket', 'virsh dominfo: no_socket']);
  });

  it('access: ok, no_socket, no_access, unreachable, no_client (bin missing → ENOENT)', async () => {
    const rows = JSON.parse(fixture('errors.json')) as { row: string; stderr: string; kind: VirshErrorKind }[];
    const stderrOf = (kind: VirshErrorKind): string => rows.find((r) => r.kind === kind)!.stderr;
    script({ 'list --all --uuid': { out: fixture('list.txt') } });
    expect(await engine().access()).toBe('ok');
    for (const kind of ['no_socket', 'no_access', 'unreachable'] as const) {
      script({ 'list --all --uuid': { err: stderrOf(kind), code: 1 } });
      expect(await engine().access()).toBe(kind);
    }
    script({ 'list --all --uuid': { err: 'error: something else\n', code: 1 } });
    expect(await engine().access()).toBe('unreachable');
    script({ 'list --all --uuid': { sleepMs: 20_000 } });
    expect(await engine({}, { virshCallMs: 300 }).access()).toBe('unreachable');
    expect(await engine({ bin: path.join(dir, 'no-virsh-here'), binArgs: [] }).access()).toBe('no_client');
    expect(logs).toEqual([
      'virsh list: no_socket', 'virsh list: no_access', 'virsh list: unreachable', 'virsh list: failed',
      'virsh list: timeout', 'virsh list: no_client',
    ]);
  }, 30_000);

  const rows = JSON.parse(fixture('errors.json')) as { row: string; stderr: string; kind: VirshErrorKind }[];
  it.each(rows.map((r) => [r.row, r] as const))('error row „%s“', async (_row, row) => {
    expect(virshErrorKind(row.stderr)).toBe(row.kind);
    const answer = { err: row.stderr, code: 1 };
    script({ [`start ${W}`]: answer, [`shutdown ${W}`]: answer, [`destroy ${W}`]: answer, [`dominfo ${W}`]: { out: fixture('dominfo-running.txt') } });
    const e = engine();
    const general = row.kind === 'already_running' || row.kind === 'not_running' ? 'failed' : row.kind;

    if (row.kind === 'already_running') expect(await e.start(W)).toBe('already_running');
    else expect((await failure(e.start(W))).kind).toBe(general);
    for (const op of ['shutdown', 'destroy'] as const) {
      if (row.kind === 'not_running') expect(await e[op](W)).toBe('not_running');
      else expect((await failure(e[op](W))).kind).toBe(row.kind === 'already_running' ? 'failed' : row.kind);
    }
    script({ [`dominfo ${W}`]: answer });
    const err = await failure(e.info(W));
    expect(err.kind).toBe(general);
    expect(err.message).toBe(`virsh dominfo: ${general}`);
    expect(err.detail).toBe(row.stderr.trim());
  }, 30_000);

  it('virsh alone says that there is no such VM: its line „failed to get domain“ is not_found', async () => {
    // virsh clears libvirt's own error before it prints this line (tools/virsh-util.c), so nothing else comes with it.
    const gone = `error: failed to get domain '${W}'\n`;
    expect(virshErrorKind(gone)).toBe('not_found');
    expect(virshErrorKind(`\n${gone}error: internal error: something after it\n`)).toBe('not_found');
    // Only at the start of a line: inside the name of a VM it decides nothing.
    expect(virshErrorKind("error: Failed to start domain 'error: failed to get domain 'x''\nerror: internal error: no space\n")).toBe('failed');
    script({ [`dominfo ${W}`]: { err: gone, code: 1 }, [`domstate ${W}`]: { err: gone, code: 1 } });
    const e = engine();
    expect((await failure(e.info(W))).kind).toBe('not_found');
    expect((await failure(e.state(W))).kind).toBe('not_found');
    // shutdown, destroy and start look first: the VM is gone, nothing is sent.
    for (const op of ['shutdown', 'destroy', 'start'] as const) expect((await failure(e[op](W))).kind).toBe('not_found');
    expect(keys().filter((key) => /^(shutdown|destroy|start) /.test(key))).toEqual([]);
  }, 30_000);

  it('dominfo: „Managed save: unknown“ counts as no', () => {
    const text = fixture('dominfo-running.txt').replace(/^Managed save:.*$/m, 'Managed save:   unknown');
    expect(text).toContain('unknown');
    expect(parseDominfo(text).managedSave).toBe(false);
    expect(() => parseDominfo(fixture('dominfo-running.txt').replace(/^Persistent:.*$/m, 'Persistent:     unknown'))).toThrow(VirshError);
  });

  it('the name of a VM in quotes does not change what an error means', async () => {
    expect(virshErrorKind("error: Failed to start domain 'is not running'\nerror: internal error: no space\n")).toBe('failed');
    expect(virshErrorKind("error: Failed to start domain 'Domain not found'\nerror: Requested operation is not valid: domain is already running\n"))
      .toBe('already_running');
    // An apostrophe in the name: virsh's frame line is dropped, only libvirt's own line decides.
    const bob = "error: Failed to start domain 'Bob's already running PC'\nerror: internal error: process exited while connecting to monitor\n";
    expect(virshErrorKind(bob)).toBe('failed');
    expect(virshErrorKind("error: Failed to start domain 'Bob's Domain not found PC'\nerror: internal error: no space\n")).toBe('failed');
    expect(virshErrorKind("error: Failed to shutdown domain 'Bob's is not running PC'\nerror: internal error: guest agent\n")).toBe('failed');
    // The test driver's wording must not be reachable through a name either.
    expect(virshErrorKind("error: Failed to shutdown domain 'domain '' not running'\nerror: internal error: guest agent\n")).toBe('failed');
    // Only frame lines: nothing of libvirt's own says what happened.
    expect(virshErrorKind("error: Failed to start domain 'Bob's already running PC'\n")).toBe('failed');
    script({ [`dominfo ${W}`]: { out: fixture('dominfo-running.txt') }, [`start ${W}`]: { err: bob, code: 1 } });
    expect((await failure(engine().start(W))).kind).toBe('failed');
  });

  it('shutdown, destroy and start look at dominfo first and act only on an answer about this uuid', async () => {
    script({ '*': {}, [`dominfo ${W}`]: { out: fixture('dominfo-running.txt') } });
    const e = engine();
    expect(await e.shutdown(W)).toBe('sent');
    expect(await e.destroy(W)).toBe('done');
    expect(await e.start(W)).toBe('started');
    expect(keys()).toEqual([`dominfo ${W}`, `shutdown ${W}`, `dominfo ${W}`, `destroy ${W}`, `dominfo ${W}`, `start ${W}`]);
  });

  it('an answer of dominfo about another uuid: no shutdown, destroy or start runs, bad_answer', async () => {
    // virsh found no VM with W and took a VM NAMED like W: its dominfo names its own UUID.
    script({ '*': {}, [`dominfo ${W}`]: { out: fixture('dominfo-running.txt').replace(`UUID:           ${W}`, `UUID:           ${S}`) } });
    const e = engine();
    for (const act of [() => e.shutdown(W), () => e.destroy(W), () => e.start(W)]) {
      const err = await failure(act());
      expect(err.kind).toBe('bad_answer');
      expect(err.message).toBe('virsh dominfo: bad_answer');
    }
    expect(keys()).toEqual([`dominfo ${W}`, `dominfo ${W}`, `dominfo ${W}`]);
  });

  it('dominfo says not found: not_found, no action runs', async () => {
    script({ '*': {}, [`dominfo ${W}`]: { err: rows.find((r) => r.kind === 'not_found')!.stderr, code: 1 } });
    const e = engine();
    for (const act of [() => e.shutdown(W), () => e.destroy(W), () => e.start(W)]) expect((await failure(act())).kind).toBe('not_found');
    expect(keys()).toEqual([`dominfo ${W}`, `dominfo ${W}`, `dominfo ${W}`]);
  });

  it('a call of the contract test with two commands takes the kind of its first word', async () => {
    const notRunning = rows.find((r) => r.kind === 'not_running')!.stderr;
    script({ [`destroy ${W}; shutdown ${W}`]: { err: notRunning, code: 1 } });
    const err = await failure(runVirsh(options(), [`destroy ${W}; shutdown ${W}`], 20_000));
    expect(err.kind).toBe('not_running');
    expect(err.message).toBe('virsh destroy: not_running');
  });
});

describe('VirshEngine: reading', () => {
  it('dominfo running / shut off with managed save / persistent no', async () => {
    expect(parseDominfo(fixture('dominfo-running.txt'))).toEqual({
      uuid: W, name: 'Windows 11', state: 'running', persistent: true, autostart: true, managedSave: false,
    });
    expect(parseDominfo(fixture('dominfo-off-managedsave.txt'))).toEqual({
      uuid: '7a2c9e41-3b5d-4f68-9a1c-2d3e4f5a6b7c', name: 'Home Assistant', state: 'shut off',
      persistent: true, autostart: false, managedSave: true,
    });
    expect(parseDominfo(fixture('dominfo-transient.txt'))).toMatchObject({ state: 'idle', persistent: false, autostart: false });
    expect(parseDominfo(fixture('dominfo-running.txt').replace('State:          running', 'State:          dying')).state).toBe('unknown');

    for (const broken of [
      '',
      fixture('dominfo-running.txt').replace(/^State:.*$/m, ''),
      fixture('dominfo-running.txt').replace(/^Name:.*$/m, ''),
      fixture('dominfo-running.txt').replace('Persistent:     yes', 'Persistent:     unknown'),
      fixture('dominfo-running.txt').replace(W, 'not-a-uuid'),
    ]) {
      let thrown: unknown;
      try { parseDominfo(broken); } catch (err) { thrown = err; }
      expect(thrown).toBeInstanceOf(VirshError);
      expect(thrown).toMatchObject({ op: 'dominfo', kind: 'bad_answer', detail: null });
    }

    script({ [`dominfo ${W}`]: { out: fixture('dominfo-running.txt') }, [`dominfo ${S}`]: { out: fixture('dominfo-running.txt') } });
    expect((await engine().info(W)).autostart).toBe(true);
    // An answer about another VM is no answer.
    expect((await failure(engine().info(S))).kind).toBe('bad_answer');
  });

  it('domstate', async () => {
    const files = { 'domstate-running.txt': 'running', 'domstate-shut-off.txt': 'shut off', 'domstate-in-shutdown.txt': 'in shutdown' } as const;
    for (const [file, state] of Object.entries(files)) {
      script({ [`domstate ${W}`]: { out: fixture(file) } });
      expect(await engine().state(W)).toBe(state);
    }
    script({ [`domstate ${W}`]: { out: '\n' } });
    expect((await failure(engine().state(W))).kind).toBe('bad_answer');
    expect(logs).toEqual(['virsh domstate: bad_answer']);
  });

  it('list ignores empty lines and upper case', async () => {
    script({ 'list --all --uuid': { out: `${fixture('list.txt')}\n  ${S.toUpperCase()}  \r\n\n` } });
    expect(await engine().list()).toEqual([
      W, '7a2c9e41-3b5d-4f68-9a1c-2d3e4f5a6b7c', '2f8d6b3e-1c4a-4e7b-9d2f-3a4b5c6d7e8f', S,
    ]);
  });

  it('vol-list --details and vol-dumpxml give type, size, owner, group, mode', async () => {
    const bare = fixture('vol-dumpxml.xml')
      .replace(NVRAM, 'alte Kopie.fd').replace('540672', '131072')
      .replace(/<permissions>[\s\S]*<\/permissions>/, '');
    const head = 'Name   Path   Type   Capacity   Allocation\n-------------------------------------------\n';
    script({
      [`vol-list --pool ${POOL.name} --details`]: {
        out: head + fixture('vol-list-details.txt') + ' sch\\räg   /etc/libvirt/qemu/nvram/sch\\räg   file   1.00 KiB   1.00 KiB\n',
      },
      [`vol-dumpxml --pool ${POOL.name} --vol ${NVRAM}`]: { out: fixture('vol-dumpxml.xml') },
      [`vol-dumpxml --pool ${POOL.name} --vol alte Kopie.fd`]: { out: bare },
    });
    expect(await engine().volList(POOL)).toEqual([
      { name: NVRAM, type: 'file', sizeBytes: 540672, owner: 0, group: 0, mode: '0644' },
      { name: 'alte Kopie.fd', type: 'file', sizeBytes: 131072, owner: null, group: null, mode: null },
      { name: 'ablage', type: 'dir', sizeBytes: 0, owner: null, group: null, mode: null },
      // A name the engine refuses is listed, never read.
      { name: 'sch\\räg', type: 'other', sizeBytes: 0, owner: null, group: null, mode: null },
    ]);
    expect(await engine().volInfo(POOL, NVRAM)).toEqual({ name: NVRAM, type: 'file', sizeBytes: 540672, owner: 0, group: 0, mode: '0644' });
    // The folder is never read by the dumpxml of a file that is no file.
    expect(keys().filter((k) => k.includes('ablage') || k.includes('räg'))).toEqual([]);

    script({ [`vol-dumpxml --pool ${POOL.name} --vol ${NVRAM}`]: { out: '<volume type="file"><capacity>viel</capacity></volume>' } });
    expect((await failure(engine().volInfo(POOL, NVRAM))).kind).toBe('bad_answer');
  });

  it('describe secure passes --security-info, plain does not', async () => {
    script({
      [`dumpxml --inactive --security-info ${W}`]: { out: description('windows11.xml') },
      [`dumpxml --inactive ${W}`]: { out: description('windows11.xml').replace(" passwd='ub-test-geheim-1'", '') },
    });
    const e = engine();
    expect(await e.describe(W, { secure: true })).toContain("passwd='ub-test-geheim-1'");
    expect(await e.describe(W, { secure: false })).not.toContain('ub-test-geheim-1');
    expect(keys()).toEqual([`dumpxml --inactive --security-info ${W}`, `dumpxml --inactive ${W}`]);
    expect(logs).toEqual([]);
  });

  it('snapshot names, one per line', async () => {
    script({ [`snapshot-list ${W} --name`]: { out: 'vor dem Update\n\nnach dem Update\n' } });
    expect(await engine().snapshotNames(W)).toEqual(['vor dem Update', 'nach dem Update']);
  });
});

describe('VirshEngine: limits', () => {
  it('a call over its limit is killed and is timeout', async () => {
    script({ [`domstate ${W}`]: { sleepMs: 20_000, out: 'running\n' } });
    const began = Date.now();
    const err = await failure(engine({}, { virshCallMs: 300 }).state(W));
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(err.kind).toBe('timeout');
    expect(err.message).toBe('virsh domstate: timeout');
    expect(err.detail).toBeNull();
    expect(logs).toEqual(['virsh domstate: timeout']);
  }, 30_000);

  it('start, destroy and the transfers have their own limits', async () => {
    // The call limit must let the quick look at dominfo through (a Node start), but not the slow answers.
    const slow = { sleepMs: 3000 };
    const out = path.join(meta, 'out.fd');
    script({
      [`dominfo ${W}`]: { out: fixture('dominfo-running.txt') },
      [`start ${W}`]: slow, [`destroy ${W}`]: slow,
      [`vol-upload --pool ${POOL.name} --vol nvram.fd --file ${path.join(meta, 'in.fd')}`]: slow,
      [`vol-download --pool ${POOL.name} --vol nvram.fd --file ${out}`]: { ...slow, writeLast: 'UB-TEST-NVRAM-GEHEIM' },
      [`shutdown ${W}`]: slow,
    });
    fs.writeFileSync(path.join(meta, 'in.fd'), 'x');
    const e = engine({}, { virshCallMs: 1500, virshStartMs: 20_000, virshDestroyMs: 20_000, virshTransferMs: 20_000 });
    expect(await e.start(W)).toBe('started');
    expect(await e.destroy(W)).toBe('done');
    await e.volUpload(POOL, 'nvram.fd', path.join(meta, 'in.fd'));
    await e.volDownload(POOL, 'nvram.fd', out);
    expect(fs.readFileSync(out, 'utf8')).toBe('UB-TEST-NVRAM-GEHEIM');
    const err = await failure(e.shutdown(W));
    expect(err.kind).toBe('timeout');
    expect(err.message).toBe('virsh shutdown: timeout');
  }, 60_000);

  it('an abort kills the call and rejects with the reason', async () => {
    script({ [`domstate ${W}`]: { sleepMs: 20_000 } });
    const controller = new AbortController();
    const began = Date.now();
    const pending = engine().state(W, controller.signal);
    setTimeout(() => controller.abort(new Error('stop')), 300);
    await expect(pending).rejects.toThrow('stop');
    expect(Date.now() - began).toBeLessThan(10_000);
    await expect(engine().state(W, controller.signal)).rejects.toThrow('stop');
    // The first call may have been killed before it wrote its line; the second never ran.
    expect(calls().length).toBeLessThanOrEqual(1);
  }, 30_000);
});

describe('VirshEngine: secrets', () => {
  it('a virsh error that quotes the password is scrubbed in detail and absent from message and log', async () => {
    const stderr = [
      "error: Failed to start domain 'Geheim'",
      "error: unsupported configuration: graphics passwd='ub-test-geheim-1' and passwd=\"ub-test-nie-gesehen\"",
      'error: key ub-test-geheim-2 in use, phrase ub-test-geheim-3, spice ub&amp;geheim&lt;5',
      "error: cut <graphics passwd='ub-test-abgeschnitten",
    ].join('\n');
    script({
      [`dumpxml --inactive --security-info ${S}`]: { out: description('secrets.xml') },
      [`dominfo ${S}`]: { out: dominfoOf(S) }, [`start ${S}`]: { err: stderr, code: 1 },
      'list --all --uuid': { out: `${S}\n` },
    });
    const e = engine();
    await e.describe(S, { secure: true });
    const err = await failure(e.start(S));
    expect(err.kind).toBe('failed');
    expect(err.message).toBe('virsh start: failed');
    const everything = [err.message, String(err), err.stack ?? '', err.detail ?? '', ...logs].join('\n');
    for (const secret of [...SECRETS, 'ub-test-nie-gesehen', 'ub-test-abgeschnitten']) expect(everything).not.toContain(secret);
    expect(err.detail).toContain("graphics passwd='***' and passwd='***'");
    expect(err.detail).toContain('key *** in use, phrase ***, spice ***');
    expect(logs).toEqual(['virsh start: failed']);

    // A value is replaced before the text is cut: no part of it stays at the end.
    script({ [`dominfo ${S}`]: { out: dominfoOf(S) }, [`start ${S}`]: { err: `${'x'.repeat(495)}ub-test-geheim-2 und mehr`, code: 1 } });
    const long = await failure(e.start(S));
    expect(long.detail).toBe(`${'x'.repeat(495)}*** u`);
    script({ [`dominfo ${S}`]: { out: dominfoOf(S) }, [`start ${S}`]: { err: 'y'.repeat(900), code: 1 } });
    expect((await failure(e.start(S))).detail).toHaveLength(500);

    // Still listed: the values stay; no longer listed: they are forgotten.
    script({ [`dominfo ${S}`]: { out: dominfoOf(S) }, [`start ${S}`]: { err: 'error: ub-test-geheim-2', code: 1 }, 'list --all --uuid': { out: `${S}\n` } });
    await e.list();
    expect((await failure(e.start(S))).detail).toBe('error: ***');
    script({ [`dominfo ${S}`]: { out: dominfoOf(S) }, [`start ${S}`]: { err: 'error: ub-test-geheim-2', code: 1 }, 'list --all --uuid': { out: `${W}\n` } });
    await e.list();
    expect((await failure(e.start(S))).detail).toBe('error: ub-test-geheim-2');
  });

  it('a password the engine never collected is scrubbed as passwd=', async () => {
    script({ [`define ${path.join(meta, 'vm.xml')}`]: { err: "error: XML error: <graphics type='vnc' passwd=\"ub-test-geheim-1\"/> passwd=&apos;ub-test-geheim-1&apos;", code: 1 } });
    fs.writeFileSync(path.join(meta, 'vm.xml'), '<domain/>');
    const err = await failure(engine().define(path.join(meta, 'vm.xml')));
    expect(err.detail).not.toContain('ub-test-geheim-1');
    expect(err.detail).toBe("error: XML error: <graphics type='vnc' passwd='***'/> passwd='***'");
  });
});

describe('VirshEngine: files', () => {
  it('define and vol-create pass a file path; the file lies under vm-scratch with mode 0600 and is gone afterwards', async () => {
    const restore = path.join(meta, 'vm-restore', W);
    fs.mkdirSync(restore, { recursive: true });
    const file = path.join(restore, 'vm.xml');
    fs.writeFileSync(file, description('windows11.xml'), { mode: 0o600 });
    script({ [`define ${file}`]: {}, '*': {} });
    const e = engine();

    await e.define(file);
    const [define] = calls();
    expect(define!.args.slice(3)).toEqual(['define', file]);
    expect(define!.args.join('\n')).not.toContain('ub-test-geheim-1');
    expect(define!.files[file]!.content).toContain('ub-test-geheim-1');
    // The caller's file stays where the caller put it; the engine wrote no other copy.
    expect(fs.readFileSync(file, 'utf8')).toBe(description('windows11.xml'));
    expect(fs.readdirSync(meta, { recursive: true }).map(String).sort()).toEqual(['vm-restore', path.join('vm-restore', W), path.join('vm-restore', W, 'vm.xml')].sort());

    await e.volCreate(POOL, { name: 'nvram.fd', sizeBytes: 540672, owner: 0, group: 0, mode: '0600' });
    const create = calls()[1]!;
    const [op, poolFlag, pool, fileFlag, xmlFile] = create.args.slice(3);
    expect([op, poolFlag, pool, fileFlag]).toEqual(['vol-create', '--pool', POOL.name, '--file']);
    expect(path.dirname(xmlFile!)).toBe(path.join(meta, 'vm-scratch'));
    const seen = create.files[xmlFile!]!;
    expect(seen.content).toContain('<name>nvram.fd</name>');
    expect(seen.content).toContain("<capacity unit='bytes'>540672</capacity>");
    expect(seen.content).toContain('<mode>0600</mode>');
    if (linux) {
      expect(seen.mode).toBe('600');
      expect(fs.statSync(path.join(meta, 'vm-scratch')).mode & 0o777).toBe(0o700);
    }
    expect(fs.existsSync(xmlFile!)).toBe(false);

    // Also after a failure.
    script({ '*': { err: 'error: Storage volume not found\n', code: 1 } });
    await failure(e.volCreate(POOL, { name: 'nvram.fd', sizeBytes: 1, owner: null, group: null, mode: null }));
    expect(fs.readdirSync(path.join(meta, 'vm-scratch'))).toEqual([]);
  });

  it('a file outside META_ROOT is refused before virsh runs', async () => {
    script({ '*': {} });
    const e = engine();
    const outside = path.join(dir, 'vm.xml');
    fs.writeFileSync(outside, '<domain/>');
    for (const attempt of [
      () => e.define(outside),
      () => e.define(path.join(meta, '..', 'vm.xml')),
      () => e.define('vm.xml'),
      () => e.volDownload(POOL, 'nvram.fd', outside),
      () => e.volUpload(POOL, 'nvram.fd', outside),
    ]) expect((await failure(attempt())).kind).toBe('failed');
    expect(calls()).toEqual([]);
  });

  it('vol-download writes into a file of mode 0600 and removes it after a failure', async () => {
    const to = path.join(meta, 'nvram.fd');
    script({ [`vol-download --pool ${POOL.name} --vol ${NVRAM} --file ${to}`]: { writeLast: 'UB-TEST-NVRAM-GEHEIM' } });
    await engine().volDownload(POOL, NVRAM, to);
    expect(fs.readFileSync(to, 'utf8')).toBe('UB-TEST-NVRAM-GEHEIM');
    if (linux) expect(fs.statSync(to).mode & 0o777).toBe(0o600);
    expect(calls()[0]!.args.slice(3)).toEqual(['vol-download', '--pool', POOL.name, '--vol', NVRAM, '--file', to]);

    fs.rmSync(to);
    script({ '*': { writeLast: 'UB-TEST-NVRAM', err: 'error: cannot receive data from volume\n', code: 1 } });
    expect((await failure(engine().volDownload(POOL, NVRAM, to))).kind).toBe('failed');
    expect(fs.existsSync(to)).toBe(false);
  });

  it('bad names of pools, volumes and folders are refused before virsh runs', async () => {
    script({ '*': {} });
    const e = engine();
    const bad = { name: 'default', dir: '/etc/libvirt/qemu/nvram' };
    const file = path.join(meta, 'nvram.fd');
    fs.writeFileSync(file, 'x');
    const spec = (name: string) => ({ name, sizeBytes: 1, owner: 0, group: 0, mode: '0600' });
    // A volume name with `/` would let virsh look it up by path across all pools: never.
    const transfers: (() => Promise<unknown>)[] = [
      () => e.volDownload(bad, 'nvram.fd', file), () => e.volUpload(bad, 'nvram.fd', file),
      () => e.volCreate(bad, spec('nvram.fd')), () => e.volDelete(bad, 'nvram.fd'),
    ];
    for (const name of ['../x', '/etc/x']) {
      transfers.push(
        () => e.volDownload(POOL, name, file), () => e.volUpload(POOL, name, file),
        () => e.volCreate(POOL, spec(name)), () => e.volDelete(POOL, name),
      );
    }
    for (const attempt of transfers) {
      const err = await failure(attempt());
      expect(err.kind).toBe('failed');
      expect(err.detail).toBeNull();
    }
    expect(fs.readFileSync(file, 'utf8')).toBe('x');
    expect(fs.existsSync(path.join(meta, 'vm-scratch'))).toBe(false);
    for (const attempt of [
      () => e.volList({ name: 'default', dir: '/x' }),
      () => e.volInfo({ name: 'ub-zu-lang-1', dir: '/x' }, 'a'),
      () => e.volInfo(POOL, '../a'),
      () => e.volInfo(POOL, '..'),
      () => e.volDelete(POOL, ''),
      () => e.poolRemove({ name: 'default', dir: '/x' }, { undefine: true }),
      () => e.poolCreate('etc/libvirt'),
      () => e.poolCreate('/etc/libvirt/../../root'),
      () => e.poolDefineBuild('C:\\x'),
    ]) expect((await failure(attempt())).kind).toBe('failed');
    expect(calls()).toEqual([]);
  });
});

describe('VirshEngine: pools', () => {
  it('pool-create-as on a folder with a name ub- and eight hex signs', async () => {
    script({ '*': {} });
    const pool = await engine().poolCreate('/etc/libvirt/qemu/swtpm/tpm-states');
    expect(pool.name).toMatch(/^ub-[0-9a-f]{8}$/);
    expect(pool.dir).toBe('/etc/libvirt/qemu/swtpm/tpm-states');
    expect(keys()).toEqual([`pool-create-as ${pool.name} dir --target /etc/libvirt/qemu/swtpm/tpm-states`]);
  });

  it('pool-define-as, pool-build, pool-start; a failed build undefines the pool again', async () => {
    script({ '*': {} });
    const pool = await engine().poolDefineBuild('/etc/libvirt/qemu/swtpm/tpm-states/x/tpm2');
    expect(keys()).toEqual([
      `pool-define-as ${pool.name} dir --target /etc/libvirt/qemu/swtpm/tpm-states/x/tpm2`, `pool-build ${pool.name}`, `pool-start ${pool.name}`,
    ]);
    await engine().poolRemove(pool, { undefine: true });
    expect(keys().slice(3)).toEqual([`pool-destroy ${pool.name}`, `pool-undefine ${pool.name}`]);

    // The name is random: the stand-in answers by the command.
    fs.rmSync(path.join(dir, 'calls.jsonl'));
    script({ 'pool-define-as': {}, 'pool-build': { code: 1, err: 'error: cannot build the pool\n' }, 'pool-undefine': {} });
    const err = await failure(engine().poolDefineBuild('/etc/libvirt/x'));
    expect(err.message).toBe('virsh pool-build: failed');
    const [defined, built, undefined_] = keys();
    const name = defined!.split(' ')[1]!;
    expect(name).toMatch(/^ub-[0-9a-f]{8}$/);
    expect([built, undefined_]).toEqual([`pool-build ${name}`, `pool-undefine ${name}`]);
    expect(keys()).toHaveLength(3);
  });

  it('removeLeftoverPools destroys active and undefines persistent ub- pools only', async () => {
    script({
      'pool-list --all --name': { out: 'default\nub-1a2b3c4d\nub-zu-lang-1\nub-00ff00ff\nub-0badcafe\n\n' },
      'pool-info ub-1a2b3c4d': { out: fixture('pool-info-persistent.txt') },
      'pool-info ub-00ff00ff': { out: fixture('pool-info-persistent.txt').replace('ub-1a2b3c4d', 'ub-00ff00ff').replace('Persistent:     yes', 'Persistent:     no') },
      'pool-info ub-0badcafe': { out: fixture('pool-info-persistent.txt').replace('ub-1a2b3c4d', 'ub-0badcafe').replace('State:          running', 'State:          inactive') },
      'pool-destroy ub-1a2b3c4d': {}, 'pool-undefine ub-1a2b3c4d': {},
      'pool-destroy ub-00ff00ff': {},
      'pool-undefine ub-0badcafe': {},
    });
    expect(await engine().removeLeftoverPools()).toBe(3);
    expect(keys()).toEqual([
      'pool-list --all --name',
      'pool-info ub-1a2b3c4d', 'pool-destroy ub-1a2b3c4d', 'pool-undefine ub-1a2b3c4d',
      'pool-info ub-00ff00ff', 'pool-destroy ub-00ff00ff',
      'pool-info ub-0badcafe', 'pool-undefine ub-0badcafe',
    ]);
    expect(keys().join('\n')).not.toMatch(/default|ub-zu-lang-1/);
  });

  it('poolRemove undefines a pool that is no longer active', async () => {
    script({
      'pool-destroy ub-1a2b3c4d': { code: 1, err: "error: Requested operation is not valid: storage pool 'ub-1a2b3c4d' is not active\n" },
      'pool-info ub-1a2b3c4d': { out: fixture('pool-info-persistent.txt').replace('State:          running', 'State:          inactive') },
      'pool-undefine ub-1a2b3c4d': {},
    });
    await engine().poolRemove(POOL, { undefine: true });
    expect(keys()).toEqual(['pool-destroy ub-1a2b3c4d', 'pool-info ub-1a2b3c4d', 'pool-undefine ub-1a2b3c4d']);
    // Without undefine a failed destroy is the error.
    expect((await failure(engine().poolRemove(POOL, { undefine: false }))).kind).toBe('failed');
  });

  it('never pool-delete, undefine or vol-wipe in any argument', async () => {
    script({
      '*': {},
      'list --all --uuid': { out: `${W}\n` },
      [`dominfo ${W}`]: { out: fixture('dominfo-running.txt') },
      [`domstate ${W}`]: { out: 'running\n' },
      'pool-list --all --name': { out: 'ub-1a2b3c4d\n' },
      'pool-info ub-1a2b3c4d': { out: fixture('pool-info-persistent.txt') },
      [`vol-list --pool ${POOL.name} --details`]: { out: fixture('vol-list-details.txt') },
      [`vol-dumpxml --pool ${POOL.name} --vol ${NVRAM}`]: { out: fixture('vol-dumpxml.xml') },
      [`shutdown ${W}`]: { code: 1, err: 'error: domain is not running\n' },
    });
    const file = path.join(meta, 'f');
    fs.writeFileSync(file, 'x');
    const e = engine();
    const all: (() => Promise<unknown>)[] = [
      () => e.access(), () => e.list(), () => e.info(W), () => e.state(W),
      () => e.describe(W, { secure: true }), () => e.describe(W, { secure: false }),
      () => e.snapshotNames(W), () => e.snapshotXml(W, 'a'),
      () => e.shutdown(W), () => e.destroy(W), () => e.start(W), () => e.define(file),
      () => e.setAutostart(W, true), () => e.setAutostart(W, false), () => e.removeManagedSave(W),
      () => e.poolCreate('/etc/libvirt/qemu/nvram'), () => e.poolDefineBuild('/etc/libvirt/qemu/nvram'),
      () => e.poolRemove(POOL, { undefine: false }), () => e.poolRemove(POOL, { undefine: true }),
      () => e.removeLeftoverPools(), () => e.volList(POOL), () => e.volInfo(POOL, NVRAM),
      () => e.volDownload(POOL, NVRAM, path.join(meta, 'out')), () => e.volUpload(POOL, NVRAM, file),
      () => e.volCreate(POOL, { name: 'n', sizeBytes: 1, owner: 0, group: 0, mode: '0600' }), () => e.volDelete(POOL, NVRAM),
    ];
    for (const attempt of all) await attempt().catch(() => undefined);
    const seen = calls();
    expect(seen.length).toBeGreaterThan(all.length);
    for (const call of seen) {
      for (const forbidden of ['pool-delete', 'undefine', 'vol-wipe', 'snapshot-delete']) expect(call.args).not.toContain(forbidden);
      expect(call.args.slice(0, 3)).toEqual(['-c', URI, '-q']);
    }
  }, 60_000);
});
