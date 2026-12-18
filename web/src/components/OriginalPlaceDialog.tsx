import type { PreviewResponse } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiFailure } from '../api.ts';
import { formatBytes, formatClock, formatDate, formatStateTime } from '../format.ts';
import { previewRestore, startRestore } from '../restore/api.ts';
import { type PickContext, selectionText, targetFailureText } from '../restore/RestoreView.tsx';
import { shownPath } from '../restore/selection.ts';
import { useSession } from '../session.tsx';
import { t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import '../styles/setup-backup.css';
import '../styles/overview.css';
import '../styles/restore.css';

type Preview =
  | { state: 'loading' }
  | { state: 'ready'; answer: PreviewResponse }
  | { state: 'failed'; text: string };

type Choice = 'keep' | 'replace';

/**
 * „An den alten Platz": what the server's own preview found at the place, and the choice between keeping and replacing.
 * The preview is asked for once when the dialog opens and again only when the owner asks („Vorschau neu laden"): each
 * request keeps a preview on the server. „Ersetzen" sends the previewId of the preview shown, so the server replaces
 * exactly what stands here; with a preview that failed, a missing place or too many other versions only „Behalten" is
 * offered. The dialog can always be closed; an answer that comes after it closed changes nothing. Mounted only while
 * open.
 */
export function OriginalPlaceDialog(props: {
  ctx: PickContext;
  /** A container the overview knows and that is not gone: the box „… dafür kurz anhalten (empfohlen)“, ticked. */
  stoppable?: boolean;
  /** The other members of its group, in stop order (ContainerFacts.group): the explanation names them (P60). */
  group?: string[];
  onClose(): void;
}): React.JSX.Element {
  const { ctx } = props;
  const texts = t.restore.original;
  const { refresh } = useSession();
  const id = useId();
  const [preview, setPreview] = useState<Preview>({ state: 'loading' });
  const [choice, setChoice] = useState<Choice>('keep');
  const [starting, setStarting] = useState(false);
  const stopBox = props.stoppable === true && ctx.container === true;
  const group = props.group ?? [];
  const [stop, setStop] = useState(true);
  const [failure, setFailure] = useState<{ text: string; expired: boolean } | null>(null);
  /** False once the dialog is gone: a late answer then changes nothing. */
  const mounted = useRef(false);
  /** The request whose answer counts; an older one's is dropped. */
  const generation = useRef(0);
  /** The preview of the opening was asked for (a second effect of StrictMode asks nothing). */
  const asked = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function ask(): void {
    generation.current += 1;
    const mine = generation.current;
    setPreview({ state: 'loading' });
    setChoice('keep');
    setFailure(null);
    (ctx.root === undefined
      ? previewRestore(ctx.targetId, ctx.itemId, ctx.stateId, ctx.paths)
      : ctx.area === undefined
        ? previewRestore(ctx.targetId, ctx.itemId, ctx.stateId, ctx.paths, ctx.root)
        : previewRestore(ctx.targetId, ctx.itemId, ctx.stateId, ctx.paths, ctx.root, ctx.area)
    ).then(
      (answer) => {
        if (mounted.current && mine === generation.current) setPreview({ state: 'ready', answer });
      },
      (caught: unknown) => {
        if (!mounted.current || mine !== generation.current) return;
        const known = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
        if (known.code === 'not_logged_in') void refresh();
        setPreview({ state: 'failed', text: targetFailureText(known, ctx.targetName, 'dialog') });
      },
    );
  }

  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    ask();
    // Once, when it opens.
  }, []);

  const answer = preview.state === 'ready' ? preview.answer : null;
  const expired = failure?.expired === true;
  const locked = answer === null || starting || expired;

  async function submit(): Promise<void> {
    if (locked || answer === null) return;
    const replace = choice === 'replace' && answer.replaceOffered;
    setStarting(true);
    setFailure(null);
    const mine = generation.current;
    let runId: string;
    try {
      const body = {
        paths: ctx.paths,
        to: answer.previewId === null
          ? { kind: 'original' as const, replace }
          : { kind: 'original' as const, replace, previewId: answer.previewId },
        ...(ctx.root === undefined ? {} : { root: ctx.root }),
        ...(stopBox ? { stopContainer: stop } : {}),
      };
      // A removed container: with its area (P46); everything else as before.
      ({ runId } = await (ctx.area === undefined
        ? startRestore(ctx.targetId, ctx.itemId, ctx.stateId, body)
        : startRestore(ctx.targetId, ctx.itemId, ctx.stateId, body, ctx.area)));
    } catch (caught) {
      if (!mounted.current || mine !== generation.current) return;
      const known = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (known.code === 'not_logged_in') void refresh();
      setStarting(false);
      if (known.code === 'invalid_input' && known.field === 'paths') setFailure({ text: t.restore.pathsTooMany, expired: false });
      else setFailure({ text: targetFailureText(known, ctx.targetName, 'dialog'), expired: known.code === 'preview_expired' });
      return;
    }
    if (!mounted.current) return;
    ctx.started(runId);
    props.onClose();
  }

  const day = formatDate(ctx.stateTime);
  const now = new Date();
  const offersReload = preview.state === 'failed' || expired;

  let found: React.JSX.Element | null = null;
  if (answer !== null) {
    const shown = answer.updatedNames;
    const more = answer.updated - shown.length;
    let only: string | null = null;
    if (answer.previewFailed) only = texts.previewFailed;
    else if (answer.placeMissing) only = texts.placeMissing(answer.place);
    else if (!answer.replaceOffered) only = texts.tooManyToReplace;
    found = (
      <>
        {!answer.previewFailed && !answer.placeMissing && (
          <div className="rs-dialog-part">
            <p className="ov-dialog-text">{texts.looked}</p>
            <ul className="rs-dialog-list">
              <li>{texts.missing(answer.restored)}</li>
              <li>
                {texts.other(answer.updated)}
                {shown.length > 0 && (
                  <ul className="rs-dialog-list">
                    {shown.map((name) => (
                      <li key={name.path}>
                        <span>{shownPath(name.path)}</span>{' '}
                        <span className="rs-dialog-row-where">{texts.otherRow(formatBytes(name.sizeHere), formatClock(name.mtimeHere, now))}</span>
                      </li>
                    ))}
                    {more > 0 && <li>{texts.otherMore(more)}</li>}
                  </ul>
                )}
              </li>
              <li>{texts.same(answer.unchanged)}</li>
            </ul>
          </div>
        )}
        {answer.skipped.length > 0 && (
          <ul className="rs-dialog-part rs-dialog-list">
            {answer.skipped.map((skipped) => (
              <li key={skipped.path}>
                {texts.skipped(shownPath(skipped.path))}
              </li>
            ))}
          </ul>
        )}
        {only !== null && <p className="rs-dialog-part ov-dialog-text">{only}</p>}
        {answer.replaceOffered && (
          <div className="rs-dialog-part">
            <p className="ov-dialog-text" id={`${id}-question`}>
              {texts.question}
            </p>
            <div role="radiogroup" aria-labelledby={`${id}-question`} className="ov-choices ov-choices-cards rs-dialog-part">
              {(['keep', 'replace'] as const).map((one) => (
                <label key={one} className="ov-choice">
                  <input
                    type="radio"
                    className="ov-radio"
                    name={`${id}-choice`}
                    checked={choice === one}
                    disabled={starting}
                    aria-labelledby={`${id}-${one}`}
                    onChange={() => setChoice(one)}
                  />
                  <span className="ov-choice-text">
                    <span id={`${id}-${one}`} className="ov-choice-name">
                      {one === 'keep' ? texts.keep : texts.replace(day)}
                    </span>
                  </span>
                </label>
              ))}
            </div>
            {choice === 'replace' && <p className="rs-hint">{texts.replaceExact}</p>}
          </div>
        )}
        {stopBox && (
          <div className="rs-dialog-part">
            <label className="cb">
              <input type="checkbox" className="cb-input" checked={stop} disabled={starting} onChange={() => setStop(!stop)} />
              <span className="cb-label">{t.docker.restore.stop(ctx.itemName)}</span>
            </label>
            <p className="rs-hint">
              {group.length > 0
                ? t.docker.restore.stopExplainGroup(ctx.itemName, group.join(', '))
                : t.docker.restore.stopExplain(ctx.itemName)}
            </p>
          </div>
        )}
        <p className="rs-dialog-part ov-dialog-text">{texts.nothingDeleted}</p>
        <p className="ov-dialog-text">{texts.unsure}</p>
      </>
    );
  }

  return (
    <Dialog
      title={texts.title}
      open
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {t.common.cancel}
          </button>
          <button
            type="button"
            className="sb-btn sb-btn-main"
            aria-disabled={locked ? true : undefined}
            onClick={() => void submit()}
          >
            {texts.submit}
          </button>
        </>
      }
    >
      <p className="ov-dialog-text">
        {texts.what(selectionText(ctx.picked, ctx.paths), ctx.itemName, formatStateTime(ctx.stateTime, now, 'full'))}
      </p>
      {/* The place as the server checked it for this preview. */}
      {answer !== null && <p className="ov-dialog-text">{texts.where(answer.place)}</p>}
      <div className="rs-dialog-part" role="status">
        {preview.state === 'loading' ? t.restore.openingHere : null}
      </div>
      {preview.state === 'failed' && (
        <p className="rs-dialog-part ov-dialog-text" role="alert">
          {preview.text}
        </p>
      )}
      {found}
      {failure !== null && (
        <p className="rs-error" role="alert">
          {failure.text}
        </p>
      )}
      {offersReload && (
        <p className="rs-dialog-part">
          <button type="button" className="sb-btn sb-btn-quiet" onClick={ask}>
            {texts.reload}
          </button>
        </p>
      )}
    </Dialog>
  );
}
