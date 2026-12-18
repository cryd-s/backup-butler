import type { EmergencyFileTarget, ProgramOpenRequest, ProgramOpenResponse, TargetKind } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ApiFailure } from '../api.ts';
import type { ClientErrorCode } from '../api.ts';
import { Dialog } from '../components/Dialog.tsx';
import { FolderPicker } from '../components/FolderPicker.tsx';
import { Icon } from '../components/Icon.tsx';
import { formatTimeOfDay } from '../format.ts';
import { useSession } from '../session.tsx';
import { t } from '../strings.ts';
import {
  openTarget,
  programDropGoogleSignIn,
  programDropSignIn,
  programGoogleSignInState,
  programSignInState,
  programStartGoogleSignIn,
  programStartSignIn,
  SIGN_IN_POLL_MS,
} from './api.ts';
import { EMERGENCY_FILE_MAX_BYTES, parseEmergencyFile } from './emergency.ts';
import { PC_FOLDERS, programErrorText } from './host.ts';
import { inWindow } from './window.ts';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/overview.css';

// „Wo liegen deine Backups?": a Storage Box or another SFTP server, a folder this PC sees, or OneDrive (after a sign-in at
// Microsoft in a new tab); filled by hand or from the emergency file of the app. The passwords live only in their fields, which are emptied as soon as a request carries
// them; nothing of them is stored anywhere.
// Or Google Drive, after a sign-in with a code at Google. Its client secret is a secret like the passwords: it lives only
// in its field and travels only in the start of a sign-in at Google, never in the opening.
// Or an S3 store (design of 4.12.2026, section 6): its address, Speicherbereich, folder and region come from the file,
// its access key (Kennung and geheimer Teil) is typed; the key is a secret like the passwords: it lives only in its two
// fields, travels only in the opening, and the fields are emptied as soon as the opening carries it.

type Kind = 'sftp' | 'folder' | 'onedrive' | 'gdrive' | 's3';
/** The fields of the form a refusal can name. */
type Field =
  | 'host' | 'port' | 'user' | 'path' | 'password' | 'secret' | 'clientId' | 'clientSecret'
  | 'endpoint' | 'bucket' | 'region' | 'accessKeyId' | 'secretAccessKey';
const FIELDS: ReadonlySet<string> = new Set<Field>([
  'host', 'port', 'user', 'path', 'password', 'secret', 'clientId', 'clientSecret', 'endpoint', 'bucket', 'region', 'accessKeyId', 'secretAccessKey',
]);
/** What only the file gives: a refusal of one of them is one of the file, not of a field. */
const FILE_FIELDS: ReadonlySet<string> = new Set(['knownHosts', 'repoId', 'name', 'bucketLookup']);
/** The kinds of target the program opens: every kind of the app. */
const OPENABLE: ReadonlySet<TargetKind> = new Set<TargetKind>(['local', 'usb', 'nas', 'storagebox', 'sftp', 'onedrive', 'gdrive', 's3']);
/** The folder in an S3 store the app proposes (as its form does). */
const S3_DEFAULT_PATH = 'unraid-backup';

const isRemote = (kind: TargetKind): kind is 'storagebox' | 'sftp' => kind === 'storagebox' || kind === 'sftp';

/** Which of the five choices a target of the file belongs to. */
export function kindOfTarget(kind: TargetKind): Kind {
  if (isRemote(kind)) return 'sftp';
  if (kind === 'gdrive') return 'gdrive';
  if (kind === 's3') return 's3';
  return kind === 'onedrive' ? 'onedrive' : 'folder';
}

/** Where the sign-in at Microsoft happens: only an address that starts so becomes a link. */
const MICROSOFT_LOGIN = 'https://login.microsoftonline.com/';
function isMicrosoftAddress(address: string): boolean {
  if (!address.startsWith(MICROSOFT_LOGIN)) return false;
  try {
    return new URL(address).origin === 'https://login.microsoftonline.com';
  } catch {
    return false;
  }
}

/** The sign-in at Microsoft as the page knows it; only one is ever alive. */
type SignIn =
  | { phase: 'idle' }
  | { phase: 'starting' }
  | { phase: 'waiting'; id: string; url: string }
  | { phase: 'signed_in'; id: string }
  | { phase: 'failed'; code: ClientErrorCode };

/**
 * The sign-in at Google as the page knows it; only one is ever alive. idle: the button, with the sentence of the code
 * that ended the last one (if any); waiting: the code, Google's page, the steps and until when the code holds.
 */
type GoogleSignIn =
  | { phase: 'idle'; code: ClientErrorCode | null }
  | { phase: 'starting' }
  | { phase: 'waiting'; id: string; userCode: string; url: string; until: string }
  | { phase: 'signed_in'; id: string };

/**
 * What the file says beyond the fields: which target to expect, for SFTP the keys of its server, for S3 how the store is
 * addressed (unseen, from the file only).
 */
interface FromFile {
  kind: TargetKind; name: string; repoId: string; knownHosts: string[]; serverPath: string; host: string | null;
  bucketLookup: 'dns' | 'auto' | null;
}

/**
 * Where the file says a target in a folder lay on the server. A NAS or PC names its share, its device and the folder in
 * the share (its path is „share/folder"); one without its device or without a folder in the share is told as any folder.
 */
function folderHintOf(memo: FromFile): string {
  const slash = memo.serverPath.indexOf('/');
  if (memo.kind === 'nas' && memo.host !== null && slash > 0 && slash < memo.serverPath.length - 1) {
    return t.program.nasFolderHint(memo.serverPath.slice(0, slash), memo.host, memo.serverPath.slice(slash + 1));
  }
  return t.program.fileFolderHint(memo.serverPath);
}

/** The port as typed: a whole number, or NaN (sent as null, which the program refuses as the field port). */
function portOf(text: string): number {
  const trimmed = text.trim();
  return /^\d{1,5}$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

function TextField(props: {
  id: string; label: string; value: string; onChange(value: string): void; locked: boolean; invalid: boolean; errorId: string;
  type?: 'text' | 'password'; inputMode?: 'numeric';
  /** A sentence under the field. */
  hint?: string;
}) {
  const hintId = `${props.id}-hint`;
  const describedBy = [props.invalid && props.errorId, props.hint !== undefined && hintId].filter((one) => one !== false).join(' ');
  return (
    <div className="auth-field">
      <label className="auth-label" htmlFor={props.id}>
        {props.label}
      </label>
      <input
        className="auth-input"
        id={props.id}
        type={props.type ?? 'text'}
        inputMode={props.inputMode}
        autoComplete="off"
        spellCheck={false}
        value={props.value}
        readOnly={props.locked}
        aria-invalid={props.invalid ? true : undefined}
        aria-describedby={describedBy === '' ? undefined : describedBy}
        onChange={(event) => props.onChange(event.target.value)}
      />
      {props.hint !== undefined && (
        <p className="auth-hint" id={hintId}>
          {props.hint}
        </p>
      )}
    </div>
  );
}

export function Entry(props: {
  onOpened(answer: ProgramOpenResponse): void;
  /** While a target is open: back to it. */
  onBack?(): void;
}): React.JSX.Element {
  const id = useId();
  const ids = { where: `${id}-where`, hint: `${id}-hint`, which: `${id}-which`, signIn: `${id}-signin`, error: `${id}-error`, field: (name: string) => `${id}-${name}` };
  const { refresh } = useSession();
  const [kind, setKind] = useState<Kind>('sftp');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('23');
  const [user, setUser] = useState('');
  const [folder, setFolder] = useState('');
  const [password, setPassword] = useState('');
  const [secret, setSecret] = useState('');
  const [folderPath, setFolderPath] = useState('');
  const [oneDrivePath, setOneDrivePath] = useState('Unraid-Backup');
  const [signIn, setSignIn] = useState<SignIn>({ phase: 'idle' });
  const [gdrivePath, setGdrivePath] = useState('Unraid-Backup');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [google, setGoogle] = useState<GoogleSignIn>({ phase: 'idle', code: null });
  const [endpoint, setEndpoint] = useState('');
  const [bucket, setBucket] = useState('');
  const [s3Path, setS3Path] = useState(S3_DEFAULT_PATH);
  const [region, setRegion] = useState('');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  /** „Erweitert" of an S3 store: opened by him, or for a refusal of the region. */
  const [advancedOpen, setAdvancedOpen] = useState(false);
  /** The openable targets of the file read last, and the one chosen; null without a file. */
  const [file, setFile] = useState<{ targets: EmergencyFileTarget[]; chosen: number } | null>(null);
  const [fromFile, setFromFile] = useState<FromFile | null>(null);
  const [fileProblem, setFileProblem] = useState<string | null>(null);
  /** The file read names no target of the kind chosen: it is put aside for this opening, and a line says so. */
  const [fileUnused, setFileUnused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ text: string; field: Field | null } | null>(null);
  const [picking, setPicking] = useState(false);
  /** The field that gets the focus after the next render: one that is empty or refused. */
  const [focusTo, setFocusTo] = useState<{ field: Field } | null>(null);
  /** The folder the open picker shows; null at „Dieser PC", which cannot be chosen. */
  const [shown, setShown] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const takeRef = useRef<HTMLButtonElement>(null);
  /** False once the form is gone: a late answer changes nothing. */
  const mounted = useRef(true);
  /** Counts the files chosen: only the last one read fills the form. */
  const reads = useRef(0);
  /** The opening that runs: „Abbrechen" aborts it (the program stops the opening once the request is gone). */
  const opening = useRef<AbortController | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  /** The sign-in the program holds for this page (waiting or done); null when none. */
  const liveSignIn = useRef<string | null>(null);
  /** Counts the starts and the abandonments: an answer of an earlier start changes nothing. */
  const starts = useRef(0);
  /** True while an opening runs: the program reads the file of the sign-in then, so the page does not drop it meanwhile. */
  const used = useRef(false);
  /** The sign-in at Google the program holds for this page (waiting or done); null when none. */
  const liveGoogle = useRef<string | null>(null);
  /** Counts the starts at Google and their abandonments: an answer of an earlier start changes nothing (it is dropped). */
  const googleStarts = useRef(0);

  useEffect(() => {
    if (focusTo !== null) document.getElementById(ids.field(focusTo.field))?.focus();
  }, [focusTo]);

  useEffect(() => {
    mounted.current = true;
    // The form appears: the focus to its heading (the button pressed is gone).
    headingRef.current?.focus();
    return () => {
      mounted.current = false;
      starts.current++;
      // The form goes and no opening runs: the sign-in is given up (its folder holds an access to the whole OneDrive).
      if (liveSignIn.current !== null && !used.current) void programDropSignIn(liveSignIn.current);
      liveSignIn.current = null;
      // The same for one at Google; while an opening runs, its end gives the sign-in up (submit).
      googleStarts.current++;
      if (!used.current) {
        if (liveGoogle.current !== null) void programDropGoogleSignIn(liveGoogle.current);
        liveGoogle.current = null;
      }
    };
  }, []);

  // While a sign-in waits: ask the program for its state every SIGN_IN_POLL_MS, one request at a time.
  useEffect(() => {
    if (signIn.phase !== 'waiting') return;
    const id = signIn.id;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      let state;
      try {
        state = await programSignInState(id);
      } catch (caught) {
        if (!alive) return;
        const known = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
        if (known.code === 'not_logged_in') void refresh();
        liveSignIn.current = null;
        void programDropSignIn(id);
        setSignIn({ phase: 'failed', code: known.code });
        return;
      }
      if (!alive) return;
      if (state.phase === 'waiting') {
        timer = setTimeout(() => void tick(), SIGN_IN_POLL_MS);
      } else if (state.phase === 'signed_in') {
        setSignIn({ phase: 'signed_in', id });
      } else {
        // The id stays held: the next start or the end of the page drops it.
        setSignIn({ phase: 'failed', code: state.code ?? 'signin_failed' });
      }
    };
    timer = setTimeout(() => void tick(), SIGN_IN_POLL_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [signIn]);

  // A sign-in that changes its state makes the line „Melde dich zuerst bei Microsoft an.“ untrue or stale: it goes.
  useEffect(() => {
    setFailure((current) => (current?.text === t.program.signInFirst ? null : current));
  }, [signIn]);

  /** Gives up the sign-in of the page (if any) and forgets a start still on its way. */
  function abandonSignIn(): void {
    starts.current++;
    if (liveSignIn.current !== null) void programDropSignIn(liveSignIn.current);
    liveSignIn.current = null;
    setSignIn({ phase: 'idle' });
  }

  async function startSignIn(): Promise<void> {
    if (busy || signIn.phase === 'starting') return;
    const start = ++starts.current;
    // The one before (waiting, done or failed) is given up: only a running one is ended by a new start (best effort).
    if (liveSignIn.current !== null) void programDropSignIn(liveSignIn.current);
    liveSignIn.current = null;
    setFailure(null);
    setSignIn({ phase: 'starting' });
    let answer;
    try {
      answer = await programStartSignIn();
    } catch (caught) {
      if (!mounted.current || start !== starts.current) return;
      const known = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (known.code === 'not_logged_in') void refresh();
      setSignIn({ phase: 'failed', code: known.code });
      return;
    }
    if (!mounted.current || start !== starts.current) {
      void programDropSignIn(answer.signInId);
      return;
    }
    if (!isMicrosoftAddress(answer.loginUrl)) {
      void programDropSignIn(answer.signInId);
      setSignIn({ phase: 'failed', code: 'signin_failed' });
      return;
    }
    liveSignIn.current = answer.signInId;
    setSignIn({ phase: 'waiting', id: answer.signInId, url: answer.loginUrl });
  }

  // While a sign-in at Google waits: ask the program for its state every SIGN_IN_POLL_MS, one request at a time. An
  // answer after the state changed (a new start, „Abbrechen", another choice, the page gone) changes nothing.
  useEffect(() => {
    if (google.phase !== 'waiting') return;
    const id = google.id;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      let state;
      try {
        state = await programGoogleSignInState(id);
      } catch (caught) {
        if (!alive) return;
        const known = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
        if (known.code === 'not_logged_in') void refresh();
        // Back to the button with the sentence; the sign-in is given up (one the program no longer knows too: harmless).
        liveGoogle.current = null;
        void programDropGoogleSignIn(id);
        setGoogle({ phase: 'idle', code: known.code });
        return;
      }
      if (!alive) return;
      if (state.phase === 'waiting') {
        timer = setTimeout(() => void tick(), SIGN_IN_POLL_MS);
      } else if (state.phase === 'signed_in') {
        setGoogle({ phase: 'signed_in', id });
      } else {
        liveGoogle.current = null;
        void programDropGoogleSignIn(id);
        setGoogle({ phase: 'idle', code: state.code ?? 'gdrive_signin_failed' });
      }
    };
    timer = setTimeout(() => void tick(), SIGN_IN_POLL_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [google]);

  // A sign-in at Google that changes its state makes the line „Melde dich zuerst bei Google an.“ untrue or stale: it goes.
  useEffect(() => {
    setFailure((current) => (current?.text === t.program.gdriveSignInFirst ? null : current));
  }, [google]);

  /** Gives up the sign-in at Google of the page (if any) and forgets a start still on its way: back to the button, no sentence. */
  function abandonGoogle(): void {
    googleStarts.current++;
    if (liveGoogle.current !== null) void programDropGoogleSignIn(liveGoogle.current);
    liveGoogle.current = null;
    setGoogle({ phase: 'idle', code: null });
  }

  /**
   * A new client (typed, or from the file): a sign-in made or started with the old one falls, and „Öffnen" asks for a
   * new one; a sentence of an earlier sign-in goes too (it was said about the old client).
   */
  function changeClient(nextId: string, nextSecret: string): void {
    const changed = nextId !== clientId || nextSecret !== clientSecret;
    if (changed && (google.phase !== 'idle' || google.code !== null)) abandonGoogle();
    setClientId(nextId);
    setClientSecret(nextSecret);
  }

  async function startGoogle(): Promise<void> {
    if (busy || google.phase === 'starting') return;
    // An empty field of the client is named before anything is sent.
    for (const [name, value] of [['clientId', clientId], ['clientSecret', clientSecret]] as const) {
      if (value.trim() === '') {
        setFailure({ text: fieldText(name), field: name });
        focusField(name);
        return;
      }
    }
    const start = ++googleStarts.current;
    // The one before (waiting or done) is given up.
    if (liveGoogle.current !== null) void programDropGoogleSignIn(liveGoogle.current);
    liveGoogle.current = null;
    setFailure(null);
    setGoogle({ phase: 'starting' });
    let answer;
    try {
      answer = await programStartGoogleSignIn(clientId, clientSecret);
    } catch (caught) {
      if (!mounted.current || start !== googleStarts.current) return;
      const known = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (known.code === 'not_logged_in') void refresh();
      if (known.code === 'invalid_input' && (known.field === 'clientId' || known.field === 'clientSecret')) {
        // A field of the wrong form: the sentence stands at the field.
        setGoogle({ phase: 'idle', code: null });
        setFailure({ text: fieldText(known.field), field: known.field });
        focusField(known.field);
        return;
      }
      setGoogle({ phase: 'idle', code: known.code });
      return;
    }
    if (!mounted.current || start !== googleStarts.current) {
      void programDropGoogleSignIn(answer.signInId);
      return;
    }
    liveGoogle.current = answer.signInId;
    setGoogle({ phase: 'waiting', id: answer.signInId, userCode: answer.userCode, url: answer.verificationUrl, until: formatTimeOfDay(answer.expiresAt) });
  }

  function take(target: EmergencyFileTarget): void {
    setFailure(null);
    setFileUnused(false);
    const memo = {
      kind: target.kind, name: target.name, repoId: target.repoId, knownHosts: target.knownHosts ?? [], serverPath: target.path, host: target.host ?? null,
      bucketLookup: target.bucketLookup ?? null,
    };
    setFromFile(memo);
    const choice = kindOfTarget(target.kind);
    if (choice !== 'onedrive' && kind === 'onedrive') abandonSignIn();
    if (choice !== 'gdrive' && kind === 'gdrive') abandonGoogle();
    if (choice === 'onedrive') {
      setKind('onedrive');
      setOneDrivePath(target.path);
    } else if (choice === 'gdrive') {
      setKind('gdrive');
      setGdrivePath(target.path);
      // A target that names no client leaves the one typed (and its sign-in) as it is.
      changeClient(target.clientId ?? clientId, target.clientSecret ?? clientSecret);
    } else if (choice === 'sftp') {
      setKind('sftp');
      setHost(target.host ?? '');
      setPort(String(target.port ?? 23));
      setUser(target.user ?? '');
      setFolder(target.path);
    } else if (choice === 's3') {
      // Address, Speicherbereich, folder and region; the key is never in the file.
      setKind('s3');
      setEndpoint(target.host ?? '');
      setBucket(target.bucket ?? '');
      setS3Path(target.path);
      setRegion(target.region ?? '');
    } else {
      setKind('folder');
    }
  }

  async function readFile(chosen: File | undefined): Promise<void> {
    if (chosen === undefined) return;
    const read = ++reads.current;
    let parsed = null;
    // A file far larger than any the app writes is not read at all.
    if (chosen.size <= EMERGENCY_FILE_MAX_BYTES) {
      try {
        parsed = parseEmergencyFile(await chosen.text());
      } catch {
        parsed = null;
      }
    }
    if (!mounted.current || read !== reads.current) return;
    const targets = parsed?.targets.filter((one) => OPENABLE.has(one.kind)) ?? [];
    if (parsed === null || targets.length === 0) {
      setFile(null);
      setFromFile(null);
      setFileProblem(parsed === null ? t.program.fileBad : t.program.fileNone);
      // No file is loaded any more: no line may speak of one.
      setFileUnused(false);
      return;
    }
    setFileProblem(null);
    setFile({ targets, chosen: 0 });
    take(targets[0]!);
  }

  /**
   * One of the three choices: with a file read, its first target of that kind (as if chosen in „Welches Ziel?"); if it
   * names none of that kind, the file is put aside for this opening and a line says so.
   */
  function choose(value: Kind): void {
    if (kind === 'onedrive' && value !== 'onedrive') abandonSignIn();
    if (kind === 'gdrive' && value !== 'gdrive') abandonGoogle();
    setKind(value);
    setFailure(null);
    if (file === null) {
      setFileUnused(false);
      return;
    }
    const index = file.targets.findIndex((one) => kindOfTarget(one.kind) === value);
    if (index === -1) {
      setFile({ ...file, chosen: -1 });
      setFromFile(null);
      setFileUnused(true);
      return;
    }
    setFile({ ...file, chosen: index });
    take(file.targets[index]!);
  }

  /** The file's target, when it is of the kind chosen: what it says is sent with the form. */
  const memo = fromFile !== null && kindOfTarget(fromFile.kind) === kind ? fromFile : null;

  /**
   * The label of a field as the form shows it: the folder is the remote one for SFTP, the one in the bucket for S3, the
   * one of this PC else. S3's fields by the names of the app (t.s3Form).
   */
  const labelOf = (name: Field): string =>
    ({
      host: t.program.host, port: t.program.port, user: t.program.user,
      path: kind === 'sftp' ? t.program.folder : kind === 'onedrive' ? t.program.oneDrivePath : kind === 'gdrive' ? t.program.gdrivePath
        : kind === 's3' ? t.s3Form.path : t.program.folderPath,
      password: t.program.password, secret: t.program.secret, clientId: t.program.gdriveClientId, clientSecret: t.program.gdriveClientSecret,
      endpoint: t.s3Form.endpoint, bucket: t.s3Form.bucket, region: t.s3Form.region, accessKeyId: t.s3Form.accessKeyId,
      secretAccessKey: t.s3Form.secretAccessKey,
    })[name];

  /** The sentence of a field that is empty or refused: Google's client has its own, which say where it stands (F7). */
  function fieldText(name: Field): string {
    if (name === 'clientId') return t.program.gdriveClientIdError;
    if (name === 'clientSecret') return t.program.gdriveClientSecretError;
    return t.program.fieldWrong(labelOf(name));
  }

  /** The first field the form needs that is plainly empty, in the order the form shows them; null when none is. */
  function emptyField(): Field | null {
    const needed: [Field, string][] = kind === 'sftp'
      ? [['host', host], ['port', port], ['user', user], ['path', folder], ['password', password], ['secret', secret]]
      : kind === 's3'
      // The region may stay empty: the program takes it from the address.
      ? [['endpoint', endpoint], ['bucket', bucket], ['path', s3Path], ['accessKeyId', accessKeyId], ['secretAccessKey', secretAccessKey], ['secret', secret]]
      : kind === 'onedrive' || kind === 'gdrive'
        ? [['path', kind === 'onedrive' ? oneDrivePath : gdrivePath]]
        : [['path', folderPath], ['secret', secret]];
    return needed.find(([, value]) => value.trim() === '')?.[0] ?? null;
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    // A field left empty is named before anything is sent: nothing is lost, also not the passwords typed.
    const empty = emptyField();
    if (empty !== null) {
      setFailure({ text: fieldText(empty), field: empty });
      focusField(empty);
      return;
    }
    // OneDrive: the sign-in comes before the password, as the form shows them.
    if (kind === 'onedrive' && signIn.phase !== 'signed_in') {
      setFailure({ text: t.program.signInFirst, field: null });
      return;
    }
    if (kind === 'onedrive' && secret.trim() === '') {
      setFailure({ text: t.program.fieldWrong(labelOf('secret')), field: 'secret' });
      focusField('secret');
      return;
    }
    // Google Drive the same way: first the sign-in at Google, then the password.
    if (kind === 'gdrive' && google.phase !== 'signed_in') {
      setFailure({ text: t.program.gdriveSignInFirst, field: null });
      return;
    }
    if (kind === 'gdrive' && secret.trim() === '') {
      setFailure({ text: fieldText('secret'), field: 'secret' });
      focusField('secret');
      return;
    }
    // Google's client is not in it: it travelled in the start of the sign-in only.
    const body: ProgramOpenRequest = kind === 'gdrive' && google.phase === 'signed_in'
      ? { kind: 'gdrive', name: memo?.name ?? null, signInId: google.id, path: gdrivePath, secret, repoId: memo?.repoId ?? null }
      : kind === 'onedrive' && signIn.phase === 'signed_in'
      ? { kind: 'onedrive', name: memo?.name ?? null, signInId: signIn.id, path: oneDrivePath, secret, repoId: memo?.repoId ?? null }
      : kind === 'sftp'
      ? {
        kind: memo !== null && isRemote(memo.kind) ? memo.kind : 'sftp',
        name: memo?.name ?? null,
        host: host.trim(),
        port: portOf(port),
        user: user.trim(),
        path: folder,
        password,
        secret,
        knownHosts: memo?.knownHosts ?? null,
        repoId: memo?.repoId ?? null,
      }
      : kind === 's3'
      ? {
        // Region '' when none is typed or in the file, and the file's addressing, else 'auto': the program fills both
        // from the address (SD12). The key as typed (the program refuses a space in it).
        kind: 's3',
        name: memo?.name ?? null,
        endpoint: endpoint.trim(),
        region: region.trim(),
        bucket: bucket.trim(),
        bucketLookup: memo?.bucketLookup ?? 'auto',
        path: s3Path.trim(),
        accessKeyId,
        secretAccessKey,
        secret,
        repoId: memo?.repoId ?? null,
      }
      : { kind: 'folder', name: memo?.name ?? null, path: folderPath, secret, repoId: memo?.repoId ?? null };
    // Sent once: the fields are empty from now on, whatever the answer.
    setPassword('');
    setSecret('');
    setAccessKeyId('');
    setSecretAccessKey('');
    setFailure(null);
    setBusy(true);
    used.current = true;
    const controller = new AbortController();
    opening.current = controller;
    let answer: ProgramOpenResponse;
    try {
      answer = await openTarget(body, controller.signal);
    } catch (caught) {
      // „Abbrechen": the form is gone or going; nothing to say. The opening has ended: the sign-in at Google, which the
      // end of the form left to it, is given up now.
      if ((!mounted.current || controller.signal.aborted) && body.kind === 'gdrive') {
        void programDropGoogleSignIn(body.signInId);
        if (liveGoogle.current === body.signInId) liveGoogle.current = null;
      }
      if (!mounted.current || controller.signal.aborted) return;
      const known = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      setBusy(false);
      used.current = false;
      if (known.code === 'not_logged_in') void refresh();
      // The program no longer knows the sign-in: back to the state before the first sign-in, with the sentence.
      if (known.code === 'signin_not_found') {
        if (liveSignIn.current !== null) void programDropSignIn(liveSignIn.current);
        liveSignIn.current = null;
        setSignIn({ phase: 'idle' });
      }
      // The same at Google; any other refusal keeps the sign-in for another try.
      if (known.code === 'gdrive_signin_not_found') {
        if (liveGoogle.current !== null) void programDropGoogleSignIn(liveGoogle.current);
        liveGoogle.current = null;
        setGoogle({ phase: 'idle', code: null });
      }
      if (known.code === 'invalid_input' && known.field !== undefined && FIELDS.has(known.field)) {
        setFailure({ text: fieldText(known.field as Field), field: known.field as Field });
        focusField(known.field as Field);
      } else if (known.code === 'invalid_input' && known.field !== undefined && FILE_FIELDS.has(known.field)) {
        setFailure({ text: t.program.fileBad, field: null });
      } else if (known.code === 'internal_error' && known.status !== 500) {
        // The opening's own refusal: the program wrote no line about it into its text window.
        setFailure({ text: t.program.openFailed, field: null });
      } else if (known.code === 'path_not_found' && body.kind === 'onedrive') {
        // Likeliest after a mistyped folder: another Microsoft account. The sign-in stays for the next try.
        setFailure({ text: t.program.oneDrivePathNotFound, field: null });
      } else if (known.code === 'path_not_found' && body.kind === 'gdrive') {
        // The folder, the Google account or the client; the sign-in stays for the next try.
        setFailure({ text: t.program.gdrivePathNotFound, field: null });
      } else if (known.code === 'program_other_target' && body.kind === 'folder' && body.repoId !== null) {
        // The folder holds another target than the file's folder target: likely a downloaded copy of a cloud target,
        // which opens only without the file.
        setFailure({ text: t.program.otherTargetFromFile, field: null });
      } else {
        setFailure({ text: programErrorText(known.code, known.retryAfterSeconds), field: null });
      }
      return;
    }
    // The opening has ended and copied what it needs: the sign-in is given up; the one at Google also when the page is
    // gone meanwhile (the end of the form left it to here).
    used.current = false;
    if (liveSignIn.current !== null) void programDropSignIn(liveSignIn.current);
    liveSignIn.current = null;
    if (liveGoogle.current !== null) void programDropGoogleSignIn(liveGoogle.current);
    liveGoogle.current = null;
    if (!mounted.current || controller.signal.aborted) return;
    setBusy(false);
    props.onOpened(answer);
  }

  const field = (name: Field, label: string, value: string, onChange: (value: string) => void, more: { type?: 'password'; inputMode?: 'numeric'; hint?: string } = {}): ReactNode => (
    <TextField
      id={ids.field(name)}
      label={label}
      value={value}
      onChange={(next) => {
        onChange(next);
        if (failure?.field === name) setFailure(null);
      }}
      locked={busy}
      invalid={failure?.field === name}
      errorId={ids.error}
      {...more}
    />
  );

  /**
   * The focus to a field once it is rendered (no longer read-only once the request has ended); a new object each time.
   * The region stands under „Erweitert": it is opened for it.
   */
  function focusField(name: Field): void {
    if (name === 'region') setAdvancedOpen(true);
    setFocusTo({ field: name });
  }

  const kinds: [Kind, string][] = [
    ['sftp', t.program.kindSftp], ['folder', t.program.kindFolder], ['onedrive', t.program.kindOneDrive], ['gdrive', t.program.kindGoogleDrive],
    ['s3', t.program.kindS3],
  ];

  return (
    <section className="auth-panel pg-entry" aria-labelledby={ids.where}>
      <h2 className="auth-title" id={ids.where} ref={headingRef} tabIndex={-1}>
        {t.program.where}
      </h2>
      <form className={busy ? 'tf tf-busy' : 'tf'} noValidate onSubmit={(event) => void submit(event)}>
        <div className="auth-field ov-choices ov-choices-cards" role="radiogroup" aria-labelledby={ids.where}>
          {kinds.map(([value, label]) => (
            <label key={value} className="ov-choice">
              <input
                type="radio"
                className="ov-radio"
                name={`${id}-kind`}
                value={value}
                checked={kind === value}
                disabled={busy}
                onChange={() => choose(value)}
              />
              <span className="ov-choice-text">
                <span className="ov-choice-name">{label}</span>
              </span>
            </label>
          ))}
        </div>

        <div className="auth-field">
          <button type="button" className="sb-btn sb-btn-quiet" disabled={busy} aria-describedby={ids.hint} onClick={() => fileRef.current?.click()}>
            {t.program.openFile}
          </button>
          <p className="auth-hint" id={ids.hint}>
            {t.program.openFileHint}
          </p>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            hidden
            tabIndex={-1}
            onChange={(event) => {
              const chosen = event.target.files?.[0];
              // The same file can be chosen again.
              event.target.value = '';
              void readFile(chosen);
            }}
          />
        </div>
        {fileProblem !== null && (
          <p className="auth-error" role="alert">
            {fileProblem}
          </p>
        )}
        {fileUnused && (
          <p className="auth-hint" role="status">
            {t.program.fileUnused}
          </p>
        )}
        {file !== null && file.targets.length > 1 && (
          <div className="auth-field">
            <label className="auth-label" htmlFor={ids.which}>
              {t.program.fileTarget}
            </label>
            <select
              id={ids.which}
              className="auth-input"
              value={file.chosen}
              disabled={busy}
              onChange={(event) => {
                const chosen = Number(event.target.value);
                setFile({ ...file, chosen });
                take(file.targets[chosen]!);
              }}
            >
              {file.chosen === -1 && <option value={-1}>{t.log.none}</option>}
              {file.targets.map((one, index) => (
                <option key={index} value={index}>
                  {one.name}
                </option>
              ))}
            </select>
          </div>
        )}

        {kind === 'sftp' ? (
          <>
            {field('host', t.program.host, host, setHost)}
            {field('port', t.program.port, port, setPort, { inputMode: 'numeric' })}
            {field('user', t.program.user, user, setUser)}
            {field('path', t.program.folder, folder, setFolder)}
            {field('password', t.program.password, password, setPassword, { type: 'password' })}
          </>
        ) : kind === 's3' ? (
          <>
            {field('endpoint', t.s3Form.endpoint, endpoint, setEndpoint, { hint: t.program.s3EndpointHint })}
            {field('bucket', t.s3Form.bucket, bucket, setBucket)}
            {field('path', t.s3Form.path, s3Path, setS3Path)}
            {field('accessKeyId', t.s3Form.accessKeyId, accessKeyId, setAccessKeyId)}
            {field('secretAccessKey', t.s3Form.secretAccessKey, secretAccessKey, setSecretAccessKey, { type: 'password' })}
            <details className="rf-advanced more" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
              <summary>
                {t.s3Form.advanced}
                <Icon name="chevron" size="s" />
              </summary>
              {field('region', t.s3Form.region, region, setRegion, { hint: t.s3Form.regionHint })}
            </details>
            {memo !== null && <p className="auth-hint">{t.program.s3FromFile}</p>}
          </>
        ) : kind === 'onedrive' ? (
          <>
            {field('path', t.program.oneDrivePath, oneDrivePath, setOneDrivePath)}
            <div className="auth-field" role="group" aria-labelledby={ids.signIn}>
              <p className="auth-label" id={ids.signIn}>
                {t.oneDrive.signInHeading}
              </p>
              {signIn.phase === 'waiting' && (
                <>
                  <p className="auth-hint">{t.program.signInSteps}</p>
                  <p>
                    <a className="sb-btn sb-btn-main" href={signIn.url} target="_blank" rel="noopener noreferrer">
                      {t.oneDrive.openPage}
                    </a>
                  </p>
                  <p className="auth-hint" role="status">
                    {t.program.signInWaiting}
                  </p>
                </>
              )}
              {signIn.phase === 'signed_in' && (
                <p className="auth-hint" role="status">
                  {t.program.signedIn}
                </p>
              )}
              {signIn.phase === 'failed' && (
                <p className="auth-error" role="alert">
                  {programErrorText(signIn.code)}
                </p>
              )}
              <button type="button" className="sb-btn sb-btn-quiet" disabled={busy || signIn.phase === 'starting'} onClick={() => void startSignIn()}>
                {signIn.phase === 'starting' ? t.oneDrive.starting : t.oneDrive.signIn}
              </button>
            </div>
          </>
        ) : kind === 'gdrive' ? (
          <>
            {field('path', t.program.gdrivePath, gdrivePath, setGdrivePath)}
            {field('clientId', t.program.gdriveClientId, clientId, (value) => changeClient(value, clientSecret))}
            {field('clientSecret', t.program.gdriveClientSecret, clientSecret, (value) => changeClient(clientId, value), { type: 'password' })}
            <p className="auth-hint">{t.program.gdriveFromFile}</p>
            <div className="auth-field" role="group" aria-labelledby={ids.signIn}>
              <p className="auth-label" id={ids.signIn}>
                {t.googleDrive.signInHeading}
              </p>
              {google.phase === 'waiting' && (
                <>
                  <ol className="rf-steps">
                    <li>
                      <p className="auth-hint">{t.googleDrive.step1}</p>
                      <p>
                        <a href={google.url} target="_blank" rel="noopener noreferrer">
                          {google.url}
                        </a>
                      </p>
                    </li>
                    <li>
                      <p className="auth-hint">{t.googleDrive.step2}</p>
                      <p className="ek-key">{google.userCode}</p>
                    </li>
                    <li>
                      <p className="auth-hint">{t.program.gdriveStep3}</p>
                    </li>
                  </ol>
                  <p className="auth-hint" role="status">
                    {t.googleDrive.waiting(google.until)}
                  </p>
                  <button type="button" className="sb-btn sb-btn-quiet" onClick={abandonGoogle}>
                    {t.googleDrive.cancel}
                  </button>
                </>
              )}
              {google.phase === 'signed_in' && (
                <p className="auth-hint" role="status">
                  {t.program.gdriveSignedIn}
                </p>
              )}
              {google.phase === 'idle' && google.code !== null && (
                <p className="auth-error" role="alert">
                  {/* timed_out here: it was Google that did not answer in time, not a target or a folder. */}
                  {programErrorText(google.code === 'timed_out' ? 'gdrive_unreachable' : google.code)}
                </p>
              )}
              {google.phase !== 'waiting' && (
                <button type="button" className="sb-btn sb-btn-quiet" disabled={busy || google.phase === 'starting'} onClick={() => void startGoogle()}>
                  {google.phase === 'starting' ? t.googleDrive.starting : t.googleDrive.signIn}
                </button>
              )}
            </div>
          </>
        ) : (
          <div className="auth-field">
            {memo !== null && <p className="auth-hint">{folderHintOf(memo)}</p>}
            <label className="auth-label" htmlFor={ids.field('path')}>
              {t.program.folderPath}
            </label>
            <div className="tf-folder">
              <input
                className="auth-input"
                id={ids.field('path')}
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={folderPath}
                readOnly={busy}
                aria-invalid={failure?.field === 'path' ? true : undefined}
                aria-describedby={failure?.field === 'path' ? ids.error : undefined}
                onChange={(event) => {
                  setFolderPath(event.target.value);
                  if (failure?.field === 'path') setFailure(null);
                }}
              />
              {/* Not disabled while its dialog is open, or focus could not come back to it. */}
              <button
                type="button"
                className="sb-btn sb-btn-quiet"
                disabled={busy}
                onClick={() => {
                  setShown(null);
                  setPicking(true);
                }}
              >
                {t.program.choose}
              </button>
            </div>
          </div>
        )}
        {field('secret', t.program.secret, secret, setSecret, { type: 'password' })}

        <div className="ek-actions">
          <button type="submit" className="sb-btn sb-btn-main sb-btn-big" aria-disabled={busy ? true : undefined}>
            {busy ? t.program.opening : t.program.open}
          </button>
          {props.onBack !== undefined && (
            <button
              type="button"
              className="sb-btn sb-btn-quiet"
              onClick={() => {
                // While an opening runs: it is aborted, and the target open stays.
                opening.current?.abort();
                props.onBack?.();
              }}
            >
              {t.common.cancel}
            </button>
          )}
        </div>
        {failure !== null && (
          <p className="auth-error sb-field-error" id={ids.error} role="alert">
            {failure.text}
          </p>
        )}
      </form>
      <p className="auth-hint pg-ownpc">{inWindow() ? t.program.ownPcWindow : t.program.ownPc}</p>

      {/* Beside the form, not in it: clicks and keys in the dialog bubble up the React tree. */}
      <Dialog
        title={t.program.chooseTitle}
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
                if (shown === null) return;
                setFolderPath(shown);
                if (failure?.field === 'path') setFailure(null);
                setPicking(false);
              }}
            >
              {t.folderPicker.take}
            </button>
          </>
        }
      >
        {picking && <FolderPicker root="pc" value={folderPath === '' ? null : folderPath} onChange={setFolderPath} onShown={setShown} takeRef={takeRef} source={PC_FOLDERS} />}
      </Dialog>
    </section>
  );
}
