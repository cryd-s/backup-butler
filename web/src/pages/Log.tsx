import type { RunKind, RunStep, RunSummary } from '@api';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiFailure, getRun, getRuns } from '../api.ts';
import { StateIcon } from '../components/StateIcon.tsx';
import type { StateKind } from '../components/StateIcon.tsx';
import { formatBytes, formatClock, formatDuration, formatStep, formatTime } from '../format.ts';
import { errorText, t } from '../strings.ts';
import '../styles/shell.css';
import '../styles/log.css';

// The runs come from the server, newest first, 50 at a time. The list lives
// under ['runs'], an opened run under ['runs', id]: when the server says the
// runs changed, the live stream makes both stale and the page loads them again.
// A failed request with 401 is handled by the app's query client.

/** As many runs as the server sends at once; a shorter page is the last. */
const PAGE_SIZE = 50;
/** How often the steps of an opened run that still works are asked for again. */
const RUNNING_REFRESH_MS = 5_000;

function failureText(caught: unknown): string {
  const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
  return errorText(failure.code, failure.retryAfterSeconds);
}

function Chevron() {
  return (
    <svg
      className="lg-chevron"
      viewBox="0 0 12 12"
      width="11"
      height="11"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4 2l4 4-4 4" />
    </svg>
  );
}

/** A failure with the button to try again beside it. */
function Failure(props: { error: unknown; onRetry(): void; className: string }) {
  return (
    <div className={props.className} role="alert">
      <p>{failureText(props.error)}</p>
      <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onRetry}>
        {t.common.retry}
      </button>
    </div>
  );
}

/**
 * How long a run took from its beginning to its end; an en dash while it
 * waits or works, when it never began, and when it was interrupted: its end
 * is then only its last step, and how long it really worked is not known.
 */
function durationText(run: RunSummary): string {
  if (run.result === 'interrupted' || run.startedAt === null || run.finishedAt === null) return t.log.none;
  return formatDuration((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000);
}

/** The shape in front of each result (design A7): cancelled, interrupted and waiting are no verdict on the data. */
const RESULT_SHAPE: Record<string, StateKind> = {
  ok: 'ok',
  warning: 'warning',
  error: 'error',
  cancelled: 'off',
  interrupted: 'off',
  running: 'run',
  waiting: 'off',
};

/** The word of the result, the name of its class (log.css) and the shape that goes with it. */
function resultOf(run: RunSummary): { word: string; tone: string; shape: StateKind } {
  const shaped = (word: string, tone: string) => ({ word, tone, shape: RESULT_SHAPE[tone] ?? 'off' });
  if (run.result !== null) return shaped(t.log.result[run.result], run.result);
  return run.startedAt === null ? shaped(t.log.waiting, 'waiting') : shaped(t.log.running, 'running');
}

/**
 * Who started the run and what it was for: a run of a target by its schedule "Zeitplan · Storage Box", of one folder by
 * hand "Von Hand · Fotos", of everything by hand "Von Hand · alles", of one kind alone "Von Hand · Docker" („Nur
 * Docker" beside „Jetzt sichern"); the continuing of first uploads by its own name.
 * Without the name of the target or of the folder (it is gone), or for other scopes, only who started it.
 */
function titleOf(run: RunSummary): string {
  const texts = t.log;
  const who = texts.trigger[run.trigger];
  if (run.trigger === 'resume') return who;
  if ((run.scope.kind === 'target' || run.scope.kind === 'item') && run.scopeName !== null) {
    return texts.runTitle(who, run.scopeName);
  }
  if (run.scope.kind === 'all' && run.trigger === 'manual') return texts.runTitle(who, texts.everything);
  // A kind only a newer server knows has no word here.
  if (run.scope.kind === 'area' && Object.hasOwn(t.overview.areas, run.scope.area)) {
    return texts.runTitle(who, t.overview.areas[run.scope.area]);
  }
  return who;
}

/** The kinds whose title names the folder after the kind: „Wiederherstellen · Fotos", „Stände löschen · Meine Bilder 2024". */
const NAMED_KINDS: readonly RunKind[] = ['restore', 'download', 'delete_states'];

/** A run that is no backup is named by its kind, some with the folder; one of a kind from a newer server by who started it. */
function kindTitleOf(run: RunSummary): string {
  const texts = t.log;
  if (run.kind === 'backup' || !Object.hasOwn(texts.kinds, run.kind)) return titleOf(run);
  const word = texts.kinds[run.kind];
  return NAMED_KINDS.includes(run.kind) && run.scopeName !== null && run.scopeName !== '' ? texts.runTitle(word, run.scopeName) : word;
}

function areasText(run: RunSummary): string {
  return run.areas.length === 0 ? t.log.none : run.areas.map((area) => t.overview.areas[area]).join(', ');
}

/** The shape of a step by its level: a small dot for information, the shape of a warning or of an error. */
const STEP_SHAPE: Record<RunStep['level'], StateKind> = { info: 'info', warning: 'warning', error: 'error' };

/**
 * One step: its time, the shape of its level (its text says what happened),
 * and behind a button what the backup program wrote. That text is shown as
 * it is, as text.
 */
function Step(props: { step: RunStep; kind: RunKind; begun: boolean }) {
  const { step } = props;
  const boxId = useId();
  const [open, setOpen] = useState(false);
  return (
    <li className={`lg-step lg-step-${step.level}`}>
      <span className="lg-step-time num">{formatTime(step.at)}</span>
      <StateIcon kind={STEP_SHAPE[step.level]} className="lg-step-icon" />
      <div className="lg-step-body">
        <p className="lg-step-text">{formatStep(step, props.kind, props.begun)}</p>
        {step.detail !== null && (
          <>
            <button
              type="button"
              className="lg-toggle"
              aria-expanded={open}
              aria-controls={open ? boxId : undefined}
              onClick={() => setOpen(!open)}
            >
              <Chevron />
              {t.log.details}
            </button>
            {/* Focusable, so a long text can be scrolled with the keyboard. */}
            {open && (
              <pre id={boxId} className="lg-detail" tabIndex={0}>
                {step.detail}
              </pre>
            )}
          </>
        )}
      </div>
    </li>
  );
}

/** The steps of an opened run, asked for when it opens; again every 5 s while it works. */
function Steps(props: { runId: string }) {
  const query = useQuery({
    queryKey: ['runs', props.runId],
    queryFn: () => getRun(props.runId),
    refetchInterval: (current) => (current.state.data?.result === null ? RUNNING_REFRESH_MS : false),
  });
  if (query.data === undefined) {
    if (!query.isError) return <p className="lg-note">{t.common.loading}</p>;
    return <Failure className="lg-line" error={query.error} onRetry={() => void query.refetch()} />;
  }
  // A restore that only waited when the app stopped has no line of its beginning (M10).
  const begun = query.data.steps.some((step) => step.code === 'restore_started');
  return (
    <ol className="lg-steps">
      {/* Steps are only ever added at the end, so their place is their key. */}
      {query.data.steps.map((step, index) => (
        <Step key={index} step={step} kind={query.data.kind} begun={begun} />
      ))}
    </ol>
  );
}

/** A run: its row, and below it, when opened, its steps. */
function Run(props: { run: RunSummary; now: Date }) {
  const { run } = props;
  const texts = t.log;
  const stepsId = useId();
  const [open, setOpen] = useState(false);
  const running = run.result === null;
  const result = resultOf(run);
  return (
    <tbody className={open ? 'lg-run lg-run-open' : 'lg-run'} role="rowgroup">
      <tr className="lg-row" role="row">
        <td className="lg-when" role="cell">
          <button
            type="button"
            className="lg-open"
            aria-expanded={open}
            aria-controls={open ? stepsId : undefined}
            onClick={() => setOpen(!open)}
          >
            <Chevron />
            {/* When it began; while it waits, when it was asked for. */}
            <span className="num">{formatClock(run.startedAt ?? run.queuedAt, props.now)}</span>
          </button>
        </td>
        <td className="lg-trigger" role="cell">{kindTitleOf(run)}</td>
        <td className="lg-areas" role="cell">{areasText(run)}</td>
        <td className="lg-result-cell" role="cell">
          {/* A shape and a word, never the colour alone. */}
          <span className={`lg-result lg-result-${result.tone}`}>
            <StateIcon kind={result.shape} />
            {result.word}
          </span>
        </td>
        {/* The labels show only in the narrow layout, where the column headers are not seen. */}
        <td className="lg-value num" role="cell">
          <span className="lg-label">{texts.columns.duration} </span>
          {durationText(run)}
        </td>
        <td className="lg-value num" role="cell">
          <span className="lg-label">{texts.columns.newBytes} </span>
          {running ? texts.none : formatBytes(run.newBytes)}
        </td>
      </tr>
      {open && (
        <tr className="lg-more-row" role="row">
          <td colSpan={6} id={stepsId} className="lg-more" role="cell">
            <Steps runId={run.id} />
          </td>
        </tr>
      )}
    </tbody>
  );
}

function RunTable(props: { runs: RunSummary[]; now: Date; labelledBy: string }) {
  const { columns } = t.log;
  return (
    // The roles stand on the elements: in the narrow layout `display` changes, and a screen reader would drop them.
    <table className="lg-table" aria-labelledby={props.labelledBy} role="table">
      {/* The widths of the wide layout (log.css); the areas take the rest. */}
      <colgroup>
        <col className="lg-col-when" />
        <col className="lg-col-trigger" />
        <col />
        <col className="lg-col-result" />
        <col className="lg-col-duration" />
        <col className="lg-col-bytes" />
      </colgroup>
      <thead role="rowgroup">
        <tr className="lg-cols" role="row">
          <th scope="col" role="columnheader">{columns.startedAt}</th>
          <th scope="col" role="columnheader">{columns.trigger}</th>
          <th scope="col" role="columnheader">{columns.areas}</th>
          <th scope="col" role="columnheader">{columns.result}</th>
          <th scope="col" role="columnheader">{columns.duration}</th>
          <th scope="col" role="columnheader">{columns.newBytes}</th>
        </tr>
      </thead>
      {props.runs.map((run) => (
        <Run key={run.id} run={run} now={props.now} />
      ))}
    </table>
  );
}

export function Log() {
  const titleId = useId();
  const query = useInfiniteQuery({
    queryKey: ['runs'],
    queryFn: ({ pageParam }) => getRuns(pageParam),
    initialPageParam: undefined as string | undefined,
    // The next page starts below the queue time of the last row shown: the server lists by it.
    getNextPageParam: (last) => (last.length === PAGE_SIZE ? last.at(-1)?.queuedAt : undefined),
  });
  const now = new Date();

  let content: ReactNode;
  if (query.data !== undefined) {
    const runs = query.data.pages.flat();
    const loadingOlder = query.isFetchingNextPage;
    content =
      runs.length === 0 ? (
        <p className="shell-text">{t.log.empty}</p>
      ) : (
        <div className="lg-part">
          <RunTable runs={runs} now={now} labelledBy={titleId} />
          {query.hasNextPage && (
            // Locked while it loads, yet focusable, so the focus stays on it.
            <button
              type="button"
              className="lg-older"
              aria-disabled={loadingOlder ? true : undefined}
              onClick={() => {
                if (!loadingOlder) void query.fetchNextPage();
              }}
            >
              {t.log.older}
            </button>
          )}
          {query.isFetchNextPageError && !loadingOlder && (
            <p className="lg-older-error" role="alert">
              {failureText(query.error)}
            </p>
          )}
        </div>
      );
  } else if (query.isError) {
    content = <Failure className="lg-failure" error={query.error} onRetry={() => void query.refetch()} />;
  } else {
    content = <p className="shell-text">{t.common.loading}</p>;
  }

  return (
    <>
      <h1 className="shell-title lg-title" id={titleId}>
        {t.log.title}
      </h1>
      {content}
    </>
  );
}
