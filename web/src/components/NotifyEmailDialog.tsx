import type { EmailChannelView, EmailInput, EmailProvider, EmailSecurity, NotifyTestResult } from '@api';
import { useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, saveEmailChannel, testEmailChannel } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import { describedBy, FieldError } from './FieldError.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/settings.css';

// „E-Mail einrichten" / „E-Mail ändern" (Design 11.3, 11.4): the provider fills server, port and encryption, all stay
// changeable. „Test senden" sends what stands in the dialog and stores nothing; „Speichern" makes or changes the channel.
// The password stays in the state of the dialog while it is open and is sent as typed; a stored one leaves the field
// empty, and an empty field keeps it.

/** Design 10.3: what the choice of a provider fills in. */
const PROVIDER_SETTINGS: Record<EmailProvider, { host: string; port: number; security: EmailSecurity }> = {
  gmail: { host: 'smtp.gmail.com', port: 465, security: 'tls' },
  gmx: { host: 'mail.gmx.net', port: 587, security: 'starttls' },
  webde: { host: 'smtp.web.de', port: 587, security: 'starttls' },
  tonline: { host: 'securesmtp.t-online.de', port: 465, security: 'tls' },
  icloud: { host: 'smtp.mail.me.com', port: 587, security: 'starttls' },
  outlook: { host: 'smtp-mail.outlook.com', port: 587, security: 'starttls' },
  other: { host: '', port: 587, security: 'starttls' },
};
const PROVIDERS = Object.keys(PROVIDER_SETTINGS) as EmailProvider[];
const SECURITIES: readonly EmailSecurity[] = ['tls', 'starttls', 'none'];

type Field = 'host' | 'port' | 'user' | 'password' | 'from' | 'to';
/** The order on screen, for the focus. */
const FIELD_ORDER: readonly Field[] = ['host', 'port', 'user', 'password', 'from', 'to'];
type Reasons = Partial<Record<Field, string>>;

/** What a test said: a sentence, and where the certificate can be trusted, its fingerprint. */
interface Answer {
  text: string;
  /** The code that offers „Diesem Zertifikat vertrauen" (or „Dem neuen …"), with the fingerprint to trust. */
  trust: { code: 'mail_cert_untrusted' | 'mail_cert_changed'; sha256: string } | null;
}

const isPort = (value: string) => /^\d{1,5}$/.test(value.trim()) && Number(value) >= 1 && Number(value) <= 65535;
const isAddress = (value: string) => value.includes('@');

/**
 * The server uses the stored password (and the stored trusted fingerprint) only for the stored server: as the server
 * compares (sameMailServer in notify-routes.ts), the host trimmed and in any case, the port as a number; without a
 * stored channel never.
 */
export function sameMailServer(view: EmailChannelView | null, host: string, port: number): boolean {
  return view !== null && view.host.trim().toLowerCase() === host.trim().toLowerCase() && view.port === port;
}

export function NotifyEmailDialog(props: {
  /** The channel as it is set up, or null for a new one. */
  view: EmailChannelView | null;
  demo: boolean;
  onSaved(view: EmailChannelView): void;
  /** A save the server could not finish may still have stored the channel (switched off): read the channels again. */
  onReload(): void;
  onClose(): void;
}): React.JSX.Element {
  const { view } = props;
  const texts = t.settings.notify;
  const labels = texts.emailDialog;
  const { refresh } = useSession();
  const formId = useId();
  const id = useId();
  const ids = (field: Field | 'provider' | 'security') => `${id}-${field}`;
  const [provider, setProvider] = useState<EmailProvider>(view?.provider ?? 'other');
  const [host, setHost] = useState(view?.host ?? '');
  const [port, setPort] = useState(String(view?.port ?? PROVIDER_SETTINGS.other.port));
  const [security, setSecurity] = useState<EmailSecurity>(view?.security ?? PROVIDER_SETTINGS.other.security);
  const [user, setUser] = useState(view?.user ?? '');
  const [password, setPassword] = useState('');
  const [from, setFrom] = useState(view?.from ?? '');
  /** Until the owner types a sender, it follows the user (when that is an address). */
  const [fromTyped, setFromTyped] = useState(view !== null && view.from !== '');
  const [to, setTo] = useState(view?.to ?? '');
  const [pinned, setPinned] = useState<string | null>(view?.pinnedCert ?? null);
  const [reasons, setReasons] = useState<Reasons>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [testing, setTesting] = useState(false);
  const [busy, setBusy] = useState(false);
  /** The dialog is gone: a late answer changes nothing. */
  const gone = useRef(false);
  const testButton = useRef<HTMLButtonElement>(null);
  const locked = busy || testing;
  const passwordSet = view?.passwordSet === true;
  /** The stored password stands in for an empty field only at the stored server and port. */
  const storedUsable = passwordSet && sameMailServer(view, host, Number(port));

  function focusField(field: Field): void {
    const element = document.getElementById(ids(field));
    element?.focus();
    element?.scrollIntoView?.({ block: 'nearest' });
  }

  /** A value changed: what a test or a refusal said was about the values before. */
  function touched(): void {
    setAnswer(null);
    setFormError(null);
  }

  function choose(next: EmailProvider): void {
    touched();
    setProvider(next);
    const filled = PROVIDER_SETTINGS[next];
    setHost(filled.host);
    setPort(String(filled.port));
    setSecurity(filled.security);
    setPinned(null);
    setReasons({});
  }

  function changeUser(next: string): void {
    touched();
    setUser(next);
    if (!fromTyped && isAddress(next)) setFrom(next.trim());
  }

  /** The input as the dialog holds it, or the reasons why it cannot be sent yet. */
  function input(): EmailInput | Reasons {
    const found: Reasons = {};
    if (host.trim() === '') found.host = errorText('notify_host_missing');
    if (!isPort(port)) found.port = errorText('notify_port_invalid');
    // A user needs a password the server can use (without encryption the server says why it takes none).
    if (user.trim() !== '' && password === '' && !storedUsable && security !== 'none') {
      found.password = errorText('notify_password_missing');
    }
    if (Object.keys(found).length > 0) return found;
    return {
      provider,
      host: host.trim(),
      port: Number(port),
      security,
      user: user.trim(),
      from: from.trim(),
      to: to.trim(),
      pinnedCert: pinned,
      // Empty: the stored one stays (nothing sent); a new dialog without one sends none either.
      ...(password === '' ? {} : { password }),
    };
  }
  const isInput = (value: EmailInput | Reasons): value is EmailInput => 'provider' in value;

  /** A refusal of the server at a field stands under it; any other goes below the form. */
  function showFailure(failure: ApiFailure): boolean {
    const field = FIELD_ORDER.find((known) => known === failure.field);
    if (field === undefined) return false;
    setReasons({ [field]: errorText(failure.code, failure.retryAfterSeconds) });
    focusField(field);
    return true;
  }

  function answerOf(result: NotifyTestResult): Answer {
    if (result.ok) return { text: texts.answers.emailSent, trust: null };
    const { code, certificate } = result.failure;
    const make = texts.answers.failures[code === 'expired' ? 'mail_protocol' : code];
    const sha256 = certificate?.sha256 ?? '';
    const text = make({ host: host.trim(), port: Number(port), from: from.trim(), to: to.trim(), address: '', service: '', sha256 });
    const trust =
      certificate !== undefined && (code === 'mail_cert_untrusted' || code === 'mail_cert_changed')
        ? { code, sha256: certificate.sha256 }
        : null;
    return { text, trust };
  }

  async function test(): Promise<void> {
    if (locked) return;
    setAnswer(null);
    setFormError(null);
    const request = input();
    if (!isInput(request)) {
      setReasons(request);
      const first = FIELD_ORDER.find((field) => request[field] !== undefined);
      if (first !== undefined) focusField(first);
      return;
    }
    setReasons({});
    setTesting(true);
    try {
      const result = await testEmailChannel(request);
      if (!gone.current) setAnswer(answerOf(result));
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (!showFailure(failure)) setAnswer({ text: errorText(failure.code, failure.retryAfterSeconds), trust: null });
      if (failure.code === 'not_logged_in') void refresh();
    } finally {
      setTesting(false);
    }
  }

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (locked) return;
    setAnswer(null);
    setFormError(null);
    const request = input();
    if (!isInput(request)) {
      setReasons(request);
      const first = FIELD_ORDER.find((field) => request[field] !== undefined);
      if (first !== undefined) focusField(first);
      return;
    }
    setReasons({});
    setBusy(true);
    try {
      const saved = await saveEmailChannel(request);
      gone.current = true;
      props.onSaved(saved);
      props.onClose();
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (!showFailure(failure)) setFormError(errorText(failure.code, failure.retryAfterSeconds));
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      // A new channel may exist, switched off: the card shows what is stored.
      if (failure.code === 'internal_error') props.onReload();
      setBusy(false);
    }
  }

  const reason = (field: Field) => <FieldError id={`${ids(field)}-error`} text={reasons[field]} />;
  const describe = (field: Field, ...more: (string | false)[]) =>
    describedBy(reasons[field] !== undefined && `${ids(field)}-error`, ...more);

  /** A text field with its label, its reason and, if it has one, its hint. */
  function textField(
    field: Field, label: string, value: string, set: (value: string) => void,
    options: { hint?: string; secret?: boolean; inputMode?: 'numeric' } = {},
  ): React.JSX.Element {
    const hintId = `${ids(field)}-hint`;
    return (
      <div className="auth-field">
        <label className="auth-label" htmlFor={ids(field)}>
          {label}
        </label>
        <input
          className="auth-input"
          id={ids(field)}
          type={options.secret === true ? 'password' : 'text'}
          inputMode={options.inputMode}
          autoComplete={options.secret === true ? 'new-password' : 'off'}
          autoCapitalize={options.secret === true ? undefined : 'none'}
          spellCheck={options.secret === true ? undefined : false}
          value={value}
          readOnly={locked}
          aria-invalid={reasons[field] === undefined ? undefined : true}
          aria-describedby={describe(field, options.hint !== undefined && hintId)}
          onChange={(event) => {
            touched();
            set(event.target.value);
          }}
        />
        {reason(field)}
        {options.hint !== undefined && (
          <p className="auth-hint" id={hintId}>
            {options.hint}
          </p>
        )}
      </div>
    );
  }

  return (
    <Dialog
      title={view === null ? labels.titleNew : labels.titleChange}
      open
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {texts.email.cancel}
          </button>
          {/* Locked while it sends, yet focusable, so focus stays on it. */}
          <button
            type="button"
            className="sb-btn sb-btn-quiet"
            ref={testButton}
            aria-disabled={locked ? true : undefined}
            onClick={() => void test()}
          >
            {testing ? texts.buttons.testing : texts.buttons.test}
          </button>
          <button type="submit" form={formId} className="sb-btn sb-btn-main" aria-disabled={locked ? true : undefined}>
            {texts.buttons.save}
          </button>
        </>
      }
    >
      <form id={formId} className={locked ? 'tf tf-busy' : 'tf'} noValidate onSubmit={(event) => void save(event)}>
        <div className="auth-field">
          <label className="auth-label" htmlFor={ids('provider')}>
            {labels.provider}
          </label>
          <select
            className="auth-input"
            id={ids('provider')}
            value={provider}
            disabled={locked}
            aria-describedby={`${ids('provider')}-hint`}
            onChange={(event) => choose(event.target.value as EmailProvider)}
          >
            {PROVIDERS.map((key) => (
              <option key={key} value={key}>
                {texts.providers[key].label}
              </option>
            ))}
          </select>
          <p className="auth-hint" id={`${ids('provider')}-hint`}>
            {texts.providers[provider].hint}
          </p>
        </div>
        {textField('host', labels.host, host, (next) => { setHost(next); setPinned(null); })}
        {/* Another port is another server: the fingerprint trusted for the old one does not go along. */}
        {textField('port', labels.port, port, (next) => { setPort(next); setPinned(null); }, { inputMode: 'numeric' })}
        <div className="auth-field">
          <label className="auth-label" htmlFor={ids('security')}>
            {labels.security}
          </label>
          <select
            className="auth-input"
            id={ids('security')}
            value={security}
            disabled={locked}
            onChange={(event) => {
              touched();
              setSecurity(event.target.value as EmailSecurity);
            }}
          >
            {SECURITIES.map((key) => (
              <option key={key} value={key}>
                {key === 'tls' ? labels.securityTls : key === 'starttls' ? labels.securityStarttls : labels.securityNone}
              </option>
            ))}
          </select>
        </div>
        {textField('user', labels.user, user, changeUser)}
        {textField('password', labels.password, password, setPassword, {
          secret: true,
          ...(passwordSet ? { hint: storedUsable ? labels.passwordStored : labels.passwordOtherServer } : {}),
        })}
        {textField('from', labels.from, from, (next) => { setFromTyped(true); setFrom(next); }, { hint: labels.fromHint })}
        {textField('to', labels.to, to, setTo, { hint: labels.toHint })}

        {/* Always there, so a screen reader announces the result when it appears. */}
        <div className="st-dialog-status" role="status">
          {testing ? texts.buttons.testing : answer?.text}
        </div>
        {answer?.trust != null && (
          <button
            type="button"
            className="sb-btn sb-btn-quiet st-trust"
            onClick={() => {
              setPinned(answer.trust?.sha256 ?? null);
              // Say what comes next, and put the focus on that button: the trust button is gone with the answer.
              setAnswer({ text: texts.answers.trustedTest, trust: null });
              testButton.current?.focus();
            }}
          >
            {answer.trust.code === 'mail_cert_changed' ? texts.buttons.trustNew : texts.buttons.trust}
          </button>
        )}
        {formError !== null && (
          <p className="auth-error st-dialog-error" role="alert">
            {formError}
          </p>
        )}
        {props.demo && <p className="auth-hint st-demo-hint">{texts.demoHint}</p>}
      </form>
    </Dialog>
  );
}
