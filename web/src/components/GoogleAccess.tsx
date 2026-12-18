import type { JSX } from 'react';
import { GoogleWay } from './GoogleWay.tsx';
import '../styles/settings.css';
import '../styles/google.css';

export { GOOGLE_CLIENT_KEY, GOOGLE_STEP_KEY, GOOGLE_STEPS_KEY, useGoogleClient } from './GoogleWay.tsx';

/**
 * The way to the Google access under its old name (E11-20): the way in the dialog „Ziel hinzufügen" and in „Verbinden"
 * (`GoogleWay` with `layout="compact"`), unchanged for `GoogleDriveTargetForm` and `Connect.tsx`. The settings link to
 * the page /einstellungen/google themselves, where the whole way is; the part „Google-Zugang" of the settings before
 * stage 11 is gone, so `compact` is the only form left (the prop stays, as every caller passes it).
 */
export function GoogleAccess(props: { onSaved?(clientId: string): void; compact?: boolean }): JSX.Element {
  return <GoogleWay layout="compact" onSaved={props.onSaved} />;
}
