import type { EmergencyFile, EmergencyFileTarget, TargetKind } from '@api';

// backup-notfall.json as the app writes it (server/src/emergency-file.ts). It comes from the disk of the PC: input from
// outside, read only after its size is checked, and taken over field by field after its form is; nothing else of it
// reaches the page or the server.

/** The largest file the page reads: far above any the app writes (a few kilobytes per target). */
export const EMERGENCY_FILE_MAX_BYTES = 1_048_576;

const KINDS: ReadonlySet<string> = new Set<TargetKind>(['local', 'usb', 'nas', 'storagebox', 'sftp', 'onedrive', 'gdrive', 's3']);
/** As the program takes it (open-target.ts): 64 lower-case hex characters. */
const REPO_ID = /^[0-9a-f]{64}$/;
/** As the program takes a name (open-target.ts): 1 to 100 characters, no control character. */
const NAME = /^[^\p{Cc}]{1,100}$/u;
/**
 * The fields the form shows, bounded as the program's server takes them (open-target.ts, caps.ts), so that a file from
 * outside puts nothing long or of several lines into the form or its hint: the host as the server's pattern (no dash
 * at the start) and at most LINE_MAX characters (the server's bound of every other line); the user as the server's; a
 * path of 1 to LINE_MAX characters without a control character; 1 to 16 host key lines of at most 2048 characters,
 * none with a control character.
 */
const LINE_MAX = 1024;
const HOST = /^(?!-)[A-Za-z0-9._:[\]-]{1,1024}$/;
const USER = /^(?!["`])[^\s\p{Cc}]{1,64}$/u;
const NO_CONTROL = /^[^\p{Cc}]+$/u;
const KNOWN_HOSTS_LINES_MAX = 16;
const KNOWN_HOST_LINE_CHARS_MAX = 2048;
/** Google's client as the program takes it (parseGoogleClient, server/src/google/client-store.ts). */
const CLIENT_ID = /^[0-9]{6,30}-[0-9a-z]{20,64}\.apps\.googleusercontent\.com$/;
/** One line of 10 to 100 visible ASCII characters. */
const CLIENT_SECRET = /^[\x21-\x7e]{10,100}$/;
/**
 * An S3 store's Speicherbereich and region as the program takes them: twins of the server's rules (s3BucketOk and
 * s3RegionOk in server/src/targets/s3-input.ts; the page imports no running code of the server), with the same examples
 * in the test. 3 to 63 of [A-Za-z0-9.-], a letter or digit at both ends; with the bucket in the host name ('dns', as at
 * Hetzner) lower case only. The address of the store is a host of the pattern above (with its :port).
 */
const BUCKET = /^[A-Za-z0-9][A-Za-z0-9.-]{1,61}[A-Za-z0-9]$/;
const BUCKET_LOWER = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION = /^[a-z0-9-]{1,40}$/;
const BUCKET_LOOKUPS: ReadonlySet<unknown> = new Set(['dns', 'auto']);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isPort = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 65_535;
const isPath = (value: unknown): value is string => typeof value === 'string' && value.length <= LINE_MAX && NO_CONTROL.test(value);
const isLines = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length >= 1 && value.length <= KNOWN_HOSTS_LINES_MAX
  && value.every((line) => typeof line === 'string' && line.length <= KNOWN_HOST_LINE_CHARS_MAX && NO_CONTROL.test(line));

function targetOf(value: unknown): EmergencyFileTarget | null {
  if (!isObject(value)) return null;
  const { name, kind, repoId, path, host, port, user, knownHosts, clientId, clientSecret, bucket, region, bucketLookup } = value;
  if (typeof name !== 'string' || !NAME.test(name) || typeof kind !== 'string' || !KINDS.has(kind)) return null;
  if (typeof repoId !== 'string' || !REPO_ID.test(repoId) || !isPath(path)) return null;
  const target: EmergencyFileTarget = { name, kind: kind as TargetKind, repoId, path };
  const remote = kind === 'storagebox' || kind === 'sftp';
  // A target over SFTP needs all four; any other kind may name them, and then in their form.
  if (remote && (host === undefined || port === undefined || user === undefined || knownHosts === undefined)) return null;
  if (host !== undefined) {
    if (typeof host !== 'string' || !HOST.test(host)) return null;
    target.host = host;
  }
  if (port !== undefined) {
    if (!isPort(port)) return null;
    target.port = port;
  }
  if (user !== undefined) {
    if (typeof user !== 'string' || !USER.test(user)) return null;
    target.user = user;
  }
  if (knownHosts !== undefined) {
    if (!isLines(knownHosts)) return null;
    target.knownHosts = [...knownHosts];
  }
  // Google's client belongs to a target in Google Drive only: any other kind's are left out. A target in Google Drive may
  // lack them (they are then typed), but what it names is in their form.
  if (kind === 'gdrive') {
    if (clientId !== undefined) {
      if (typeof clientId !== 'string' || !CLIENT_ID.test(clientId)) return null;
      target.clientId = clientId;
    }
    if (clientSecret !== undefined) {
      if (typeof clientSecret !== 'string' || !CLIENT_SECRET.test(clientSecret)) return null;
      target.clientSecret = clientSecret;
    }
  }
  // Bucket, region and addressing belong to an S3 store only (its key is never in the file): any other kind's are left
  // out. An S3 store may lack them (they are then typed), but what it names is in their form.
  if (kind === 's3') {
    if (bucketLookup !== undefined) {
      if (!BUCKET_LOOKUPS.has(bucketLookup)) return null;
      target.bucketLookup = bucketLookup as 'dns' | 'auto';
    }
    if (bucket !== undefined) {
      if (typeof bucket !== 'string' || !(bucketLookup === 'dns' ? BUCKET_LOWER : BUCKET).test(bucket)) return null;
      target.bucket = bucket;
    }
    if (region !== undefined) {
      if (typeof region !== 'string' || !REGION.test(region)) return null;
      target.region = region;
    }
  }
  return target;
}

/**
 * JSON with format 'unraid-backup-notfall', version 1, createdAt, appVersion and targets (each name, kind, repoId of 64
 * hex characters, path; with storagebox and sftp host, port, user and knownHosts as string[]; with gdrive clientId and
 * clientSecret, each in Google's form when it is there; with s3 bucket, region and bucketLookup, each in its form when
 * it is there); any other form, and a
 * text longer than EMERGENCY_FILE_MAX_BYTES, is null. Only the fields named here are taken over.
 */
export function parseEmergencyFile(text: string): EmergencyFile | null {
  // Characters, a lower bound of the bytes: the caller checks the size of the file before it reads it.
  if (text.length > EMERGENCY_FILE_MAX_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(value) || value.format !== 'unraid-backup-notfall' || value.version !== 1) return null;
  const { createdAt, appVersion, targets } = value;
  if (typeof createdAt !== 'string' || typeof appVersion !== 'string' || !Array.isArray(targets)) return null;
  const parsed: EmergencyFileTarget[] = [];
  for (const one of targets) {
    const target = targetOf(one);
    if (target === null) return null;
    parsed.push(target);
  }
  return { format: 'unraid-backup-notfall', version: 1, createdAt, appVersion, targets: parsed };
}
