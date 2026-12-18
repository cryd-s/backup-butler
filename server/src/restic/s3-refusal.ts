// How restic 0.20.0 tells why an S3 store refused it (old design, section 4, „restic wiederholt Ablehnungen"): it does
// not end, it retries `Stat(<config/>) returned error, retrying after …: <Text>` with growing pauses. The client ends it
// at such a line (ResticClient, endAtRetry) and the handler of s3 sorts the line here. The line itself goes nowhere: only
// the code that comes of it.

export type S3RefusalCode = 's3_bucket_missing' | 's3_key_refused' | 's3_unreachable' | 's3_refused';

/** The words with which restic 0.20.0 announces a retry. */
export const RETRY_WORDS = 'returned error, retrying after';

export function isRetryLine(line: string): boolean {
  return line.includes(RETRY_WORDS);
}

/**
 * In this order; the first group with a word in the text gives the code. Lower case: the text is compared so. A line
 * about the storage area or the key (and „Access Denied") comes before the words of the network, so it keeps its code
 * when it also holds one of them. A status of HTTP counts only with its text (`503 service unavailable`), never as a bare
 * number: restic's retry line names its pause in seconds (`retrying after 1.5003s`).
 */
const WORDS: readonly (readonly [S3RefusalCode, readonly string[]])[] = [
  ['s3_bucket_missing', ['bucket does not exist', 'nosuchbucket']],
  ['s3_key_refused', ['signature we calculated does not match', 'access key id you provided does not exist', 'invalidaccesskeyid', 'signaturedoesnotmatch']],
  ['s3_refused', ['access denied']],
  ['s3_unreachable', [
    'dial tcp', 'lookup ', 'i/o timeout', 'connection refused', 'x509', 'tls:', 'no such host', 'context deadline exceeded',
    // A passing fault of the network or of the provider's service (review I1): Go's net/http and restic print these;
    // the provider answers 500, 502, 503 or 504 with the text of the status, or its own code (SlowDown,
    // ServiceUnavailable, InternalError) and that code's message, which minio-go prints in its place.
    'connection reset', 'unexpected eof', 'tls handshake timeout', 'timeout',
    'internal server error', 'bad gateway', 'service unavailable', 'gateway timeout',
    'slowdown', 'serviceunavailable', 'internalerror', 'reduce your request rate', 'we encountered an internal error', 'goaway',
  ]],
];

/**
 * In this order, case ignored: `bucket does not exist`, `NoSuchBucket` → s3_bucket_missing; `signature we calculated
 * does not match`, `Access Key Id you provided does not exist`, `InvalidAccessKeyId`, `SignatureDoesNotMatch` →
 * s3_key_refused; `Access Denied` → s3_refused; `dial tcp`, `lookup `, `i/o timeout`, `connection refused`, `x509`,
 * `tls:`, `no such host`, `context deadline exceeded`, `connection reset`, `unexpected EOF`, `TLS handshake timeout`,
 * `timeout`, `Internal Server Error`, `Bad Gateway`, `Service Unavailable`, `Gateway Timeout`, `SlowDown`,
 * `ServiceUnavailable`, `InternalError`, `reduce your request rate`, `We encountered an internal error`, `GOAWAY` →
 * s3_unreachable; anything else → s3_refused.
 */
export function s3RefusalOf(text: string): S3RefusalCode {
  const lower = text.toLowerCase();
  for (const [code, words] of WORDS) if (words.some((word) => lower.includes(word))) return code;
  return 's3_refused';
}
