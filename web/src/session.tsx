import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { StateResponse } from '@api';
import { getState } from './api.ts';
import type { ApiFailure } from './api.ts';
import { errorText, t } from './strings.ts';

interface SessionValue {
  state: StateResponse | null;
  failure: ApiFailure | null;
  /**
   * Load the state again. Keeps the old state while it loads, and when it
   * fails. Resolves with the failure, or with null once the new state is in.
   */
  refresh(): Promise<ApiFailure | null>;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<StateResponse | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(null);

  const refresh = useCallback(async (): Promise<ApiFailure | null> => {
    try {
      setState(await getState());
      setFailure(null);
      return null;
    } catch (error) {
      const failure = error as ApiFailure;
      setFailure(failure);
      return failure;
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value = useMemo(() => ({ state, failure, refresh }), [state, failure, refresh]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

function useSessionValue(): SessionValue {
  const value = useContext(SessionContext);
  if (value === null) throw new Error('SessionProvider fehlt');
  return value;
}

/** Only valid below `Gate`, once the state is known. */
export function useSession(): { state: StateResponse; refresh(): Promise<ApiFailure | null> } {
  const { state, refresh } = useSessionValue();
  if (state === null) throw new Error('Der Zustand ist noch nicht geladen');
  return { state, refresh };
}

/**
 * What the state allows: the account setup, the login, the backup setup
 * (backup password, emergency key, first target) or the app. The backup setup
 * also stays while the assistant of the first start is open (`assistantOpen`):
 * its steps after the first target end with „Fertig".
 */
export function Gate(props: { setup: ReactNode; login: ReactNode; setupBackup: ReactNode; children: ReactNode }) {
  const { state, failure, refresh } = useSessionValue();
  if (state === null) {
    if (failure === null) return null;
    return (
      <div role="alert">
        <p>{errorText(failure.code, failure.retryAfterSeconds)}</p>
        <button type="button" onClick={() => void refresh()}>
          {t.common.retry}
        </button>
      </div>
    );
  }
  if (!state.setupDone) return <>{props.setup}</>;
  if (!state.loggedIn) return <>{props.login}</>;
  if (!state.backupPasswordSet || !state.emergencyKeyConfirmed || !state.firstTargetAdded || state.assistantOpen) {
    return <>{props.setupBackup}</>;
  }
  return <>{props.children}</>;
}

/**
 * The state as far as it is known, and why not, with the way to load it again: for what stands outside `Gate` (the
 * program for the PC reads it, it has no login).
 */
export function useSessionState(): { state: StateResponse | null; failure: ApiFailure | null; refresh(): Promise<ApiFailure | null> } {
  const { state, failure, refresh } = useSessionValue();
  return { state, failure, refresh };
}
