import { describe, expect, it } from 'vitest';
import { isRetryLine, RETRY_WORDS, s3RefusalOf, type S3RefusalCode } from './s3-refusal.ts';

// The texts restic 0.20.0 printed in the probes against `rclone serve s3` 1.76.0 on 127.0.0.1 (old design, section 4,
// P1; design of 4.12.2026, P3 and P4), word for word, without a host name.

describe('s3RefusalOf', () => {
  const probes: [string, S3RefusalCode][] = [
    // P1: the retry line of `cat config` against the S3 server, with each text it showed.
    ['Stat(<config/>) returned error, retrying after …: Stat: The request signature we calculated does not match the signature you provided. Check your key and signing method.', 's3_key_refused'],
    ['Stat(<config/>) returned error, retrying after …: Stat: The Access Key Id you provided does not exist in our records.', 's3_key_refused'],
    ['Stat(<config/>) returned error, retrying after …: Stat: The specified bucket does not exist', 's3_bucket_missing'],
    ['Stat(<config/>) returned error, retrying after …: Stat: dial tcp …: connectex: … verweigerte', 's3_unreachable'],
    // P3 e1: a wrong secret part in [quelle], through rclone: no text of the provider. Since the fix go (review I1) the
    // status with its text is a fault of the provider's service (s3_unreachable); s3RefusalOf never reads a text of a
    // store read through rclone (only the S3 handler and the program, both straight at the store), so P3 e1 meets no
    // sorting here.
    ['Stat(<config/>) returned error, retrying after …: unexpected HTTP response (500): 500 Internal Server Error', 's3_unreachable'],
    ['Fatal: unable to open config file: unexpected HTTP response (500): 500 Internal Server Error', 's3_unreachable'],
    // P3 d: [quelle] without a key.
    ['Stat(<config/>) returned error, retrying after 1m23s: unexpected HTTP response (500)', 's3_refused'],
    // P3 e2: the server of the source is gone.
    ['Fatal: unable to open repository at rclone:quelle:…: error talking HTTP to rclone: … context deadline exceeded', 's3_unreachable'],
    // P4: s3.bucket-lookup=dns against 127.0.0.1 and localhost.
    ['Get "http://bucketa.127.0.0.1:18301/?location=": dial tcp: lookup bucketa.127.0.0.1: no such host', 's3_unreachable'],
    ['Fatal: create repository … lookup bucketc.localhost: no such host', 's3_unreachable'],
    // The other words of the old design, each alone (no probe printed them here).
    ['Stat: NoSuchBucket', 's3_bucket_missing'],
    ['Stat: InvalidAccessKeyId', 's3_key_refused'],
    ['Stat: SignatureDoesNotMatch', 's3_key_refused'],
    ['Stat: read tcp: i/o timeout', 's3_unreachable'],
    ['Stat: connection refused', 's3_unreachable'],
    ['Stat: x509: certificate signed by unknown authority', 's3_unreachable'],
    ['Stat: remote error: tls: handshake failure', 's3_unreachable'],
  ];

  it('every text of the probes has its code', () => {
    for (const [text, code] of probes) expect(s3RefusalOf(text), text).toBe(code);
  });

  it('ignores the case of the words', () => {
    expect(s3RefusalOf('THE SPECIFIED BUCKET DOES NOT EXIST')).toBe('s3_bucket_missing');
    expect(s3RefusalOf('invalidaccesskeyid')).toBe('s3_key_refused');
    expect(s3RefusalOf('DIAL TCP 1.2.3.4:443')).toBe('s3_unreachable');
  });

  it('a missing bucket wins over a network word in the same line', () => {
    expect(s3RefusalOf('Stat: dial tcp 127.0.0.1:1: The specified bucket does not exist')).toBe('s3_bucket_missing');
    expect(s3RefusalOf('NoSuchBucket after i/o timeout')).toBe('s3_bucket_missing');
    // A refused key wins over the network as well (the order of the design).
    expect(s3RefusalOf('dial tcp: SignatureDoesNotMatch')).toBe('s3_key_refused');
    expect(s3RefusalOf('NoSuchBucket, SignatureDoesNotMatch')).toBe('s3_bucket_missing');
  });

  // Review I1: a passing fault of the network or of the provider's service, as restic 0.20.0, Go's net/http and minio-go
  // print it (not seen in a probe here: the words as Go and the S3 protocol write them).
  it('a passing fault of the network or of the provider is s3_unreachable', () => {
    const passing = [
      'Stat: read tcp 192.168.178.20:51234->192.168.178.30:443: read: connection reset by peer',
      'Stat: Get "https://s3.example.test/ub-test-bucket/unraid-backup/config": unexpected EOF',
      'Stat: Get "https://s3.example.test/ub-test-bucket/unraid-backup/config": net/http: TLS handshake timeout',
      'Stat: Get "https://s3.example.test/": net/http: timeout awaiting response headers',
      'Stat: 500 Internal Server Error',
      'Stat: 502 Bad Gateway',
      'Stat: 503 Service Unavailable',
      'Stat: 504 Gateway Timeout',
      'Stat: Internal Server Error',
      'Stat: Bad Gateway',
      'Stat: Service Unavailable',
      'Stat: Gateway Timeout',
      'Stat: SlowDown',
      'Stat: ServiceUnavailable',
      'Stat: InternalError',
      'Stat: Please reduce your request rate.',
      'Stat: We encountered an internal error. Please try again.',
      'Stat: http2: server sent GOAWAY and closed the connection; LastStreamID=1, ErrCode=NO_ERROR, debug=""',
    ];
    for (const text of passing) {
      expect(s3RefusalOf(text), text).toBe('s3_unreachable');
      expect(s3RefusalOf(`Stat(<config/>) returned error, retrying after 1.500312s: ${text}`), text).toBe('s3_unreachable');
    }
  });

  it('a line about the key or the storage area keeps its code beside a word of a passing fault', () => {
    expect(s3RefusalOf('Stat: InvalidAccessKeyId after 503 Service Unavailable')).toBe('s3_key_refused');
    expect(s3RefusalOf('Stat: read: connection reset by peer; SignatureDoesNotMatch')).toBe('s3_key_refused');
    expect(s3RefusalOf('Stat: NoSuchBucket (502 Bad Gateway, SlowDown)')).toBe('s3_bucket_missing');
    expect(s3RefusalOf('Stat: Access Denied. net/http: TLS handshake timeout')).toBe('s3_refused');
    expect(s3RefusalOf('Stat: unexpected EOF, Access Denied')).toBe('s3_refused');
  });

  it('a number in the pause of a retry line is no status of the provider', () => {
    // 1.5003s, 552.330144ms: no bare 500, 502, 503 or 504 counts, only the status with its text.
    expect(s3RefusalOf('Stat(<config/>) returned error, retrying after 552.330144ms: Access Denied.')).toBe('s3_refused');
    expect(s3RefusalOf('Stat(<config/>) returned error, retrying after 1.5003s: Access Denied.')).toBe('s3_refused');
    expect(s3RefusalOf('Stat(<config/>) returned error, retrying after 5.04s: Stat: 403 Forbidden')).toBe('s3_refused');
    expect(s3RefusalOf('Stat(<config/>) returned error, retrying after 1m23s: unexpected HTTP response (500)')).toBe('s3_refused');
  });

  it('an unknown text is s3_refused', () => {
    for (const text of ['', 'Stat: Access Denied', 'Stat: 403 Forbidden', 'unexpected HTTP response (500)', 'irgendetwas']) {
      expect(s3RefusalOf(text), text).toBe('s3_refused');
    }
  });
});

describe('isRetryLine', () => {
  it('knows the words with which restic 0.20.0 announces a retry', () => {
    expect(RETRY_WORDS).toBe('returned error, retrying after');
    expect(isRetryLine('Stat(<config/>) returned error, retrying after 1.2s: Stat: The specified bucket does not exist')).toBe(true);
    expect(isRetryLine('Load(<lock/abc>, 0, 0) returned error, retrying after 720ms: x')).toBe(true);
    for (const line of ['Fatal: unable to open config file: Stat: The specified key does not exist.', 'returned error', '', '{"id":"a"}']) {
      expect(isRetryLine(line), line).toBe(false);
    }
  });
});
