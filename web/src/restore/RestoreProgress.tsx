import type { RunDetail, RunStep } from '@api';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { ApiFailure, cancelRun, getRun } from '../api.ts';
import { Progress } from '../components/Progress.tsx';
import { StateIcon, type StateKind } from '../components/StateIcon.tsx';
import { useLiveRun } from '../events.ts';
import { formatPercent, formatStep } from '../format.ts';
import { useSession } from '../session.tsx';
import { t } from '../strings.ts';
import { APP_HOST, type RestoreHost, useRestoreHost } from './host.tsx';
import { shownPath } from './selection.ts';
import '../styles/setup-backup.css';
import '../styles/restore.css';

/** How often the run is asked for while it has no result. */
const REFRESH_MS = 5_000;

type Data = RunStep['data'];

const textOf = (value: Data[string] | undefined): string | null => (typeof value === 'string' && value !== '' ? value : null);
const countOf = (value: Data[string] | undefined): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/**
 * The steps of a whole restore whose data came back which the result names after „… ganz zurückgespielt.“ (I1, and (a)
 * of the second order: a start that failed afterwards).
 */
const WHOLE_TOLD: readonly RunStep['code'][] = [
  'whole_restore_container_gone', 'whole_restore_kept_copy', 'template_write_failed', 'container_start_failed', 'container_not_healthy',
  'container_gone_before_start',
  // A whole VM (Etappe 5): its steps name the VM; also those of a run that ended before the VM was back.
  'vm_forced_off', 'vm_shutdown_timeout', 'vm_defined', 'vm_start_failed', 'vm_gone_before_start', 'vm_restore_interrupted',
  'vm_restore_tpm_failed', 'vm_restore_no_manifest', 'vm_restore_left_untouched',
  // B1, B6, B7: the VM did not stay off, or was started at the end by someone else; another restore is not finished;
  // the hold found it gone, paused, asleep, crashed, in no known state, or libvirt did not answer.
  'vm_restore_not_off', 'vm_started_meanwhile', 'vm_restore_other_open', 'vm_gone', 'vm_paused', 'vm_suspended', 'vm_crashed',
  'vm_state_unknown', 'libvirt_unreachable',
];

/**
 * The steps of a run that only puts the Unraid template of a container back („Nur Docker“, 21.12.2026): each says what
 * became of the template, and where the container is gone from Docker, what to do in Unraid.
 */
const TEMPLATE_ALONE: readonly RunStep['code'][] = [
  'template_written', 'template_kept', 'template_write_failed', 'template_not_mounted', 'template_not_in_state', 'template_install_next',
];

/** What the page tells of a whole VM: WHOLE_TOLD, and a first replace that failed with nothing changed (B11, phase swap). */
function toldOfVm(one: RunStep): boolean {
  return WHOLE_TOLD.includes(one.code) || (one.code === 'whole_restore_failed' && one.data.phase === 'swap');
}

/** The reasons that leave a path out in the program, in the order of the sentences. */
const SKIP_WHYS = ['case', 'name', 'too_many', 'too_large'];

/** The line for one restore_path_skipped step: a path with its reason, a count, or as before. */
function skippedLine(data: Data, host: RestoreHost): string {
  const texts = host.texts;
  const path = textOf(data.path);
  const why = textOf(data.why);
  if (path === null) {
    return why !== null && SKIP_WHYS.includes(why) ? texts.pathsSkippedReasonMore(countOf(data.count)) : texts.pathsSkippedMore(countOf(data.count));
  }
  if (why === 'case') return texts.pathSkippedCase(shownPath(path));
  if (why === 'name') return data.type === 'dir' ? texts.pathSkippedNameFolder(shownPath(path)) : texts.pathSkippedNameFile(shownPath(path));
  if (why === 'too_many') {
    const first = shownPath(textOf(data.first) ?? path);
    return path === '/' ? texts.everythingSkippedTooMany(first) : texts.pathSkippedTooMany(shownPath(path), first);
  }
  if (why === 'too_large') return path === '/' ? texts.everythingSkippedTooLarge : texts.pathSkippedTooLarge(shownPath(path));
  return texts.pathSkipped(shownPath(path));
}

/** What the program names under the result, as the log would: the files that failed, the place, the target, the key. */
function inlineLines(steps: RunStep[], host: RestoreHost): string[] {
  const { texts } = host;
  const lines: string[] = [];
  for (const one of steps) {
    if (one.code === 'restore_file_failed') lines.push(t.log.steps.restore_file_failed(textOf(one.data.path) ?? t.log.none));
    else if (one.code === 'restore_more_failed') lines.push(t.log.steps.restore_more_failed(countOf(one.data.count)));
    else if (one.code === 'restore_place_refused' && texts.placeRefused !== undefined) {
      lines.push(texts.placeRefused(textOf(one.data.destination) ?? t.log.none));
    } else if (one.code === 'target_unreachable') {
      // Another target answers (otherTarget: 1), the check ran out of time, or the target did not answer.
      const target = textOf(one.data.targetName) ?? t.log.none;
      if (one.data.otherTarget === 1 && texts.otherTarget !== undefined) lines.push(texts.otherTarget);
      else lines.push(textOf(one.data.reason) === 'timed_out' ? texts.timedOut(target) : texts.unreachableLater(target));
    } else if (one.code === 'host_key_changed' && texts.hostKeyChanged !== undefined) lines.push(texts.hostKeyChanged);
  }
  return lines;
}

/** The place of the restore did not answer in time, not the target (restore_failed with `place`). */
function placeTimedOut(data: Data): boolean {
  const place = data.place;
  return place !== undefined && place !== null && place !== 0 && place !== '';
}

/** Why a restore failed, in the program: the place that did not answer, or the reason; null where the host has no sentence. */
function failedLine(data: Data, host: RestoreHost): string | null {
  const { texts } = host;
  if (placeTimedOut(data)) return texts.placeTimedOut ?? null;
  // The new folder could not be made: no right to write there, a read-only or a full disk (in place of "not known").
  if (countOf(data.noWrite) !== 0 && texts.noWrite !== undefined) {
    return texts.noWrite(textOf(data.parent) ?? textOf(data.destination) ?? t.log.none);
  }
  const reason = textOf(data.reason);
  // Once restic ran (the step names the folder), only the limit of its check of the written files on this PC ends a
  // restore as timed_out (restic/client.ts, verifyMs), not the target. Without the folder it was the narrowing, which reads
  // the target.
  if (reason === 'timed_out' && textOf(data.destination) !== null && texts.verifyTimedOut !== undefined) return texts.verifyTimedOut;
  return reason === null || texts.failedWhy === undefined || !Object.hasOwn(texts.failedWhy, reason)
    ? null
    : (texts.failedWhy as Record<string, string>)[reason]!;
}

/**
 * The result on the page, from the steps of the ended run (Teil 1, „Während es läuft und danach"): the lines that say what
 * became of it. A restore whose files could not all be written was never checked: no line says so.
 */
export function outcomeOf(run: RunDetail, host: RestoreHost = APP_HOST): string[] {
  const { texts } = host;
  const inline = host.log === 'inline';
  const steps = run.steps;
  const find = (code: RunStep['code']) => steps.find((one) => one.code === code);
  const lines: string[] = [];
  for (const one of steps) {
    if (one.code !== 'restore_path_skipped') continue;
    lines.push(skippedLine(one.data, host));
  }
  const owner = find('restore_owner_not_set');
  if (owner !== undefined) lines.push(t.log.steps.restore_owner_not_set(textOf(owner.data.destination) ?? t.log.none));
  /** Lines that tell what became of the paths (left out, no owner); the program's lines of a failure come after them. */
  const told = lines.length;
  if (inline) lines.push(...inlineLines(steps, host));

  const done = find('restore_done');
  const incomplete = find('restore_incomplete');
  const ending = steps.findLast((one) => one.code === 'cancelled' || one.code === 'interrupted');
  const mode = find('restore_started')?.data.mode;
  // A whole container (4d) writes no restore_* step (I1 of the whole-branch review): ended ok or with a warning, its own
  // steps say so, with what the owner must know besides; ended with an error, the general sentence below stays.
  // Once its data are back (whole_restore_done) that is said whatever the result, with what went wrong after (the start).
  const wholeDone = find('whole_restore_done');
  if (wholeDone !== undefined) {
    const besides = steps.filter((one) => WHOLE_TOLD.includes(one.code)).map((one) => formatStep(one, 'restore'));
    return [formatStep(wholeDone, 'restore'), ...besides];
  }
  // „Nur Docker“ writes no restore_* step and no step of a whole restore (one that wrote its template has
  // whole_restore_done, above; one ended before that has set its data aside): its own steps are the result, in their order.
  const templateAlone = steps.some((one) => one.code.startsWith('whole_restore_'))
    ? []
    : steps.filter((one) => TEMPLATE_ALONE.includes(one.code)).map((one) => formatStep(one, 'restore'));
  if (templateAlone.length > 0) return templateAlone;
  // A whole VM (Etappe 5) writes no restore_* step either. Back (vm_restored): that, with what the owner must know besides
  // (created anew, the start failed); not back: the general sentence of an error or a restart, then the steps that name
  // the VM and what became of it (unchanged, off with files back and not yet back, no TPM state).
  const vmRestored = find('vm_restored');
  const besidesVm = steps.filter(toldOfVm).map((one) => formatStep(one, 'restore'));
  if (vmRestored !== undefined) return [formatStep(vmRestored, 'restore'), ...besidesVm];
  // Of all restores only the run of a whole VM writes steps of a VM.
  if (steps.some((one) => one.code.startsWith('vm_'))) {
    // Cancelled: before anything was replaced (a cancel while replacing waits until all is replaced, Design 9).
    const head = run.result === 'error'
      ? [texts.failed]
      : run.result === 'interrupted'
        ? [t.log.restoreRun.wholeInterrupted]
        : run.result === 'cancelled' && besidesVm.length === 0 ? [t.log.restoreRun.cancelledNothing] : [];
    const vmLines = [...head, ...besidesVm];
    return vmLines.length > 0 ? vmLines : [texts.failed];
  }
  // A restart of the app ended a whole restore that had begun: the start of the app cleaned up, the log says how.
  if (run.result === 'interrupted' && steps.some((one) => one.code.startsWith('whole_restore_'))) return [t.log.restoreRun.wholeInterrupted];
  let end: string;
  if (incomplete !== undefined) {
    const { data } = incomplete;
    end = texts.doneIncomplete(countOf(data.files), textOf(data.destination) ?? t.log.none, countOf(data.skipped), countOf(data.failed));
  } else if (done !== undefined) {
    end = texts.done(countOf(done.data.files), textOf(done.data.destination) ?? t.log.none, countOf(done.data.skipped));
  } else if (find('restore_preview_changed') !== undefined) {
    end = texts.previewChanged;
  } else if (find('restore_verify_failed') !== undefined) {
    end = texts.verifyFailed;
    // The program names the folder, as its dialog promised.
    const checked = textOf(find('restore_verify_failed')!.data.destination);
    if (checked !== null && texts.verifyFailedIn !== undefined) lines.unshift(texts.verifyFailedIn(checked));
  } else if (find('restore_folder_exists') !== undefined) {
    end = texts.folderExists;
  } else if (run.result === 'cancelled' || ending?.code === 'cancelled') {
    // Something may lie there only when the run names where; before that nothing was written.
    const written = ending === undefined ? null : textOf(ending.data.destination);
    if (written === null) end = t.log.restoreRun.cancelledNothing;
    else if (mode !== 'new_folder') end = texts.cancelledOriginal;
    // The program names the folder, as its dialog promised.
    else end = texts.cancelledIn === undefined ? texts.cancelledFolder : texts.cancelledIn(written);
  } else if (run.result === 'interrupted' || ending?.code === 'interrupted') {
    // Written by the server at its next start (no folder name), or not written at all: what restic had done is not known,
    // unless the run never began (no line restore_started, M10): then nothing was written.
    // In the program the run is interrupted only when the program ends (core.stop), and it says so before its server
    // closes; its steps always carry the folder's name.
    const nothing = texts.interruptedNothing ?? t.log.restoreRun.interruptedNothing;
    const interrupted = texts.interrupted ?? t.log.restoreRun.interrupted;
    if (find('restore_started') === undefined) end = nothing;
    else if (ending === undefined || ending.itemName === null) end = t.log.restoreRun.interruptedUnknown;
    else {
      const written = textOf(ending.data.destination);
      end = written === null ? nothing : interrupted(written);
    }
  } else if (run.result === 'error') {
    end = texts.failed;
    // Once restic may have written, the place where something may lie. Not in the program when the place itself did
    // not answer: restic never started, the folder made for it is empty, and its sentence says nothing was restored.
    const failed = find('restore_failed');
    const written = failed === undefined ? null : textOf(failed.data.destination);
    if (written !== null && !(inline && placeTimedOut(failed!.data))) lines.unshift(t.log.restoreRun.written(written));
    if (inline && failed !== undefined) {
      const why = failedLine(failed.data, host);
      if (why !== null) lines.push(why);
    }
  } else {
    // A warning without an end step: the files the run named as not written (its steps may have been cut off).
    const failed = steps.reduce(
      (sum, one) => sum + (one.code === 'restore_file_failed' ? 1 : one.code === 'restore_more_failed' ? countOf(one.data.count) : 0),
      0,
    );
    // Only lines that tell what became of the paths stand alone; a line of the program about a failure follows the
    // general sentence.
    end = failed > 0 ? texts.doneWarning(failed) : told > 0 ? '' : texts.failed;
    // In the program: the check of the names before restic (narrowing) ran out of time. Its other failures reached no
    // line of the text window, so no sentence points there.
    const narrowing = find('restore_failed');
    if (inline && narrowing !== undefined) {
      if (textOf(narrowing.data.reason) === 'timed_out' && texts.failedWhy !== undefined) lines.push(texts.failedWhy.timed_out);
      // Nothing was made before it: so it says, and what to do.
      if (texts.narrowingFailed !== undefined) lines.push(texts.narrowingFailed);
    }
  }
  // The program (Etappe 8): the files of a container or a VM came into a new folder; what lies there and what it does
  // not do, after the lines of the result. Only once something came (done or incomplete).
  if (done !== undefined || incomplete !== undefined) {
    if (run.areas.includes('docker') && texts.containerDone !== undefined) lines.push(texts.containerDone);
    else if (run.areas.includes('vms') && texts.vmDone !== undefined) lines.push(texts.vmDone);
  }
  return end === '' ? lines : [end, ...lines];
}

/** The shape of the end of a restore: ok, warning and error as such; cancelled and interrupted are not a failure. */
function resultKind(result: RunDetail['result']): StateKind {
  if (result === 'ok') return 'ok';
  if (result === 'error') return 'error';
  return result === 'warning' ? 'warning' : 'off';
}

/**
 * A restore the owner started on this page: while it waits, while it runs (with its share from the live stream and
 * „Abbrechen" for exactly this run), then its result from the run's steps, with the way to the log. The run is asked
 * for every 5 s while it has no result, and again whenever the server says the runs changed.
 */
export function RestoreProgress(props: { runId: string; itemName: string; targetName: string }): React.JSX.Element {
  const { runId } = props;
  const live = useLiveRun();
  const { refresh } = useSession();
  const host = useRestoreHost();
  const texts = host.texts;
  const [stopping, setStopping] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['runs', runId],
    queryFn: () => getRun(runId),
    // While it has no result; after a failed read only „Erneut versuchen" asks again.
    refetchInterval: (current) =>
      current.state.status !== 'error' && (current.state.data === undefined || current.state.data.result === null) ? REFRESH_MS : false,
    retry: false,
  });
  const run = query.data;
  // A run shown after a reload (the program's last run) knows its folder's name only from the run.
  const itemName = props.itemName === '' ? run?.scopeName ?? '' : props.itemName;
  const mine = live !== null && live.id === runId && live.restore !== undefined ? live : null;
  const over = run !== undefined && run.result !== null;

  async function cancel(): Promise<void> {
    if (stopping) return;
    setStopping(true);
    setFailure(null);
    try {
      await cancelRun(runId);
    } catch (caught) {
      const known = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (known.code === 'not_logged_in') void refresh();
      setFailure(host.errorText(known.code, known.retryAfterSeconds));
      setStopping(false);
      return;
    }
    void query.refetch();
  }

  let body: React.JSX.Element;
  let tone = 'run';
  if (over) {
    tone = resultKind(run.result);
    body = (
      <div role="status">
        {outcomeOf(run, host).map((line, index) => (
          <p key={index} className="rs-progress-line">
            {index === 0 && <StateIcon kind={tone as StateKind} className="rs-progress-icon" />}
            <span className="rs-progress-text">{line}</span>
          </p>
        ))}
        {host.log === 'link' && (
          <p className="rs-progress-line">
            <Link to="/protokoll">{texts.log}</Link>
          </p>
        )}
      </div>
    );
  } else if (mine === null && run === undefined && query.isError) {
    const known = query.error instanceof ApiFailure ? query.error : new ApiFailure(0, 'unknown');
    tone = 'error';
    body = (
      <div className="rs-failure" role="alert">
        <StateIcon kind="error" className="rs-progress-icon" />
        <p>{host.errorText(known.code, known.retryAfterSeconds)}</p>
        <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void query.refetch()}>
          {t.common.retry}
        </button>
      </div>
    );
  } else {
    let line: string;
    if (mine !== null) {
      line = mine.percent === null
        ? texts.runningNoPercent(itemName, props.targetName)
        : texts.running(itemName, props.targetName, formatPercent(mine.percent));
    } else if (run === undefined) {
      line = texts.openingHere;
    } else if (run.startedAt === null) {
      line = texts.waiting;
    } else {
      line = texts.runningNoPercent(itemName, props.targetName);
    }
    body = (
      <div className="rs-progress-row">
        <div className="rs-progress-main">
          <p className="rs-progress-line">
            <StateIcon kind="run" className="rs-progress-icon" />
            <span className="rs-progress-text">{line}</span>
          </p>
          {mine !== null && <Progress done={mine.percent ?? 0} total={mine.percent === null ? null : 1} />}
        </div>
        {(mine !== null || run !== undefined) && (
          <button
            type="button"
            className="sb-btn sb-btn-quiet"
            aria-disabled={stopping ? true : undefined}
            onClick={() => void cancel()}
          >
            {t.common.cancel}
          </button>
        )}
      </div>
    );
  }

  return (
    <section className={`rs-progress rs-progress-${tone}`}>
      {body}
      {failure !== null && !over && (
        <p className="rs-error" role="alert">
          {failure}
        </p>
      )}
    </section>
  );
}
