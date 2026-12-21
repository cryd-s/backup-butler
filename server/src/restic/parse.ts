import { StringDecoder } from 'node:string_decoder';

// Reads what restic 0.20 prints with --json. Nothing outside server/src/restic/
// knows these formats. Field names follow restic's scripting documentation.

/**
 * `timed_out`: the caller's time limit ended the call; `stalled`: a backup made no progress for its silence limit.
 * Neither is ever `cancelled`. `upload_limit`: Google's daily limit for uploads (Spec G16).
 */
export type ResticErrorKind =
  | 'wrong_password' | 'repo_missing' | 'locked' | 'cancelled' | 'not_installed' | 'killed' | 'target_full'
  | 'upload_limit' | 'timed_out' | 'stalled' | 'other';

export interface BackupProgress {
  percent: number | null;
  filesDone: number;
  bytesDone: number;
  /** total_bytes of the status line: what restic has found so far. */
  totalBytes: number;
  /**
   * Only when the call counts it (BackupRequest.countAdded): the bytes this call has added to the target so far, as
   * they lie there (packed), summed over the files and folders restic has finished. What is read (bytesDone) is not
   * what is sent: restic sends nothing the target holds already, and packs the rest. A file still being read is not in it.
   */
  addedBytes?: number;
}

export interface BackupOutcome {
  snapshotId: string;
  newBytes: number;
  totalBytes: number;
  files: number;
  durationSeconds: number;
  unreadable: string[];
  complete: boolean;
}

/** From `summary` of a stored state (restic 0.17 on): total_bytes_processed, data_added, total_files_processed, backup_end. */
export interface SnapshotSummary {
  sizeBytes: number;
  addedBytes: number;
  files: number;
  endedAt: string | null;
}

export interface SnapshotInfo {
  id: string;
  time: string;
  tags: string[];
  paths: string[];
  host: string;
  /** null when restic wrote no summary for the state. */
  summary: SnapshotSummary | null;
  /** The id of the state in the source it was copied from; only for a copy (restic writes `original`). */
  original?: string;
  /** The tree of the state; set when restic writes it (always). */
  tree?: string;
}

/** What the summary line of a backup says; the client adds `unreadable` and `complete`. */
export type BackupSummary = Omit<BackupOutcome, 'unreadable' | 'complete'>;

export type ResticMessage =
  /** totalBytes, totalFiles: what restic has found so far; they grow while it scans. */
  | { type: 'status'; progress: BackupProgress; totalBytes: number; totalFiles: number }
  | { type: 'summary'; summary: BackupSummary }
  /** A file or folder restic finished (`backup --verbose=2`): what it added to the target, packed. Never its path. */
  | { type: 'file'; addedBytes: number }
  | { type: 'error'; item: string; message: string }
  | { type: 'exit_error'; code: number; message: string }
  | { type: 'initialized'; id: string };

const ID = /^[0-9a-f]{64}$/;

type JsonObject = Record<string, unknown>;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/** restic leaves out counters that are zero. */
function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** One line of a JSON-lines output; null for a line that is not JSON or not of interest. */
export function parseLine(line: string): ResticMessage | null {
  const o = parseJson(line);
  if (!isObject(o)) return null;
  switch (o.message_type) {
    case 'status': {
      const done = o.percent_done;
      const known = count(o.total_bytes) > 0 && typeof done === 'number' && Number.isFinite(done);
      return {
        type: 'status',
        progress: {
          percent: known ? Math.min(1, Math.max(0, done)) : null,
          filesDone: count(o.files_done),
          bytesDone: count(o.bytes_done),
          totalBytes: count(o.total_bytes),
        },
        totalBytes: count(o.total_bytes),
        totalFiles: count(o.total_files),
      };
    }
    case 'summary':
      if (!isId(o.snapshot_id)) return null;
      return {
        type: 'summary',
        summary: {
          snapshotId: o.snapshot_id,
          newBytes: count(o.data_added),
          totalBytes: count(o.total_bytes_processed),
          files: count(o.total_files_processed),
          durationSeconds: Math.max(1, Math.round(count(o.total_duration))),
        },
      };
    case 'verbose_status':
      // Only what restic says of a file or folder it finished. The end of the scan (scan_finished) carries the total
      // of the source in the same fields: no file.
      if (o.action !== 'new' && o.action !== 'modified' && o.action !== 'unchanged') return null;
      return { type: 'file', addedBytes: count(o.data_size_in_repo) + count(o.metadata_size_in_repo) };
    case 'error':
      return { type: 'error', item: text(o.item), message: isObject(o.error) ? text(o.error.message) : '' };
    case 'exit_error':
      return typeof o.code === 'number' ? { type: 'exit_error', code: o.code, message: text(o.message) } : null;
    case 'initialized':
      return isId(o.id) ? { type: 'initialized', id: o.id } : null;
    default:
      return null;
  }
}

/** Exit codes documented for restic 0.20 (scripting, exit codes). */
export function errorKindForExit(code: number | null): ResticErrorKind {
  switch (code) {
    case 10:
      return 'repo_missing';
    case 11:
      return 'locked';
    case 12:
      return 'wrong_password';
    case 130:
      return 'cancelled';
    default:
      return 'other';
  }
}

/**
 * rclone's words when Google ends an upload with stop_on_upload_limit = true (probe P1: "Received upload limit error:
 * googleapi: Error 403: ..."). With the opening of Google's error, not the three words alone: restic prints paths (the
 * files of a status line, an unreadable file), and a file named so must not make a Google limit.
 */
const UPLOAD_LIMIT = 'received upload limit error: googleapi:';

/**
 * A full Google Drive on one line, lower-cased: Google's error with the reason storageQuotaExceeded or quotaExceeded
 * (rclone 1.76.0 stops at the upload limit for both, backend/drive/drive.go; googleapi prints "Error 403: <message>,
 * <reason>"). The bare word elsewhere (a path) does not count.
 */
const GOOGLE_FULL = /googleapi: error 403: .*, (?:storagequotaexceeded|quotaexceeded)\b/;

/** One of restic's JSON messages: they carry paths (the files of a status line, the item of an error), never rclone's words. */
const FILE_LINE = '{"message_type":"verbose_status"';

/**
 * Whether the line is one restic prints per finished file (`backup --verbose=2`), told by its start alone: such lines
 * come by the million and carry paths, so they are kept out of what is kept of the output before anything is parsed.
 */
export function isFileLine(line: string): boolean {
  return line.startsWith(FILE_LINE);
}

export function isResticMessage(line: string): boolean {
  return line.trimStart().startsWith('{');
}

/**
 * A later line of Google's error that gives the reason of a full Drive, lower-cased, after restic's "rclone: " and
 * rclone's own indent: googleapi ends a message that ran over lines (its "Details:" block) with ", <reason>" on a line
 * of its own, or lists the errors under "More details:" as "Reason: <reason>, Message: ...". Only after UPLOAD_LIMIT.
 */
const FULL_REASON =
  /^(?:rclone: )?\s*(?:, (?:storagequotaexceeded|quotaexceeded)\s*$|reason: (?:storagequotaexceeded|quotaexceeded),)/;

/**
 * Google's two refusals, read line by line (restic's JSON messages are passed over): kind is target_full after a full
 * Drive on one line (GOOGLE_FULL), or after rclone's opening (UPLOAD_LIMIT) and then a line with the reason of a full
 * Drive (FULL_REASON); upload_limit after the opening alone; else null. rclone opens a full Drive with the same words as
 * the daily limit (probe P1), so a full Drive wins and stays. The one rule for errorKindOf and for the lines a backup
 * watches (client.ts); clear() forgets all.
 */
export class GoogleRefusal {
  kind: 'target_full' | 'upload_limit' | null = null;
  private opened = false;

  push(line: string): void {
    if (this.kind === 'target_full' || isResticMessage(line)) return;
    const lower = line.toLowerCase();
    if (GOOGLE_FULL.test(lower)) {
      this.kind = 'target_full';
      return;
    }
    if (lower.includes(UPLOAD_LIMIT)) {
      this.opened = true;
      this.kind = 'upload_limit';
      return;
    }
    if (this.opened && FULL_REASON.test(lower)) this.kind = 'target_full';
  }

  clear(): void {
    this.kind = null;
    this.opened = false;
  }
}

/** GoogleRefusal over the lines of text. */
export function googleRefusalOf(text: string): 'target_full' | 'upload_limit' | null {
  const refusal = new GoogleRefusal();
  for (const line of text.split('\n')) refusal.push(line);
  return refusal.kind;
}

/**
 * K1 (review M1): a failure whose detail says „no space left on device" without Google's own refusal (googleRefusalOf):
 * at a Google Drive that is the server's own disk running full (restic's cache or its temporary files), never Google.
 * errorKindOf names it target_full all the same; only the closing of a Google Drive asks this.
 */
export function ownDiskFull(detail: string): boolean {
  return detail.toLowerCase().includes('no space left on device') && googleRefusalOf(detail) === null;
}

/**
 * In this order: "no space left on device" or OneDrive's "quotaLimitReached" (HTTP 507, passed on by rclone; Spec E15)
 * anywhere in the detail, any case, as released: target_full; then Google's two refusals (googleRefusalOf); then a
 * signal without a code: killed; else errorKindForExit(code).
 */
export function errorKindOf(end: { code: number | null; signal: string | null; detail: string }): ResticErrorKind {
  const detail = end.detail.toLowerCase();
  if (detail.includes('no space left on device') || detail.includes('quotalimitreached')) return 'target_full';
  const google = googleRefusalOf(end.detail);
  if (google !== null) return google;
  if (end.code === null && end.signal !== null) return 'killed';
  return errorKindForExit(end.code);
}

export type BackupEnd =
  | { stored: true; summary: BackupSummary; complete: boolean }
  | { stored: false; kind: ResticErrorKind };

/**
 * How a backup ended. restic prints the summary only after the state is stored
 * (cmd/restic/cmd_backup.go). With a summary, exit code 0 means complete and 3
 * that some source data could not be read. 130 means a cancel arrived after the
 * state was stored, because restic turns a success into 130 once its context
 * was cancelled (cmd/restic/main.go). After a requested abort the app caused
 * the end, whatever its code (a kill, or giving up on a restic that hangs after
 * its summary), so a summary then counts as stored too. A summary wins over a
 * requested abort, and `cancelled` always means that nothing was stored.
 */
export function backupEnd(summary: BackupSummary | null, exitCode: number | null, abortRequested: boolean): BackupEnd {
  if (summary !== null) {
    if (exitCode === 3) return { stored: true, summary, complete: false };
    if (exitCode === 0 || exitCode === 130 || abortRequested) return { stored: true, summary, complete: true };
    return { stored: false, kind: 'other' };
  }
  if (abortRequested) return { stored: false, kind: 'cancelled' };
  // 0 or 3 without a summary: restic ended well but printed nothing readable.
  return { stored: false, kind: exitCode === 0 || exitCode === 3 ? 'other' : errorKindForExit(exitCode) };
}

/** `restic version --json` */
export function parseVersion(output: string): string | null {
  const o = parseJson(output);
  return isObject(o) && o.message_type === 'version' && typeof o.version === 'string' ? o.version : null;
}

export interface RepositoryConfig {
  id: string;
  chunkerPolynomial: string | null;
}

const POLYNOMIAL = /^[0-9a-f]{1,64}$/;

/** `restic cat config --json` (printed over several lines): id 64 hex, chunker_polynomial hex (else null); null without an id. */
export function parseRepositoryConfig(output: string): RepositoryConfig | null {
  const o = parseJson(output);
  if (!isObject(o) || !isId(o.id)) return null;
  const polynomial = o.chunker_polynomial;
  return { id: o.id, chunkerPolynomial: typeof polynomial === 'string' && POLYNOMIAL.test(polynomial) ? polynomial : null };
}

/** The id of `parseRepositoryConfig`. */
export function parseRepositoryId(output: string): string | null {
  return parseRepositoryConfig(output)?.id ?? null;
}

export interface CopyProgress {
  percent: number;
  packsDone: number;
  packsTotal: number;
}

const COPY_PROGRESS = /^\[(?:\d+:)?\d{1,2}:\d{2}\]\s+(\d+(?:\.\d+)?)%\s+(\d+) \/ (\d+) packs copied$/;

/** `[m:ss] p%  n / m packs copied` (also `[h:mm:ss]`), trimmed; any other line is null. percent is p / 100, 0 to 1. */
export function parseCopyProgress(line: string): CopyProgress | null {
  const match = COPY_PROGRESS.exec(line.trim());
  if (match === null) return null;
  const percent = Number(match[1]) / 100;
  const packsDone = Number(match[2]);
  const packsTotal = Number(match[3]);
  if (![percent, packsDone, packsTotal].every(Number.isFinite)) return null;
  return { percent: Math.min(1, Math.max(0, percent)), packsDone, packsTotal };
}

const COPY_SAVED = /^snapshot ([0-9a-f]{8}) saved, copied from source snapshot ([0-9a-f]{8})$/;

/** `snapshot <8 hex> saved, copied from source snapshot <8 hex>`, trimmed; otherwise null. */
export function parseCopySaved(line: string): { id8: string; sourceId8: string } | null {
  const match = COPY_SAVED.exec(line.trim());
  return match === null ? null : { id8: match[1]!, sourceId8: match[2]! };
}

/** `restic snapshots --json`: one array; null if any entry does not fit. */
export function parseSnapshots(output: string): SnapshotInfo[] | null {
  const list = parseJson(output);
  if (!Array.isArray(list)) return null;
  const result: SnapshotInfo[] = [];
  for (const s of list) {
    if (!isObject(s) || !isId(s.id) || typeof s.time !== 'string' || typeof s.hostname !== 'string') return null;
    if (!isStringList(s.paths)) return null;
    const tags = s.tags === undefined ? [] : s.tags;
    if (!isStringList(tags)) return null;
    const info: SnapshotInfo = { id: s.id, time: s.time, tags, paths: s.paths, host: s.hostname, summary: snapshotSummary(s.summary) };
    if (isId(s.tree)) info.tree = s.tree;
    if (isId(s.original)) info.original = s.original;
    result.push(info);
  }
  return result;
}

/** null without a summary or for one that is no object; a counter that is missing counts as 0. */
function snapshotSummary(value: unknown): SnapshotSummary | null {
  if (!isObject(value)) return null;
  return {
    sizeBytes: count(value.total_bytes_processed),
    addedBytes: count(value.data_added),
    files: count(value.total_files_processed),
    endedAt: typeof value.backup_end === 'string' ? value.backup_end : null,
  };
}

/** `restic stats --mode=raw-data --json`: bytes the stored data takes up in the target. */
export function parseTotalSize(output: string): number | null {
  const o = parseJson(output);
  return isObject(o) && typeof o.total_size === 'number' && Number.isFinite(o.total_size) && o.total_size >= 0
    ? o.total_size
    : null;
}

export interface ForgetResult {
  removed: number;
  kept: number;
}

/** What one list of a forget group holds: null or missing means none, anything but a list does not fit. */
function groupSize(value: unknown): number | null {
  if (value === null || value === undefined) return 0;
  return Array.isArray(value) ? value.length : null;
}

/**
 * `restic forget --json`: one array with a group per host and paths (one group
 * with --group-by=), each with the states it keeps and removes. Counts over all
 * groups; no output at all (no state carries the tags) counts as nothing.
 */
export function parseForget(output: string): ForgetResult | null {
  if (output.trim() === '') return { removed: 0, kept: 0 };
  const groups = parseJson(output);
  if (!Array.isArray(groups)) return null;
  const result: ForgetResult = { removed: 0, kept: 0 };
  for (const group of groups) {
    if (!isObject(group)) return null;
    const removed = groupSize(group.remove);
    const kept = groupSize(group.keep);
    if (removed === null || kept === null) return null;
    result.removed += removed;
    result.kept += kept;
  }
  return result;
}

export interface PruneResult {
  freedBytes: number;
}

/**
 * `restic prune --json`: the line `message_type: 'summary'`; freedBytes is
 * `bytes.remove_total`. null without such a line or without a whole number
 * >= 0. `remove_total` also counts packs that were missing already and are no
 * longer needed (seen: a pack of 8 MB deleted by hand was listed as freed), and
 * restic deletes the old packs at the end and skips one it cannot delete
 * ("unable to remove ..." on stderr, still exit code 0), so packs that are still
 * on the disk can be counted too: the number is an upper estimate, never exact.
 * The line comes before the work: only exit code 0 says that the plan was
 * carried out.
 */
export function parsePrune(output: string): PruneResult | null {
  for (const line of output.split('\n')) {
    const o = parseJson(line);
    if (!isObject(o) || o.message_type !== 'summary') continue;
    const removed = isObject(o.bytes) ? o.bytes.remove_total : undefined;
    return typeof removed === 'number' && Number.isSafeInteger(removed) && removed >= 0 ? { freedBytes: removed } : null;
  }
  return null;
}

/** The summary of `restic check --json` (Design 4.1), in the app's names. */
export interface CheckSummary {
  numErrors: number;
  /** The ids of the packs restic found damaged; restic's null is none. */
  brokenPacks: string[];
  suggestRepairIndex: boolean;
  suggestPrune: boolean;
}

/** `{ ok: true }`: nothing found; otherwise what the summary said. */
export type ResticCheckResult = { ok: true } | { ok: false; summary: CheckSummary };

/**
 * `restic check --json` (0.20.0, recorded on 10.12.2026): the line `message_type: 'summary'` on stdout with num_errors
 * (a whole number from 0 on), broken_packs (a list of pack ids or null; an entry that is no id is left out),
 * suggest_repair_index and suggest_prune; the error lines and exit_error go to stderr. Any other line is passed over.
 * null without such a line or with one that does not fit.
 */
export function parseCheckSummary(stdout: string): CheckSummary | null {
  for (const line of stdout.split('\n')) {
    const o = parseJson(line);
    if (!isObject(o) || o.message_type !== 'summary') continue;
    const errors = o.num_errors;
    if (typeof errors !== 'number' || !Number.isSafeInteger(errors) || errors < 0) return null;
    const packs = o.broken_packs ?? [];
    if (!Array.isArray(packs)) return null;
    return {
      numErrors: errors,
      brokenPacks: packs.filter(isId),
      suggestRepairIndex: o.suggest_repair_index === true,
      suggestPrune: o.suggest_prune === true,
    };
  }
  return null;
}

/** restic's words of a damage in its last exit_error line (`Fatal: repository contains errors`, exit code 1). */
const CONTAINS_ERRORS = 'repository contains errors';

/** The last exit_error line in `output` (lines of restic's JSON messages), or null. */
function lastExitError(output: string): { code: number; message: string } | null {
  const lines = output.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const message = parseLine(lines[i]!);
    if (message?.type === 'exit_error') return { code: message.code, message: message.message };
  }
  return null;
}

/**
 * How a check ended (plan, „restic"; review A2, Important 1). restic 0.20.0 prints the summary after every check and
 * sets num_errors to 1 for any error (a missing repository, exit 10; a lock, 11; a wrong password, 12; a connection
 * or rclone that failed, 1; recorded on 10.12.2026), so the summary alone says nothing. A finding is a summary with
 * num_errors above 0, exit code 1 and, as the last exit_error line of `output` (restic's stderr, or the tail of both
 * streams), code 1 with „repository contains errors"; exit code 0 with no errors counted is in order; anything else
 * is no answer (null), and the client throws a ResticError by its kind. `output` is only compared here, never kept.
 */
export function checkResult(summary: CheckSummary | null, exitCode: number | null, output: string): ResticCheckResult | null {
  const errors = summary?.numErrors ?? 0;
  if (exitCode === 0) return errors === 0 ? { ok: true } : null;
  if (exitCode !== 1 || summary === null || errors === 0) return null;
  const last = lastExitError(output);
  return last !== null && last.code === 1 && last.message.includes(CONTAINS_ERRORS) ? { ok: false, summary } : null;
}

/** restic's node types: dir, file, symlink; everything else (fifo, dev, socket, …) is other. */
export type EntryType = 'dir' | 'file' | 'link' | 'other';

export type LsLine =
  | { kind: 'snapshot' }
  | { kind: 'node'; path: string; name: string; type: EntryType; size: number | null; mtime: string | null };

function entryType(value: unknown): EntryType {
  if (value === 'dir' || value === 'file') return value;
  return value === 'symlink' ? 'link' : 'other';
}

/**
 * One line of `restic ls --json`: the state first, then one line per node with its path in the tree (Probe 2). null for
 * a line that is not JSON or not of interest; a size that is missing (folders) or no whole number from 0 on is null.
 */
export function parseLsLine(line: string): LsLine | null {
  const o = parseJson(line);
  if (!isObject(o)) return null;
  if (o.message_type === 'snapshot') return { kind: 'snapshot' };
  if (o.message_type !== 'node' || typeof o.path !== 'string' || typeof o.name !== 'string') return null;
  const size = typeof o.size === 'number' && Number.isSafeInteger(o.size) && o.size >= 0 ? o.size : null;
  return { kind: 'node', path: o.path, name: o.name, type: entryType(o.type), size, mtime: typeof o.mtime === 'string' ? o.mtime : null };
}

export interface RestoreSummary {
  filesRestored: number;
  filesSkipped: number;
  bytesRestored: number;
  bytesSkipped: number;
  totalBytes: number;
}

export type RestoreAction = 'restored' | 'updated' | 'unchanged';

export type RestoreLine =
  /** What is written so far of what is to be written; skipped files count in neither (Probe 10). */
  | { kind: 'status'; percent: number | null; doneBytes: number; totalBytes: number; filesDone: number; totalFiles: number }
  /** One file or folder (--verbose=2), its path relative to the target, with / between the folders. */
  | { kind: 'item'; action: RestoreAction; item: string; size: number }
  | { kind: 'error'; item: string; message: string }
  | { kind: 'summary'; summary: RestoreSummary };

/** restic writes the folders of an entry with \ on Windows, where no name holds one; elsewhere a \ belongs to the name. */
function treeItem(value: unknown): string {
  const item = text(value);
  return process.platform === 'win32' ? item.replaceAll('\\', '/') : item;
}

/** One line of `restic restore --json` (also with --dry-run); null for a line that is not JSON or not of interest. */
export function parseRestoreLine(line: string): RestoreLine | null {
  const o = parseJson(line);
  if (!isObject(o)) return null;
  switch (o.message_type) {
    case 'status': {
      const done = o.percent_done;
      const totalBytes = count(o.total_bytes);
      const known = totalBytes > 0 && typeof done === 'number' && Number.isFinite(done);
      return {
        kind: 'status',
        percent: known ? Math.min(1, Math.max(0, done)) : null,
        doneBytes: count(o.bytes_restored),
        totalBytes,
        filesDone: count(o.files_restored),
        totalFiles: count(o.total_files),
      };
    }
    case 'verbose_status': {
      const action = o.action;
      if ((action !== 'restored' && action !== 'updated' && action !== 'unchanged') || typeof o.item !== 'string') return null;
      return { kind: 'item', action, item: treeItem(o.item), size: count(o.size) };
    }
    case 'error':
      return { kind: 'error', item: treeItem(o.item), message: isObject(o.error) ? text(o.error.message) : '' };
    case 'summary':
      return {
        kind: 'summary',
        summary: {
          filesRestored: count(o.files_restored),
          filesSkipped: count(o.files_skipped),
          bytesRestored: count(o.bytes_restored),
          bytesSkipped: count(o.bytes_skipped),
          totalBytes: count(o.total_bytes),
        },
      };
    default:
      return null;
  }
}

/**
 * files_skipped and bytes_skipped of a status line of `restic restore --json`: what restic found already there (and
 * hashed, with if-changed). Apart from parseRestoreLine so that its status lines keep their shape; null for any other
 * line.
 */
export function parseRestoreSkipped(line: string): { files: number; bytes: number } | null {
  const o = parseJson(line);
  if (!isObject(o) || o.message_type !== 'status') return null;
  return { files: count(o.files_skipped), bytes: count(o.bytes_skipped) };
}

export interface ResolvedItem {
  item: string;
  action: RestoreAction;
  isDir: boolean;
  size: number;
}

/** The folders above `item`, nearest first, without the root. */
function* foldersAbove(item: string): Generator<string> {
  for (let cut = item.lastIndexOf('/'); cut > 0; cut = item.lastIndexOf('/', cut - 1)) yield item.slice(0, cut);
}

/**
 * Counts the files of a restore per action from its lines `item`. restic writes no type there: an entry in which
 * another lies is a folder and does not count. restic writes a folder after its content (seen with 0.20.0), but the
 * tally takes either order: an entry with a size above 0 is a file at once, one of size 0 waits until something lies in
 * it (a folder) or until end() (an empty file, or an empty folder, which counts as a file). Memory: the folders seen and
 * the entries of size 0 still waiting, never every file.
 */
export class ItemTally {
  readonly counts = { restored: 0, updated: 0, unchanged: 0 };
  /** Each entry once, as soon as its kind is known (at the latest in end()). */
  onResolved?: (item: ResolvedItem) => void;
  /** Every folder that something was seen in. */
  private readonly dirs = new Set<string>();
  /** Entries of size 0 whose kind is not known yet. */
  private readonly pending = new Map<string, Extract<RestoreLine, { kind: 'item' }>>();

  push(line: Extract<RestoreLine, { kind: 'item' }>): void {
    for (const folder of foldersAbove(line.item)) {
      if (this.dirs.has(folder)) break;
      this.dirs.add(folder);
      const waiting = this.pending.get(folder);
      if (waiting !== undefined) {
        this.pending.delete(folder);
        this.resolve(waiting, true);
      }
    }
    if (this.dirs.has(line.item)) this.resolve(line, true);
    else if (line.size > 0) this.resolve(line, false);
    else this.pending.set(line.item, line);
  }

  /** The entries still waiting are files. */
  end(): void {
    for (const waiting of this.pending.values()) this.resolve(waiting, false);
    this.pending.clear();
  }

  private resolve(line: Extract<RestoreLine, { kind: 'item' }>, isDir: boolean): void {
    if (!isDir) this.counts[line.action]++;
    this.onResolved?.({ item: line.item, action: line.action, isDir, size: line.size });
  }
}

function withoutCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/** Splits a byte stream into lines; a line or a character may arrive in several chunks. */
export class LineReader {
  private readonly decoder = new StringDecoder('utf8');
  private rest = '';

  push(chunk: Buffer): string[] {
    const parts = (this.rest + this.decoder.write(chunk)).split('\n');
    this.rest = parts.pop() ?? '';
    return parts.map(withoutCr);
  }

  /** The last line if it had no line end. */
  end(): string[] {
    const last = this.rest + this.decoder.end();
    this.rest = '';
    return last === '' ? [] : [withoutCr(last)];
  }
}
