import { useQueryClient } from '@tanstack/react-query';
import type { JSX } from 'react';
import { Link } from 'react-router';
import { GoogleWay } from '../components/GoogleWay.tsx';
import { Icon } from '../components/Icon.tsx';
import { t } from '../strings.ts';
import '../styles/google.css';

/**
 * „Google Drive verbinden" (/einstellungen/google, T6): the way back to the targets, the heading, what it is about,
 * then the way itself in the region „Google-Zugang". A saved access asks the targets and the overview again, so that a
 * target refused by Google can say what the app finds now (P19); a refusal asks nothing.
 */
export function GoogleSetup(): JSX.Element {
  const client = useQueryClient();
  const way = t.googleWay;

  function reload(): void {
    void client.invalidateQueries({ queryKey: ['targets'] });
    void client.invalidateQueries({ queryKey: ['overview'] });
  }

  return (
    <div className="gw-page">
      <div className="gw-head">
        <Link className="gw-back" to="/einstellungen#ziele">
          <Icon name="back" />
          {way.back}
        </Link>
        <h1 className="gw-h1">{way.title}</h1>
        <p className="gw-lead">{way.intro}</p>
        <p className="gw-lead">{way.account}</p>
      </div>
      <GoogleWay layout="page" onSaved={reload} />
    </div>
  );
}
