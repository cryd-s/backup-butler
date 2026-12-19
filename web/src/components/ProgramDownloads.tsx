import { useId, type JSX } from 'react';
import {
  PROGRAM_RELEASE,
  PROGRAM_RELEASES_ADDRESS,
  PROGRAM_RELEASES_URL,
  PROGRAM_SYSTEMS,
  programDownloadUrl,
} from '../program-downloads.ts';
import { t } from '../strings.ts';
import '../styles/program-downloads.css';
import { Icon } from './Icon.tsx';

/**
 * The downloads of the restore program for the PC (Etappe 19): one link for each system, to the ZIP of the released
 * version at the public project, and one to the page of all versions. Plain links: the page asks the other site
 * nothing until someone clicks. Each opens a new tab, so the app stays where it is, and sends no referrer, so the
 * address of the server at home does not travel along.
 */
export function ProgramDownloads(): JSX.Element {
  const titleId = useId();
  const texts = t.help.downloads;
  return (
    <div className="pd" role="group" aria-labelledby={titleId}>
      <p className="pd-title" id={titleId}>
        {texts.title}
      </p>
      <p className="pd-text">{texts.text(PROGRAM_RELEASE)}</p>
      <ul className="pd-list">
        {PROGRAM_SYSTEMS.map((system) => (
          <li key={system}>
            <a className="sb-btn sb-btn-quiet" href={programDownloadUrl(system)} target="_blank" rel="noopener noreferrer">
              <Icon name="external" />
              {texts.systems[system]} <span className="ov-visually-hidden">{t.googleWay.newTab}</span>
            </a>
          </li>
        ))}
      </ul>
      {/* The address is written out: someone may want it on paper, or type it on another PC. */}
      <p className="pd-all">
        {texts.all}{' '}
        <a href={PROGRAM_RELEASES_URL} target="_blank" rel="noopener noreferrer">
          {PROGRAM_RELEASES_ADDRESS} <span className="ov-visually-hidden">{t.googleWay.newTab}</span>
        </a>
      </p>
    </div>
  );
}
