import { QueryClientContext, useQuery } from '@tanstack/react-query';
import { useContext } from 'react';
import type { TargetView } from '@api';
import { getTargets } from '../api.ts';
import { t } from '../strings.ts';
import '../styles/setup-backup.css';

type Listed = Pick<TargetView, 'id' | 'name' | 'place'>;

/**
 * The sheet itself: the steps, the targets when there are any, the sentence on the stick. Nothing else. `loading`:
 * the list is still being asked for; until it is known, the sheet neither shows a list nor says that there is none.
 */
function SheetBody(props: { targets: Listed[] | undefined; loading: boolean }): React.JSX.Element {
  const sheet = t.help.emergencySheet;
  const targets = props.targets ?? [];
  return (
    <div className="es-sheet" hidden>
      <p className="es-title">{sheet.title}</p>
      <ol className="es-steps">
        {sheet.steps.map((step, index) => (
          <li key={index}>{step}</li>
        ))}
      </ol>
      {targets.length > 0 ? (
        <>
          <p className="es-subtitle">{sheet.targetsTitle}</p>
          <ul className="es-targets">
            {targets.map((target) => (
              <li key={target.id}>
                {target.name}: {target.place}
              </li>
            ))}
          </ul>
        </>
      ) : (
        !props.loading && <p className="es-no-targets">{sheet.noTargets}</p>
      )}
      <p className="es-note">{sheet.noServer}</p>
    </div>
  );
}

function SheetWithTargets(): React.JSX.Element {
  // Names and places only, as the page of the targets shows them; a failed request leaves the list out (the sheet then says where to print it again).
  const query = useQuery({ queryKey: ['targets'], queryFn: getTargets, refetchOnWindowFocus: false });
  return <SheetBody targets={query.data} loading={query.isPending} />;
}

/**
 * The second sheet printed with the emergency key (Design 7.2): the nine steps, the names and places of the targets
 * (no password, no access) and the sentence on the stick. It is `hidden` on screen and shown by the print rules after
 * the first sheet, on a page of its own. Where there is no query client (a bare view in a test), it has no list.
 */
export function EmergencySheet(): React.JSX.Element {
  const client = useContext(QueryClientContext);
  return client === undefined ? <SheetBody targets={undefined} loading={false} /> : <SheetWithTargets />;
}
