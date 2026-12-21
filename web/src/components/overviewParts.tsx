import type { Overview as OverviewData, OverviewArea, OverviewItem, OverviewPair } from '@api';
import type { QueryClient } from '@tanstack/react-query';
import type { JSX } from 'react';
import { ApiFailure } from '../api.ts';
import { backedUpCount } from '../backedUp.ts';
import {
  formatAgo,
  formatClock,
  formatMbit,
  formatProgress,
  formatRemaining,
  formatRhythm,
  formatStateTime,
} from '../format.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import '../styles/overview.css';
import { Progress } from './Progress.tsx';
import type { ItemTarget } from './Item.tsx';
import { StateIcon, type StateKind } from './StateIcon.tsx';

// The parts of the overview that the folders area and the area Docker have in common: how a failure reads, how an
// answer is put into the loaded overview, the lines of the targets in an opened entry, the strip of a first upload.

export const failureOf = (caught: unknown) => (caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown'));

/** The text for a failed request. When the session has ended, loading it again brings the login page. */
export function useFailureText(): (caught: unknown) => string {
  const { refresh } = useSession();
  return (caught) => {
    const failure = failureOf(caught);
    if (failure.code === 'not_logged_in') void refresh();
    return errorText(failure.code, failure.retryAfterSeconds);
  };
}

/** Puts the server's answer for one entry into the loaded overview, so a control does not jump back before it reloads. */
export function showItem(client: QueryClient, changed: OverviewItem): void {
  client.setQueryData<OverviewData>(['overview'], (old) =>
    old === undefined
      ? old
      : {
          ...old,
          areas: old.areas.map((area) => ({
            ...area,
            items: area.items.map((item) => (item.id === changed.id ? changed : item)),
          })),
        },
  );
}

export function reloadOverview(client: QueryClient): void {
  void client.invalidateQueries({ queryKey: ['overview'] });
}

/** Refusals after which the overview the page shows is out of date: the entry is gone, or switched off elsewhere. */
export function reloadIfOutdated(client: QueryClient, caught: unknown): void {
  const { code } = failureOf(caught);
  if (code === 'not_found' || code === 'nothing_to_back_up') reloadOverview(client);
}

/** The pairs that are not in order, the worst first: a failed one, a USB-Platte that is missing, then the one overdue longest, a stalled first upload, unreadable files. */
export function worstPair(pairs: OverviewPair[]): OverviewPair | null {
  const failed = pairs.find((pair) => pair.state === 'failed');
  if (failed !== undefined) return failed;
  const missing = pairs.find((pair) => pair.state === 'usb_missing');
  if (missing !== undefined) return missing;
  const overdue = pairs.filter((pair) => pair.state === 'overdue').sort((x, y) => (y.overdueDays ?? 0) - (x.overdueDays ?? 0))[0];
  if (overdue !== undefined) return overdue;
  // Never backed up although the first backup was due comes before a stalled upload; warnings of a run come last.
  return (
    pairs.find((pair) => pair.state === 'never') ??
    pairs.find((pair) => pair.state === 'first_upload_stalled') ??
    pairs.find((pair) => pair.state === 'unreadable') ??
    pairs.find((pair) => pair.state === 'warning') ??
    null
  );
}

/** What a pair that is not in order says in a row, in words, with its target. */
export function pairReason(pair: OverviewPair): string {
  const texts = t.overview;
  switch (pair.state) {
    case 'failed':
      return texts.failedRow(pair.targetName);
    case 'overdue':
      return texts.overdueRow(pair.targetName, pair.overdueDays ?? 0);
    case 'usb_missing':
      return texts.usbMissingPair;
    case 'never':
      return texts.neverRow(pair.targetName);
    case 'warning':
      return texts.warningRow(pair.targetName);
    case 'first_upload_stalled':
      return texts.stalledRow(pair.targetName);
    default:
      return texts.incompleteRow(pair.targetName);
  }
}

/** Containers and VMs: what a first upload is for a folder, is a first copy for them. */
export const isCopyItem = (item: OverviewItem): boolean => item.container !== undefined || item.vm !== undefined;

export const unfinished = (pair: OverviewPair): boolean => pair.state === 'first_upload' || pair.state === 'first_upload_paused';

/** The progress of a first upload, as the opened row and the status box say it. */
function uploadProgress(item: OverviewItem, pair: OverviewPair): { done: string; total: string } {
  const upload = pair.upload;
  return formatProgress(upload?.doneBytes ?? 0, upload?.totalBytes ?? item.sizeBytes);
}

/** The time left of a first copy as `t.copy.firstCopy` wants it („noch etwa 3 Stunden“); null: not known. */
function copyRemaining(seconds: number | null): string | null {
  return seconds === null ? null : formatRemaining(seconds);
}

/** The shape of a pair's state: in order ok; overdue, a missing USB disk, unreadable files, a stalled first upload a
 * warning; failed an error; a first upload under way a run; waiting for the first backup off. */
export function pairKind(pair: OverviewPair): StateKind {
  switch (pair.state) {
    case 'ok':
      return 'ok';
    case 'failed':
      return 'error';
    case 'first_upload':
    case 'first_upload_paused':
      return 'run';
    case 'waiting':
      return 'off';
    default:
      return 'warning';
  }
}

/**
 * The targets of an entry for its row (Etappe 17), in the order of its pairs: each with the shape of its state and
 * the short words for it. A switched-off entry names where it would go, without a state.
 */
export function targetMarks(item: OverviewItem): { label: string; list: ItemTarget[] } {
  const texts = t.overview;
  return {
    label: texts.targetsLabel,
    list: item.pairs.map((pair) => ({
      id: pair.targetId,
      name: pair.targetName,
      kind: item.enabled ? pairKind(pair) : 'off',
      say: item.enabled ? texts.targetMark[pair.state] : texts.targetMarkOff,
    })),
  };
}

/**
 * The sentence of a first upload or first copy under way or paused, without the hint that it is not safe yet:
 * how much is done, and how long it takes or what holds it up. `hasRhythm` as in PairLine.
 */
function uploadSentence(item: OverviewItem, pair: OverviewPair, hasRhythm: boolean): string {
  const texts = t.overview;
  const upload = pair.upload;
  const progress = uploadProgress(item, pair);
  if (isCopyItem(item)) {
    if (pair.state === 'first_upload_paused') {
      return hasRhythm
        ? t.copy.firstCopyPaused(pair.targetName, progress.done, progress.total)
        : t.copy.firstCopyPausedManual(pair.targetName, progress.done, progress.total);
    }
    return t.copy.firstCopy(pair.targetName, progress.done, progress.total, copyRemaining(upload?.remainingSeconds ?? null));
  }
  if (pair.state === 'first_upload_paused') {
    return hasRhythm
      ? texts.firstUploadPaused(progress.done, progress.total)
      : texts.firstUploadPausedManual(progress.done, progress.total);
  }
  return texts.firstUpload(
    progress.done,
    progress.total,
    formatRemaining(upload?.remainingSeconds ?? null),
    upload?.uploadLimitMbit == null ? null : formatMbit(upload.uploadLimitMbit),
  );
}

/**
 * One line of an opened row: the shape of its state, a target and what it holds of the folder, in words. `hasRhythm`:
 * some target backs up at a time of its own (else a paused first upload goes on only with „Jetzt sichern").
 */
export function PairLine(props: { item: OverviewItem; pair: OverviewPair; now: Date; hasRhythm: boolean }) {
  const { item, pair, now } = props;
  const texts = t.overview;
  const next = pair.nextDueAt === null ? texts.pairManual : texts.pairNext(formatClock(pair.nextDueAt, now));
  const last = pair.lastSuccessAt === null ? null : formatAgo(pair.lastSuccessAt, now);
  const shape = <StateIcon kind={pairKind(pair)} />;
  switch (pair.state) {
    case 'never':
    case 'warning':
      return (
        <li className="ov-pair">
          {shape}
          <span className="ov-pair-whole ov-when ov-when-warning">
            {pairReason(pair)}
            {last !== null && `, ${texts.pairLast(last)}`}
          </span>{' '}
          <span className="ov-pair-next">{next}</span>
        </li>
      );
    case 'overdue':
      return (
        <li className="ov-pair">
          {shape}
          <span className="ov-pair-whole ov-when ov-when-warning">{texts.overdueOpen(pair.targetName, pair.overdueDays ?? 0)}</span>
          <span className="ov-pair-next">{next}</span>
        </li>
      );
    case 'usb_missing':
      return (
        <li className="ov-pair">
          {shape}
          <span className="ov-pair-target">{pair.targetName}</span>{' '}
          <span className="ov-pair-state">
            <span className="ov-when ov-when-warning">
              {texts.usbMissingPair}
              {last !== null && `, ${texts.pairLast(last)}`}
            </span>{' '}
            <span className="ov-pair-next">{next}</span>
          </span>
        </li>
      );
    case 'failed':
      return (
        <li className="ov-pair">
          {shape}
          <span className="ov-pair-whole ov-when ov-when-error">
            {texts.failedRow(pair.targetName)}
            {last !== null && `, ${texts.pairLast(last)}`}
          </span>{' '}
          <span className="ov-pair-next">{next}</span>
        </li>
      );
    case 'first_upload':
    case 'first_upload_paused':
    case 'first_upload_stalled': {
      const progress = uploadProgress(item, pair);
      const stalled = pair.state === 'first_upload_stalled';
      // A first copy: stalled says what holds it up and when it goes on; the hint that it is not safe yet stays as for a folder.
      let text: string;
      if (!stalled) text = uploadSentence(item, pair, props.hasRhythm);
      else if (isCopyItem(item)) text = t.copy.firstCopyStalled(pair.targetName, progress.done, progress.total, item.name, item.vm !== undefined);
      else text = texts.firstUploadStalledRow(progress.done, progress.total);
      return (
        <li className="ov-pair">
          {shape}
          {!isCopyItem(item) && (
            <>
              <span className="ov-pair-target">{pair.targetName}</span>{' '}
            </>
          )}
          <span className="ov-pair-state">
            {stalled ? <span className="ov-when ov-when-warning">{text}</span> : text}
            {!stalled && <> {texts.firstUploadNotSafe(item.name)}</>}
          </span>
        </li>
      );
    }
    case 'waiting':
      return (
        <li className="ov-pair">
          {shape}
          <span className="ov-pair-target">{pair.targetName}</span>{' '}
          <span className="ov-pair-state">
            <span className="ov-never">{texts.waitingFirst}</span> <span className="ov-pair-next">{next}</span>
          </span>
        </li>
      );
    default: {
      // A state that was copied says where it came from, in place of the plain time (a missing `copiedFrom` is null).
      const from = pair.copiedFrom;
      const shown =
        last !== null && from != null && isCopyItem(item)
          ? t.copy.copiedTitle(last, formatStateTime(from.stateAt, now, 'full'), from.targetName)
          : last;
      return (
        <li className="ov-pair">
          {shape}
          <span className="ov-pair-target">{pair.targetName}</span>{' '}
          <span className="ov-pair-state">
            <span className={pair.state === 'unreadable' ? 'ov-when ov-when-warning' : 'ov-when ov-when-ok'}>
              {pair.state === 'unreadable' && shown !== null ? texts.incomplete(shown) : shown}
            </span>{' '}
            <span className="ov-pair-next">{next}</span>
          </span>
        </li>
      );
    }
  }
}

/**
 * The strip under the head of an entry whose first upload (or first copy) is under way or paused (.it-extra): the
 * sentence of its line in the opened part, without the hint that it is not safe yet, and the bar.
 */
export function UploadStrip(props: { item: OverviewItem; pair: OverviewPair; hasRhythm: boolean }): JSX.Element {
  const { item, pair } = props;
  return (
    <>
      <p className="it-extra-text">{uploadSentence(item, pair, props.hasRhythm)}</p>
      <Progress done={pair.upload?.doneBytes ?? 0} total={pair.upload?.totalBytes ?? item.sizeBytes} />
    </>
  );
}

/** A container or a VM that is switched on and has a success in each of its targets, none of which failed or is overdue. */
function isCopyBackedUp(item: OverviewItem): boolean {
  if (!item.enabled || item.pairs.length === 0) return false;
  return item.pairs.every(
    (pair) => pair.lastSuccessAt !== null && pair.state !== 'failed' && pair.state !== 'overdue' && pair.state !== 'usb_missing',
  );
}

/** The count of a group: how many of how many are backed up, as its head and the left node of the map say it. */
export interface AreaCount {
  backedUp: number;
  total: number;
  /** „3 von 4 gesichert"; '' while there is nothing to count. */
  text: string;
}

/**
 * The count of a group (one function for the head of the group and the map, T4.4): the containers Docker has, without
 * „diese App"; the VMs Unraid keeps, without those gone; neither counts one the owner hid; else (the folders, the examples of the demo) every entry.
 */
export function areaCount(area: OverviewArea): AreaCount {
  let counted: OverviewItem[];
  let backedUp: number;
  if (area.kind === 'docker' && area.docker !== undefined) {
    counted = area.items.filter(
      (item) => item.container !== undefined && item.container.state !== 'gone' && !item.container.own && !item.container.hidden,
    );
    backedUp = counted.filter(isCopyBackedUp).length;
  } else if (area.kind === 'vms' && area.vms !== undefined) {
    counted = area.items.filter((item) => item.vm !== undefined && item.vm.state !== 'gone' && item.vm.persistent && !item.vm.hidden);
    backedUp = counted.filter(isCopyBackedUp).length;
  } else {
    counted = area.items;
    backedUp = backedUpCount(area.items);
  }
  const total = counted.length;
  const text = total === 0 ? '' : area.kind === 'vms' && area.vms !== undefined ? t.vms.head(backedUp, total) : t.overview.summary(backedUp, total);
  return { backedUp, total, text };
}

/** The shape beside the count: a tick when every counted entry is backed up, else the quiet ring. */
export const shapeOf = (count: AreaCount): 'ok' | 'off' => (count.total > 0 && count.backedUp === count.total ? 'ok' : 'off');

/** The targets of the head with their rhythm: „Lokale Platte täglich 03:00, Storage Box sonntags 04:00"; a damaged rhythm reads as by hand. */
export function headText(area: OverviewArea): string {
  const texts = t.overview;
  if (area.targets.length === 0) return texts.noTarget;
  return texts.headTargets(
    area.targets.map((target) => texts.headPart(target.name, formatRhythm(target.schedule ?? { kind: 'manual' }))).join(', '),
  );
}
