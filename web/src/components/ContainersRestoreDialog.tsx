import type { StateView, WholeRestoreCheck } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiFailure } from '../api.ts';
import { formatBytes, formatStateSize, formatStateTime } from '../format.ts';
import { getStates, getWholeCheck, startTemplate, startWhole } from '../restore/api.ts';
import { targetFailureText } from '../restore/RestoreView.tsx';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import { StateIcon } from './StateIcon.tsx';
import { changedSinceCheck, refusalText } from './WholeContainerDialog.tsx';
import '../styles/overview.css';
import '../styles/restore.css';

/** A container ticked on the tab „Docker“, with the target its states are taken from. */
export interface ChosenContainer { itemId: string; name: string; targetId: string; targetName: string }

/** „Docker mit appdata“ or „Nur Docker“. */
type Mode = 'full' | 'template';

/** What the dialog knows of one container after its check. */
type Checked =
  | { kind: 'waiting' }
  /** The states or the check could not be read. */
  | { kind: 'failed'; text: string }
  /** The target holds no state of it. */
  | { kind: 'none' }
  /** `check`: the server's check of the places; null for „Nur Docker“, which touches none. */
  | { kind: 'ready'; states: StateView[]; stateId: string; check: WholeRestoreCheck | null };

/** What became of the order of one container. */
type Sent = { kind: 'queued' } | { kind: 'refused'; text: string };

const byNewest = (a: StateView, b: StateView): number =>
  Date.parse(b.time) - Date.parse(a.time) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * What the run of a checked container will be: the whole restore, the template alone (the mode says so, or the state
 * holds no data), or nothing (not read, no state, refused, or too little space to keep today's data aside: several at
 * once are never restored without a safety copy).
 */
function planOf(row: Checked | undefined, mode: Mode): 'full' | 'template' | null {
  if (row === undefined || row.kind !== 'ready') return null;
  if (mode === 'template' || row.check === null) return 'template';
  if (row.check.refusal?.reason === 'no_paths') return 'template';
  if (row.check.refusal !== null) return null;
  return row.check.paths.some((path) => path.space === 'short') ? null : 'full';
}

/** The size of all paths of a check together; null when one is not known. */
function sizeOf(check: WholeRestoreCheck): number | null {
  let sum = 0;
  for (const path of check.paths) {
    if (path.sizeBytes === null) return null;
    sum += path.sizeBytes;
  }
  return sum;
}

/**
 * Several containers at once (21.12.2026), from the tab „Docker“ of „Wiederherstellen“. First the question: „Docker
 * mit appdata“ or „Nur Docker“; nothing is read before. Then each container is checked, one after the other (a target
 * takes one read at a time): its states, the newest chosen, and for „Docker mit appdata“ the server's check of its
 * places, which writes nothing. Each line says what will happen, or why the container is left out. „Docker mit appdata“
 * asks for one tick before it sends; every container is then ordered like a single whole restore, with the name and
 * the places its check showed, and never without a safety copy. „Nur Docker“ orders a run that only puts a missing
 * Unraid template back. The runs are queued one after another; the app never creates a container itself.
 * Closing ends a check or an order under way; a run already queued runs. Mounted only while open.
 */
export function ContainersRestoreDialog(props: {
  containers: readonly ChosenContainer[];
  onClose(): void;
  /** The runs that were queued, in the order of the containers; called once, after the last order. */
  onQueued(runIds: string[]): void;
}): React.JSX.Element {
  const texts = t.restorePage.containers.dialog;
  const { containers } = props;
  const { refresh } = useSession();
  const id = useId();
  const [mode, setMode] = useState<Mode | null>(null);
  const [phase, setPhase] = useState<'choose' | 'check' | 'send' | 'done'>('choose');
  const [rows, setRows] = useState<Record<string, Checked>>({});
  const [sent, setSent] = useState<Record<string, Sent>>({});
  /** How many containers are checked, or ordered, so far. */
  const [progress, setProgress] = useState(0);
  const [working, setWorking] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  /** False once the dialog is gone: a late answer then changes nothing. */
  const mounted = useRef(false);
  /** The round of checks whose answers count; an older one's are dropped. */
  const generation = useRef(0);
  const call = useRef<AbortController | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      call.current?.abort();
    };
  }, []);

  function failureOf(caught: unknown): ApiFailure {
    const known = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
    if (known.code === 'not_logged_in') void refresh();
    return known;
  }

  /** The states of one container, then the check of its places for „Docker mit appdata“. Never throws. */
  async function checkOne(one: ChosenContainer, of: Mode, chosen: string | null, signal: AbortSignal): Promise<Checked> {
    try {
      const states = [...(await getStates(one.targetId, one.itemId)).states].sort(byNewest);
      if (states.length === 0) return { kind: 'none' };
      const stateId = chosen !== null && states.some((state) => state.id === chosen) ? chosen : states[0]!.id;
      if (of === 'template' || signal.aborted) return { kind: 'ready', states, stateId, check: null };
      return { kind: 'ready', states, stateId, check: await getWholeCheck(one.targetId, one.itemId, stateId, signal) };
    } catch (caught) {
      return { kind: 'failed', text: targetFailureText(failureOf(caught), one.targetName, 'dialog') };
    }
  }

  /** Checks `list` one after the other; the answers of a round overtaken by a newer one are dropped. */
  async function check(list: readonly ChosenContainer[], of: Mode, chosen: Record<string, string>): Promise<void> {
    generation.current += 1;
    const mine = generation.current;
    call.current?.abort();
    const mineCall = new AbortController();
    call.current = mineCall;
    setWorking(true);
    setProgress(0);
    setConfirmed(false);
    setRows((before) => ({ ...before, ...Object.fromEntries(list.map((one) => [one.itemId, { kind: 'waiting' } as Checked])) }));
    for (const [index, one] of list.entries()) {
      setProgress(index + 1);
      const answer = await checkOne(one, of, chosen[one.itemId] ?? null, mineCall.signal);
      if (!mounted.current || mine !== generation.current) return;
      setRows((before) => ({ ...before, [one.itemId]: answer }));
    }
    setWorking(false);
  }

  function next(): void {
    if (mode === null) return;
    setPhase('check');
    setRows({});
    void check(containers, mode, {});
  }

  function back(): void {
    generation.current += 1;
    call.current?.abort();
    setWorking(false);
    setPhase('choose');
  }

  const planned = mode === null ? [] : containers.filter((one) => planOf(rows[one.itemId], mode) !== null);
  /** At least one is restored whole: only then is there data to rename, and a box to tick. */
  const anyFull = mode !== null && planned.some((one) => planOf(rows[one.itemId], mode) === 'full');
  const sendLocked = working || planned.length === 0 || (anyFull && !confirmed);

  async function send(): Promise<void> {
    if (mode === null || sendLocked) return;
    const mineCall = new AbortController();
    call.current = mineCall;
    setPhase('send');
    setWorking(true);
    const runIds: string[] = [];
    for (const [index, one] of planned.entries()) {
      setProgress(index + 1);
      const row = rows[one.itemId];
      if (row === undefined || row.kind !== 'ready') continue;
      let answer: Sent;
      try {
        const { runId } = planOf(row, mode) === 'full' && row.check !== null
          ? await startWhole(one.targetId, one.itemId, row.stateId, {
            confirmName: row.check.name, expect: row.check.paths.map((path) => ({ path: path.path, now: path.now })),
          }, mineCall.signal)
          : await startTemplate(one.targetId, one.itemId, row.stateId, mineCall.signal);
        runIds.push(runId);
        answer = { kind: 'queued' };
      } catch (caught) {
        const known = failureOf(caught);
        answer = { kind: 'refused', text: changedSinceCheck(known) ? errorText('whole_restore_changed') : targetFailureText(known, one.targetName, 'dialog') };
      }
      if (!mounted.current) return;
      setSent((before) => ({ ...before, [one.itemId]: answer }));
    }
    setWorking(false);
    setPhase('done');
    props.onQueued(runIds);
  }

  const now = new Date();
  /** What the line of a checked container says, and whether it is left out. */
  function lineOf(row: Checked | undefined): { text: string; skipped: boolean } | null {
    if (mode === null || row === undefined || row.kind === 'waiting') return null;
    if (row.kind === 'failed') return { text: `${row.text} ${texts.skipped}`, skipped: true };
    if (row.kind === 'none') return { text: texts.noState, skipped: true };
    const found = row.check;
    if (mode === 'template' || found === null) return { text: texts.templateLine, skipped: false };
    if (found.refusal?.reason === 'no_paths') return { text: texts.noPaths, skipped: false };
    if (found.refusal !== null) return { text: `${refusalText(found.refusal, found.name)} ${texts.skipped}`, skipped: true };
    if (found.paths.some((path) => path.space === 'short')) return { text: texts.short, skipped: true };
    const size = sizeOf(found);
    const parts = [
      `${texts.paths(found.paths.length, size === null ? t.docker.whole.sizeUnknown : formatBytes(size))}.`,
      found.container === 'running' ? texts.running : found.container === 'stopped' ? texts.stopped : texts.gone,
    ];
    if (found.container === 'running' && found.group.length > 0) parts.push(texts.group(found.group.join(', ')));
    return { text: parts.join(' '), skipped: false };
  }

  const anyShort = mode === 'full' && containers.some((one) => {
    const row = rows[one.itemId];
    return row?.kind === 'ready' && row.check !== null && row.check.refusal === null && row.check.paths.some((path) => path.space === 'short');
  });
  /** One of the ordered containers is gone from Docker, or may be („Nur Docker“ asks Docker nothing here). */
  const unraidNext = mode === 'template' || planned.some((one) => {
    const row = rows[one.itemId];
    return row?.kind === 'ready' && row.check?.container === 'gone';
  });
  const queued = Object.values(sent).filter((one) => one.kind === 'queued').length;

  let body: React.JSX.Element;
  if (phase === 'choose') {
    body = (
      <>
        <p className="ov-dialog-text" id={`${id}-question`}>
          {texts.question}
        </p>
        <div role="radiogroup" aria-labelledby={`${id}-question`} className="ov-choices ov-choices-cards rs-dialog-part">
          {(['full', 'template'] as const).map((one) => (
            <label key={one} className="ov-choice">
              <input
                type="radio"
                className="ov-radio"
                name={`${id}-mode`}
                checked={mode === one}
                aria-labelledby={`${id}-${one}`}
                onChange={() => setMode(one)}
              />
              <span className="ov-choice-text">
                <span id={`${id}-${one}`} className="ov-choice-name">
                  {one === 'full' ? texts.full : texts.template}
                </span>
                <span className="ov-choice-path">{one === 'full' ? texts.fullText : texts.templateText}</span>
              </span>
            </label>
          ))}
        </div>
      </>
    );
  } else {
    body = (
      <>
        <ul className="crd-list">
          {containers.map((one) => {
            const row = rows[one.itemId];
            const line = lineOf(row);
            const answer = sent[one.itemId];
            const nameId = `${id}-name-${one.itemId}`;
            return (
              <li key={one.itemId} className="crd-row" aria-labelledby={nameId}>
                <div className="crd-head">
                  <span className="crd-name" id={nameId}>
                    {one.name}
                  </span>
                  {row?.kind === 'ready' && (
                    <select
                      className="rs-select crd-state"
                      aria-label={texts.stateLabel(one.name)}
                      value={row.stateId}
                      disabled={phase !== 'check' || working}
                      onChange={(event) => {
                        if (mode !== null) void check([one], mode, { [one.itemId]: event.target.value });
                      }}
                    >
                      {row.states.map((state) => (
                        <option key={state.id} value={state.id}>
                          {t.restore.stateLabel(
                            formatStateTime(state.time, now, 'list'), state.sizeBytes === null ? t.log.none : formatStateSize(state.sizeBytes),
                          )}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                {line !== null && (
                  <p className={line.skipped ? 'crd-say crd-skip' : 'crd-say'}>
                    {line.skipped && <StateIcon kind="warning" className="crd-sign" />}
                    <span>{line.text}</span>
                  </p>
                )}
                {answer?.kind === 'queued' && <p className="crd-say">{texts.queued}</p>}
                {answer?.kind === 'refused' && (
                  <p className="rs-error" role="alert">
                    {answer.text}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
        {phase === 'check' && !working && anyShort && <p className="rs-hint">{texts.shortHint}</p>}
        {phase === 'check' && !working && planned.length === 0 && (
          <p className="rs-dialog-part ov-dialog-text" role="alert">
            {texts.nothingLeft}
          </p>
        )}
        {phase === 'check' && !working && anyFull && (
          <label className="cb rs-dialog-part">
            <input type="checkbox" className="cb-input" checked={confirmed} onChange={() => setConfirmed(!confirmed)} />
            <span className="cb-text">
              <span className="cb-label">{texts.confirm(planned.length)}</span>
            </span>
          </label>
        )}
        {phase === 'done' && (
          <div className="rs-dialog-part">
            {queued > 0 && <p className="ov-dialog-text">{texts.done(queued)}</p>}
            {queued > 0 && unraidNext && <p className="ov-dialog-text">{texts.unraidNext}</p>}
          </div>
        )}
      </>
    );
  }

  const status = phase === 'check' && working
    ? texts.checking(progress, containers.length)
    : phase === 'send' ? texts.sending(progress, planned.length) : null;
  const submitLabel = mode === 'template' ? texts.submitTemplate(planned.length) : texts.submitFull(planned.length);

  return (
    <Dialog
      title={texts.title(containers.length)}
      open
      onClose={props.onClose}
      footer={
        phase === 'done' ? (
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {t.common.close}
          </button>
        ) : phase === 'choose' ? (
          <>
            <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
              {t.common.cancel}
            </button>
            <button type="button" className="sb-btn sb-btn-main" aria-disabled={mode === null ? true : undefined} onClick={next}>
              {texts.next}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
              {t.common.cancel}
            </button>
            {phase === 'check' && (
              <button type="button" className="sb-btn sb-btn-quiet" onClick={back}>
                {texts.back}
              </button>
            )}
            {phase === 'check' && !working && planned.length > 0 && (
              <button type="button" className="sb-btn sb-btn-main" aria-disabled={sendLocked ? true : undefined} onClick={() => void send()}>
                {submitLabel}
              </button>
            )}
          </>
        )
      }
    >
      {/* Always there, so a screen reader announces the text when it appears. */}
      <div className="ov-dialog-text" role="status">
        {status}
      </div>
      {body}
    </Dialog>
  );
}
