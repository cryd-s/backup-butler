// service.ts imports this file through kinds/s3.ts: TargetError is only used when a function here is called, never
// while the modules load.
import { B2_ENDPOINT, DEFAULT_REGION, WASABI_ENDPOINT, s3BucketOk, s3EndpointOk, s3KeyOk, s3PathOk, s3RegionOk, type S3BucketLookup } from './s3-rules.ts';
import { TargetError, type TargetErrorField } from './service.ts';

// What a person types for an S3 store (old design, section 4 „Eingabe" and the table of the providers; design of
// 4.12.2026, SD7 and SD12), checked and cleaned before anything is called. The single rules live in s3-rules.ts, a
// file that imports nothing: the program takes them from there (program/src/open-target.ts) and so never reaches
// service.ts; the page keeps a twin of them (web/src/program/emergency.ts).

export { s3BucketOk, s3Defaults, s3EndpointOk, s3KeyOk, s3PathOk, s3RegionOk, type S3BucketLookup } from './s3-rules.ts';

export type S3Provider = 'hetzner' | 'b2' | 'wasabi' | 'other';
export type HetznerLocation = 'fsn1' | 'nbg1' | 'hel1';

/** A cleaned S3TargetInput: endpoint, region and bucketLookup always written out. */
export interface S3Input {
  kind: 's3';
  name: string;
  provider: S3Provider;
  /** Only hetzner; null otherwise. */
  location: HetznerLocation | null;
  /** Host name or IPv4, optional :port, without a scheme (hetzner: `<location>.your-objectstorage.com`). */
  endpoint: string;
  region: string;
  bucketLookup: S3BucketLookup;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  path: string;
  uploadLimitMbit: number | null;
}

const PROVIDERS: readonly S3Provider[] = ['hetzner', 'b2', 'wasabi', 'other'];
const LOCATIONS: readonly HetznerLocation[] = ['fsn1', 'nbg1', 'hel1'];
/** The names of the form's defaults (t.s3Form.defaultNames). */
const DEFAULT_NAMES: Readonly<Record<S3Provider, string>> = { hetzner: 'Hetzner Object Storage', b2: 'Backblaze B2', wasabi: 'Wasabi', other: 'S3' };
/** The folder in the bucket when none is given. */
const DEFAULT_PATH = 'unraid-backup';
const NAME_MAX = 40;
const UPLOAD_LIMIT_MAX = 10_000;
const ACCESS_KEY_ID_MAX = 128;
const SECRET_ACCESS_KEY_MAX = 256;

function field(name: TargetErrorField): TargetError {
  return new TargetError('invalid_input', name);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Trimmed and in lower case; s3EndpointOk. */
function endpointOf(raw: unknown): string {
  if (typeof raw !== 'string') throw field('endpoint');
  const endpoint = raw.trim().toLowerCase();
  if (!s3EndpointOk(endpoint)) throw field('endpoint');
  return endpoint;
}

/**
 * As the folder of an SFTP target (remote.ts, pathOf): trimmed, one / at either end dropped; then s3PathOk (no empty,
 * . or .. part, no backslash, control character, #, ? or %, at most 1024 characters) and well-formed.
 */
function pathOf(raw: unknown): string {
  if (raw === undefined || raw === null) return DEFAULT_PATH;
  if (typeof raw !== 'string') throw field('path');
  const trimmed = raw.trim();
  if (trimmed === '') return DEFAULT_PATH;
  const folder = trimmed.replace(/^\//, '').replace(/\/$/, '');
  if (!folder.isWellFormed() || !s3PathOk(folder)) throw field('path');
  return folder;
}

/**
 * The body of POST /api/targets or /api/targets/test with kind s3, by the rules of the old design, section 4 „Eingabe",
 * and SD7. TargetError('invalid_input', <field>) for the first field that does not fit, the field as the body names it
 * (provider, location, endpoint, region, bucket, accessKeyId, secretAccessKey, path, uploadLimitMbit, name). hetzner:
 * only `location` counts (a given endpoint is ignored); b2 and wasabi: only `endpoint` (a given region is ignored);
 * other: `region` optional. A cleaned input passes again unchanged. A missing or empty name: the provider's default
 * (`Hetzner Object Storage`, `Backblaze B2`, `Wasabi`, `S3`); for "Verbindung testen" the caller gives
 * "Verbindungstest" as with every kind.
 */
export function parseS3Input(body: unknown): S3Input {
  const input = isObject(body) ? body : {};
  if (input.kind !== 's3') throw field('kind');

  const provider = input.provider;
  if (typeof provider !== 'string' || !PROVIDERS.includes(provider as S3Provider)) throw field('provider');
  const kind = provider as S3Provider;

  let location: HetznerLocation | null = null;
  let endpoint: string;
  let region: string;
  let bucketLookup: S3BucketLookup = 'auto';
  if (kind === 'hetzner') {
    // Only the location counts: the endpoint and the region come from it.
    if (typeof input.location !== 'string' || !LOCATIONS.includes(input.location as HetznerLocation)) throw field('location');
    location = input.location as HetznerLocation;
    endpoint = `${location}.your-objectstorage.com`;
    region = location;
    bucketLookup = 'dns';
  } else if (kind === 'b2' || kind === 'wasabi') {
    // Only the endpoint counts: the region comes from it.
    endpoint = endpointOf(input.endpoint);
    const own = (kind === 'b2' ? B2_ENDPOINT : WASABI_ENDPOINT).exec(endpoint);
    if (own === null) throw field('endpoint');
    region = own[1] ?? DEFAULT_REGION;
  } else {
    endpoint = endpointOf(input.endpoint);
    region = DEFAULT_REGION;
    if (input.region !== undefined && input.region !== null) {
      if (typeof input.region !== 'string') throw field('region');
      const typed = input.region.trim();
      if (typed !== '') {
        if (!s3RegionOk(typed)) throw field('region');
        region = typed;
      }
    }
  }

  // At Hetzner the bucket is part of the address (dns): lower case only.
  if (typeof input.bucket !== 'string') throw field('bucket');
  const bucket = input.bucket.trim();
  if (!s3BucketOk(bucket, kind === 'hetzner')) throw field('bucket');

  // The key as it is, never trimmed: a space anywhere is refused.
  const accessKeyId = input.accessKeyId;
  if (typeof accessKeyId !== 'string' || !s3KeyOk(accessKeyId, ACCESS_KEY_ID_MAX)) throw field('accessKeyId');
  const secretAccessKey = input.secretAccessKey;
  if (typeof secretAccessKey !== 'string' || !s3KeyOk(secretAccessKey, SECRET_ACCESS_KEY_MAX)) throw field('secretAccessKey');

  const path = pathOf(input.path);

  let uploadLimitMbit: number | null = null;
  if (input.uploadLimitMbit !== undefined && input.uploadLimitMbit !== null) {
    const limit = input.uploadLimitMbit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > UPLOAD_LIMIT_MAX) throw field('uploadLimitMbit');
    uploadLimitMbit = limit;
  }

  let name = DEFAULT_NAMES[kind];
  if (input.name !== undefined && input.name !== null) {
    if (typeof input.name !== 'string') throw field('name');
    const trimmed = input.name.trim();
    if (trimmed.length > NAME_MAX) throw field('name');
    if (trimmed !== '') name = trimmed;
  }

  return {
    kind: 's3', name, provider: kind, location, endpoint, region, bucketLookup, bucket, accessKeyId, secretAccessKey, path, uploadLimitMbit,
  };
}
