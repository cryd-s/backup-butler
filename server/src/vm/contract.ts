// The contract test of the app with the real virsh (design 12, VP34): it runs the real engine code against libvirt's
// test driver (`test:///default`, a per-process fake hypervisor: no service, state only inside one virsh process) and
// compares what virsh answers with what the app relies on. A difference ends with 1 and names the call. Started in
// the image by the job `image` of ci.yml: `node server/dist/vm/contract.js` with VIRSH_URI=test:///default.
//
// Output (every line through `write`): one line per check (`ok  <call>` or `FEHLER <call>: ...`), and as the last
// line the raw answers as JSON (the examples for the unit tests). Without the test driver in libvirt0 it writes
// „Testtreiber fehlt; übersprungen“ and ends with 0 (U4).
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import { LIMITS } from '../limits.ts';
import { domainOf } from './domain.ts';
import { parseDominfo, runVirsh } from './engine.ts';
import type { VirshOptions } from './engine.ts';
import { UUID_PATTERN, VirshError } from './types.ts';

/** A UUID no VM has. */
const UNKNOWN_UUID = '00000000-0000-4000-8000-000000000000';

interface Check { call: string; ok: boolean; problem: string | null }

/** The first call fails because the driver `test` is not there (the text names the URI or says no driver). */
function isMissingTestDriver(err: unknown): boolean {
  return err instanceof VirshError && err.kind === 'failed'
    && /no connection driver available|test:\/\/\//i.test(err.detail ?? '');
}

export async function runContract(options: VirshOptions, write: (line: string) => void): Promise<0 | 1> {
  const ms = options.limits.virshCallMs;
  const checks: Check[] = [];
  const raw: Record<string, unknown> = {};

  const check = async (call: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
      checks.push({ call, ok: true, problem: null });
      write(`ok  ${call}`);
    } catch (err) {
      const problem = err instanceof VirshError ? `kind ${err.kind}` : err instanceof Error ? err.message : 'unknown';
      checks.push({ call, ok: false, problem });
      write(`FEHLER ${call}: ${problem}`);
    }
  };
  const mismatch = (what: string): Error => new Error(what);

  /** The error a call must give: its kind, and the raw text kept for the examples. */
  const expectKind = async (call: string, args: readonly string[], kind: string): Promise<void> => {
    await check(call, async () => {
      try {
        await runVirsh(options, args, ms);
      } catch (err) {
        if (!(err instanceof VirshError)) throw err;
        raw[call] = { kind: err.kind, detail: err.detail };
        if (err.kind !== kind) throw mismatch(`expected ${kind}, got ${err.kind}`);
        return;
      }
      throw mismatch(`no error, expected ${kind}`);
    });
  };

  let uuid = '';
  let listText = '';
  try {
    listText = await runVirsh(options, ['list', '--all', '--uuid'], ms);
  } catch (err) {
    if (isMissingTestDriver(err)) {
      write('Testtreiber fehlt; übersprungen');
      return 0;
    }
    const problem = err instanceof VirshError ? `kind ${err.kind}` : 'unknown';
    write(`FEHLER list --all --uuid: ${problem}`);
    return 1;
  }
  raw.list = listText;
  await check('list --all --uuid', async () => {
    const lines = listText.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
    if (lines.length !== 1 || !UUID_PATTERN.test(lines[0]!.toLowerCase())) throw mismatch(`expected exactly one UUID, got ${lines.length} line(s)`);
    uuid = lines[0]!.toLowerCase();
  });

  if (uuid !== '') {
    await check(`dominfo ${uuid}`, async () => {
      const text = await runVirsh(options, ['dominfo', uuid], ms);
      raw.dominfo = text;
      const info = parseDominfo(text);
      if (info.name !== 'test' || info.state !== 'running' || info.uuid !== uuid) {
        throw mismatch(`expected the VM test running, got ${info.name} ${info.state}`);
      }
    });
    await check(`dumpxml --inactive ${uuid}`, async () => {
      const xml = await runVirsh(options, ['dumpxml', '--inactive', uuid], ms);
      raw.dumpxml = xml;
      if (domainOf(xml, uuid).name !== 'test') throw mismatch('the description does not name the VM test');
    });
    await expectKind(`start ${uuid}`, ['start', uuid], 'already_running');
    // One call with two commands: the test driver keeps its state only inside one process of virsh.
    await expectKind(`destroy ${uuid}; shutdown ${uuid}`, [`destroy ${uuid}; shutdown ${uuid}`], 'not_running');
  }
  await expectKind(`dominfo ${UNKNOWN_UUID}`, ['dominfo', UNKNOWN_UUID], 'not_found');

  const failed = checks.filter((c) => !c.ok);
  write(JSON.stringify({ ok: failed.length === 0, checks, raw }));
  return failed.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options: VirshOptions = {
    bin: process.env.VIRSH_BIN ?? 'virsh', binArgs: [], uri: process.env.VIRSH_URI ?? 'test:///default',
    runDir: '/var/run/libvirt', scratchRoot: os.tmpdir(), limits: LIMITS.vm,
  };
  runContract(options, (line) => console.log(line)).then(
    (code) => { process.exitCode = code; },
    () => { console.log('FEHLER contract: unexpected'); process.exitCode = 1; },
  );
}
