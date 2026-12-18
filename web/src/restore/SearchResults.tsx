import type { SearchResponse } from '@api';
import { formatStateTime } from '../format.ts';
import { EntryFacts } from './EntryList.tsx';
import { useRestoreHost } from './host.tsx';
import { pickable, shownPath, type Picked } from './selection.ts';
import '../styles/restore.css';

/** Whether every part of a path is one the server takes. */
function pathPickable(path: string): boolean {
  return path.slice(1).split('/').every(pickable);
}

/**
 * The hits of a search in the whole state, each with its path below the folder and a tick box; more than 500: the
 * sentence to search more exactly, above the 500 the server sent.
 */
export function SearchResults(props: {
  answer: SearchResponse;
  itemName: string;
  stateTime: string;
  picked: Picked[];
  onToggle(entry: Picked): void;
}): React.JSX.Element {
  const { texts } = useRestoreHost();
  const { matches, truncated } = props.answer;
  const when = formatStateTime(props.stateTime, new Date(), 'full');
  return (
    <div>
      <p className="rs-note" role="status">
        {truncated ? texts.searchTooMany : texts.searchHits(matches.length, props.itemName, when)}
      </p>
      {matches.length > 0 && (
        <div className="rs-box">
          <ul className="it-list rs-list">
            {matches.map((match) => {
              const can = pathPickable(match.path);
              return (
                <li key={match.path} className="rs-entry">
                  {can ? (
                    <input
                      type="checkbox"
                      className="cb-input"
                      aria-label={shownPath(match.path)}
                      checked={props.picked.some((one) => one.path === match.path)}
                      onChange={() => props.onToggle({ path: match.path, type: match.type })}
                    />
                  ) : (
                    <span aria-hidden="true" />
                  )}
                  <span className="rs-name">{shownPath(match.path)}</span>
                  <EntryFacts type={match.type} size={match.size} mtime={match.mtime} />
                  {!can && <p className="rs-why">{texts.unpickable}</p>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
