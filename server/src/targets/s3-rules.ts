// The single rules of an S3 input (old design, section 4 „Eingabe" and the table of the providers; design of
// 4.12.2026, SD7 and SD12). This file imports nothing: the server reads it through s3-input.ts, the program directly
// (program/src/open-target.ts), and the page keeps a twin with the same examples (web/src/program/emergency.ts).

export type S3BucketLookup = 'dns' | 'auto';

/** restic's region when none is given. */
export const DEFAULT_REGION = 'us-east-1';
/** A name of a host has at most 253 characters (RFC 1035). */
const HOST_MAX = 253;
// The rule of remote.ts (hostOf), letters of either case: a name of a host or an IPv4.
const HOST_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
/** 1 to 65535, without a leading zero. */
const PORT = /^[1-9]\d{0,4}$/;
const REGION = /^[a-z0-9-]{1,40}$/;
const BUCKET = /^[A-Za-z0-9][A-Za-z0-9.-]{1,61}[A-Za-z0-9]$/;
const BUCKET_LOWER = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/** Visible ASCII without the space, not beginning with " ' ` (SD7: rclone reads such a value in [quelle] otherwise). */
const KEY = /^[\x21\x23-\x26\x28-\x5f\x61-\x7e][\x21-\x7e]*$/;
/** The addresses of the table of the providers (lower case). */
const HETZNER_ENDPOINT = /^([a-z0-9-]{1,40})\.your-objectstorage\.com$/;
export const B2_ENDPOINT = /^s3\.([a-z0-9-]{1,40})\.backblazeb2\.com$/;
export const WASABI_ENDPOINT = /^s3\.(?:([a-z0-9-]{1,40})\.)?wasabisys\.com$/;

/** Name or IPv4, optional :1..65535, no scheme, no leading -. */
export function s3EndpointOk(endpoint: string): boolean {
  if (typeof endpoint !== 'string') return false;
  const colon = endpoint.indexOf(':');
  const host = colon === -1 ? endpoint : endpoint.slice(0, colon);
  if (colon !== -1) {
    const port = endpoint.slice(colon + 1);
    if (!PORT.test(port) || Number(port) > 65_535) return false;
  }
  return host.length <= HOST_MAX && (HOST_NAME.test(host) || IPV4.test(host));
}

/** 3..63, [A-Za-z0-9.-], letter or digit at both ends; with `lowerOnly` no capital letter. */
export function s3BucketOk(bucket: string, lowerOnly: boolean): boolean {
  return typeof bucket === 'string' && (lowerOnly ? BUCKET_LOWER : BUCKET).test(bucket);
}

/** /^[a-z0-9-]{1,40}$/ */
export function s3RegionOk(region: string): boolean {
  return typeof region === 'string' && REGION.test(region);
}

/** The longest folder in a storage area. */
const PATH_MAX = 1024;

/**
 * A folder in the storage area, one / at either end already dropped: 1..1024 characters; no backslash, no control
 * character, no `#`, `?` or `%` (review M2: restic reads an s3: location as a URL, where `#` and `?` cut it off and `%`
 * is decoded or fails, while rclone takes the folder as it is: the two would name different places); no empty, `.` or
 * `..` part.
 */
export function s3PathOk(folder: string): boolean {
  if (typeof folder !== 'string' || folder === '' || folder.length > PATH_MAX || /[\\#?%\p{Cc}]/u.test(folder)) return false;
  return !folder.split('/').some((part) => part === '' || part === '.' || part === '..');
}

/** 1..max visible ASCII, no space, not beginning with " ' `. */
export function s3KeyOk(value: string, max: 128 | 256): boolean {
  return typeof value === 'string' && value.length <= max && KEY.test(value);
}

/**
 * Region and addressing from an endpoint alone (the program without an emergency file, SD12):
 * `<loc>.your-objectstorage.com` → { region: <loc>, bucketLookup: 'dns' };
 * `s3.<region>.backblazeb2.com` → { region, bucketLookup: 'auto' };
 * `s3.wasabisys.com` → { region: 'us-east-1', … 'auto' }; `s3.<region>.wasabisys.com` → { region, … 'auto' };
 * anything else → { region: 'us-east-1', bucketLookup: 'auto' }. Case of the endpoint ignored.
 */
export function s3Defaults(endpoint: string): { region: string; bucketLookup: S3BucketLookup } {
  const lower = typeof endpoint === 'string' ? endpoint.toLowerCase() : '';
  const hetzner = HETZNER_ENDPOINT.exec(lower);
  if (hetzner !== null) return { region: hetzner[1]!, bucketLookup: 'dns' };
  const region = B2_ENDPOINT.exec(lower)?.[1] ?? WASABI_ENDPOINT.exec(lower)?.[1];
  return { region: region ?? DEFAULT_REGION, bucketLookup: 'auto' };
}
