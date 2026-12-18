import { expect } from 'vitest';
import type { StepCode, StepLevel } from '../api-types.ts';
import type { StoppedUnitStore } from '../store/stopped-units.ts';
import type { FakeVm } from './fake.ts';
import type { VmHoldRecord, VmRunState } from './types.ts';

// „Nichts bleibt aus" (global constraints of Etappe 5), checked after each test of a failure path: every VM the app
// shut down (or switched off hard) runs again, and the crash list holds exactly the VMs whose watcher still runs (or
// whose entry stays for the pass over the list). The wanted exceptions, each named by the test: a start refused twice
// (`failedToStart`), and an interrupted restore that leaves the VM off (`keptOff`).

const RUNNING: readonly VmRunState[] = ['running', 'idle', 'blocked'];

interface Noted { uuid: string; name: string; state: VmRunState; listed: boolean }

const notes = new WeakMap<FakeVm, Noted[]>();

/**
 * Optional, before the run: notes the state of every VM now (and, with `units`, whether it stands on the crash list),
 * so that `expectNoVmLeftOff` also checks the VMs the app did not touch: one that ran before runs, one that was off
 * stays off.
 */
export async function noteVms(fake: FakeVm, units?: Pick<StoppedUnitStore, 'has'>): Promise<void> {
  const noted: Noted[] = [];
  for (const uuid of await fake.list()) {
    const vm = fake.vm(uuid);
    noted.push({ uuid, name: vm.name, state: vm.state, listed: units?.has('vm', uuid) ?? false });
  }
  notes.set(fake, noted);
}

const TOUCHED = /^(?:shutdown|destroy) ([0-9a-f-]{36})$/;

/**
 * The crash list (kind 'vm') holds exactly the names in `allowed.watching`. Every VM the app shut down or switched off
 * hard (`shutdown`/`destroy` in `fake.calls`), and every VM `noteVms` saw running (or off and on the crash list), runs
 * now, except those in `watching`, `failedToStart` and `keptOff`; those in `failedToStart` and `keptOff` are off. With
 * `noteVms`, every other VM noted off is still off, except those in `startedOnPurpose`. A VM gone from the stand-in is
 * passed over.
 */
export function expectNoVmLeftOff(
  fake: FakeVm, units: StoppedUnitStore,
  allowed: { watching?: string[]; failedToStart?: string[]; keptOff?: string[]; startedOnPurpose?: string[] } = {},
): void {
  const watching = [...(allowed.watching ?? [])].sort();
  expect(units.list('vm').map((unit) => unit.name).sort()).toEqual(watching);
  const mustBeOff = new Set([...(allowed.failedToStart ?? []), ...(allowed.keptOff ?? [])]);
  const mayBeOff = new Set([...watching, ...mustBeOff]);
  const noted = notes.get(fake);
  const ranBefore = new Set<string>();
  for (const call of fake.calls) {
    const uuid = TOUCHED.exec(call)?.[1];
    if (uuid !== undefined) ranBefore.add(uuid);
  }
  for (const vm of noted ?? []) {
    if (RUNNING.includes(vm.state) || (vm.state === 'shut off' && vm.listed)) ranBefore.add(vm.uuid);
  }
  const stateOf = (uuid: string): { name: string; state: VmRunState } | null => {
    try {
      const vm = fake.vm(uuid);
      return { name: vm.name, state: vm.state };
    } catch {
      return null;
    }
  };
  for (const uuid of ranBefore) {
    const now = stateOf(uuid);
    if (now === null) continue;
    if (mustBeOff.has(now.name)) {
      expect({ name: now.name, running: RUNNING.includes(now.state) }).toEqual({ name: now.name, running: false });
      continue;
    }
    if (mayBeOff.has(now.name)) continue;
    expect({ name: now.name, running: RUNNING.includes(now.state) }).toEqual({ name: now.name, running: true });
  }
  const startedOnPurpose = new Set(allowed.startedOnPurpose ?? []);
  for (const vm of noted ?? []) {
    if (ranBefore.has(vm.uuid) || startedOnPurpose.has(vm.name)) continue;
    const now = stateOf(vm.uuid);
    if (now === null) continue;
    expect({ name: now.name, running: RUNNING.includes(now.state) }).toEqual({ name: now.name, running: false });
  }
}

export interface RecordedStep { level: StepLevel; code: StepCode; itemName: string; data?: object; detail?: string | null }
export interface RecordedPhase { phase: 'shutting_down' | 'starting' | null; itemName: string | null; progress?: { seconds: number; waitSeconds: number } }

/** A record that keeps what it is told, in order. */
export function recordSink(): VmHoldRecord & { steps: RecordedStep[]; phases: RecordedPhase[] } {
  const steps: RecordedStep[] = [];
  const phases: RecordedPhase[] = [];
  return {
    steps,
    phases,
    step: (level, code, itemName, data, detail) => void steps.push({ level, code, itemName, data, detail }),
    phase: (phase, itemName, progress) => void phases.push(progress === undefined ? { phase, itemName } : { phase, itemName, progress }),
  };
}
