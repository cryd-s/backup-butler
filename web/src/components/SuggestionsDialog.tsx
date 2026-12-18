import type { SuggestionView } from '@api';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiFailure, answerSuggestion, getSuggestions } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import '../styles/setup-backup.css';
import '../styles/overview.css';
import '../styles/docker.css';

const keyOf = (view: SuggestionView): string => `${view.name}\n${view.needs}`;

/**
 * The suggestions for „braucht“, computed fresh when the dialog opens. Each line says who needs whom and why, never a
 * value; „Übernehmen“ writes the need, „Stimmt nicht“ stops the suggestion. After either answer the line is gone and
 * `onChanged` lets the page reload; after „Übernehmen“ the list is asked for again, so that a line that would now close
 * a circle goes (I5). A line the server no longer knows goes as well; any other refusal stands under its line, a circle
 * with its chain and the way on.
 */
export function SuggestionsDialog(props: { onClose(): void; onChanged(): void }): React.JSX.Element {
  const texts = t.docker.suggestions;
  const { refresh } = useSession();
  const query = useQuery({ queryKey: ['docker-suggestions'], queryFn: getSuggestions, refetchOnWindowFocus: false, gcTime: 0, staleTime: 0 });
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(() => new Map());

  const lines = (query.data?.suggestions ?? []).filter((view) => !answered.has(keyOf(view)));

  function text(caught: unknown): string {
    const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
    if (failure.code === 'not_logged_in') void refresh();
    // M3: here Docker's whole list is read, not one container.
    if (failure.code === 'docker_unreachable') return texts.unreachable;
    if (failure.code === 'needs_circle') {
      const circle = failure.chain === undefined ? errorText(failure.code) : t.docker.needs.circle(failure.chain);
      return `${circle} ${texts.circleHint}`;
    }
    return errorText(failure.code, failure.retryAfterSeconds);
  }

  async function answer(view: SuggestionView, how: 'confirm' | 'refuse'): Promise<void> {
    if (busyKey !== null) return;
    const key = keyOf(view);
    setBusyKey(key);
    setErrors((previous) => {
      const next = new Map(previous);
      next.delete(key);
      return next;
    });
    let stored = false;
    try {
      await answerSuggestion(view.name, view.needs, how);
      stored = how === 'confirm';
    } catch (caught) {
      if (!(caught instanceof ApiFailure && caught.code === 'not_found')) {
        setErrors((previous) => new Map(previous).set(key, text(caught)));
        setBusyKey(null);
        return;
      }
    }
    setAnswered((previous) => new Set(previous).add(key));
    setBusyKey(null);
    props.onChanged();
    // I5: a stored need hides what would now close a circle (the other direction above all).
    if (stored) void query.refetch();
  }

  return (
    <Dialog
      title={texts.title}
      open
      onClose={props.onClose}
      footer={
        <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
          {t.common.close}
        </button>
      }
    >
      {query.isPending ? (
        <p className="ov-dialog-text ov-muted">{t.common.loading}</p>
      ) : query.isError ? (
        <div className="ov-line" role="alert">
          <p className="ov-error">{text(query.error)}</p>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void query.refetch()}>
            {t.common.retry}
          </button>
        </div>
      ) : lines.length === 0 ? (
        <p className="ov-dialog-text">{texts.none}</p>
      ) : (
        <ul className="dk-suggestions">
          {lines.map((view) => {
            const key = keyOf(view);
            const error = errors.get(key);
            return (
              <li key={key} className="dk-suggestion">
                <p className="ov-dialog-text">{texts.line(view)}</p>
                <div className="dk-suggestion-buttons">
                  <button type="button" className="sb-btn sb-btn-quiet" disabled={busyKey !== null} onClick={() => void answer(view, 'confirm')}>
                    {texts.accept}
                  </button>
                  <button type="button" className="sb-btn sb-btn-quiet" disabled={busyKey !== null} onClick={() => void answer(view, 'refuse')}>
                    {texts.refuse}
                  </button>
                </div>
                {error !== undefined && (
                  <p className="ov-error" role="alert">
                    {error}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Dialog>
  );
}
