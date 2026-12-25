import type { PushChannelView, PushInput, PushKind } from '@api';
import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, savePushChannel, testPushChannel } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import { describedBy, FieldError } from './FieldError.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/settings.css';

// „ntfy einrichten", „Gotify einrichten", „Discord einrichten" (Etappe 21): one dialog, because they differ only in the
// fields. As at Telegram the secret stays in the state of the dialog and goes out in a body only; a stored one leaves
// the field empty, and an empty field keeps it (for the same address). The server judges every value.

type Field = 'address' | 'topic' | 'token';
const FIELDS: Record<PushKind, readonly Field[]> = { ntfy: ['address', 'topic', 'token'], gotify: ['address', 'token'], discord: ['token'] };
/** The sentences of the other channels take facts; those of these three take none. */
const NO_FACTS = { host: '', port: 0, from: '', to: '', address: '', service: '', sha256: '' };

export function NotifyPushDialog(props: {
  kind: PushKind;
  view: PushChannelView | null;
  demo: boolean;
  onSaved(view: PushChannelView): void;
  /** A save the server could not finish may still have stored the channel (switched off): read the channels again. */
  onReload(): void;
  onClose(): void;
}): React.JSX.Element {
  const { kind, view } = props;
  const texts = t.settings.notify;
  const labels = texts.pushDialog;
  const own = labels[kind];
  const { refresh } = useSession();
  const id = useId();
  const [values, setValues] = useState<Record<Field, string>>({
    address: view?.address ?? (kind === 'ntfy' ? 'https://ntfy.sh' : ''), topic: view?.topic ?? '', token: '',
  });
  const [withoutToken, setWithoutToken] = useState(false);
  const [wrong, setWrong] = useState<{ field: Field; text: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [answer, setAnswer] = useState<string | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const tokenStored = view?.tokenSet === true;

  function input(): PushInput {
    const token = withoutToken ? { token: '' } : values.token.trim() === '' ? {} : { token: values.token.trim() };
    return { address: values.address.trim(), topic: values.topic.trim(), ...token };
  }

  async function run(what: 'test' | 'save', work: () => Promise<void>): Promise<void> {
    if (busy !== null) return;
    setWrong(null);
    setFormError(null);
    setAnswer(null);
    setBusy(what);
    try {
      await work();
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      const text = errorText(failure.code, failure.retryAfterSeconds);
      const field = FIELDS[kind].find((known) => known === failure.field);
      if (field === undefined) setFormError(text);
      else {
        setWrong({ field, text });
        document.getElementById(`${id}-${field}`)?.focus();
      }
      if (failure.code === 'not_logged_in') void refresh();
      // A new channel may exist, switched off: the card shows what is stored.
      if (failure.code === 'internal_error' && what === 'save') props.onReload();
    } finally {
      setBusy(null);
    }
  }

  const test = () => void run('test', async () => {
    const result = await testPushChannel(kind, input());
    const code = result.ok || result.failure.code === 'expired' ? 'push_error' : result.failure.code;
    setAnswer(result.ok ? texts.answers.pushSent(texts[kind].title) : texts.answers.failures[code](NO_FACTS));
  });

  function save(event: FormEvent): void {
    event.preventDefault();
    void run('save', async () => {
      props.onSaved(await savePushChannel(kind, input()));
      props.onClose();
    });
  }

  return (
    <Dialog
      title={view === null ? own.title : own.titleChange}
      open
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>{texts[kind].cancel}</button>
          <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={busy !== null ? true : undefined} onClick={test}>
            {busy === 'test' ? texts.buttons.testing : texts.buttons.test}
          </button>
          <button type="submit" form={`${id}-form`} className="sb-btn sb-btn-main" aria-disabled={busy !== null ? true : undefined}>
            {texts.buttons.save}
          </button>
        </>
      }
    >
      <form id={`${id}-form`} className={busy !== null ? 'tf tf-busy' : 'tf'} noValidate onSubmit={save}>
        {FIELDS[kind].map((field) => {
          const error = wrong?.field === field ? wrong.text : undefined;
          const off = field === 'token' && withoutToken;
          return (
            <div className="auth-field" key={field}>
              <label className="auth-label" htmlFor={`${id}-${field}`}>{field === 'token' ? own.token : labels[field]}</label>
              <input
                className="auth-input"
                id={`${id}-${field}`}
                type={field === 'token' ? 'password' : 'text'}
                autoComplete={field === 'token' ? 'new-password' : 'off'}
                autoCapitalize="none"
                spellCheck={false}
                value={off ? '' : values[field]}
                readOnly={busy !== null || off}
                aria-invalid={error === undefined ? undefined : true}
                aria-describedby={describedBy(error !== undefined && `${id}-${field}-error`, `${id}-${field}-hint`)}
                onChange={(event) => {
                  const { value } = event.target;
                  setAnswer(null);
                  setValues((before) => ({ ...before, [field]: value }));
                }}
              />
              <FieldError id={`${id}-${field}-error`} text={error} />
              <p className="auth-hint" id={`${id}-${field}-hint`}>
                {field === 'address' ? own.addressHint : field === 'topic' ? labels.topicHint : own.tokenHint}
                {field === 'token' && tokenStored && ` ${labels.stored}`}
              </p>
              {field === 'token' && kind === 'ntfy' && tokenStored && (
                <label className="auth-hint">
                  <input type="checkbox" checked={withoutToken} onChange={(event) => setWithoutToken(event.target.checked)} /> {labels.withoutToken}
                </label>
              )}
            </div>
          );
        })}
        {/* Always there, so a screen reader announces the result when it appears. */}
        <div className="st-dialog-status" role="status">{busy === 'test' ? texts.buttons.testing : answer}</div>
        {formError !== null && <p className="auth-error st-dialog-error" role="alert">{formError}</p>}
        {props.demo && <p className="auth-hint st-demo-hint">{labels.demoHint}</p>}
      </form>
    </Dialog>
  );
}
