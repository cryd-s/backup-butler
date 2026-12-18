import type { JSX, ReactNode } from 'react';
import { Link } from 'react-router';
import { t } from '../strings.ts';
import { Icon, type IconName } from './Icon.tsx';

/**
 * A link in the look of a quiet button with an amber border (T3.3), its symbol before the words: „Google Drive
 * verbinden“ in „Ziele“. `external` opens a page of another site in a new tab: then it is an `<a>` with the symbol
 * `external`, and its name says that it opens a new tab. Its words never name a page of the navigation (T2.8).
 */
export function ActionLink(props: { to: string; icon?: IconName; external?: boolean; children: ReactNode }): JSX.Element {
  const className = 'sb-btn sb-btn-quiet sb-btn-accent';
  if (props.external === true) {
    return (
      <a className={className} href={props.to} target="_blank" rel="noopener noreferrer">
        <Icon name="external" />
        {props.children}{' '}
        <span className="ov-visually-hidden">{t.googleWay.newTab}</span>
      </a>
    );
  }
  return (
    <Link className={className} to={props.to}>
      {props.icon !== undefined && <Icon name={props.icon} />}
      {props.children}
    </Link>
  );
}
