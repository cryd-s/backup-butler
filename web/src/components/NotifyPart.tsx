import type { EmailChannelView, HaChannelView, NotifyChannelKind, NotifyChoices, NotifyView, PushChannelView, PushKind, TelegramChannelView } from '@api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import {
  ApiFailure,
  getNotify,
  removeNotifyChannel,
  setNotifyChoices,
  testEmailChannel,
  testHaChannel,
  testPushChannel,
  testTelegramChannel,
} from '../api.ts';
import { formatDayWord, formatSinceDayWord, formatTimeOfDay } from '../format.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Checkbox } from './Checkbox.tsx';
import { Dialog } from './Dialog.tsx';
import { NotifyEmailDialog } from './NotifyEmailDialog.tsx';
import { NotifyHaDialog } from './NotifyHaDialog.tsx';
import { NotifyPushDialog } from './NotifyPushDialog.tsx';
import { NotifyTelegramDialog } from './NotifyTelegramDialog.tsx';
import { StateIcon } from './StateIcon.tsx';
import { Switch } from './Switch.tsx';
import '../styles/setup-backup.css';
import '../styles/settings.css';

// The part „Benachrichtigungen" of the settings (Design 11): one card per channel, each with its dialog (ntfy, Gotify
// and Discord share one). The view comes from ['notify']; a change of a channel on the server (event 'notify') loads it again.

type ChannelView = EmailChannelView | HaChannelView | TelegramChannelView | PushChannelView;
const PUSH_KINDS = ['ntfy', 'gotify', 'discord'] as const satisfies readonly PushKind[];
const isPushKind = (kind: NotifyChannelKind): kind is PushKind => (PUSH_KINDS as readonly NotifyChannelKind[]).includes(kind);
const isEmail = (view: ChannelView): view is EmailChannelView => 'host' in view;
const isTelegram = (view: ChannelView): view is TelegramChannelView => 'chatId' in view;
const isPush = (view: ChannelView): view is PushChannelView => 'topic' in view;
/** The failure a channel names when the code says nothing more: for a message that waited too long, and on the card. */
const generalFailure = (view: ChannelView) => (isEmail(view) ? 'mail_protocol' : isTelegram(view) ? 'telegram_error' : isPush(view) ? 'push_error' : 'ha_error');

/** The four ticks, in the order of the card. */
const CHOICES = ['onErrors', 'onWarnings', 'afterRuns', 'weekly'] as const satisfies readonly (keyof NotifyChoices)[];

const failureOf = (caught: unknown) => (caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown'));

/** The answers of a certificate: the dialog offers to trust it, the card has no button for that. */
const CERTIFICATE_CODES = new Set(['mail_cert_untrusted', 'mail_cert_changed', 'ha_cert_untrusted', 'ha_cert_changed']);

/** What „Test senden" on a card said, from the stored values: one sentence, or two lines for a certificate. */
function testAnswer(kind: NotifyChannelKind, view: ChannelView, result: Awaited<ReturnType<typeof testEmailChannel>>): string[] {
  const texts = t.settings.notify.answers;
  if (result.ok) {
    if (isEmail(view)) return [texts.emailSent];
    if (isPush(view)) return [texts.pushSent(t.settings.notify[kind].title)];
    return [isTelegram(view) ? texts.telegramSent(view.chatLabel, view.chatId) : texts.haSent(view.serviceLabel)];
  }
  const code = result.failure.code === 'expired' ? generalFailure(view) : result.failure.code;
  const ha = isEmail(view) || isTelegram(view) || isPush(view) ? null : view;
  const facts = {
    host: isEmail(view) ? view.host : '', port: isEmail(view) ? view.port : 0, from: isEmail(view) ? view.from : '',
    to: isEmail(view) ? view.to : '', address: ha?.address ?? '', service: ha?.service ?? '',
    sha256: result.failure.certificate?.sha256 ?? '',
  };
  const text = texts.failures[code](facts);
  return CERTIFICATE_CODES.has(code) ? [text, texts.trustInDialog] : [text];
}

/** „Zuletzt zugestellt …" / „Noch nichts zugestellt." or, while nothing arrives, the line in the shape of a warning. */
function StateLine(props: { view: ChannelView; now: Date }) {
  const { view, now } = props;
  const texts = t.settings.notify.state;
  const lastOk = view.lastOkAt === null ? null : texts.lastOk(formatDayWord(view.lastOkAt, now), formatTimeOfDay(view.lastOkAt));
  if (view.failingSince !== null) {
    const general = t.notifyFailureShort[generalFailure(view)];
    const sentence = view.lastFailure === null ? general : t.notifyFailureShort[view.lastFailure];
    return (
      <>
        <p className="st-notify-warning">
          <StateIcon kind="warning" />{' '}
          {texts.failing(formatSinceDayWord(view.failingSince, now), formatTimeOfDay(view.failingSince), sentence)}
        </p>
        {/* Design 9.5: when something arrived once, the card says when, under the warning. */}
        {lastOk !== null && <p className="st-text st-muted">{lastOk}</p>}
      </>
    );
  }
  return <p className="st-text st-muted">{lastOk ?? texts.never}</p>;
}

function RemoveDialog(props: { kind: NotifyChannelKind; busy: boolean; error: string | null; onRemove(): void; onClose(): void }) {
  const texts = t.settings.notify[props.kind];
  return (
    <Dialog
      title={texts.title}
      open
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {texts.cancel}
          </button>
          {/* Locked while it removes, yet focusable, so focus stays on it. */}
          <button
            type="button"
            className="sb-btn sb-btn-main"
            aria-disabled={props.busy ? true : undefined}
            onClick={() => {
              if (!props.busy) props.onRemove();
            }}
          >
            {texts.remove}
          </button>
        </>
      }
    >
      <p className="st-dialog-text">{texts.removeAsk}</p>
      {props.error !== null && (
        <p className="auth-error st-dialog-error" role="alert">
          {props.error}
        </p>
      )}
    </Dialog>
  );
}

function ChannelCard(props: {
  kind: NotifyChannelKind;
  view: ChannelView | null;
  onSetUp(): void;
  onChanged(view: ChannelView | null): void;
  /** The server may have stored something else than asked: read the channels again. */
  onReload(): void;
}) {
  const { kind, view } = props;
  const texts = t.settings.notify[kind];
  const buttons = t.settings.notify.buttons;
  const { refresh } = useSession();
  const answerId = useId();
  /** The values asked for while they are sent, so a tick answers at once. */
  const [asked, setAsked] = useState<Partial<NotifyChoices>>({});
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  /** What „Test senden" said, line by line. */
  const [answer, setAnswer] = useState<string[] | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  function failed(caught: unknown): ApiFailure {
    const failure = failureOf(caught);
    // The session has ended: loading it again brings the login page.
    if (failure.code === 'not_logged_in') void refresh();
    return failure;
  }

  async function choose(patch: Partial<NotifyChoices>): Promise<void> {
    setError(null);
    setAnswer(null);
    setAsked((before) => ({ ...before, ...patch }));
    try {
      props.onChanged(await setNotifyChoices(kind, patch));
    } catch (caught) {
      const failure = failed(caught);
      if (failure.code === 'not_found') props.onChanged(null);
      else setError(errorText(failure.code, failure.retryAfterSeconds));
      // Switching on or ticking a level fails this way when the server could not write the ground state: show what it
      // really stores.
      if (failure.code === 'internal_error') props.onReload();
    } finally {
      setAsked((before) => {
        const rest = { ...before };
        for (const key of Object.keys(patch)) delete rest[key as keyof NotifyChoices];
        return rest;
      });
    }
  }

  async function test(): Promise<void> {
    if (testing || view === null) return;
    setError(null);
    setAnswer(null);
    setTesting(true);
    try {
      const result = await (isPushKind(kind) ? testPushChannel(kind) : isEmail(view) ? testEmailChannel() : isTelegram(view) ? testTelegramChannel() : testHaChannel());
      setAnswer(testAnswer(kind, view, result));
    } catch (caught) {
      const failure = failed(caught);
      setAnswer([errorText(failure.code, failure.retryAfterSeconds)]);
    } finally {
      setTesting(false);
    }
  }

  async function remove(): Promise<void> {
    if (removeBusy) return;
    setRemoveError(null);
    setRemoveBusy(true);
    try {
      await removeNotifyChannel(kind);
    } catch (caught) {
      const failure = failed(caught);
      // Gone already (another tab): what was asked for is done.
      if (failure.code !== 'not_found') {
        setRemoveError(errorText(failure.code, failure.retryAfterSeconds));
        setRemoveBusy(false);
        return;
      }
    }
    setRemoveBusy(false);
    setRemoving(false);
    setAnswer(null);
    props.onChanged(null);
  }

  if (view === null) {
    return (
      <div className="st-target" data-card={kind}>
        <div className="st-id">
          <h3 className="st-name">{texts.title}</h3>
        </div>
        <div className="st-details">
          <p className="st-text">{texts.intro}</p>
          <div className="st-actions">
            <button type="button" className="sb-btn sb-btn-main" onClick={props.onSetUp}>
              {texts.setUp}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const value = (key: keyof NotifyChoices) => asked[key] ?? view[key];
  const line = isEmail(view)
    ? t.settings.notify.email.line(view.to, view.host)
    : isTelegram(view)
      ? t.settings.notify.telegram.line(view.chatLabel, view.chatId)
      : isPush(view)
        ? t.settings.notify.pushLine(view.topic, view.address)
      : t.settings.notify.ha.line(view.serviceLabel, view.address);

  return (
    <div className="st-target" data-card={kind}>
      <div className="st-id">
        <h3 className="st-name">{texts.title}</h3>
      </div>
      <div className="st-details">
        <Switch showLabel checked={value('enabled')} label={texts.switchLabel} onChange={(next) => void choose({ enabled: next })} />
        <p className="st-text">{line}</p>
        <div className="st-choices">
          {CHOICES.map((key) => (
            <Checkbox
              key={key}
              checked={value(key)}
              disabled={!value('enabled')}
              label={t.settings.notify.choices[key]}
              onChange={(next) => void choose({ [key]: next })}
            />
          ))}
        </div>
        <StateLine view={view} now={new Date()} />
        <div className="st-actions">
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onSetUp}>
            {buttons.change}
          </button>
          <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={testing ? true : undefined} aria-describedby={answerId} onClick={() => void test()}>
            {testing ? buttons.testing : buttons.test}
          </button>
          <button type="button" className="sb-btn sb-btn-text" onClick={() => setRemoving(true)}>
            {buttons.remove}
          </button>
        </div>
        {error !== null && (
          <p className="st-switch-error" role="alert">
            {error}
          </p>
        )}
        {/* Always there, so a screen reader announces the result when it appears. */}
        <p className="st-test" id={answerId} role="status">
          {answer?.map((line, index) => (
            <span key={index}>
              {index > 0 && <br />}
              {line}
            </span>
          ))}
        </p>
      </div>
      {removing && (
        <RemoveDialog
          kind={kind}
          busy={removeBusy}
          error={removeError}
          onRemove={() => void remove()}
          onClose={() => {
            setRemoving(false);
            setRemoveError(null);
          }}
        />
      )}
    </div>
  );
}

export function NotifyPart() {
  const client = useQueryClient();
  const { refresh } = useSession();
  const query = useQuery({ queryKey: ['notify'], queryFn: getNotify });
  const [dialog, setDialog] = useState<NotifyChannelKind | null>(null);

  function put(kind: NotifyChannelKind, view: ChannelView | null): void {
    client.setQueryData<NotifyView>(['notify'], (old) => (old === undefined ? old : { ...old, [kind]: view }));
  }

  function reload(): void {
    void client.invalidateQueries({ queryKey: ['notify'] });
  }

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

  const { email, ha, telegram, demo } = query.data;
  return (
    <>
      <div className="st-list">
        <ChannelCard kind="email" view={email} onSetUp={() => setDialog('email')} onChanged={(view) => put('email', view)} onReload={reload} />
        <ChannelCard kind="ha" view={ha} onSetUp={() => setDialog('ha')} onChanged={(view) => put('ha', view)} onReload={reload} />
        <ChannelCard
          kind="telegram"
          view={telegram}
          onSetUp={() => setDialog('telegram')}
          onChanged={(view) => put('telegram', view)}
          onReload={reload}
        />
        {PUSH_KINDS.map((kind) => (
          <ChannelCard
            key={kind}
            kind={kind}
            view={query.data[kind] ?? null}
            onSetUp={() => setDialog(kind)}
            onChanged={(view) => put(kind, view)}
            onReload={reload}
          />
        ))}
      </div>
      {dialog === 'email' && (
        <NotifyEmailDialog view={email} demo={demo} onSaved={(view) => put('email', view)} onReload={reload} onClose={() => setDialog(null)} />
      )}
      {dialog === 'ha' && (
        <NotifyHaDialog view={ha} demo={demo} onSaved={(view) => put('ha', view)} onReload={reload} onClose={() => setDialog(null)} />
      )}
      {dialog !== null && isPushKind(dialog) && (
        <NotifyPushDialog
          kind={dialog}
          view={query.data[dialog] ?? null}
          demo={demo}
          onSaved={(view) => put(dialog, view)}
          onReload={reload}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'telegram' && (
        <NotifyTelegramDialog
          view={telegram}
          demo={demo}
          onSaved={(view) => put('telegram', view)}
          onReload={reload}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  );
}
