import type { RestoreFolder, TargetKind } from '../../server/src/api-types.ts';
import { limitSignal, TimeLimitError, type Limits } from '../../server/src/limits.ts';
import type { KindTag, SnapshotInfo } from '../../server/src/restic/client.ts';
import type { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { formerFolders } from '../../server/src/restore/former.ts';
import type { StateReaderDeps } from '../../server/src/restore/reader.ts';
import { PROGRAM_CHECK_FRESH_MS } from './caps.ts';
import type { OpenedTarget } from './open-target.ts';

// Reading the opened target in the program: which folders, containers and VMs it holds (the states of every computer,
// F17; Etappe 8), and whether
// it still answers, and is still the target that was opened (F20). Nothing here writes.

/** The kinds of entries the program lists, in the order of „Was" (Etappe 8, Design 5.2); the settings (kind-app) never. */
const LISTED: readonly KindTag[] = ['kind-folder', 'kind-docker', 'kind-vm'];

/**
 * Die Einträge des Ziels in drei Gruppen (Etappe 8, Design 5.2): die Ordner (formerFolders(states, ∅, null), F17), dann die
 * Container (`container: true`, path ''), dann die VMs (`vm: true`, path ''), je nach Name; als RestoreFolder mit targets
 * [{ id, name, kind, ticked: true }], enabled false. Stände kind-app erscheinen nie.
 */
export function programFolders(
  states: readonly SnapshotInfo[], target: { id: string; name: string; kind: TargetKind },
): RestoreFolder[] {
  const targets = [{ id: target.id, name: target.name, kind: target.kind, ticked: true }];
  return LISTED.flatMap((kindTag) => formerFolders(states, new Set(), null, kindTag).map((entry): RestoreFolder => ({
    itemId: entry.itemId,
    name: entry.name,
    // A container and a VM have no path of their own: their states have a top level of several.
    path: kindTag === 'kind-folder' ? entry.path : '',
    enabled: false,
    targets,
    ...(kindTag === 'kind-docker' ? { container: true as const } : kindTag === 'kind-vm' ? { vm: true as const } : {}),
  })));
}

/** The kind of each entry as programFolders lists it; an id with states of two kinds keeps the first group's. */
function kindsOf(states: readonly SnapshotInfo[]): Map<string, KindTag> {
  const kinds = new Map<string, KindTag>();
  for (const kindTag of LISTED) {
    for (const entry of formerFolders(states, new Set(), null, kindTag)) {
      if (!kinds.has(entry.itemId)) kinds.set(entry.itemId, kindTag);
    }
  }
  return kinds;
}

/** How the program reads the states of the opened target (through its reader, at the gate, from its cache). */
export interface ProgramStates {
  /** Every state of the target, of any kind. */
  all(signal?: AbortSignal): Promise<SnapshotInfo[]>;
  /** The states of the entry `itemId` that carry every tag of `tags`. */
  of(itemId: string, tags: string[], signal?: AbortSignal): Promise<SnapshotInfo[]>;
}

/**
 * The list of the opened target, and the kind of each entry remembered from it (kindOf, Design 5.2): the states of an
 * entry are read with [kindOf(itemId), item-<id>]. An id the list does not hold has no kind and no states; nothing is
 * ever read with a guessed kind.
 */
export class ProgramEntries {
  readonly #states: ProgramStates;
  readonly #kinds = new Map<string, KindTag>();

  constructor(states: ProgramStates) {
    this.#states = states;
  }

  /** GET /api/restore/folders: the three groups; the kinds are remembered. */
  async folders(target: { id: string; name: string; kind: TargetKind }, signal?: AbortSignal): Promise<RestoreFolder[]> {
    const all = await this.#states.all(signal);
    this.#remember(all);
    return programFolders(all, target);
  }

  /** The kind of the entry: remembered, else from the list of all states; null when the list holds no such entry. */
  async kindOf(itemId: string, signal?: AbortSignal): Promise<KindTag | null> {
    const known = this.#kinds.get(itemId);
    if (known !== undefined) return known;
    this.#remember(await this.#states.all(signal));
    return this.#kinds.get(itemId) ?? null;
  }

  /** The states of the entry with both tags, of every computer (F17); [] for an entry without a kind. */
  async statesOf(itemId: string, signal?: AbortSignal): Promise<SnapshotInfo[]> {
    const kind = await this.kindOf(itemId, signal);
    return kind === null ? [] : this.#states.of(itemId, [kind, `item-${itemId}`], signal);
  }

  #remember(states: readonly SnapshotInfo[]): void {
    for (const [itemId, kind] of kindsOf(states)) {
      if (!this.#kinds.has(itemId)) this.#kinds.set(itemId, kind);
    }
  }
}

/** Unter dem geöffneten Ziel liegt jetzt ein anderes (F20); die Routen antworten 409 program_other_target. */
export class OtherTargetError extends Error {
  constructor() {
    super('program_other_target');
    this.name = 'OtherTargetError';
  }
}

type Health = Awaited<ReturnType<StateReaderDeps['reachable']>>;

/** The reachable of the reader, and `forget`: the next call checks the target again, whatever succeeded before. */
export type ProgramReachable = StateReaderDeps['reachable'] & { forget(): void };

/**
 * reachable des Lesers: repositoryId(access) unter limits.of('check', kind), höchstens einer zugleich je Ziel; ein Erfolg gilt PROGRAM_CHECK_FRESH_MS;
 * eine andere repoId als beim Öffnen → OtherTargetError.
 * The check that is out is shared: no caller's signal ends it (each caller gives up on it by its own, StateReader does
 * so with its lease), its limit does. A limit that strikes is `timedOutAfterMs`; any other failure is not reachable,
 * and nothing restic printed leaves this function. `forget` drops a kept success (M8: a read failed after it, as when
 * the disk with a folder target was pulled).
 * `openedAt`: when the destination was opened, if this check is made right after. Opening read the very id this check
 * asks for, with the same access, so it counts as the first success: the first read after opening does not pay for a
 * second one (with OneDrive every read at the destination takes long). Left out: the first call asks.
 */
export function programReachable(
  restic: Pick<ReadOnlyRestic, 'repositoryId'>, opened: OpenedTarget, limits: Limits, now: () => number, openedAt: number | null = null,
): ProgramReachable {
  /** When the last check succeeded (at first: when the destination was opened, if told); null before. */
  let succeededAt: number | null = openedAt;
  let out: Promise<Health> | null = null;

  async function check(): Promise<Health> {
    const limitMs = limits.of('check', opened.kind);
    const limit = limitSignal(limitMs);
    let found: string;
    try {
      found = await restic.repositoryId(opened.access, limit);
    } catch {
      // Only the limit is told apart; whatever restic said stays here.
      return limit.aborted && limit.reason instanceof TimeLimitError ? { reachable: false, timedOutAfterMs: limitMs } : { reachable: false };
    }
    if (found !== opened.repoId) throw new OtherTargetError();
    succeededAt = now();
    return { reachable: true };
  }

  const reachable = (): Promise<Health> => {
    if (succeededAt !== null && now() - succeededAt < PROGRAM_CHECK_FRESH_MS) return Promise.resolve({ reachable: true });
    if (out === null) {
      const started = check().finally(() => {
        if (out === started) out = null;
      });
      // Every caller may have given up on it: its end is handled here.
      started.catch(() => {});
      out = started;
    }
    return out;
  };
  return Object.assign(reachable, {
    forget(): void {
      succeededAt = null;
    },
  });
}
