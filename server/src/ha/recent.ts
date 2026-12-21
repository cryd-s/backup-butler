import type { AreaKind, HaDone, HaRun, Lang, RunKind, RunStep, RunTrigger } from '../api-types.ts';
import { HA_RUN_DONE_MAX } from '../limits.ts';
import type { StoredRunSummary } from '../store/runs.ts';

// What the app tells Home Assistant of its last runs (the "Verlauf" of the card). Pure. Only harmless facts leave: of a
// run its summary, of its steps only the finished backups (entry, destination, new bytes). Never the text of a step, a
// path or an error text of restic or rclone: those stay in the app.

/** The words of the log page (web strings, log.*), in the two languages. */
interface Words {
  trigger: Record<RunTrigger, string>;
  kinds: Record<Exclude<RunKind, 'backup'>, string>;
  everything: string;
  areas: Record<AreaKind, string>;
}

const WORDS: Record<Lang, Words> = {
  de: {
    trigger: { manual: 'Von Hand', schedule: 'Zeitplan', resume: 'Hochladen fortgesetzt' },
    kinds: {
      delete: 'Backups löschen', prune: 'Aufräumen', restore: 'Wiederherstellen', download: 'Herunterladen', delete_states: 'Stände löschen',
      recovery: 'Wiederanlauf', notify: 'Benachrichtigung', check: 'Prüfen', connect: 'Übernahme',
    },
    everything: 'alles',
    areas: { folders: 'Ordner', docker: 'Docker', vms: 'VMs' },
  },
  en: {
    trigger: { manual: 'Manually', schedule: 'Schedule', resume: 'Upload resumed' },
    kinds: {
      delete: 'Delete backups', prune: 'Clean up', restore: 'Restore', download: 'Download', delete_states: 'Delete versions',
      recovery: 'Recovery', notify: 'Notification', check: 'Check', connect: 'Take over',
    },
    everything: 'everything',
    areas: { folders: 'Folders', docker: 'Docker', vms: 'VMs' },
  },
};

/** The kinds whose title names the folder after the kind, as the log page does. */
const NAMED_KINDS: readonly RunKind[] = ['restore', 'download', 'delete_states'];

/** A finished backup step: the entry it names and its data; the data is read tolerantly. */
export interface DoneStep { entry: string | null; data: RunStep['data'] }

/**
 * What the run was about, in the words of the log page without its "who started it" column: the destination or the
 * folder, "alles", an area; for a kind that is no backup its word (some with the folder). Without a name (it is gone)
 * it is who started the run, so it is never empty.
 */
export function whatOf(run: StoredRunSummary, scopeName: string | null, language: Lang): string {
  const words = WORDS[language];
  const who = words.trigger[run.trigger] ?? '';
  if (run.kind !== 'backup') {
    const word = Object.hasOwn(words.kinds, run.kind) ? words.kinds[run.kind as Exclude<RunKind, 'backup'>] : who;
    return NAMED_KINDS.includes(run.kind) && scopeName !== null && scopeName !== '' ? `${word} · ${scopeName}` : word;
  }
  if (run.trigger === 'resume') return who;
  const { scope } = run;
  if ((scope.kind === 'target' || scope.kind === 'item') && scopeName !== null && scopeName !== '') return scopeName;
  if (scope.kind === 'all') return words.everything;
  if (scope.kind === 'area' && Object.hasOwn(words.areas, scope.area)) return words.areas[scope.area];
  return who;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const count = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

/**
 * The last runs for Home Assistant, in the order given (newest first). `steps`: the finished backups per run id, in the
 * order of the run; `scopeNames`: the name of the destination or folder per run id, where there is one.
 */
export function composeHaRuns(
  runs: readonly StoredRunSummary[], steps: ReadonlyMap<string, readonly DoneStep[]>,
  scopeNames: ReadonlyMap<string, string | null>, language: Lang,
): HaRun[] {
  return runs.filter((run) => run.kind !== 'notify').map((run) => {
    const own: readonly DoneStep[] = run.kind === 'backup' ? steps.get(run.id) ?? [] : [];
    const done: HaDone[] = own.slice(0, HA_RUN_DONE_MAX).flatMap((step) => {
      const entry = text(step.entry);
      return entry === null ? [] : [{ entry, destination: text(step.data.targetName), newBytes: count(step.data.newBytes) }];
    });
    return {
      kind: run.kind, trigger: run.trigger, what: whatOf(run, scopeNames.get(run.id) ?? null, language), areas: run.areas,
      startedAt: run.startedAt, finishedAt: run.finishedAt, result: run.result, newBytes: run.newBytes, itemCount: run.itemCount,
      done, more: Math.max(0, own.length - HA_RUN_DONE_MAX),
    };
  });
}
