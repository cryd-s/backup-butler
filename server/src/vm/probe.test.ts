import { describe, expect, it } from 'vitest';
import {
  ProbeCheckError, buildReport, exitCodeOf, probeVmXml, runSteps, sameRights, stepLine, summaryLine,
} from './probe.ts';
import type { StepSpec } from './probe.ts';
import { VirshError } from './types.ts';

describe('probe', () => {
  const specs = (): StepSpec[] => [
    { id: 'connect', question: 'U1', run: async () => ({ note: 'real socket' }) },
    { id: 'start', question: 'U1', needs: ['connect'], run: async () => { throw new VirshError('start', 'failed', 'error: boom'); } },
    { id: 'destroy', question: 'U1', needs: ['start'], run: async () => undefined },
    { id: 'rights', question: 'U9', needs: ['connect'], run: async () => { throw new ProbeCheckError('differs', 'owner 99 -> 0'); } },
    { id: 'cleanup', question: 'U9', needs: ['connect'], run: async () => ({ note: 'gone' }) },
  ];

  it('the report names each step with ok or the kind', async () => {
    const lines: string[] = [];
    const steps = await runSteps(specs(), (line) => lines.push(line));
    expect(steps.map((s) => [s.id, s.status, s.kind])).toEqual([
      ['connect', 'ok', null], ['start', 'failed', 'failed'], ['destroy', 'skipped', null],
      ['rights', 'failed', 'differs'], ['cleanup', 'ok', null],
    ]);
    expect(lines[0]).toBe('ok      connect [U1]: real socket');
    expect(lines[1]).toBe('FAILED  start [U1]: kind=failed: error: boom');
    expect(lines[2]).toBe('skipped destroy [U1]: needs start');
    expect(lines[3]).toBe('FAILED  rights [U9]: kind=differs: owner 99 -> 0');
    expect(summaryLine(steps)).toBe('RESULT: FAILED (2 ok, 2 failed, 1 skipped)');
    const report = buildReport(steps);
    expect(report.ok).toBe(false);
    expect(exitCodeOf(report)).toBe(1);
    expect(stepLine(steps[2]!)).toContain('skipped');
  });

  it('a step after a failed one that does not need it still runs; skipped alone is not a failure', async () => {
    const steps = await runSteps([
      { id: 'a', question: 'U1', run: async () => undefined },
      { id: 'b', question: 'U1', needs: ['missing'], run: async () => undefined },
    ], () => undefined);
    expect(steps.map((s) => s.status)).toEqual(['ok', 'skipped']);
    expect(exitCodeOf(buildReport(steps))).toBe(0);
  });

  it('a step that throws something else is failed with the kind failed', async () => {
    const steps = await runSteps([{ id: 'x', question: 'U1', run: async () => { throw new Error('plain'); } }], () => undefined);
    expect(steps[0]).toMatchObject({ status: 'failed', kind: 'failed', detail: 'plain' });
  });

  // The first run against a real libvirtd (11.3.0, QEMU 10.2.1) refused the probe's own VM at `define`: „UEFI requires
  // ACPI on this architecture“. A description with a pflash loader must switch ACPI on.
  it('the description of the probe VM has UEFI and therefore ACPI, between os and devices', () => {
    for (const withTpm of [false, true]) {
      const xml = probeVmXml('/tmp/ub-probe', withTpm);
      expect(xml).toContain("type='pflash'");
      expect(xml).toMatch(/<\/os>\s*<features>\s*<acpi\/>\s*<\/features>\s*<devices>/);
      expect(xml.includes('<tpm ')).toBe(withTpm);
    }
  });

  it('changed owner or mode fails', () => {
    const before = { uid: 99, gid: 100, mode: '2770' };
    expect(sameRights(before, { ...before })).toEqual([]);
    expect(sameRights(before, { uid: 0, gid: 100, mode: '2770' })).toEqual(['owner 99 -> 0']);
    expect(sameRights(before, { uid: 99, gid: 0, mode: '755' })).toEqual(['group 100 -> 0', 'mode 2770 -> 755']);
  });
});
