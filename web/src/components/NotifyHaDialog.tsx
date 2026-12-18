import type { HaChannelView, HaInput, NotifyTestResult } from '@api';
import { useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, loadHaServices, saveHaChannel, testHaChannel } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import { describedBy, FieldError } from './FieldError.tsx';
import { StateIcon } from './StateIcon.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/settings.css';

// „Home Assistant einrichten" (Design 11.3, 11.4): the address, the access key and where the messages go. The choice of
// „Wohin" is empty until „Liste laden" brought the list; a stored target stands alone until then. The access key stays
// in the state of the dialog while it is open; a stored one leaves the field empty, and an empty field keeps it.

type Field = 'address' | 'token' | 'service';
/** The order on screen, for the focus. */
const FIELD_ORDER: readonly Field[] = ['address', 'token', 'service'];
type Reasons = Partial<Record<Field, string>>;

interface Service {
  service: string;
  label: string;
}

/** What a test or a list said: a sentence, and where the certificate can be trusted, its fingerprint. */
interface Answer {
  text: string;
  trust: { code: 'ha_cert_untrusted' | 'ha_cert_changed'; sha256: string } | null;
  /** The button the answer came from: after trusting, that one is pressed again. */
  from: 'test' | 'list';
}

/** The address as the server keeps it: protocol and host with a port that is not the default; null for no address. */
function normalized(text: string): string | null {
  try {
    const url = new URL(text.trim());
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

/**
 * The server uses the stored access key (and the stored trusted fingerprint) only for the stored address: as the
 * server compares (sameHaAddress in notify-routes.ts), the typed address normalized, then equal character for
 * character; a text that is no address and a missing channel never.
 */
export function sameHaAddress(view: HaChannelView | null, address: string): boolean {
  return view !== null && normalized(address) === view.address;
}

/** The mobile apps first; within a group the order of Home Assistant stays. */
function mobileFirst(services: readonly Service[]): Service[] {
  const mobile = (entry: Service) => entry.service.startsWith('mobile_app_');
  return [...services.filter(mobile), ...services.filter((entry) => !mobile(entry))];
}

export function NotifyHaDialog(props: {
  /** The channel as it is set up, or null for a new one. */
  view: HaChannelView | null;
  demo: boolean;
  onSaved(view: HaChannelView): void;
  /** A save the server could not finish may still have stored the channel (switched off): read the channels again. */
  onReload(): void;
  onClose(): void;
}): React.JSX.Element {
  const { view } = props;
  const texts = t.settings.notify;
  const labels = texts.haDialog;
  const { refresh } = useSession();
  const formId = useId();
  const id = useId();
  const ids = (field: Field) => `${id}-${field}`;
  const [address, setAddress] = useState(view?.address ?? '');
  const [token, setToken] = useState('');
  const [services, setServices] = useState<Service[]>(() =>
    view === null || view.service === '' ? [] : [{ service: view.service, label: view.serviceLabel }],
  );
  const [service, setService] = useState(view?.service ?? '');
  const [pinned, setPinned] = useState<string | null>(view?.pinnedCert ?? null);
  const [reasons, setReasons] = useState<Reasons>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [testing, setTesting] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const gone = useRef(false);
  const buttons = { test: useRef<HTMLButtonElement>(null), list: useRef<HTMLButtonElement>(null) };
  const locked = busy || testing || loading;
  const tokenSet = view?.tokenSet === true;
  /** The stored key stands in for an empty field only at the stored address. */
  const storedUsable = tokenSet && sameHaAddress(view, address);
  const chosen = services.find((entry) => entry.service === service);
  const plainHttp = /^http:\/\//i.test(address.trim());

  function focusField(field: Field): void {
    const element = document.getElementById(ids(field));
    element?.focus();
    element?.scrollIntoView?.({ block: 'nearest' });
  }

  function touched(): void {
    setAnswer(null);
    setFormError(null);
  }

  function showFailure(failure: ApiFailure): boolean {
    const field = FIELD_ORDER.find((known) => known === failure.field);
    if (field === undefined) return false;
    // The server has no code of its own for a missing key: say what to do instead of „Bitte prüfe deine Eingaben.".
    const text = field === 'token' && failure.code === 'invalid_input' ? labels.tokenMissing : errorText(failure.code, failure.retryAfterSeconds);
    setReasons({ [field]: text });
    focusField(field);
    return true;
  }

  function failureAnswer(result: Extract<NotifyTestResult, { ok: false }>, from: Answer['from']): Answer {
    const { code, certificate } = result.failure;
    const make = texts.answers.failures[code === 'expired' ? 'ha_error' : code];
    const sha256 = certificate?.sha256 ?? '';
    const text = make({ host: '', port: 0, from: '', to: '', address: address.trim(), service, sha256 });
    const trust =
      certificate !== undefined && (code === 'ha_cert_untrusted' || code === 'ha_cert_changed')
        ? { code, sha256: certificate.sha256 }
        : null;
    return { text, trust, from };
  }

  /** Only what the server cannot know without the values: an empty address, no key it can use, or no target chosen. */
  function missing(withService: boolean): Reasons {
    const found: Reasons = {};
    if (address.trim() === '') found.address = errorText('notify_ha_address_invalid');
    if (token === '' && !storedUsable) found.token = labels.tokenMissing;
    if (withService && service === '') found.service = errorText('notify_service_missing');
    return found;
  }

  function refuse(found: Reasons): void {
    setReasons(found);
    const first = FIELD_ORDER.find((field) => found[field] !== undefined);
    if (first !== undefined) focusField(first);
  }

  function input(): HaInput {
    return {
      address: address.trim(),
      service,
      serviceLabel: chosen?.label ?? view?.serviceLabel ?? '',
      pinnedCert: pinned,
      // Empty: the stored one stays.
      ...(token === '' ? {} : { token }),
    };
  }

  async function loadList(): Promise<void> {
    if (locked) return;
    setAnswer(null);
    setFormError(null);
    const found = missing(false);
    if (Object.keys(found).length > 0) {
      refuse(found);
      return;
    }
    setReasons({});
    setLoading(true);
    try {
      const result = await loadHaServices({
        address: address.trim(),
        pinnedCert: pinned,
        ...(token === '' ? {} : { token }),
      });
      if (gone.current) return;
      if (result.ok) {
        const list = mobileFirst(result.services);
        setServices(list);
        // The stored target stays chosen when it is still there; else the first of the list.
        if (!list.some((entry) => entry.service === service)) setService(list[0]?.service ?? '');
        setAnswer({ text: texts.answers.servicesFound(list.length), trust: null, from: 'list' });
      } else {
        setAnswer(failureAnswer(result, 'list'));
      }
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (!showFailure(failure)) setAnswer({ text: errorText(failure.code, failure.retryAfterSeconds), trust: null, from: 'list' });
      if (failure.code === 'not_logged_in') void refresh();
    } finally {
      setLoading(false);
    }
  }

  async function test(): Promise<void> {
    if (locked) return;
    setAnswer(null);
    setFormError(null);
    const found = missing(true);
    if (Object.keys(found).length > 0) {
      refuse(found);
      return;
    }
    setReasons({});
    setTesting(true);
    try {
      const result = await testHaChannel(input());
      if (gone.current) return;
      setAnswer(result.ok ? { text: texts.answers.haSent(chosen?.label ?? ''), trust: null, from: 'test' } : failureAnswer(result, 'test'));
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (!showFailure(failure)) setAnswer({ text: errorText(failure.code, failure.retryAfterSeconds), trust: null, from: 'test' });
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
    const found = missing(true);
    if (Object.keys(found).length > 0) {
      refuse(found);
      return;
    }
    setReasons({});
    setBusy(true);
    try {
      const saved = await saveHaChannel(input());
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

  const describe = (field: Field, ...more: (string | false)[]) =>
    describedBy(reasons[field] !== undefined && `${ids(field)}-error`, ...more);

  return (
    <Dialog
      title={view === null ? labels.title : labels.titleChange}
      open
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {texts.ha.cancel}
          </button>
          {/* Locked while it sends, yet focusable, so focus stays on it. */}
          <button
            type="button"
            className="sb-btn sb-btn-quiet"
            ref={buttons.test}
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
          <label className="auth-label" htmlFor={ids('address')}>
            {labels.address}
          </label>
          <input
            className="auth-input"
            id={ids('address')}
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={address}
            readOnly={locked}
            aria-invalid={reasons.address === undefined ? undefined : true}
            aria-describedby={describe('address', `${ids('address')}-hint`, plainHttp && `${ids('address')}-http`)}
            onChange={(event) => {
              touched();
              setAddress(event.target.value);
              setPinned(null);
            }}
          />
          <FieldError id={`${ids('address')}-error`} text={reasons.address} />
          <p className="auth-hint" id={`${ids('address')}-hint`}>
            {labels.addressHint}
          </p>
          {/* The shape of a warning, not of an error: in the home network http:// is usual. */}
          {plainHttp && (
            <p className="st-notify-warning" id={`${ids('address')}-http`}>
              <StateIcon kind="warning" /> {labels.httpHint}
            </p>
          )}
        </div>

        <div className="auth-field">
          <label className="auth-label" htmlFor={ids('token')}>
            {labels.token}
          </label>
          <input
            className="auth-input"
            id={ids('token')}
            type="password"
            autoComplete="new-password"
            value={token}
            readOnly={locked}
            aria-invalid={reasons.token === undefined ? undefined : true}
            aria-describedby={describe('token', `${ids('token')}-hint`, tokenSet && `${ids('token')}-stored`)}
            onChange={(event) => {
              touched();
              setToken(event.target.value);
            }}
          />
          <FieldError id={`${ids('token')}-error`} text={reasons.token} />
          <p className="auth-hint" id={`${ids('token')}-hint`}>
            {labels.tokenHint}
          </p>
          {tokenSet && (
            <p className="auth-hint" id={`${ids('token')}-stored`}>
              {storedUsable ? labels.tokenStored : labels.tokenOtherAddress}
            </p>
          )}
        </div>

        <div className="auth-field">
          <label className="auth-label" htmlFor={ids('service')}>
            {labels.service}
          </label>
          <div className="st-service-row">
            <select
              className="auth-input"
              id={ids('service')}
              value={service}
              disabled={locked}
              aria-invalid={reasons.service === undefined ? undefined : true}
              aria-describedby={describe('service')}
              onChange={(event) => {
                touched();
                setService(event.target.value);
              }}
            >
              {services.length === 0 && <option value="" />}
              {services.map((entry) => (
                <option key={entry.service} value={entry.service}>
                  {entry.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="sb-btn sb-btn-quiet"
              ref={buttons.list}
              aria-disabled={locked ? true : undefined}
              onClick={() => void loadList()}
            >
              {texts.buttons.loadList}
            </button>
          </div>
          <FieldError id={`${ids('service')}-error`} text={reasons.service} />
        </div>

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
              // Say what comes next, and put the focus on the button the answer came from: the trust button is gone.
              const { from } = answer;
              setAnswer({ text: from === 'list' ? texts.answers.trustedList : texts.answers.trustedTest, trust: null, from });
              buttons[from].current?.focus();
            }}
          >
            {answer.trust.code === 'ha_cert_changed' ? texts.buttons.trustNew : texts.buttons.trust}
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
