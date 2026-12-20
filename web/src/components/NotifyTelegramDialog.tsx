import type { NotifyFailureCode, TelegramChannelView, TelegramChat, TelegramInput } from '@api';
import { useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, findTelegramChats, saveTelegramChannel, testTelegramChannel } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import { describedBy, FieldError } from './FieldError.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/settings.css';

// „Telegram einrichten": the bot token and the chat the messages go to, built like „Home Assistant einrichten"
// (NotifyHaDialog). The bot token stays in the state of the dialog while it is open and goes to the server in the body
// of a request only; a stored one leaves the field empty, and an empty field keeps it. The choice „Chat" is filled by
// „Chat finden"; the field „Chat-ID" holds what is saved, so an ID can be typed by hand when nothing is found.

type Field = 'token' | 'chatId';
/** The order on screen, for the focus. */
const FIELD_ORDER: readonly Field[] = ['token', 'chatId'];
type Reasons = Partial<Record<Field, string>>;

/** The facts the sentences of the other channels take; the sentences of Telegram take none. */
const NO_FACTS = { host: '', port: 0, from: '', to: '', address: '', service: '', sha256: '' };

export function NotifyTelegramDialog(props: {
  /** The channel as it is set up, or null for a new one. */
  view: TelegramChannelView | null;
  demo: boolean;
  onSaved(view: TelegramChannelView): void;
  /** A save the server could not finish may still have stored the channel (switched off): read the channels again. */
  onReload(): void;
  onClose(): void;
}): React.JSX.Element {
  const { view } = props;
  const texts = t.settings.notify;
  const labels = texts.telegramDialog;
  const { refresh } = useSession();
  const formId = useId();
  const id = useId();
  const ids = (field: Field | 'chat') => `${id}-${field}`;
  const [token, setToken] = useState('');
  /** The chats of the choice: a stored one stands alone until „Chat finden" brought the others. */
  const [chats, setChats] = useState<TelegramChat[]>(() => (view === null ? [] : [{ id: view.chatId, label: view.chatLabel }]));
  /** What is saved: filled by the choice, or typed by hand. */
  const [chatId, setChatId] = useState(view?.chatId ?? '');
  const [reasons, setReasons] = useState<Reasons>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [answer, setAnswer] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [finding, setFinding] = useState(false);
  const [busy, setBusy] = useState(false);
  const gone = useRef(false);
  const locked = busy || testing || finding;
  const tokenSet = view?.tokenSet === true;
  const typedId = chatId.trim();
  const chosen = chats.find((entry) => entry.id === typedId);

  /** The name of a chat in the choice; its ID when Telegram names nothing, and with the ID when two have one name. */
  function shown(entry: TelegramChat): string {
    if (entry.label === '') return entry.id;
    return chats.some((other) => other.id !== entry.id && other.label === entry.label) ? `${entry.label} (${entry.id})` : entry.label;
  }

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
    // The server has no code of its own for a missing value: say what to do instead of „Bitte prüfe deine Eingaben.".
    const text =
      failure.code === 'invalid_input'
        ? field === 'token' ? labels.tokenMissing : labels.chatMissing
        : errorText(failure.code, failure.retryAfterSeconds);
    setReasons({ [field]: text });
    focusField(field);
    return true;
  }

  /** The sentence of a failure: only its code comes from the server, never a word of Telegram. */
  function failureText(code: NotifyFailureCode): string {
    return texts.answers.failures[code === 'expired' ? 'telegram_error' : code](NO_FACTS);
  }

  /** Only what the server cannot know without the values: no token it can use, or no chat. */
  function missing(withChat: boolean): Reasons {
    const found: Reasons = {};
    if (token.trim() === '' && !tokenSet) found.token = labels.tokenMissing;
    if (withChat && typedId === '') found.chatId = labels.chatMissing;
    return found;
  }

  function refuse(found: Reasons): void {
    setReasons(found);
    const first = FIELD_ORDER.find((field) => found[field] !== undefined);
    if (first !== undefined) focusField(first);
  }

  /** Empty token: the stored one stays. */
  const typedToken = (): { token?: string } => (token.trim() === '' ? {} : { token: token.trim() });

  function input(): TelegramInput {
    return { chatId: typedId, chatLabel: chosen?.label ?? '', ...typedToken() };
  }

  function failed(caught: unknown, show: (text: string) => void): ApiFailure {
    const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
    if (!showFailure(failure)) show(errorText(failure.code, failure.retryAfterSeconds));
    // The session has ended: loading it again brings the login page.
    if (failure.code === 'not_logged_in') void refresh();
    return failure;
  }

  async function findChats(): Promise<void> {
    if (locked) return;
    touched();
    const found = missing(false);
    if (Object.keys(found).length > 0) {
      refuse(found);
      return;
    }
    setReasons({});
    setFinding(true);
    try {
      const result = await findTelegramChats(typedToken());
      if (gone.current) return;
      const newest = result.ok ? result.chats[0] : undefined;
      if (!result.ok) {
        setAnswer(failureText(result.failure.code));
      } else if (newest === undefined) {
        setAnswer(failureText('telegram_no_chats'));
      } else {
        // The chat that wrote last is taken; the one chosen before stays in the choice, so nothing is lost by looking.
        const before = chosen !== undefined && !result.chats.some((entry) => entry.id === chosen.id) ? [chosen] : [];
        setChats([...result.chats, ...before]);
        setChatId(newest.id);
        setAnswer(texts.answers.chatsFound(result.chats.length, newest.label === '' ? newest.id : newest.label));
      }
    } catch (caught) {
      failed(caught, setAnswer);
    } finally {
      setFinding(false);
    }
  }

  async function test(): Promise<void> {
    if (locked) return;
    touched();
    const found = missing(true);
    if (Object.keys(found).length > 0) {
      refuse(found);
      return;
    }
    setReasons({});
    setTesting(true);
    try {
      const sent = input();
      const result = await testTelegramChannel(sent);
      if (gone.current) return;
      setAnswer(result.ok ? texts.answers.telegramSent(sent.chatLabel, sent.chatId) : failureText(result.failure.code));
    } catch (caught) {
      failed(caught, setAnswer);
    } finally {
      setTesting(false);
    }
  }

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (locked) return;
    touched();
    const found = missing(true);
    if (Object.keys(found).length > 0) {
      refuse(found);
      return;
    }
    setReasons({});
    setBusy(true);
    try {
      const saved = await saveTelegramChannel(input());
      gone.current = true;
      props.onSaved(saved);
      props.onClose();
    } catch (caught) {
      const failure = failed(caught, setFormError);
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
            {texts.telegram.cancel}
          </button>
          {/* Locked while it sends, yet focusable, so focus stays on it. */}
          <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={locked ? true : undefined} onClick={() => void test()}>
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
              {labels.tokenStored}
            </p>
          )}
        </div>

        <div className="auth-field">
          <label className="auth-label" htmlFor={ids('chat')}>
            {labels.chat}
          </label>
          <div className="st-service-row">
            <select
              className="auth-input"
              id={ids('chat')}
              value={chosen?.id ?? ''}
              disabled={locked}
              aria-describedby={`${ids('chat')}-hint`}
              onChange={(event) => {
                touched();
                setReasons({});
                setChatId(event.target.value);
              }}
            >
              {/* No chat of the choice: nothing chosen yet, or an ID typed by hand. */}
              {chosen === undefined && <option value="" />}
              {chats.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {shown(entry)}
                </option>
              ))}
            </select>
            <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={locked ? true : undefined} onClick={() => void findChats()}>
              {texts.buttons.findChat}
            </button>
          </div>
          <p className="auth-hint" id={`${ids('chat')}-hint`}>
            {labels.chatHint}
          </p>
        </div>

        <div className="auth-field">
          <label className="auth-label" htmlFor={ids('chatId')}>
            {labels.chatId}
          </label>
          <input
            className="auth-input"
            id={ids('chatId')}
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={chatId}
            readOnly={locked}
            aria-invalid={reasons.chatId === undefined ? undefined : true}
            aria-describedby={describe('chatId', `${ids('chatId')}-hint`)}
            onChange={(event) => {
              touched();
              setChatId(event.target.value);
            }}
          />
          <FieldError id={`${ids('chatId')}-error`} text={reasons.chatId} />
          <p className="auth-hint" id={`${ids('chatId')}-hint`}>
            {labels.chatIdHint}
          </p>
        </div>

        {/* Always there, so a screen reader announces the result when it appears. */}
        <div className="st-dialog-status" role="status">
          {testing ? texts.buttons.testing : finding ? texts.buttons.finding : answer}
        </div>
        {formError !== null && (
          <p className="auth-error st-dialog-error" role="alert">
            {formError}
          </p>
        )}
        {props.demo && <p className="auth-hint st-demo-hint">{labels.demoHint}</p>}
      </form>
    </Dialog>
  );
}
