import type { TargetAccessInput, TargetView } from '@api';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, changeTargetAccess } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import { FieldError, describedBy } from './FieldError.tsx';
// The fields (auth.css), the quiet and main buttons (setup-backup.css), the reason under a field (overview.css)
// and the lines of a dialog (settings.css).
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/overview.css';
import '../styles/settings.css';

type Field = 'user' | 'password' | 'accessKeyId' | 'secretAccessKey';

/** What the server answered when the new access is stored. */
interface Done {
  userChanged: boolean;
  keyFallback: boolean;
  /** The request was „Ohne Anmeldung"; the sentence on the emergency file then names the guest. */
  guest: boolean;
}

/**
 * „Zugang ändern" of a Storage Box, an SFTP server, a NAS or an S3 store (Etappe 8, Design 2.7). Mounted only while
 * open, so each opening starts afresh; `onClose` closes it.
 * The user stands in its field as stored; the password and the secret part are always empty. „Prüfen und speichern"
 * sends the new access: the server proves it opens the same backup before it stores it. The password and the secret
 * part leave the state of the form the moment they are sent, whatever the answer.
 */
export function AccessDialog(props: { target: TargetView; onClose(): void }): React.JSX.Element {
  const { target } = props;
  const texts = t.settings.targets.access;
  const isS3 = target.kind === 's3';
  const isNas = target.kind === 'nas';
  const labels = isNas ? t.nasForm : t.remoteForm;
  const { refresh } = useSession();
  const queryClient = useQueryClient();
  const formId = useId();
  const baseId = useId();
  const ids = (field: Field | 'error') => `${baseId}-${field}`;
  // A NAS can be without login (Etappe 10); the choice starts as the target is.
  const [guest, setGuest] = useState(isNas && target.guest === true);
  const [user, setUser] = useState(target.user ?? '');
  const [password, setPassword] = useState('');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [reasons, setReasons] = useState<Partial<Record<Field, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Done | null>(null);

  /** The fields the form refuses before anything is sent. */
  function check(): Partial<Record<Field, string>> {
    const found: Partial<Record<Field, string>> = {};
    if (isS3) {
      // The key as the S3 form takes it: no space, nothing empty; the server checks the rest.
      if (accessKeyId === '' || /\s/.test(accessKeyId)) found.accessKeyId = t.s3Form.errors.key;
      if (secretAccessKey === '' || /\s/.test(secretAccessKey)) found.secretAccessKey = t.s3Form.errors.key;
      return found;
    }
    // A guest has neither user nor password.
    if (isNas && guest) return found;
    const typedUser = user.trim();
    if (typedUser === '' || (isNas && /\s/.test(typedUser))) found.user = labels.errors.user;
    if (password === '') found.password = labels.errors.password;
    return found;
  }

  /** A refusal at a field: the field's own sentence; null when the field is not one of this form. */
  function fieldText(field: string | undefined): [Field, string] | null {
    switch (field) {
      case 'user':
      case 'password':
        return isS3 ? null : [field, labels.errors[field]];
      case 'accessKeyId':
      case 'secretAccessKey':
        return isS3 ? [field, t.s3Form.errors.key] : null;
      default:
        return null;
    }
  }

  async function send(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy || done !== null) return;
    const found = check();
    setReasons(found);
    setError(null);
    if (Object.keys(found).length > 0) return;
    const input: TargetAccessInput = isS3
      ? { kind: 's3', accessKeyId, secretAccessKey }
      : isNas && guest
        ? { kind: 'nas', guest: true }
        : { kind: target.kind as 'storagebox' | 'sftp' | 'nas', user: user.trim(), password };
    // The secrets leave the form now: a refusal asks for them again, success needs them no more.
    setPassword('');
    setSecretAccessKey('');
    setBusy(true);
    try {
      const answer = await changeTargetAccess(target.id, input);
      setDone({ userChanged: answer.userChanged, keyFallback: answer.keyFallback, guest: 'guest' in input });
      if (input.kind !== 's3' && !('guest' in input)) setUser(answer.target.user ?? input.user);
      void queryClient.invalidateQueries({ queryKey: ['targets'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      const atField = failure.code === 'invalid_input' ? fieldText(failure.field) : null;
      if (atField !== null) setReasons({ [atField[0]]: atField[1] });
      else setError(errorText(failure.code, failure.retryAfterSeconds));
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
    } finally {
      setBusy(false);
    }
  }

  function textField(field: Field, label: string, value: string, change: (next: string) => void, secret: boolean) {
    const reason = reasons[field];
    return (
      <div className="auth-field">
        <label className="auth-label" htmlFor={ids(field)}>
          {label}
        </label>
        <input
          className="auth-input"
          id={ids(field)}
          type={secret ? 'password' : 'text'}
          autoComplete={secret ? 'new-password' : 'off'}
          autoCapitalize="none"
          spellCheck={false}
          value={value}
          readOnly={busy || done !== null}
          aria-invalid={reason === undefined ? undefined : true}
          aria-describedby={describedBy(reason !== undefined && `${ids(field)}-reason`)}
          onChange={(event) => change(event.currentTarget.value)}
        />
        <FieldError id={`${ids(field)}-reason`} text={reason} />
      </div>
    );
  }

  /** The choice „Anmeldung": a reason under user or password is of the other way. */
  function chooseGuest(next: boolean): void {
    if (busy || done !== null || next === guest) return;
    setGuest(next);
    setReasons((before) => ({ ...before, user: undefined, password: undefined }));
  }

  const keyNote = (target.kind === 'storagebox' || target.kind === 'sftp') && target.auth === 'key';

  return (
    <Dialog
      title={texts.title(target.name)}
      open
      onClose={props.onClose}
      footer={
        done !== null ? (
          <button type="button" className="sb-btn sb-btn-main" onClick={props.onClose}>
            {t.common.close}
          </button>
        ) : (
          <>
            <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
              {t.common.cancel}
            </button>
            {/* Locked while it sends, yet focusable, so focus stays on it. */}
            <button type="submit" form={formId} className="sb-btn sb-btn-main" aria-disabled={busy ? true : undefined}>
              {texts.submit}
            </button>
          </>
        )
      }
    >
      <form id={formId} noValidate onSubmit={(event) => void send(event)}>
        <p className="st-dialog-text">{texts.intro}</p>
        {keyNote && <p className="auth-hint">{texts.keyNote}</p>}
        {isS3 ? (
          <>
            {textField('accessKeyId', t.s3Form.accessKeyId, accessKeyId, setAccessKeyId, false)}
            {textField('secretAccessKey', t.s3Form.secretAccessKey, secretAccessKey, setSecretAccessKey, true)}
            <p className="auth-hint">{texts.s3Note}</p>
          </>
        ) : (
          <>
            {isNas && (
              <div className="auth-field">
                <span className="auth-label" id={`${baseId}-login`}>
                  {t.nasForm.login}
                </span>
                <div role="radiogroup" aria-labelledby={`${baseId}-login`} aria-describedby={guest ? `${baseId}-guest-hint` : undefined} className="ov-choices">
                  {([false, true] as const).map((choice) => (
                    <label key={String(choice)} className="ov-choice">
                      <input
                        type="radio"
                        className="ov-radio"
                        name={`${baseId}-login`}
                        checked={guest === choice}
                        disabled={busy || done !== null}
                        onChange={() => chooseGuest(choice)}
                      />
                      <span className="ov-choice-text">
                        <span className="ov-choice-name">{choice ? t.nasForm.loginGuest : t.nasForm.loginUser}</span>
                      </span>
                    </label>
                  ))}
                </div>
                {guest && (
                  <p className="auth-hint" id={`${baseId}-guest-hint`}>
                    {t.nasForm.guestHint}
                  </p>
                )}
              </div>
            )}
            {!(isNas && guest) && (
              <>
                {textField('user', labels.user, user, setUser, false)}
                {textField('password', labels.password, password, setPassword, true)}
              </>
            )}
          </>
        )}
        {/* Always there, so a screen reader announces the result when it appears. */}
        <div className="st-dialog-status" role="status">
          {busy ? texts.busy : null}
          {done !== null && (
            <>
              <p className="st-dialog-text">{texts.done}</p>
              {done.userChanged && <p className="st-dialog-text">{done.guest ? texts.doneGuest : texts.doneUser}</p>}
              {done.keyFallback && <p className="st-dialog-text">{texts.keyFallback}</p>}
            </>
          )}
        </div>
        {error !== null && (
          <p className="auth-error st-dialog-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
