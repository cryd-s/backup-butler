import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { EmergencyFileTarget, EmergencyTarget } from '../../api-types.ts';
import { CONNECTION_TEST_MS, limitSignal, uploadLimitKib } from '../../limits.ts';
import { RcloneError, type RemoteEntry } from '../../rclone/client.ts';
import { REMOTE } from '../../rclone/config.ts';
import { ResticError, ResticRetryError, type RepoAccess } from '../../restic/client.ts';
import { s3RefusalOf, type S3RefusalCode } from '../../restic/s3-refusal.ts';
import { writePrivateFile } from '../../store/private-files.ts';
import { AlreadyAddedError, foldName, NameTakenError, type S3Settings, type Target } from '../../store/targets.ts';
import type { AccessChange, CheckCall, KindContext, KindHandler, RcloneSourceSection, StagedAccess } from '../kind-handler.ts';
import { parseS3Input, s3BucketOk, s3EndpointOk, s3KeyOk, s3PathOk, s3RegionOk, type S3Input } from '../s3-input.ts';
import { TargetError, type ConnectionTest, type TargetHealth } from '../service.ts';
import { SOURCE, sourceConfig } from '../two-targets.ts';

// S3-Speicher (Ziele außerhalb, Teil 4, design section 4; design of 4.12.2026, sections 2 and 3, with the „Nachtrag"
// S10). restic reaches the store itself at s3:https://<endpoint>/<bucket>/<path> with the access key only in the
// environment of its one call (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, and the region as AWS_DEFAULT_REGION); the key
// lies in secrets/targets/<id>/s3.json (0600) and nowhere else, read again at every access. Never in settings, an
// argument, a log line, an error or an answer. No text of restic or rclone of the store goes anywhere: it is read only
// to choose a code (s3-refusal.ts).
//
// The app never makes a storage area („Speicherbereich", the bucket): with a region restic does not see a missing one
// (a refused key ends with „Access Denied." and a missing bucket with exit code 10 as an empty folder, and init would
// then make it; S10). So "Verbindung testen" and "Ziel anlegen" ask rclone first, with the section of the input in a file
// of their own under secrets/tmp, whether the storage area is there and the provider takes the key; init runs only once
// rclone saw it and restic's cat config ended with exit code 10. A check asks restic alone, and writes nothing (SD14).
//
// S3 is a target over the internet (kinds.ts): an upload limit, after the targets in the house in a run.

const UNREACHABLE: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null };
const REFUSED: TargetHealth = { ...UNREACHABLE, problem: 's3_refused' };
const PROVIDERS: ReadonlySet<string> = new Set(['hetzner', 'b2', 'wasabi', 'other']);

/** The access key as s3.json holds it: exactly these two. */
interface S3Key {
  accessKeyId: string;
  secretAccessKey: string;
}

/** Where the store is and how it is addressed: the part of the settings, or of an input, that a section needs. */
type S3Place = Pick<S3Settings, 'endpoint' | 'region' | 'bucket' | 'path' | 'bucketLookup'>;

/** The settings of an S3 target as stored; TypeError (naming no value) when they are not. */
function settingsOf(target: Target): S3Settings {
  const s = target.settings as Partial<S3Settings>;
  if (
    typeof s.provider !== 'string' || !PROVIDERS.has(s.provider) || typeof s.endpoint !== 'string' || !s3EndpointOk(s.endpoint) ||
    typeof s.region !== 'string' || !s3RegionOk(s.region) || typeof s.bucket !== 'string' || !s3BucketOk(s.bucket, false) ||
    typeof s.path !== 'string' || !s3PathOk(s.path) || (s.bucketLookup !== 'dns' && s.bucketLookup !== 'auto')
  ) {
    throw new TypeError(`The settings of target ${target.id} are not those of an S3 store`);
  }
  return { provider: s.provider, endpoint: s.endpoint, region: s.region, bucket: s.bucket, path: s.path, bucketLookup: s.bucketLookup };
}

/** s3.json of the target `id`, read now; TypeError (naming no value) when it is missing or not exactly the two parts. */
function keyOf(id: string, ctx: KindContext): S3Key {
  const refuse = (): never => {
    throw new TypeError(`The access key of target ${id} is missing or not of its shape`);
  };
  let text: string | null;
  try {
    text = ctx.targetSecrets.read(id, 's3.json');
  } catch {
    return refuse();
  }
  if (text === null) return refuse();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The message of JSON.parse can quote the file.
    return refuse();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return refuse();
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== 'accessKeyId' || keys[1] !== 'secretAccessKey') return refuse();
  const { accessKeyId, secretAccessKey } = record;
  if (typeof accessKeyId !== 'string' || !s3KeyOk(accessKeyId, 128)) return refuse();
  if (typeof secretAccessKey !== 'string' || !s3KeyOk(secretAccessKey, 256)) return refuse();
  return { accessKeyId: accessKeyId as string, secretAccessKey: secretAccessKey as string };
}

function addressOf(endpoint: string, ctx: KindContext): string {
  return `${ctx.s3Http ? 'http' : 'https'}://${endpoint}`;
}

/**
 * The lines of rclone's s3 for the store (design, section 3), in this order: the one place where they are made, for the
 * source of a call with two S3 targets (rcloneSource, from the stored target) and for the question to rclone before a
 * target is made (from the input), so that both always agree. env_auth false: rclone never takes the AWS_* of the
 * destination; no_check_bucket: rclone never makes a storage area; force_path_style false is restic's bucket-lookup dns.
 */
function sectionOf(place: S3Place, key: S3Key, ctx: KindContext): Record<string, string> {
  return {
    type: 's3',
    provider: 'Other',
    env_auth: 'false',
    access_key_id: key.accessKeyId,
    secret_access_key: key.secretAccessKey,
    endpoint: addressOf(place.endpoint, ctx),
    region: place.region,
    force_path_style: place.bucketLookup === 'dns' ? 'false' : 'true',
    no_check_bucket: 'true',
  };
}

function accessOf(place: S3Place, key: S3Key, uploadLimitMbit: number | null, ctx: KindContext): RepoAccess {
  const repo: RepoAccess = {
    location: `s3:${addressOf(place.endpoint, ctx)}/${place.bucket}/${place.path}`,
    passwordFile: ctx.secrets.backupPasswordFile(),
    env: { AWS_ACCESS_KEY_ID: key.accessKeyId, AWS_SECRET_ACCESS_KEY: key.secretAccessKey, AWS_DEFAULT_REGION: place.region },
  };
  if (place.bucketLookup === 'dns') repo.options = ['s3.bucket-lookup=dns'];
  if (uploadLimitMbit !== null) repo.limitUploadKib = uploadLimitKib(uploadLimitMbit);
  return repo;
}

function access(target: Target, ctx: KindContext): RepoAccess {
  return accessOf(settingsOf(target), keyOf(target.id, ctx), target.uploadLimitMbit, ctx);
}

function rcloneSource(target: Target, ctx: KindContext): RcloneSourceSection {
  const place = settingsOf(target);
  return { section: sectionOf(place, keyOf(target.id, ctx), ctx), folder: `${place.bucket}/${place.path}` };
}

/** An error of rclone or restic that is a cancel, a limit or a missing program: it goes on as it is, without its text. */
function endsAsItIs(err: unknown): boolean {
  if (err instanceof RcloneError) return err.kind === 'cancelled' || err.kind === 'timed_out' || err.kind === 'not_installed';
  if (err instanceof ResticError) return err.kind === 'cancelled' || err.kind === 'timed_out' || err.kind === 'not_installed';
  return false;
}

/**
 * S10: rclone is asked whether the storage area is there and the provider takes the key, before restic is: the section
 * of the input as rclone's remote in secrets/tmp/<uuid>/rclone.conf (folder 0700, file 0600, gone after every end),
 * then `lsjson` of the top of the storage area with one try. rclone's exit code 3 is s3_bucket_missing; another refusal
 * gets its code from rclone's text (which goes nowhere); a cancel, a limit or a missing rclone goes on without its text.
 */
async function askRclone(input: S3Place & S3Key, limit: AbortSignal, ctx: KindContext): Promise<void> {
  const section = sourceConfig(sectionOf(input, input, ctx));
  // RcloneClient names its remote [ziel]: the same lines under that name.
  const conf = `[${REMOTE}]${section.slice(`[${SOURCE}]`.length)}`;
  const dir = ctx.targetSecrets.tmpDir(randomUUID());
  let entries: RemoteEntry[] | null;
  try {
    const file = path.join(dir, 'rclone.conf');
    writePrivateFile(file, conf);
    entries = await ctx.rclone.lsjson(file, input.bucket, limit, { quick: true });
  } catch (err) {
    if (err instanceof RcloneError) {
      if (endsAsItIs(err)) throw ctx.withoutDetail(err);
      throw new TargetError(s3RefusalOf(err.detail));
    }
    throw ctx.withoutDetail(err);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  if (entries === null) throw new TargetError('s3_bucket_missing');
}

/**
 * The code of a final failure of restic's cat config at an S3 store: a retry it was ended at, or an end without a retry
 * that is no exit code 10, no wrong password and no cancel, limit or missing restic (with a region restic ends a
 * refused key at once with „Access Denied.", S10). null for every other end.
 */
function refusalOf(err: unknown): S3RefusalCode | null {
  if (err instanceof ResticRetryError) return s3RefusalOf(err.line);
  if (!(err instanceof ResticError)) return null;
  if (isMissing(err) || err.kind === 'wrong_password' || endsAsItIs(err)) return null;
  return s3RefusalOf(err.detail);
}

/** restic's exit code 10: no target at the place. */
function isMissing(err: unknown): boolean {
  return err instanceof ResticError && !(err instanceof ResticRetryError) && (err.exitCode === 10 || err.kind === 'repo_missing');
}

/**
 * What the place holds, by restic's cat config ended at the first retry: 'new' at exit code 10, 'target' when the
 * backup password opens it; target_wrong_password, or the code of a refusal. Anything else goes on without its text.
 */
async function lookAt(repo: RepoAccess, limit: AbortSignal, ctx: KindContext): Promise<'new' | 'target'> {
  try {
    await ctx.restic.repositoryId(repo, limit, { endAtRetry: () => true });
    return 'target';
  } catch (err) {
    if (isMissing(err)) return 'new';
    if (err instanceof ResticError && err.kind === 'wrong_password') throw new TargetError('target_wrong_password');
    const code = refusalOf(err);
    if (code !== null) throw new TargetError(code);
    throw ctx.withoutDetail(err);
  }
}

async function test(input: S3Input, ctx: KindContext): Promise<ConnectionTest> {
  const limit = limitSignal(CONNECTION_TEST_MS);
  try {
    await askRclone(input, limit, ctx);
    const folder = await lookAt(accessOf(input, input, input.uploadLimitMbit, ctx), limit, ctx);
    // An S3 store tells no free space.
    return { ok: true, folder, freeBytes: null, totalBytes: null };
  } catch (err) {
    if (err instanceof TargetError) return { ok: false, code: err.code };
    throw err;
  }
}

async function setUp(id: string, input: S3Input, keyFile: string, ctx: KindContext): Promise<Target> {
  const key: S3Key = { accessKeyId: input.accessKeyId, secretAccessKey: input.secretAccessKey };
  ctx.targetSecrets.write(id, 's3.json', JSON.stringify(key));
  // The question to rclone and the first look of restic under the limit of a check of S3.
  const look = limitSignal(ctx.limits.of('check', 's3'));
  await askRclone(input, look, ctx);
  const settings: S3Settings = {
    provider: input.provider, endpoint: input.endpoint, region: input.region, bucket: input.bucket, path: input.path, bucketLookup: input.bucketLookup,
  };
  // The key from s3.json, as every later access takes it.
  const repo = accessOf(settings, keyOf(id, ctx), input.uploadLimitMbit, ctx);
  const folder = await lookAt(repo, look, ctx);

  let made: { repoId: string; chunkerFrom: string | null };
  try {
    made = await ctx.repositoryIn(repo, folder, 's3', keyFile);
  } catch (err) {
    if (err instanceof TargetError) throw err;
    throw ctx.withoutDetail(err);
  }
  try {
    return ctx.targets.add({
      id, name: input.name, kind: 's3', repoId: made.repoId, settings, chunkerFrom: made.chunkerFrom, uploadLimitMbit: input.uploadLimitMbit,
    });
  } catch (err) {
    if (err instanceof NameTakenError) throw new TargetError('name_taken');
    if (err instanceof AlreadyAddedError) throw new TargetError('already_added');
    throw err;
  }
}

async function add(input: S3Input, ctx: KindContext): Promise<Target> {
  if (!ctx.secrets.hasBackupPassword()) throw new TargetError('backup_password_required');
  if (ctx.targets.list().some((t) => foldName(t.name) === foldName(input.name))) throw new TargetError('name_taken');
  // The key file before the store is asked: a missing or damaged one must not leave a half-made target.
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

/**
 * The target with the stored id at its place, by restic's cat config alone (rclone is not asked), without its space (an
 * S3 store tells none) and without writing anything (SD14). A check ('check') ends restic at every retry; at the start of
 * a run ('runCheck') only a retry that is clearly about the key or the storage area (s3_key_refused, s3_bucket_missing)
 * ends it, and every other retry (the network, a passing fault of the provider, a text not known) is waited out to the
 * limit (review I1), so that a passing fault costs no backup at night: it ends within the limit and the run goes ahead,
 * or the limit ends the check as any limit does. A refused key, or any other refusal of the provider, is not reachable
 * with the problem s3_refused (the run's s3_access_refused, SD8); a missing storage area, the network, no target or
 * another one there: not reachable, without a problem.
 */
async function check(target: Target, limit: AbortSignal, call: CheckCall, ctx: KindContext): Promise<TargetHealth> {
  const repo = access(target, ctx);
  const endAtRetry = call.name === 'check' ? () => true : (line: string) => {
    const code = s3RefusalOf(line);
    return code === 's3_key_refused' || code === 's3_bucket_missing';
  };
  let repoId: string;
  try {
    repoId = await ctx.untilAborted(() => ctx.restic.repositoryId(repo, limit, { endAtRetry }), limit);
  } catch (err) {
    if (limit.aborted) throw err;
    const code = refusalOf(err);
    return code === 's3_key_refused' || code === 's3_refused' ? { ...REFUSED } : { ...UNREACHABLE };
  }
  if (repoId !== target.repoId) return { ...UNREACHABLE };
  return { reachable: true, freeBytes: null, totalBytes: null };
}

/**
 * Etappe 8 (Design 2.4): the new key goes to rclone once with the stored place (askRclone: is the storage area there,
 * does the provider take the key), and only then into `dir`/s3.json; restic reaches the target with it in its
 * environment alone. A refusal gives its code as at a set-up; nothing is written at the store.
 */
async function stageAccess(
  target: Target, change: AccessChange, dir: string, limit: AbortSignal, ctx: KindContext,
): Promise<StagedAccess> {
  if (!('accessKeyId' in change)) throw new TypeError('The access of an S3 store is an access key');
  const place = settingsOf(target);
  const key: S3Key = { accessKeyId: change.accessKeyId, secretAccessKey: change.secretAccessKey };
  await askRclone({ ...place, ...key }, limit, ctx);
  writePrivateFile(path.join(dir, 's3.json'), JSON.stringify(key));
  return { access: accessOf(place, key, target.uploadLimitMbit, ctx), files: ['s3.json'], endAtRetry: true };
}

/** `<endpoint>/<bucket>/<path>`, without a scheme. */
function place(target: Target): string {
  try {
    const s = settingsOf(target);
    return `${s.endpoint}/${s.bucket}/${s.path}`;
  } catch {
    return target.location;
  }
}

/** The file: the folder in the bucket, the address as host, bucket, region, addressing. The page: address, bucket, folder. */
function emergency(target: Target): { file: EmergencyFileTarget; page: EmergencyTarget } {
  const s = target.settings as Partial<S3Settings>;
  const known = (value: unknown): value is string => typeof value === 'string' && value !== '';
  const file: EmergencyFileTarget = { name: target.name, kind: 's3', repoId: target.repoId, path: known(s.path) ? s.path : '' };
  const page: EmergencyTarget = { name: target.name, kind: 's3' };
  if (known(s.endpoint)) {
    file.host = s.endpoint;
    page.host = s.endpoint;
  }
  if (known(s.bucket)) {
    file.bucket = s.bucket;
    page.bucket = s.bucket;
  }
  if (known(s.region)) file.region = s.region;
  if (s.bucketLookup === 'dns' || s.bucketLookup === 'auto') file.bucketLookup = s.bucketLookup;
  if (known(s.path)) page.path = s.path;
  return { file, page };
}

export const s3Handler: KindHandler<S3Input> = {
  kind: 's3',
  offered: true,
  parse: parseS3Input,
  test,
  add,
  access,
  check,
  place,
  emergency,
  rcloneSource,
  stageAccess,
};
