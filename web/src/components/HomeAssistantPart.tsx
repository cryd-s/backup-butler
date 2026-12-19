import type { HaKeyView } from '@api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { ApiFailure, createHaKey, deleteHaKey, getHaKey } from '../api.ts';
import { formatDate, formatTimeOfDay } from '../format.ts';
import { connectionCode, HA_CONFIG_FLOW_URL, HA_MARKETPLACE_URL, HA_REPOSITORY_URL, HA_ZIP_PATH, installCommand } from '../ha-integration.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import { Icon } from './Icon.tsx';
import '../styles/settings.css';
import '../styles/home-assistant.css';

// The part „Home Assistant" of the settings (Etappe 20): four numbered steps from installing the integration to the
// card. The state is the key Home Assistant reads with: ['ha-key'] says whether one exists and when it was made and used.
// The key itself is only in the answer of the call that made it, so it lives in this component's state and nowhere else.

const COPIED_MS = 2500;

const failureOf = (caught: unknown) => (caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown'));

/** A line of text that can be selected and copied: a read-only field that wraps, with „Kopieren" beside it. */
function CopyField(props: { label: string; value: string }): JSX.Element {
  const texts = t.settings.ha;
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  async function copy(): Promise<void> {
    let refused = false;
    try {
      // Without HTTPS the browser has no clipboard at all.
      if (navigator.clipboard === undefined) refused = true;
      else await navigator.clipboard.writeText(props.value);
    } catch {
      refused = true;
    }
    if (!alive.current) return;
    // Refused: the text is marked, so that Strg+C is all that is left to do. Nothing else is said.
    if (refused) {
      fieldRef.current?.focus();
      fieldRef.current?.select();
      return;
    }
    setCopied(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  }

  return (
    <div className="ha-copy">
      <textarea
        ref={fieldRef}
        className="ha-field"
        aria-label={props.label}
        readOnly
        rows={3}
        spellCheck={false}
        value={props.value}
        onFocus={(event) => event.currentTarget.select()}
      />
      <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void copy()}>
        <Icon name="copy" />
        {copied ? texts.copied : texts.copy}
      </button>
    </div>
  );
}

/** A link in the shape of a button that opens another page in a new tab. */
function OutsideLink(props: { href: string; label: string }): JSX.Element {
  return (
    <a className="sb-btn sb-btn-quiet" href={props.href} target="_blank" rel="noopener noreferrer">
      <Icon name="external" />
      {props.label} <span className="ov-visually-hidden">{t.settings.ha.newTab}</span>
    </a>
  );
}

function Way(props: { title: string; children: JSX.Element | JSX.Element[] }): JSX.Element {
  return (
    <div className="ha-way">
      <h4 className="ha-way-title">{props.title}</h4>
      {props.children}
    </div>
  );
}

function ConfirmDialog(props: {
  title: string;
  text: string;
  confirm: string;
  busy: boolean;
  error: string | null;
  onConfirm(): void;
  onClose(): void;
}): JSX.Element {
  return (
    <Dialog
      title={props.title}
      open
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {t.settings.ha.connect.cancel}
          </button>
          {/* Locked while it works, yet focusable, so focus stays on it. */}
          <button
            type="button"
            className="sb-btn sb-btn-main"
            aria-disabled={props.busy ? true : undefined}
            onClick={() => {
              if (!props.busy) props.onConfirm();
            }}
          >
            {props.confirm}
          </button>
        </>
      }
    >
      <p className="st-dialog-text">{props.text}</p>
      {props.error !== null && (
        <p className="auth-error st-dialog-error" role="alert">
          {props.error}
        </p>
      )}
    </Dialog>
  );
}

/** The step „Verbinden": make the code, show it once, and later say whether Home Assistant uses it. */
function ConnectStep(props: { view: HaKeyView; onView(view: HaKeyView): void }): JSX.Element {
  const texts = t.settings.ha.connect;
  const { refresh } = useSession();
  const { view } = props;
  /** The key right after it was made; gone with the next load of the page. */
  const [key, setKey] = useState<string | null>(null);
  const [asking, setAsking] = useState<'renew' | 'disconnect' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function failed(caught: unknown): string {
    const failure = failureOf(caught);
    // The session has ended: loading it again brings the login page.
    if (failure.code === 'not_logged_in') void refresh();
    return errorText(failure.code, failure.retryAfterSeconds);
  }

  async function create(): Promise<void> {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const created = await createHaKey();
      setKey(created.key);
      props.onView(created.view);
      setAsking(null);
    } catch (caught) {
      setError(failed(caught));
    } finally {
      setBusy(false);
    }
  }

  async function disconnect(): Promise<void> {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const next = await deleteHaKey();
      setKey(null);
      props.onView(next);
      setAsking(null);
    } catch (caught) {
      setError(failed(caught));
    } finally {
      setBusy(false);
    }
  }

  function close(): void {
    setAsking(null);
    setError(null);
  }

  // The error of a call outside a dialog stands under the buttons.
  const errorLine =
    error !== null && asking === null ? (
      <p className="st-switch-error" role="alert">
        {error}
      </p>
    ) : null;

  if (!view.exists && key === null) {
    return (
      <>
        <div className="st-actions">
          <button type="button" className="sb-btn sb-btn-main" aria-disabled={busy ? true : undefined} onClick={() => void create()}>
            {texts.create}
          </button>
        </div>
        {errorLine}
      </>
    );
  }

  return (
    <>
      {key !== null ? (
        <div className="ha-code">
          <CopyField label={texts.codeLabel} value={connectionCode(window.location.origin, key)} />
          <p className="st-text st-muted">{texts.otherAddress(window.location.origin)}</p>
        </div>
      ) : (
        <>
          <p className="st-text">{view.createdAt === null ? '' : texts.createdAt(formatDate(view.createdAt))}</p>
          <p className="st-text">
            {view.lastUsedAt === null ? texts.neverUsed : texts.lastUsed(formatDate(view.lastUsedAt), formatTimeOfDay(view.lastUsedAt))}
          </p>
        </>
      )}
      <div className="st-actions">
        <button type="button" className="sb-btn sb-btn-quiet" onClick={() => setAsking('renew')}>
          {texts.renew}
        </button>
        <button type="button" className="sb-btn sb-btn-text" onClick={() => setAsking('disconnect')}>
          {texts.disconnect}
        </button>
      </div>
      {errorLine}
      {asking === 'renew' && (
        <ConfirmDialog title={texts.renew} text={texts.renewAsk} confirm={texts.renew} busy={busy} error={error} onConfirm={() => void create()} onClose={close} />
      )}
      {asking === 'disconnect' && (
        <ConfirmDialog
          title={texts.disconnect}
          text={texts.disconnectAsk}
          confirm={texts.disconnect}
          busy={busy}
          error={error}
          onConfirm={() => void disconnect()}
          onClose={close}
        />
      )}
    </>
  );
}

export function HomeAssistantPart(): JSX.Element {
  const texts = t.settings.ha;
  const client = useQueryClient();
  const { refresh } = useSession();
  const introId = useId();
  const query = useQuery({ queryKey: ['ha-key'], queryFn: getHaKey });

  if (query.data === undefined) {
    if (query.isError) {
      const failure = failureOf(query.error);
      if (failure.code === 'not_logged_in') void refresh();
      return (
        <div className="st-failure" role="alert">
          <p>{errorText(failure.code, failure.retryAfterSeconds)}</p>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void query.refetch()}>
            {t.common.retry}
          </button>
        </div>
      );
    }
    return <p className="st-note">{t.common.loading}</p>;
  }

  const view = query.data;
  const origin = window.location.origin;
  return (
    <div className="st-band-body ha" aria-describedby={introId}>
      <p className="st-text" id={introId}>
        {texts.intro}
      </p>
      <ol className="ha-steps">
        <li className="ha-step">
          <h3 className="st-name st-sub">{texts.connect.title}</h3>
          <p className="st-text">{texts.connect.text}</p>
          <ConnectStep view={view} onView={(next) => client.setQueryData<HaKeyView>(['ha-key'], next)} />
        </li>
        <li className="ha-step">
          <h3 className="st-name st-sub">{texts.install.title}</h3>
          <Way title={texts.install.marketplace.title}>
            <p className="st-text">{texts.install.marketplace.text}</p>
            <div className="st-actions">
              <OutsideLink href={HA_MARKETPLACE_URL} label={texts.install.marketplace.button} />
            </div>
            <p className="st-text st-muted">{texts.install.marketplace.missing}</p>
            <CopyField label={texts.install.marketplace.addressLabel} value={HA_REPOSITORY_URL} />
          </Way>
          {view.integrationVersion !== null && (
            <>
              <Way title={texts.install.command.title}>
                <p className="st-text">{texts.install.command.text}</p>
                <CopyField label={texts.install.command.label} value={installCommand(origin)} />
              </Way>
              <Way title={texts.install.manual.title}>
                <p className="st-text">{texts.install.manual.text}</p>
                <div className="st-actions">
                  <a className="sb-btn sb-btn-quiet" href={HA_ZIP_PATH} download>
                    <Icon name="file" />
                    {texts.install.manual.button}
                  </a>
                </div>
              </Way>
              {/* One shared paragraph for the two older ways: both need a restart and the setup by hand. */}
              <div className="ha-way">
                <p className="st-text">{texts.install.older.text}</p>
                <div className="st-actions">
                  <OutsideLink href={HA_CONFIG_FLOW_URL} label={texts.install.older.setUp} />
                </div>
              </div>
              <p className="st-text st-muted">{texts.install.version(view.integrationVersion)}</p>
            </>
          )}
        </li>
        <li className="ha-step">
          <h3 className="st-name st-sub">{texts.card.title}</h3>
          <p className="st-text">{texts.card.text}</p>
        </li>
      </ol>
    </div>
  );
}
