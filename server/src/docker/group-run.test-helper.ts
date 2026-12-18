import { expect } from 'vitest';
import type { StoppedUnitStore } from '../store/stopped-units.ts';
import type { FakeDocker } from './fake.ts';
import type { ContainerRunState } from './types.ts';

// „Nichts bleibt gestoppt" (Design 11), checked after each test of a failure path: every container that ran before
// runs again, every one that was not running is still not running, and the crash list is empty or holds exactly the
// ones that could not be started.

const before = new WeakMap<FakeDocker, { id: string; name: string; state: ContainerRunState }[]>();

const running = (state: ContainerRunState | undefined) => state === 'running' || state === 'restarting';

/** Call before the run: notes the state of every container now (a call `list` of the stand-in). */
export async function noteRunning(fake: FakeDocker): Promise<void> {
  const listing = await fake.list();
  before.set(fake, listing.map((c) => ({ id: c.id, name: c.name, state: c.state })));
}

/**
 * The names of the containers `op` ('stop' or 'start') was called for, in the order of the calls (4c: stopped the
 * dependents first, started the needed first). Ids are named by the note of `noteRunning`, else by Docker's list now.
 */
export async function callOrder(fake: FakeDocker, op: 'stop' | 'start'): Promise<string[]> {
  const names = new Map<string, string>();
  for (const c of await fake.list()) names.set(c.id, c.name);
  for (const c of before.get(fake) ?? []) names.set(c.id, c.name);
  return fake.calls.filter((call) => call.op === op).map((call) => names.get(call.id) ?? call.id);
}

/**
 * The crash list holds exactly the names in `expected.listed` (default: none). Every container noted running by
 * `noteRunning` runs (found by its id, else by its name; one removed from outside is passed over), except the listed
 * ones and the ones in `expected.off` (could not be started and left the list, P9; or left off on purpose by
 * `keepOff`, P59, the one wanted exception). Every container noted not running
 * is still not running (found by its id), except the ones in `expected.startedOnPurpose`. Reads the stand-in's list:
 * give its access back first when a test took it away.
 */
export async function expectNothingLeftStopped(
  fake: FakeDocker, stoppedUnits: Pick<StoppedUnitStore, 'list'>,
  expected: { listed?: readonly string[]; off?: readonly string[]; startedOnPurpose?: readonly string[] } = {},
): Promise<void> {
  const listed = [...(expected.listed ?? [])].sort();
  expect(stoppedUnits.list().map((unit) => unit.name).sort()).toEqual(listed);
  const noted = before.get(fake);
  if (noted === undefined) throw new Error('noteRunning(fake) was not called before the run');
  const allowedOff = new Set([...listed, ...(expected.off ?? [])]);
  const allowedOn = new Set(expected.startedOnPurpose ?? []);
  const now = await fake.list();
  for (const was of noted) {
    if (running(was.state)) {
      if (allowedOff.has(was.name)) continue;
      const same = now.find((c) => c.id === was.id) ?? now.find((c) => c.name === was.name);
      if (same === undefined) continue;
      expect({ name: was.name, state: same.state }).toEqual({ name: was.name, state: 'running' });
    } else {
      if (allowedOn.has(was.name)) continue;
      const same = now.find((c) => c.id === was.id);
      if (same === undefined) continue;
      expect({ name: was.name, running: running(same.state) }).toEqual({ name: was.name, running: false });
    }
  }
}
