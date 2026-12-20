import { useRef, useState } from 'react';
import { ApiFailure } from '../api.ts';
import { errorText, t } from '../strings.ts';
import '../styles/setup-backup.css';

// What the steps of the backup setup share (SetupBackup.tsx, SetupAssistant.tsx): how a step moves on once its own
// request went through, and what it shows when the state cannot be loaded then.

export type Refresh = () => Promise<ApiFailure | null>;

export const failureOf = (caught: unknown) => (caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown'));

/**
 * After a step's own request went through: load the state, which brings the
 * next step. Should that fail, `failure` says why. The step then stays locked,
 * as its work is done and doing it again would be wrong, and offers only to
 * load the state again (`moveOn`).
 */
export function useMoveOn(refresh: Refresh) {
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const running = useRef(false);
  async function moveOn(): Promise<void> {
    if (running.current) return;
    running.current = true;
    try {
      setFailure(await refresh());
    } finally {
      running.current = false;
    }
  }
  return { failure, moveOn };
}

/** The state could not be loaded after the step went through: why, and the one thing left to do. */
export function ReloadFailed(props: { failure: ApiFailure; onRetry(): void }) {
  return (
    <div className="sb-reload">
      <p className="auth-error sb-reload-text" role="alert">
        {errorText(props.failure.code, props.failure.retryAfterSeconds)}
      </p>
      {/* The button that was used is locked now; focus goes to this one. */}
      <button type="button" className="sb-btn sb-btn-quiet" autoFocus onClick={props.onRetry}>
        {t.common.retry}
      </button>
    </div>
  );
}
