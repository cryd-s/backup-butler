import type { JSX } from 'react';
import { t } from '../strings.ts';
import { SUPPORT_URL } from '../support.ts';
import { ActionLink } from './ActionLink.tsx';

/**
 * „Projekt unterstützen“ at the end of every page of the signed-in app, on the right: a quiet link to the payment page, in a new
 * tab. Nothing at all while no address is set. Its sentence (the tooltip) says that the app is free and that paying is
 * voluntary: nobody gets more for it.
 */
export function SupportLink(props: { url?: string | null }): JSX.Element | null {
  const url = props.url === undefined ? SUPPORT_URL : props.url;
  if (url === null) return null;
  return (
    <p className="shell-support" title={t.shell.supportHint}>
      <ActionLink to={url} external>{t.shell.support}</ActionLink>
    </p>
  );
}
