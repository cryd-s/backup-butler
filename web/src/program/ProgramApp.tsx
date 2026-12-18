import type { ProgramOpenResponse, ProgramState } from '@api';
import { QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ApiFailure } from '../api.ts';
import { createQueryClient } from '../App.tsx';
import { ServerEventsProvider, useLiveRun } from '../events.ts';
import { RestoreHostContext } from '../restore/host.tsx';
import { RestoreView } from '../restore/RestoreView.tsx';
import { SessionProvider, useSession, useSessionState } from '../session.tsx';
import { t } from '../strings.ts';
import { getProgramState, quitProgram } from './api.ts';
import { Entry } from './Entry.tsx';
import { programErrorText, programHost } from './host.ts';
import { inWindow, tellWindow } from './window.ts';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/program.css';

// The page of the program for the PC: the head (title, version, „Anderes Ziel öffnen", „Beenden"), then either
// „Wo liegen deine Backups?" or the restore views of the app for the target the program has open, without the app's
// parts (no „Stände löschen", no „An den alten Platz", no removed folders, no log). What the views read belongs to the
// target open: another one starts with nothing of the one before (its runs are gone from the server too).

const PROGRAM_STATE = ['program', 'state'] as const;

/** The fingerprints of a server the program met first without the emergency file, for the target they belong to. */
interface FirstKeys { targetId: string; keys: string[] }

function Head(props: {
  version: string; another: boolean; onAnother(): void; locked: boolean; onQuit(): void; quitting: boolean; quitFailure: string | null;
  anotherRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const whyId = useId();
  const anotherWhyId = useId();
  const why = props.locked ? t.program.quitBusy : props.quitFailure;
  return (
    <header className="pg-head">
      <div className="pg-head-title">
        {/* The title stands in the title bar of the window or in the tab; the h1 is there for screen readers only. */}
        <h1 className="pg-title ov-visually-hidden">{t.program.title}</h1>
        <span className="pg-version">{t.program.version(props.version)}</span>
      </div>
      <div className="pg-head-actions">
        {props.another && (
          // Locked while a restore runs: the program would refuse the opening after both passwords were typed.
          <button
            ref={props.anotherRef}
            type="button"
            className="sb-btn sb-btn-quiet"
            aria-disabled={props.locked ? true : undefined}
            aria-describedby={props.locked ? anotherWhyId : undefined}
            onClick={() => {
              if (!props.locked) props.onAnother();
            }}
          >
            {t.program.another}
          </button>
        )}
        <button
          type="button"
          className="sb-btn-text"
          aria-disabled={props.locked || props.quitting ? true : undefined}
          aria-describedby={why === null ? undefined : whyId}
          onClick={() => {
            if (!props.locked && !props.quitting) props.onQuit();
          }}
        >
          {t.program.quit}
        </button>
      </div>
      {props.another && props.locked && (
        <p className="pg-head-why" id={anotherWhyId}>
          {t.program.anotherBusy}
        </p>
      )}
      {why !== null && (
        <p className="pg-head-why" id={whyId} role={props.locked ? undefined : 'alert'}>
          {why}
        </p>
      )}
    </header>
  );
}

/** The page once it is connected: below ServerEventsProvider, with the session's state known. */
function Connected(props: { onQuit(): void; quittingRef: { current: boolean } }) {
  const { state, refresh } = useSession();
  const client = useQueryClient();
  const live = useLiveRun();
  const program = useQuery({ queryKey: PROGRAM_STATE, queryFn: getProgramState, retry: false });
  const open = program.data?.open ?? null;
  const [choosing, setChoosing] = useState(false);
  const [firstKeys, setFirstKeys] = useState<FirstKeys | null>(null);
  /** The target whose views are shown; another one open first drops everything read of the one before. */
  const [shownTarget, setShownTarget] = useState<string | null>(null);
  const [quitting, setQuitting] = useState(false);
  const [quitFailure, setQuitFailure] = useState<string | null>(null);
  const anotherRef = useRef<HTMLButtonElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);

  // A restore that starts or ends changes whether „Beenden" is possible.
  const liveRestore = live?.restore === undefined ? null : live.id;
  const firstLive = useRef(true);
  useEffect(() => {
    if (firstLive.current) {
      firstLive.current = false;
      return;
    }
    void client.invalidateQueries({ queryKey: PROGRAM_STATE });
  }, [liveRestore, client]);

  const openId = open?.targetId ?? null;
  useEffect(() => {
    if (openId === shownTarget) return;
    // Nothing read of another target, no run of it: the server keeps runs only with the target they belong to.
    client.removeQueries({ queryKey: ['restore'] });
    client.removeQueries({ queryKey: ['runs'] });
    setShownTarget(openId);
  }, [openId, shownTarget, client]);

  const host = useMemo(() => (open === null ? null : programHost(open)), [open?.targetId, open?.name, open?.kind]);
  const locked = (program.data?.restoring ?? null) !== null || liveRestore !== null;

  // The window of the program asks before it closes while a restore runs: it is told the first value once the state is
  // known, then every change of `locked`. Outside the window nothing is called.
  const known = program.data !== undefined;
  const told = useRef<boolean | null>(null);
  useEffect(() => {
    if (!known || told.current === locked) return;
    told.current = locked;
    tellWindow(locked ? 'zurueckholen:an' : 'zurueckholen:aus');
  }, [known, locked]);

  // The focus when the form goes and the view comes (after „Öffnen" or „Abbrechen"): to the view's first control, or,
  // while it has none yet, to „Anderes Ziel öffnen". The form puts it on its heading itself.
  const formShown = program.data === undefined || open === null || host === null || choosing;
  const wasForm = useRef(formShown);
  useEffect(() => {
    if (wasForm.current && !formShown) {
      const first = viewRef.current?.querySelector<HTMLElement>('select, input, button, a[href], [tabindex="0"]');
      (first ?? anotherRef.current)?.focus();
    }
    wasForm.current = formShown;
  }, [formShown]);

  function opened(answer: ProgramOpenResponse): void {
    setFirstKeys(answer.firstHostKeys === null ? null : { targetId: answer.targetId, keys: answer.firstHostKeys });
    setChoosing(false);
    client.setQueryData<ProgramState>(PROGRAM_STATE, (before) => ({
      version: before?.version ?? state.version,
      restoring: before?.restoring ?? null,
      // A target just opened has no run yet.
      lastRun: null,
      open: { targetId: answer.targetId, name: answer.name, kind: answer.kind },
    }));
    void client.invalidateQueries({ queryKey: PROGRAM_STATE });
  }

  async function quit(): Promise<void> {
    setQuitting(true);
    setQuitFailure(null);
    // From now on the program may end at any moment: a stream that breaks asks it nothing (ProgramGate, onBroken).
    props.quittingRef.current = true;
    try {
      await quitProgram();
    } catch (caught) {
      const known = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      props.quittingRef.current = false;
      setQuitting(false);
      if (known.code === 'not_logged_in') void refresh();
      setQuitFailure(known.code === 'program_busy' ? t.program.quitBusy : programErrorText(known.code, known.retryAfterSeconds));
      void client.invalidateQueries({ queryKey: PROGRAM_STATE });
      return;
    }
    props.onQuit();
  }

  let body: React.JSX.Element | null;
  if (program.data === undefined) {
    body = program.isError ? (
      <div className="rs-failure" role="alert">
        <p>{programErrorText(program.error instanceof ApiFailure ? program.error.code : 'unknown')}</p>
        <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void program.refetch()}>
          {t.common.retry}
        </button>
      </div>
    ) : null;
  } else if (open === null || host === null) {
    body = <Entry onOpened={opened} />;
  } else {
    const keys = firstKeys !== null && firstKeys.targetId === open.targetId ? firstKeys.keys : null;
    // The run started last for this target (after a reload the page follows none): shown by the view.
    const lastRun = program.data.lastRun ?? null;
    body = (
      <>
        {choosing && <Entry onOpened={opened} onBack={() => setChoosing(false)} />}
        {/* Hidden, not gone, while another target is chosen: a restore that runs stays followed, its result stays. */}
        <div hidden={choosing} ref={viewRef}>
          {keys !== null && (
            <div className="rs-note" role="status">
              <p>{keys.length === 1 ? t.program.firstHostKey : t.program.firstHostKeys}</p>
              <ul className="pg-keys">
                {keys.map((key) => (
                  <li key={key}>
                    <code>{key}</code>
                  </li>
                ))}
              </ul>
              <p>{keys.length === 1 ? t.program.firstHostKeyAfter : t.program.firstHostKeysAfter}</p>
            </div>
          )}
          {shownTarget === open.targetId && (
            <RestoreHostContext.Provider value={host}>
              <RestoreView key={open.targetId} formerFolders={false} lastRun={lastRun === null ? null : { runId: lastRun, targetName: open.name }} />
            </RestoreHostContext.Provider>
          )}
        </div>
      </>
    );
  }

  return (
    <div className="pg">
      <Head
        version={state.version}
        another={open !== null && !choosing}
        onAnother={() => setChoosing(true)}
        locked={locked}
        onQuit={() => void quit()}
        quitting={quitting}
        quitFailure={quitFailure}
        anotherRef={anotherRef}
      />
      <main className="pg-main">{body}</main>
    </div>
  );
}

/**
 * F30: nothing until the state is known; without a connection (whatever the code, also no answer) how to start
 * again; else the page.
 */
function ProgramGate(props: { onQuit(): void; refreshRef: { current: () => void } }) {
  const { state, failure, refresh } = useSessionState();
  const client = useQueryClient();
  const checking = useRef(false);
  /** Set by „Beenden“ before its request, cleared when it is refused: the program ends, nothing is asked of it. */
  const quittingRef = useRef(false);
  // The event stream broke (also while the browser connects again by itself): once at a time, ask whether the program
  // still runs. If it does not answer, loading the state fails too, and the page says it is not connected instead of
  // showing its last state (the window of the program may have been closed).
  const onBroken = useCallback(() => {
    if (quittingRef.current || checking.current) return;
    checking.current = true;
    getProgramState().then(
      (answer) => {
        client.setQueryData(PROGRAM_STATE, answer);
      },
      () => void refresh(),
    ).finally(() => {
      checking.current = false;
    });
  }, [client, refresh]);
  const { refreshRef } = props;
  useEffect(() => {
    refreshRef.current = () => void refresh();
  }, [refreshRef, refresh]);
  if (failure !== null) {
    return (
      <main className="pg pg-main">
        <div className="rs-failure" role="alert">
          {/* No answer at all: the program may still run (its window open), so trying again comes first. */}
          <p>{failure.code === 'network' ? (inWindow() ? t.program.notAnsweringWindow : t.program.notAnswering) : t.program.notConnected}</p>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void refresh()}>
            {t.common.retry}
          </button>
        </div>
      </main>
    );
  }
  if (state === null) return null;
  return (
    <ServerEventsProvider onBroken={onBroken}>
      <Connected onQuit={props.onQuit} quittingRef={quittingRef} />
    </ServerEventsProvider>
  );
}

export function ProgramApp(): React.JSX.Element {
  const [quit, setQuit] = useState(false);
  /** A read refused with 401: the page lost its connection to the program; loading the state shows it. */
  const refreshRef = useRef<() => void>(() => undefined);
  const [client] = useState(() => {
    const made = createQueryClient(() => refreshRef.current());
    // A network that comes back starts no read by itself: during a restore from a Storage Box every read of it is refused.
    // And the browser's idea of being offline holds nothing back: the program answers on 127.0.0.1, also without a
    // network (a USB disk, a router that died with the server, Wi-Fi switched off during a long restore).
    const defaults = made.getDefaultOptions();
    made.setDefaultOptions({
      ...defaults,
      queries: { ...defaults.queries, refetchOnReconnect: false, networkMode: 'always' },
      mutations: { ...defaults.mutations, networkMode: 'always' },
    });
    return made;
  });
  if (quit) {
    return (
      <main className="pg pg-main">
        <p className="pg-ended" role="status">
          {t.program.quitDone}
        </p>
      </main>
    );
  }
  return (
    <QueryClientProvider client={client}>
      <SessionProvider>
        <ProgramGate
          refreshRef={refreshRef}
          onQuit={() => {
            client.clear();
            setQuit(true);
          }}
        />
      </SessionProvider>
    </QueryClientProvider>
  );
}
