import type { EmergencyFile, EmergencyTarget } from '@api';
import { useId } from 'react';
import { t } from '../strings.ts';
import '../styles/settings.css';
import '../styles/setup-backup.css';
import { ProgramDownloads } from './ProgramDownloads.tsx';

const FILE_NAME = 'backup-notfall.json';

/** Some browsers fetch the file only after the click has returned, so the URL goes a moment later. */
const REVOKE_AFTER_MS = 1000;

/** Saves the file the server sent, as it is: no new request. */
function downloadEmergencyFile(file: EmergencyFile): void {
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(file, null, 2)}
`], { type: 'application/json' }));
  const link = document.createElement('a');
  try {
    link.href = url;
    link.download = FILE_NAME;
    link.hidden = true;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
  }
}

/**
 * „Was du im Notfall brauchst": where each target is (kind, address, port, user, folder; a target on a path only its
 * folder; one in OneDrive only its folder, as „Ordner in OneDrive" of the program takes it; one in Google Drive its folder
 * and the client id, with the line that the client secret is in the emergency file when the file holds it), never a password or the client
 * secret, and under each Storage Box the sentence on the password of its sub-account, by how it logs
 * in (the app keeps the password of one that logs in with it); an S3 store its address, its Speicherbereich and its
 * folder, and under it the sentence that the program needs its access key (never in the file). The list comes
 * from the caller's state, with the key, and goes nowhere else.
 */
export function EmergencyTargets(props: { targets: EmergencyTarget[]; emergencyFile?: EmergencyFile; emergencyFileUnavailable?: boolean }): React.JSX.Element | null {
  const headingId = useId();
  const texts = t.settings.key;
  if (props.targets.length === 0) return null;
  const rows = texts.emergencyRows;
  // The file holds the client secret exactly when the server names the client of a Google Drive target, and only a file
  // that can be made holds anything: the line says so only then (the button's condition).
  const fileThere = props.emergencyFile !== undefined && props.emergencyFileUnavailable !== true;
  return (
    <section className="st-emergency" aria-labelledby={headingId}>
      <h3 className="st-emergency-heading" id={headingId}>
        {texts.emergencyTitle}
      </h3>
      <ul className="st-emergency-list">
        {props.targets.map((target, index) => {
          const lines: [string, string][] = [[rows.kind, texts.emergencyKinds[target.kind]]];
          if (target.host !== undefined) lines.push([rows.host, target.host]);
          if (target.port !== undefined) lines.push([rows.port, String(target.port)]);
          // A NAS or PC without login has no user to write down (Etappe 10).
          if (target.guest === true) lines.push([rows.user, texts.emergencyGuest]);
          else if (target.user !== undefined) lines.push([rows.user, target.user]);
          // The share of a NAS or PC and the storage area of S3, each before the folder in it.
          if (target.share !== undefined) lines.push([rows.share, target.share]);
          if (target.bucket !== undefined) lines.push([rows.bucket, target.bucket]);
          // A folder in OneDrive or Google Drive is named as the program's field takes it: the folder alone, under that
          // field's label. Google Drive adds the client id; its client secret is in the emergency file, never here (F4).
          if (target.kind === 'gdrive') {
            if (target.path !== undefined) lines.push([t.googleDrive.emergencyFolder, target.path]);
            if (target.clientId !== undefined) lines.push([t.googleDrive.emergencyClientId, target.clientId]);
          } else if (target.path !== undefined) {
            lines.push(target.kind === 'onedrive' ? [t.oneDrive.path, target.path] : [rows.path, target.path]);
          }
          return (
            <li key={index} className="st-emergency-target">
              <p className="st-emergency-name">{target.name}</p>
              <dl className="st-emergency-rows">
                {lines.map(([label, value]) => (
                  <div key={label} className="st-emergency-row">
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
              {target.kind === 'gdrive' && target.clientId !== undefined && fileThere && (
                <p className="st-emergency-note">{t.googleDrive.emergencyClientSecret}</p>
              )}
              {target.kind === 'storagebox' && (
                <p className="st-emergency-note">
                  {target.auth === 'password' ? texts.emergencyStorageBoxPassword : texts.emergencyStorageBox}
                </p>
              )}
              {/* The key of an S3 store is not in the emergency file (SD2, SD10): the program needs it typed. */}
              {target.kind === 's3' && <p className="st-emergency-note">{texts.emergencyS3}</p>}
            </li>
          );
        })}
      </ul>
      {props.emergencyFileUnavailable === true && (
        <p className="st-emergency-note st-emergency-file" role="status">
          {texts.fileUnavailable}
        </p>
      )}
      {fileThere && (
        <div className="st-emergency-file">
          <button type="button" className="sb-btn sb-btn-quiet" onClick={() => downloadEmergencyFile(props.emergencyFile!)}>
            {texts.emergencyFile}
          </button>
          <p className="st-emergency-note">{texts.emergencyFileText}</p>
        </div>
      )}
      {/* Etappe 19: where the targets are, and next to it the program that reads them, also when no file can be made. */}
      <ProgramDownloads />
    </section>
  );
}
