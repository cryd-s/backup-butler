import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LIMITS } from '../limits.ts';
import { runContract } from './contract.ts';
import type { VirshOptions } from './engine.ts';

// The answers of libvirt's test driver as its documentation shows them (the VM `test`).
const UUID = '6695eb01-f6a4-8304-5990-d1d4cf6e2c0f';
const UNKNOWN = '00000000-0000-4000-8000-000000000000';
const DOMINFO = [
  'Id:             1', 'Name:           test', `UUID:           ${UUID}`, 'OS Type:        linux', 'State:          running',
  'CPU(s):         2', 'CPU time:       0.0s', 'Max memory:     8388608 KiB', 'Used memory:    2097152 KiB',
  'Persistent:     yes', 'Autostart:      disable', 'Managed save:   no', 'Security model: none', 'Security DOI:   0', '',
].join('\n');
const DUMPXML = [
  "<domain type='test'>", '  <name>test</name>', `  <uuid>${UUID}</uuid>`, "  <memory unit='KiB'>8388608</memory>",
  "  <vcpu placement='static'>2</vcpu>", "  <os>", "    <type arch='i686'>linux</type>", '  </os>', '  <devices/>', '</domain>', '',
].join('\n');

type Script = Record<string, { out?: string; err?: string; code?: number }>;
const fullScript = (): Script => ({
  'list --all --uuid': { out: `${UUID}\n\n` },
  [`dominfo ${UUID}`]: { out: DOMINFO },
  [`dumpxml --inactive ${UUID}`]: { out: DUMPXML },
  [`start ${UUID}`]: { code: 1, err: "error: Failed to start domain 'test'\nerror: Requested operation is not valid: domain is already running\n" },
  [`destroy ${UUID}; shutdown ${UUID}`]: { code: 1, err: "error: Failed to shutdown domain 'test'\nerror: Requested operation is not valid: domain is not running\n" },
  [`dominfo ${UNKNOWN}`]: { code: 1, err: `error: failed to get domain '${UNKNOWN}'\nerror: Domain not found: no domain with matching uuid '${UNKNOWN}'\n` },
});

describe('contract', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-contract-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const run = async (script: Script): Promise<{ code: 0 | 1; lines: string[] }> => {
    const file = path.join(dir, 'script.json');
    fs.writeFileSync(file, JSON.stringify(script));
    process.env.UB_VIRSH_SCRIPT = file;
    const options: VirshOptions = {
      bin: process.execPath, binArgs: [path.resolve(import.meta.dirname, 'test-virsh.mjs')], uri: 'test:///default',
      runDir: dir, scratchRoot: dir, limits: LIMITS.vm,
    };
    const lines: string[] = [];
    try {
      return { code: await runContract(options, (line) => lines.push(line)), lines };
    } finally {
      delete process.env.UB_VIRSH_SCRIPT;
    }
  };

  it('passes against the test driver outputs', async () => {
    const { code, lines } = await run(fullScript());
    expect(lines.filter((l) => l.startsWith('FEHLER'))).toEqual([]);
    expect(code).toBe(0);
    const json = JSON.parse(lines.at(-1)!) as { ok: boolean; checks: unknown[]; raw: Record<string, unknown> };
    expect(json.ok).toBe(true);
    expect(json.checks).toHaveLength(6);
    expect(json.raw.dominfo).toBe(DOMINFO);
  });

  it('a changed error text fails with 1 and names the call', async () => {
    const script = fullScript();
    script[`start ${UUID}`] = { code: 1, err: 'error: Failed to start domain\nerror: the domain keeps running\n' };
    const { code, lines } = await run(script);
    expect(code).toBe(1);
    const failed = lines.filter((l) => l.startsWith('FEHLER'));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain(`start ${UUID}`);
    expect(failed[0]).toContain('already_running');
  });

  it('a missing test driver is skipped with 0', async () => {
    const { code, lines } = await run({
      'list --all --uuid': { code: 1, err: 'error: failed to connect to the hypervisor\nerror: no connection driver available for test:///default\n' },
    });
    expect(code).toBe(0);
    expect(lines).toEqual(['Testtreiber fehlt; übersprungen']);
  });

  it('another failure of the first call is an error, not a skip', async () => {
    const { code, lines } = await run({ 'list --all --uuid': { code: 1, err: 'error: something else broke\n' } });
    expect(code).toBe(1);
    expect(lines[0]).toContain('FEHLER');
  });
});
