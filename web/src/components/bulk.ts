import type { AreaKind, BulkPlan, BulkRequest, BulkResponse, EntryRef, OverviewItem } from '@api';
import { ApiFailure, bulkEntries } from '../api.ts';
import { formatBytes, formatDurationEstimate, formatMbit } from '../format.ts';
import { errorText, t } from '../strings.ts';
import { firstUploadSeconds } from './FirstUploadConfirm.tsx';
import { vmDuration } from './VmConfirm.tsx';

/** A share of a Mbit/s in bytes per second, as the server counts a limit. */
const BYTES_PER_MBIT = 125_000;

/** An entry the owner can pick for a bulk request (Design 8.1): what names it, how the server knows it, and its ticks. */
export interface BulkEntry {
  /** What the selection holds: the id of a folder, the name of a container, the UUID of a VM. */
  key: string;
  name: string;
  ref: EntryRef;
  enabled: boolean;
  /** The targets it ticks; an entry without a row counts with its preselected targets (Design 8.5), which the server sends. */
  targetIds: string[];
}

/** The entry of an item of the area, or null when it cannot be picked (E9-14): „diese App“, „Nicht mehr vorhanden“, a VM made only for a while. */
export function bulkEntryOf(kind: AreaKind, item: OverviewItem): BulkEntry | null {
  const base = { name: item.name, enabled: item.enabled, targetIds: item.targetIds };
  if (kind === 'folders') {
    // A folder inside a share is named by its last folder alone („2024“): where several are named in one question or one
    // refusal, the share stands before it, so it is clear which one is meant.
    const name = item.parent === undefined ? item.name : `${item.parent.name}/${item.parent.rest}`;
    return { ...base, name, key: item.id, ref: { kind: 'folders', id: item.id } };
  }
  if (kind === 'docker') {
    const container = item.container;
    if (container === undefined || container.own || container.state === 'gone') return null;
    return { ...base, key: item.name, ref: { kind: 'docker', name: item.name } };
  }
  const vm = item.vm;
  if (vm === undefined || vm.state === 'gone' || !vm.persistent) return null;
  return { ...base, key: vm.uuid, ref: { kind: 'vms', uuid: vm.uuid } };
}

/** The entries of an area that can be picked, in the order of its items. */
export function bulkEntriesOf(kind: AreaKind, items: OverviewItem[]): BulkEntry[] {
  return items.flatMap((item) => bulkEntryOf(kind, item) ?? []);
}

/** The word for the entries of a kind without a number: „Ordner“, „Container“, „VMs“ (from the plural of `t.bulk.count`). */
export function kindWord(kind: AreaKind): string {
  return t.bulk.count(2, kind).replace(/^2 /, '');
}

export type BulkOutcome = { kind: 'done'; response: BulkResponse } | { kind: 'ask'; plan: BulkPlan };

/** Sends the request; the refusal `bulk_confirm` becomes `ask` with its plan, every other failure is thrown as an ApiFailure. */
export async function sendBulk(request: BulkRequest): Promise<BulkOutcome> {
  try {
    return { kind: 'done', response: await bulkEntries(request) };
  } catch (caught) {
    if (caught instanceof ApiFailure && caught.code === 'bulk_confirm' && caught.plan !== undefined) {
      return { kind: 'ask', plan: caught.plan };
    }
    throw caught;
  }
}

/** The names the page knows for what it sent, by the key the server may print for them (an id of a folder, a UUID of a VM). */
export function namesOf(entries: BulkEntry[]): ReadonlyMap<string, string> {
  return new Map(entries.map((entry) => [entry.key, entry.name]));
}

/** The entries of `skipped` named as the page knows them: where the server printed the key of an entry the page sent, its name. */
export function withNames<T extends { skipped: { name: string }[] }>(value: T, names: ReadonlyMap<string, string>): T {
  if (names.size === 0 || value.skipped.length === 0) return value;
  return { ...value, skipped: value.skipped.map((entry) => ({ ...entry, name: names.get(entry.name) ?? entry.name })) };
}

/**
 * What a failed bulk call says. 400 `invalid_input`: the selection is out of date (`closes`: the open question goes away);
 * 500: the general sentence, and that nothing was changed (the call writes all or nothing); no answer at all: only the
 * general sentence, as nothing is known about what was written.
 */
export function bulkFailureText(failure: ApiFailure): { text: string; closes: boolean } {
  if (failure.status === 400 && failure.code === 'invalid_input') return { text: t.bulk.outdated, closes: true };
  const text = errorText(failure.code, failure.retryAfterSeconds);
  return { text: failure.status === 500 ? `${text} ${t.bulk.notChanged}` : text, closes: false };
}

/** What came of an order: „7 Einträge geändert.“ or „Es war schon alles so.“, then what was not changed and a run that works. */
export function bulkDoneText(response: BulkResponse): string {
  const parts: string[] = [];
  if (response.changed > 0) parts.push(t.bulk.doneAll(response.changed));
  else if (response.skipped.length === 0) parts.push(t.bulk.nothing);
  if (response.skipped.length > 0) parts.push(t.bulk.skipped(response.skipped));
  if (response.working) parts.push(t.bulk.working);
  return parts.join(' ');
}

/** The names of a list of lines grouped by their target, in the order they first appear. */
function groupBy<T extends { targetName: string }>(rows: T[]): { targetName: string; rows: T[] }[] {
  const groups: { targetName: string; rows: T[] }[] = [];
  for (const row of rows) {
    const group = groups.find((candidate) => candidate.targetName === row.targetName);
    if (group === undefined) groups.push({ targetName: row.targetName, rows: [row] });
    else group.rows.push(row);
  }
  return groups;
}

/** The sentence of one container that waits for its first upload (the same words as the single question). */
function firstUploadLine(entry: BulkPlan['firstUploads'][number]): string {
  const texts = t.docker.firstUpload;
  if (entry.sizeBytes === null) return texts.textNoSize(entry.name, entry.targetName);
  const duration = formatDurationEstimate(firstUploadSeconds(entry.sizeBytes, entry.uploadLimitMbit));
  return entry.uploadLimitMbit === null
    ? texts.textNoLimit(entry.name, entry.targetName, duration, formatBytes(entry.sizeBytes))
    : texts.text(entry.name, entry.targetName, duration, formatBytes(entry.sizeBytes), formatMbit(entry.uploadLimitMbit));
}

/** The sentence of the first upload of folders to a target: with the smaller of the limit and the speed last measured. */
function folderUploadLine(entry: BulkPlan['folderUploads'][number]): string {
  const size = entry.sizeBytes;
  const limitRate = entry.uploadLimitMbit === null ? null : entry.uploadLimitMbit * BYTES_PER_MBIT;
  const rates = [limitRate, entry.measuredBytesPerSecond].filter((rate): rate is number => rate !== null && rate > 0);
  if (size === null || rates.length === 0) return t.bulk.folderUploadNoTime(entry.names, entry.targetName);
  const rate = Math.min(...rates);
  // The limit as it was typed when it is the smaller („höchstens“); else the measured speed in whole Mbit/s („etwa“).
  const byLimit = limitRate !== null && rate === limitRate;
  const mbit = byLimit ? (entry.uploadLimitMbit as number) : Math.max(1, Math.round(rate / BYTES_PER_MBIT));
  return t.bulk.folderUpload(entry.names, entry.targetName, formatBytes(size), formatMbit(mbit), formatDurationEstimate(size / rate), !byLimit);
}

/**
 * The sentences of the question, in this order: the containers that are held (and those held with them), the VMs that
 * are shut down (one line each with how long), the first uploads of containers, of folders, the first copies, the
 * targets that fall away, what is not changed.
 */
export function planLines(plan: BulkPlan): string[] {
  const lines: string[] = [];
  for (const hold of plan.holds) {
    // A hold without a container of its own (one of them is in firstUploads) but with some held along: one sentence.
    if (hold.names.length === 0) {
      if (hold.with.length > 0) lines.push(t.bulk.holdsWithOnly(hold.targetName, hold.with));
      continue;
    }
    lines.push(t.bulk.holds(hold.targetName, hold.names));
    if (hold.with.length > 0) lines.push(t.bulk.holdsWith(hold.with));
  }
  for (const group of groupBy(plan.shutdowns)) {
    lines.push(t.bulk.shutdowns(group.targetName, group.rows.map((row) => row.name)));
    for (const vm of group.rows) {
      const duration = vmDuration(vm.seconds);
      lines.push(t.vms.confirm.first(vm.name, vm.targetName, duration));
      if (vm.remote && vm.sizeBytes !== null) {
        lines.push(
          vm.uploadLimitMbit === null
            ? t.vms.confirm.remoteNoLimit(vm.targetName, formatBytes(vm.sizeBytes), duration, vm.name)
            : t.vms.confirm.remote(vm.targetName, formatBytes(vm.sizeBytes), formatMbit(vm.uploadLimitMbit), duration, vm.name),
        );
      }
    }
  }
  for (const entry of plan.firstUploads) lines.push(firstUploadLine(entry));
  for (const entry of plan.folderUploads) lines.push(folderUploadLine(entry));
  for (const entry of plan.firstCopies) lines.push(t.bulk.firstCopies(entry.targetName, entry.names));
  for (const entry of plan.dropped) lines.push(t.bulk.dropped(entry.targetName, entry.names));
  if (plan.skipped.length > 0) lines.push(t.bulk.skipped(plan.skipped));
  return lines;
}
