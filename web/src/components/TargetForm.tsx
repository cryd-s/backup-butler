import type { TargetKind, TargetView } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ApiFailure, addTarget } from '../api.ts';
import type { ClientErrorCode, ConnectTargetInput } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import { FolderPath } from './FolderPath.tsx';
import { FolderPicker } from './FolderPicker.tsx';
import { NasTargetForm, offered as nasOffered } from './NasTargetForm.tsx';
import { S3TargetForm, offered as s3Offered } from './S3TargetForm.tsx';
import { UsbTargetForm, offered as usbOffered } from './UsbTargetForm.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/settings.css';

/** Where an error stands: at the field it is about, or above the button. */
type Place = 'name' | 'location' | 'form';

/** Refusals about the folder, also when the server names no field. */
const FOLDER_CODES: ReadonlySet<ClientErrorCode> = new Set<ClientErrorCode>([
  'already_added',
  'target_not_empty',
  'target_wrong_password',
  'target_not_on_disk',
  'target_setup_failed',
  'path_not_allowed',
  'path_not_found',
]);

/**
 * The mode `connect` of every form of a target (Vorhandenes Backup verbinden, Design 3.3, Schritt A): the form has no
 * „Verbindung testen" and no note, asks for the backup password or the emergency key (`ConnectSecretField`) and hands
 * over its input with `open` instead of adding a target. The page behind it (Connect.tsx) holds the secret and says what
 * it makes of the answer; `open` throws an ApiFailure only for what the form shows itself (a field, or the sentence above
 * the button), and the form stays open and unlocked.
 */
export interface ConnectMode {
  /** What is typed in the field; only ever in the page's state, emptied once the page has used it. */
  secret: string;
  onSecret(value: string): void;
  /** The sentence under the field, null when there is none. */
  secretError: string | null;
  /** True when the backup was opened: the step is done and the form goes. */
  open(target: ConnectTargetInput): Promise<boolean>;
}

/** The id of the secret field of a form in the mode `connect`; the page focuses it when it is empty. */
export const CONNECT_SECRET_ID = 'connect-secret';

/** „Backup-Passwort oder Notfallschlüssel": a password field that nothing fills in, with the hidden name of `PasswordStep`. */
export function ConnectSecretField(props: { connect: ConnectMode; locked: boolean }): React.JSX.Element {
  const texts = t.connect;
  const { connect } = props;
  return (
    <div className="auth-field">
      {/* The hidden name keeps a browser from taking the field for the login password (as in PasswordStep). */}
      <input
        className="ov-visually-hidden"
        type="text"
        name="username"
        autoComplete="username"
        value={texts.secretLabel}
        readOnly
        tabIndex={-1}
        aria-hidden="true"
      />
      <label className="auth-label" htmlFor={CONNECT_SECRET_ID}>
        {texts.secretLabel}
      </label>
      <input
        className="auth-input"
        id={CONNECT_SECRET_ID}
        type="password"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        value={connect.secret}
        readOnly={props.locked}
        aria-invalid={connect.secretError === null ? undefined : true}
        aria-describedby={connect.secretError === null ? `${CONNECT_SECRET_ID}-hint` : `${CONNECT_SECRET_ID}-hint ${CONNECT_SECRET_ID}-error`}
        onChange={(event) => connect.onSecret(event.target.value)}
      />
      {connect.secretError !== null && (
        <p className="auth-error sb-field-error" id={`${CONNECT_SECRET_ID}-error`} role="alert">
          {connect.secretError}
        </p>
      )}
      <p className="auth-hint" id={`${CONNECT_SECRET_ID}-hint`}>
        {texts.secretHint}
      </p>
    </div>
  );
}

function placeOf(failure: ApiFailure): Place {
  if (failure.field === 'name' || failure.code === 'name_taken') return 'name';
  if (failure.field === 'location' || FOLDER_CODES.has(failure.code)) return 'location';
  return 'form';
}

/**
 * A new target: a name and a folder under the data root, chosen in a dialog.
 * While the server sets the target up (a few seconds) nothing can be changed.
 * `onAdded` may return a promise; the form shows that it works until it
 * settles. Once the target exists the form stays locked for good: sending it
 * again would make a second target. The caller takes the form away.
 */
export function TargetForm(props: {
  onAdded(target: TargetView): void | Promise<void>;
  submitLabel: string;
  /** A sentence above the button. */
  note?: ReactNode;
  /** Whether the target is being made right now. */
  onBusy?(busy: boolean): void;
  /**
   * Another kind on a path (UsbTargetForm.tsx): how it is sent, its words for the name and the folder, and the folder
   * below the server's root the folder choice begins in. Without it a local folder.
   */
  /** The mode `connect` (ConnectMode): the secret field, `open` instead of adding. */
  connect?: ConnectMode;
  pathKind?: {
    add(name: string, location: string): Promise<TargetView>;
    /** The input in the mode `connect`; without it `{ name, location }`. */
    connectInput?(name: string, location: string): ConnectTargetInput;
    defaultName: string;
    folder: string;
    folderHint: string;
    startIn: string;
  };
}): React.JSX.Element {
  const id = useId();
  const ids = {
    name: `${id}-name`,
    nameError: `${id}-name-error`,
    folder: `${id}-folder`,
    folderError: `${id}-folder-error`,
  };
  const words = props.pathKind ?? t.targetForm;
  const [name, setName] = useState<string>(words.defaultName);
  const [location, setLocation] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  /** The folder the open picker shows; null at its root, which cannot be chosen. */
  const [shown, setShown] = useState<string | null>(null);
  const [error, setError] = useState<{ place: Place; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState(false);
  const locked = busy || added;
  /** The dialog's choosing button: focus goes there once a new folder is made. */
  const takeRef = useRef<HTMLButtonElement>(null);
  const { refresh } = useSession();

  useEffect(() => {
    props.onBusy?.(busy);
  }, [busy]);
  // The lock never outlives the form.
  const onBusy = useRef(props.onBusy);
  onBusy.current = props.onBusy;
  useEffect(() => () => onBusy.current?.(false), []);

  function openPicker(): void {
    setShown(null);
    setPicking(true);
  }

  function choose(path: string): void {
    setLocation(path);
    if (error?.place === 'location') setError(null);
    setPicking(false);
  }

  async function onSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (locked) return;
    if (location === null) {
      setError({ place: 'location', text: t.targetForm.folderMissing });
      return;
    }
    setError(null);
    setBusy(true);
    try {
      let target: TargetView;
      try {
        if (props.connect !== undefined) {
          // Nothing is made: the input goes to the page, and the form stays open for another try.
          await props.connect.open(props.pathKind?.connectInput?.(name, location) ?? { name, location });
          return;
        }
        target = await (props.pathKind?.add ?? addTarget)(name, location);
      } catch (caught) {
        const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
        setError({ place: placeOf(failure), text: errorText(failure.code, failure.retryAfterSeconds) });
        // The session has ended: loading it again brings the login page.
        if (failure.code === 'not_logged_in') void refresh();
        return;
      }
      setAdded(true);
      await props.onAdded(target);
    } finally {
      setBusy(false);
    }
  }

  const errorAt = (place: Place) => (error?.place === place ? error.text : null);
  const nameError = errorAt('name');
  const folderError = errorAt('location');
  const formError = errorAt('form');

  return (
    <>
      <form className={locked ? 'tf tf-busy' : 'tf'} noValidate onSubmit={(event) => void onSubmit(event)}>
        <div className="auth-field">
          <label className="auth-label" htmlFor={ids.name}>
            {t.targetForm.name}
          </label>
          <input
            className="auth-input"
            id={ids.name}
            type="text"
            autoComplete="off"
            value={name}
            readOnly={locked}
            aria-describedby={nameError === null ? undefined : ids.nameError}
            onChange={(event) => setName(event.target.value)}
          />
          {nameError !== null && (
            <p className="auth-error sb-field-error" id={ids.nameError} role="alert">
              {nameError}
            </p>
          )}
        </div>
        <div className="auth-field">
          <label className="auth-label" htmlFor={ids.folder}>
            {words.folder}
          </label>
          <div className="tf-folder">
            {/* Shown, not typed, and whole however long; a screen reader reads out a new choice. */}
            <output
              className="tf-path"
              id={ids.folder}
              aria-describedby={folderError === null ? undefined : ids.folderError}
            >
              {location === null ? <span className="tf-none">{t.targetForm.noFolder}</span> : <FolderPath path={location} />}
            </output>
            {/* Not disabled while its dialog is open, or focus could not come back to it. */}
            <button type="button" className="sb-btn sb-btn-quiet" disabled={locked} onClick={openPicker}>
              {t.targetForm.choose}
            </button>
          </div>
          {/* „Der Ordner muss leer sein" is not true where a backup is opened (the mode connect): there the hint says which folder. */}
          <p className="auth-hint">{props.connect === undefined ? words.folderHint : t.connect.folderHint}</p>
          {folderError !== null && (
            <p className="auth-error sb-field-error" id={ids.folderError} role="alert">
              {folderError}
            </p>
          )}
        </div>
        {formError !== null && (
          <p className="auth-error" role="alert">
            {formError}
          </p>
        )}
        {props.connect !== undefined && <ConnectSecretField connect={props.connect} locked={locked} />}
        {props.connect === undefined && props.note !== undefined && <p className="auth-hint">{props.note}</p>}
        <button className="auth-button" type="submit" disabled={locked}>
          {props.connect !== undefined ? t.connect.open : busy ? t.targetForm.busy : props.submitLabel}
        </button>
        {/* Setting up takes several seconds even on a fast machine (restic hashes the passwords): the wait is named. */}
        {busy && props.connect === undefined && (
          <p className="auth-hint" role="status">
            {t.targetForm.busyHint}
          </p>
        )}
      </form>
      {/* Beside the form, not in it: clicks and keys in the dialog bubble up the React tree. */}
      <Dialog
        title={t.targetForm.choose}
        open={picking}
        onClose={() => setPicking(false)}
        footer={
          <>
            <button type="button" className="sb-btn sb-btn-quiet" onClick={() => setPicking(false)}>
              {t.common.cancel}
            </button>
            <button
              ref={takeRef}
              type="button"
              className="sb-btn sb-btn-main"
              disabled={shown === null}
              onClick={() => {
                if (shown !== null) choose(shown);
              }}
            >
              {t.folderPicker.take}
            </button>
          </>
        }
      >
        <FolderPicker
          root="data"
          value={location}
          onChange={choose}
          onShown={setShown}
          takeRef={takeRef}
          startIn={props.pathKind?.startIn}
        />
      </Dialog>
    </>
  );
}

/**
 * What „Ziel hinzufügen" (Settings.tsx) hands every form of a kind with a handler (UsbTargetForm, NasTargetForm,
 * S3TargetForm). `onAdded` gets the new target at once, also when the form is gone by then; `onDone` closes the dialog;
 * `onBusy` says whether the target is being made right now (the kind cannot be switched meanwhile).
 */
export interface KindFormProps {
  /** The targets there are. */
  targets: TargetView[];
  /** A sentence above the button: the defaults of a new target. */
  note?: ReactNode;
  onAdded(target: TargetView): void;
  onDone(): void;
  onBusy?(busy: boolean): void;
  /** The mode `connect` (ConnectMode): no „Verbindung testen", no note, the secret field, nothing is added. */
  connect?: ConnectMode;
}

/** The kinds whose form lives in a file of its own, switched on by that file's `offered` (Ziele außerhalb, Teil 4). */
export type HandledKind = 'usb' | 'nas' | 's3';

type KindForm = { offered: boolean; Form: (props: KindFormProps) => React.JSX.Element | null };

/**
 * Each kind's form and whether its file offers it. Read at the call, not when this module is loaded: a form may import
 * from this file, and its own module may be the first one loaded.
 */
export function kindForms(): Readonly<Record<HandledKind, KindForm>> {
  return {
    usb: { offered: usbOffered, Form: UsbTargetForm },
    nas: { offered: nasOffered, Form: NasTargetForm },
    s3: { offered: s3Offered, Form: S3TargetForm },
  };
}

const HANDLED_KINDS: ReadonlySet<TargetKind> = new Set<TargetKind>(['usb', 'nas', 's3']);

export function isHandledKind(kind: TargetKind): kind is HandledKind {
  return HANDLED_KINDS.has(kind);
}

/** Every kind in the order „Ziel hinzufügen" lists them: on a path, in the home network, over the internet. */
const KIND_ORDER: readonly TargetKind[] = ['local', 'usb', 'nas', 'storagebox', 'sftp', 'onedrive', 'gdrive', 's3'];

/**
 * The kinds „Ziel hinzufügen" offers, in their order: every kind but those with a handler whose form is not offered.
 * `offered`: as the files of the forms say, unless given.
 */
export function offeredKinds(offered?: Readonly<Record<HandledKind, boolean>>): TargetKind[] {
  const forms = kindForms();
  const on = offered ?? { usb: forms.usb.offered, nas: forms.nas.offered, s3: forms.s3.offered };
  return KIND_ORDER.filter((kind) => !isHandledKind(kind) || on[kind]);
}

/**
 * The kinds of a new target as choice cards: the whole card is the label of its radio. The kind cannot be switched
 * while a target is being made (`busy`).
 */
export function KindChoice<K extends TargetKind>(props: {
  kinds: readonly K[];
  kind: K;
  busy: boolean;
  onChange(kind: K): void;
}): React.JSX.Element {
  const groupId = useId();
  return (
    <div className="auth-field">
      <span className="auth-label" id={`${groupId}-label`}>
        {t.targetForm.kind}
      </span>
      <div role="radiogroup" aria-labelledby={`${groupId}-label`} className="ov-choices ov-choices-cards">
        {props.kinds.map((choice) => (
          <label key={choice} className="ov-choice">
            <input
              type="radio"
              className="ov-radio"
              name={groupId}
              checked={props.kind === choice}
              disabled={props.busy}
              onChange={() => props.onChange(choice)}
            />
            <span className="ov-choice-text">
              <span className="ov-choice-name">{t.settings.targets.addKinds[choice]}</span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}
