import type { LiveRun, ServerEvent } from '@api';
import { useQueryClient } from '@tanstack/react-query';
import { createContext, createElement, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { useSession } from './session.tsx';

// The server's live stream: the running backup and what changed. The running
// backup lives in a small store outside React state, so a progress event
// renders only the components that call useLiveRun, not the whole app.

type Change = Extract<ServerEvent, { type: 'changed' }>['what'];

/** The query each change makes stale. A prefix: ['runs'] covers the opened run ['runs', id] too. */
const QUERY_OF: Record<Change, readonly string[]> = {
  overview: ['overview'],
  runs: ['runs'],
  targets: ['targets'],
  /** The state of a channel of the notifications changed (Design 15). */
  notify: ['notify'],
};

interface LiveRunStore {
  get(): LiveRun | null;
  /** The run whose end the stream told last; null before any. */
  ended(): string | null;
  subscribe(listener: () => void): () => void;
}

function createLiveRunStore(): LiveRunStore & { set(run: LiveRun | null): void; receive(run: LiveRun | null): void } {
  let current: LiveRun | null = null;
  let ended: string | null = null;
  const listeners = new Set<() => void>();
  function set(run: LiveRun | null): void {
    if (run === current) return;
    current = run;
    for (const listener of listeners) listener();
  }
  return {
    get: () => current,
    ended: () => ended,
    /** Without the stream (it gave up, or the provider goes): no run is shown, none has ended. */
    set,
    /** What the stream tells: a run, or null when the one shown has ended. */
    receive(run) {
      if (run === null && current !== null) ended = current.id;
      set(run);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Outside a provider nothing runs. */
const NO_RUN: LiveRunStore = { get: () => null, ended: () => null, subscribe: () => () => undefined };

const LiveRunContext = createContext<LiveRunStore>(NO_RUN);

/** The content of an event; undefined when it is no JSON. */
function contentOf(event: Event): unknown {
  try {
    return JSON.parse((event as MessageEvent<string>).data) as unknown;
  } catch {
    return undefined;
  }
}

function isChange(value: unknown): value is Change {
  return typeof value === 'string' && Object.hasOwn(QUERY_OF, value);
}

/** The wait before a stream that gave up is opened again: doubled after each failed try, at most a minute. */
const FIRST_RETRY_MS = 5_000;
const LAST_RETRY_MS = 60_000;

/**
 * Follows /api/events while the person is signed in. A change makes its
 * query stale; after a reconnect all four are, since changes may have been
 * missed. When the browser gives up for good, the session is asked once: if
 * it ended, the login page appears and with it this provider goes. If it is
 * still valid (as when a proxy answered 502 while the container restarted),
 * a new stream is opened after 5 s, then 10, 20, 40 and 60 s. Without
 * EventSource everything works, only not live. It lives below Gate, where
 * the session is known, and inside the QueryClientProvider.
 */
export function ServerEventsProvider(props: {
  children: ReactNode;
  /**
   * Called on every error of the stream, also while the browser connects again by itself (the program for the PC asks
   * whether it still runs). The app passes none.
   */
  onBroken?(): void;
}): React.JSX.Element {
  const { state, refresh } = useSession();
  const client = useQueryClient();
  const [store] = useState(createLiveRunStore);
  const signedIn = state.loggedIn;
  const onBroken = useRef(props.onBroken);
  onBroken.current = props.onBroken;

  useEffect(() => {
    if (!signedIn || typeof EventSource === 'undefined') return;
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let retryMs = FIRST_RETRY_MS;
    /** Until the first stream opened or gave up, the pages' own queries are current. */
    let firstStream = true;
    let stopped = false;

    function reloadEverything(): void {
      for (const queryKey of Object.values(QUERY_OF)) void client.invalidateQueries({ queryKey });
    }

    async function retryLater(): Promise<void> {
      await refresh();
      // When the session ended, Gate removes this provider; its cleanup sets `stopped` and clears the timer.
      if (stopped) return;
      retry = setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, LAST_RETRY_MS);
    }

    function connect(): void {
      const current = new EventSource('/api/events');
      source = current;
      let gaveUp = false;

      current.addEventListener('open', () => {
        retryMs = FIRST_RETRY_MS;
        if (firstStream) firstStream = false;
        else reloadEverything();
      });
      current.addEventListener('run', (event) => {
        const run = contentOf(event);
        // A run or null; a broken event leaves the last one standing.
        if (typeof run === 'object') store.receive(run as LiveRun | null);
      });
      current.addEventListener('changed', (event) => {
        const what = (contentOf(event) as { what?: unknown } | null | undefined)?.what;
        if (isChange(what)) void client.invalidateQueries({ queryKey: QUERY_OF[what] });
      });
      current.addEventListener('error', () => {
        onBroken.current?.();
        // While connecting again (CONNECTING) the browser does it by itself: nothing to show.
        if (current.readyState !== EventSource.CLOSED || gaveUp) return;
        gaveUp = true;
        firstStream = false;
        store.set(null);
        void retryLater();
      });
    }

    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      source?.close();
      store.set(null);
    };
  }, [signedIn, client, refresh, store]);

  return createElement(LiveRunContext.Provider, { value: store }, props.children);
}

/** The backup that runs right now, or null. Renders again on every progress event. */
export function useLiveRun(): LiveRun | null {
  const store = useContext(LiveRunContext);
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/** The run whose end the stream told last, or null. A stream that only loses its connection leaves it as it was. */
export function useEndedRunId(): string | null {
  const store = useContext(LiveRunContext);
  return useSyncExternalStore(store.subscribe, store.ended, store.ended);
}

/**
 * The run a page shows: the stream's, else the one the overview names (as
 * while the stream is down), unless that is the run the stream told has
 * ended. An overview loaded during the run would show it again for a moment.
 */
export function shownRun(live: LiveRun | null, fromOverview: LiveRun | null, endedId: string | null): LiveRun | null {
  if (live !== null) return live;
  return fromOverview !== null && fromOverview.id !== endedId ? fromOverview : null;
}
