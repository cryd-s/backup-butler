import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { EmergencyFileTarget, EmergencyTarget } from '../../api-types.ts';
import { SKIP_MARKER } from '../../fs/paths.ts';
import { CONNECTION_TEST_MS, limitSignal, NAS_REFUSED_PAUSE_MS, RCLONE_OBSCURE_MS } from '../../limits.ts';
import { RcloneError, type RemoteEntry, type Space } from '../../rclone/client.ts';
import { REMOTE, renderConfig } from '../../rclone/config.ts';
import { smbRefusalOf } from '../../rclone/smb-errors.ts';
import { ResticError } from '../../restic/client.ts';
import { writePrivateFile } from '../../store/private-files.ts';
import { AlreadyAddedError, foldName, NameTakenError, type NasSettings, type Target } from '../../store/targets.ts';
import type { AccessChange, CheckCall, KindContext, KindHandler, StagedAccess } from '../kind-handler.ts';
import { parseNasInput, type NasInput } from '../nas-input.ts';
import { TargetError, type ConnectionTest, type TargetHealth } from '../service.ts';

// NAS oder PC im Heimnetz (Ziele außerhalb, Teil 4, Design 3): the app connects itself to the Windows share of the
// device over rclone's smb, with the address, the share, the user and the password. restic reaches the target at
// rclone:ziel:<share>/<folder>; the space is that of the share (about ziel:<share>, H9). The password is obscured by
// RcloneClient.obscure (over stdin, as for SFTP) and stands only obscured in secrets/targets/<id>/rclone.conf (or, for
// "Verbindung testen", in secrets/tmp/<uuid>/rclone.conf until the test ends); never in settings, an argument, a log
// line or an answer. No text of rclone or restic goes anywhere: it is only read to choose a code (smb-errors.ts).
//
// A NAS is a target in the house (kinds.ts): no upload limit, before the targets over the internet in a run; its
// sentences are those of a target over the network (H11).
//
// Etappe 10 (Design 1): a share without login is a NAS target with `guest: true` in its settings and the user `guest`;
// its config has no pass line (nothing is obscured), and its refusals have two codes of their own. A target whose
// settings have no key `guest` (every target from before) is a target with a login.

const UNREACHABLE: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null };

/** The settings of a NAS target as stored, `guest` true only for `guest: true`; TypeError (naming no value) when they are not. */
function settingsOf(target: Target): Omit<NasSettings, 'guest'> & { guest: boolean } {
  const s = target.settings as Partial<NasSettings>;
  if (
    typeof s.host !== 'string' || s.host === '' || typeof s.port !== 'number' || typeof s.share !== 'string' || s.share === '' ||
    typeof s.user !== 'string' || s.user === '' || typeof s.path !== 'string' || s.path === ''
  ) {
    throw new TypeError(`The settings of target ${target.id} are not those of a NAS`);
  }
  return { host: s.host, port: s.port, share: s.share, user: s.user, path: s.path, guest: s.guest === true };
}

/** Where restic finds the target within rclone's [ziel]: the share first, then the folder in it. */
function folderOf(where: { share: string; path: string }): string {
  return `${where.share}/${where.path}`;
}

/** The folder in the share: missing, empty but for the marker, holding a target, or holding something else. */
function folderContent(entries: RemoteEntry[] | null): 'new' | 'empty' | 'target' | 'other' {
  if (entries === null) return 'new';
  const rest = entries.filter((e) => e.name !== SKIP_MARKER);
  if (rest.length === 0) return 'empty';
  const has = (name: string, isDir: boolean): boolean => rest.some((e) => e.name === name && e.isDir === isDir);
  return has('config', false) && has('keys', true) ? 'target' : 'other';
}

/**
 * What a failure of rclone or restic at the device means for the person: one of the codes of a NAS as rclone's text
 * tells (smb-errors.ts), never the text. rclone: a limit that struck is nas_unreachable (as for SFTP, the device did
 * not answer in time); a missing rclone or a cancel goes on without its text; any other text that none of the phrases
 * fits is nas_unreachable, logged by the kind and the command only. restic (the restic part of a set-up): a text that
 * one of the phrases fits gives its code; anything else goes on without its text. A TargetError goes on as it is.
 * Etappe 10 (Design 1.4): for a `guest`, nas_logon_refused is nas_guest_refused and nas_not_writable
 * nas_guest_not_writable; every other code stays.
 */
function smbFailure(err: unknown, ctx: KindContext, guest: boolean): unknown {
  const failure = smbFailureOf(err, ctx);
  if (!guest || !(failure instanceof TargetError)) return failure;
  if (failure.code === 'nas_logon_refused') return new TargetError('nas_guest_refused');
  if (failure.code === 'nas_not_writable') return new TargetError('nas_guest_not_writable');
  return failure;
}

function smbFailureOf(err: unknown, ctx: KindContext): unknown {
  if (err instanceof TargetError) return err;
  if (err instanceof RcloneError) {
    if (err.kind === 'not_installed' || err.kind === 'cancelled') return ctx.withoutDetail(err);
    if (err.kind === 'timed_out') return new TargetError('nas_unreachable');
    const code = smbRefusalOf(err.detail);
    if (code !== null) return new TargetError(code);
    ctx.log(`NAS oder PC: unbekannte Antwort des Geräts (${err.message}), gilt als nicht erreichbar`);
    return new TargetError('nas_unreachable');
  }
  if (err instanceof ResticError) {
    if (err.kind !== 'timed_out' && err.kind !== 'not_installed') {
      const code = smbRefusalOf(err.detail);
      if (code !== null) return new TargetError(code);
    }
    return ctx.withoutDetail(err);
  }
  return err;
}

/**
 * The config file of the target: exactly the five lines of the design, the password obscured over stdin. Etappe 10
 * (Design 1.2): a guest has four, no pass line, and rclone obscure is not called.
 */
async function configOf(input: NasInput, ctx: KindContext, limit: AbortSignal): Promise<string> {
  let obscuredPass: string | null = null;
  if (!input.guest) {
    try {
      obscuredPass = await ctx.rclone.obscure(input.password, limitSignal(RCLONE_OBSCURE_MS, limit));
    } catch (err) {
      throw ctx.withoutDetail(err);
    }
  }
  return renderConfig({ [REMOTE]: { type: 'smb', host: input.host, user: input.user, obscuredPass, port: input.port } });
}

/**
 * The folder in the share as rclone lists it. The first login of a password: tried once (quick), and a refused one ends
 * everything (no second try, as for SFTP). Without `quick` rclone's smb tries a refused login ten times, which can lock
 * the account at a Windows PC (probe of the slice, 3.12.2026).
 */
async function lookAt(conf: string, input: NasInput, limit: AbortSignal, ctx: KindContext): Promise<'new' | 'empty' | 'target'> {
  let entries: RemoteEntry[] | null;
  try {
    entries = await ctx.rclone.lsjson(conf, folderOf(input), limit, { quick: true });
  } catch (err) {
    throw smbFailure(err, ctx, input.guest);
  }
  const folder = folderContent(entries);
  if (folder === 'other') throw new TargetError('target_not_empty');
  return folder;
}

/**
 * The space of the share; unknown (null) when the device does not tell it or about fails (H9: then nothing is
 * repacked). `quick`: one try of the login only. Throws only when `limit` aborted.
 */
async function spaceOf(conf: string, share: string, limit: AbortSignal, ctx: KindContext, quick = false): Promise<Space | null> {
  try {
    return await ctx.untilAborted(() => ctx.rclone.about(conf, limit, quick ? { path: share, quick } : { path: share }), limit);
  } catch (err) {
    if (limit.aborted) throw err;
    if (quick && err instanceof RcloneError && smbRefusalOf(err.detail) === 'nas_logon_refused') throw new TargetError('nas_logon_refused');
    return null;
  }
}

async function test(input: NasInput, ctx: KindContext): Promise<ConnectionTest> {
  const limit = limitSignal(CONNECTION_TEST_MS);
  const dir = ctx.targetSecrets.tmpDir(randomUUID());
  try {
    const conf = path.join(dir, 'rclone.conf');
    writePrivateFile(conf, await configOf(input, ctx, limit));
    const folder = await lookAt(conf, input, limit, ctx);
    let space: Space | null = null;
    try {
      space = await spaceOf(conf, input.share, limit, ctx);
    } catch {
      // The folder is known; only the space ran out of time.
    }
    return { ok: true, folder, freeBytes: space?.freeBytes ?? null, totalBytes: space?.totalBytes ?? null };
  } catch (err) {
    if (err instanceof TargetError) return { ok: false, code: err.code };
    throw err;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

async function setUp(id: string, input: NasInput, keyFile: string, ctx: KindContext): Promise<Target> {
  // The first look at the device, the folder and the obscuring all under the limit of a check of a NAS.
  const look = limitSignal(ctx.limits.of('check', 'nas'));
  ctx.targetSecrets.write(id, 'rclone.conf', await configOf(input, ctx, look));
  const conf = ctx.targetSecrets.file(id, 'rclone.conf');
  const folder = await lookAt(conf, input, look, ctx);
  if (folder === 'new') {
    try {
      await ctx.rclone.mkdir(conf, folderOf(input), look);
    } catch (err) {
      throw smbFailure(err, ctx, input.guest);
    }
  }

  const repo = ctx.rcloneAccess(id, folderOf(input), null);
  let made: { repoId: string; chunkerFrom: string | null };
  try {
    made = await ctx.repositoryIn(repo, folder, 'nas', keyFile);
  } catch (err) {
    throw smbFailure(err, ctx, input.guest);
  }

  // Etappe 10 (Design 1.3): the key guest only for a guest; a target with a login has none.
  const settings: NasSettings = {
    host: input.host, port: input.port, share: input.share, user: input.user, path: input.path, ...(input.guest ? { guest: true as const } : {}),
  };
  try {
    return ctx.targets.add({
      id, name: input.name, kind: 'nas', repoId: made.repoId, settings, chunkerFrom: made.chunkerFrom, uploadLimitMbit: null,
    });
  } catch (err) {
    if (err instanceof NameTakenError) throw new TargetError('name_taken');
    if (err instanceof AlreadyAddedError) throw new TargetError('already_added');
    throw err;
  }
}

async function add(input: NasInput, ctx: KindContext): Promise<Target> {
  if (!ctx.secrets.hasBackupPassword()) throw new TargetError('backup_password_required');
  if (ctx.targets.list().some((t) => foldName(t.name) === foldName(input.name))) throw new TargetError('name_taken');
  // The key file before the device is asked: a missing or damaged one must not leave a half-made target.
  const keyFile = ctx.secrets.emergencyKeyFile();
  const id = randomUUID();
  try {
    return await setUp(id, input, keyFile, ctx);
  } catch (err) {
    try {
      ctx.targetSecrets.remove(id);
    } catch {
      // The error of the set-up counts; the next start removes the folder of a target the store does not hold.
    }
    throw err;
  }
}

function access(target: Target, ctx: KindContext) {
  return ctx.rcloneAccess(target.id, folderOf(settingsOf(target)), null);
}

/**
 * When the device last refused the login, by the target's id; in memory only, a time and nothing else. A target
 * whose login gets through again is taken out.
 */
const refusedAt = new Map<string, number>();

/**
 * As the check of an SFTP target (the target with the stored id at its place, restic cat config, and the space of the
 * share, which the service stores with the answer), with the space asked first and with one try of the login only: a password changed at the
 * device then costs one failed login per check, not the twenty of rclone's and restic's retries, which would lock the
 * account at a Windows PC. A refused login: not reachable, and restic is not asked; it has no state of its own. Any
 * other failure of that first about leaves the answer to restic, and the space is asked again after it. Nothing is
 * written at the device. After a refused login a check of the list ('check') does not ask the device for
 * NAS_REFUSED_PAUSE_MS and answers not reachable, as the refused login; the check of a run ('runCheck') always asks.
 */
async function check(target: Target, limit: AbortSignal, call: CheckCall, ctx: KindContext): Promise<TargetHealth> {
  const s = settingsOf(target);
  const refused = refusedAt.get(target.id);
  if (call.name === 'check' && refused !== undefined && Date.now() - refused < NAS_REFUSED_PAUSE_MS) return { ...UNREACHABLE };
  const conf = ctx.targetSecrets.file(target.id, 'rclone.conf');
  let space: Space | null;
  try {
    space = await spaceOf(conf, s.share, limit, ctx, true);
  } catch (err) {
    if (limit.aborted) throw err;
    if (err instanceof TargetError && err.code === 'nas_logon_refused') refusedAt.set(target.id, Date.now());
    return { ...UNREACHABLE };
  }
  if (space !== null) refusedAt.delete(target.id);
  try {
    const repoId = await ctx.untilAborted(() => ctx.restic.repositoryId(access(target, ctx), limit), limit);
    // restic got in: so did the login.
    refusedAt.delete(target.id);
    if (repoId !== target.repoId) return { ...UNREACHABLE };
  } catch (err) {
    if (limit.aborted) throw err;
    return { ...UNREACHABLE };
  }
  space ??= await spaceOf(conf, s.share, limit, ctx);
  if (space === null) return { reachable: true, freeBytes: null, totalBytes: null };
  // Stored with the answer, by the service (recordCheck, Design 5.2).
  return { reachable: true, freeBytes: space.freeBytes, totalBytes: space.totalBytes };
}

/**
 * Etappe 8 (Design 2.4 Schritt 6): the target's refused login is forgotten, so that the next check of the list asks the
 * device again at once, not only after NAS_REFUSED_PAUSE_MS. For „Zugang ändern", once the new access is taken over.
 */
export function forgetRefusal(id: string): void {
  refusedAt.delete(id);
}

/**
 * Etappe 8 (Design 2.4): the new user and password as the five lines of configOf in `dir`/rclone.conf, then one look
 * at the folder in the share with one try of the login (lookAt, as a set-up's first look: no tenfold login that could
 * lock the account). A refused login gives the code of a NAS; a folder that holds no target of this app (missing,
 * empty, anything else) access_other_target. Nothing is made at the device; restic is the caller's.
 */
async function stageAccess(
  target: Target, change: AccessChange, dir: string, limit: AbortSignal, ctx: KindContext,
): Promise<StagedAccess> {
  if (!('user' in change)) throw new TypeError('The access of a NAS is a user and a password');
  const s = settingsOf(target);
  // Etappe 10 (Design 1.5): the new access may be a guest (four lines, nothing obscured) or a login, whatever it was.
  const input: NasInput = {
    kind: 'nas', name: target.name, host: s.host, port: s.port, share: s.share, guest: change.guest === true, user: change.user,
    password: change.password, path: s.path,
  };
  const conf = path.join(dir, 'rclone.conf');
  writePrivateFile(conf, await configOf(input, ctx, limit));
  let folder: 'new' | 'empty' | 'target';
  try {
    folder = await lookAt(conf, input, limit, ctx);
  } catch (err) {
    // Something else in the folder: no backup of this app there either.
    if (err instanceof TargetError && err.code === 'target_not_empty') throw new TargetError('access_other_target');
    throw err;
  }
  if (folder !== 'target') throw new TargetError('access_other_target');
  const access = ctx.rcloneAccess(target.id, folderOf(s), null);
  return { access: { ...access, env: { ...access.env, RCLONE_CONFIG: conf } }, files: ['rclone.conf'] };
}

/** As Windows writes it in the Explorer: \\<device>\<share>\<folder>. */
function place(target: Target): string {
  try {
    const s = settingsOf(target);
    return `\\\\${s.host}\\${s.share}\\${s.path.replaceAll('/', '\\')}`;
  } catch {
    return target.location;
  }
}

/**
 * The file: path '<share>/<folder>', host, user (no port: always 445 but in the tests). The page: share and folder apart.
 * Etappe 10 (Design 1.7): a guest target has no user in either, and the page says `guest: true`.
 */
function emergency(target: Target): { file: EmergencyFileTarget; page: EmergencyTarget } {
  const s = target.settings as Partial<NasSettings>;
  const known = (value: unknown): value is string => typeof value === 'string' && value !== '';
  const folder = known(s.share) && known(s.path) ? folderOf({ share: s.share, path: s.path }) : (s.path ?? '');
  const file: EmergencyFileTarget = { name: target.name, kind: 'nas', repoId: target.repoId, path: folder };
  const page: EmergencyTarget = { name: target.name, kind: 'nas' };
  if (known(s.host)) {
    file.host = s.host;
    page.host = s.host;
  }
  if (s.guest === true) {
    page.guest = true;
  } else if (known(s.user)) {
    file.user = s.user;
    page.user = s.user;
  }
  if (known(s.share)) page.share = s.share;
  if (known(s.path)) page.path = s.path;
  return { file, page };
}

export const nasHandler: KindHandler<NasInput> = {
  kind: 'nas',
  offered: true,
  parse: parseNasInput,
  test,
  add,
  access,
  check,
  place,
  emergency,
  stageAccess,
};
