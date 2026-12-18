import { Fragment } from 'react';
import { t } from '../strings.ts';
import { EmergencySheet } from './EmergencySheet.tsx';
import '../styles/setup-backup.css';

/** The file a person keeps: the title, an empty line, the key, an empty line, then the sentences. */
function fileText(key: string): string {
  const { sheetTitle, purpose, typeExactly, lookAlikes } = t.emergencyKey;
  return `${sheetTitle}\n\n${key}\n\n${purpose}\n${typeExactly}\n${lookAlikes}\n`;
}

/** Some browsers fetch the file only after the click has returned, so the URL goes a moment later. */
const REVOKE_AFTER_MS = 1000;

function download(key: string): void {
  const url = URL.createObjectURL(new Blob([fileText(key)], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  try {
    link.href = url;
    link.download = t.emergencyKey.fileName;
    link.hidden = true;
    document.body.append(link);
    link.click();
  } finally {
    // Also when the click fails: no link left behind, no URL kept.
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
  }
}

/**
 * The emergency key, large and selectable as one piece of text, with how to
 * type it; „Herunterladen" saves it as a text file, „Drucken" prints only the
 * sheet (see the print rules in setup-backup.css). The sheet's title and the
 * sentence on what the key is for are `hidden` on screen, where the page
 * around says so already, and shown on paper; so are the sentences on the
 * characters that look alike, which matters where the font does not tell
 * 0 from O. The key comes from the caller's state and goes nowhere else.
 */
export function EmergencyKeyView(props: { emergencyKey: string }): React.JSX.Element {
  const groups = props.emergencyKey.split('-');
  const last = groups.length - 1;
  return (
    <div className="ek">
      <div className="ek-sheet">
        <p className="ek-sheet-title" hidden>
          {t.emergencyKey.sheetTitle}
        </p>
        {/* One text with a break chance after each hyphen: it wraps between groups, never inside one. */}
        <p className="ek-key">
          {groups.map((group, index) => (
            <Fragment key={index}>
              {index < last ? `${group}-` : group}
              {index < last && <wbr />}
            </Fragment>
          ))}
        </p>
        <p className="ek-note" hidden>
          {t.emergencyKey.purpose}
        </p>
        <p className="ek-note">{t.emergencyKey.typeExactly}</p>
        <p className="ek-note" hidden>
          {t.emergencyKey.lookAlikes}
        </p>
      </div>
      <EmergencySheet />
      <div className="ek-actions">
        <button type="button" className="sb-btn sb-btn-quiet" onClick={() => download(props.emergencyKey)}>
          {t.emergencyKey.download}
        </button>
        <button type="button" className="sb-btn sb-btn-quiet" onClick={() => window.print()}>
          {t.emergencyKey.print}
        </button>
      </div>
    </div>
  );
}
