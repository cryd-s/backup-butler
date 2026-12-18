import { describe, expect, it } from 'vitest';
import {
  parseS3Input, s3BucketOk, s3Defaults, s3EndpointOk, s3KeyOk, s3PathOk, s3RegionOk, type S3Input,
} from './s3-input.ts';
import { TargetError, type TargetErrorField } from './service.ts';

// The input of an S3 store (old design, section 4 „Eingabe" and the table of the providers; design of 4.12.2026, SD7,
// SD12). Made-up keys only.

const ID = 'UBTESTKENNUNG0000001';
const SECRET = 'ub-test-s3-geheim-0123456789abcdefghijklmnop';

function body(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { kind: 's3', name: 'Mein S3', provider: 'other', endpoint: 's3.example.test', bucket: 'backup', accessKeyId: ID, secretAccessKey: SECRET, path: 'unraid-backup', uploadLimitMbit: null, ...over };
}

/** The field of the TargetError `parse` throws; fails when it throws something else or nothing. */
function refusedAt(input: unknown): TargetErrorField | undefined {
  try {
    parseS3Input(input);
  } catch (err) {
    expect(err).toBeInstanceOf(TargetError);
    expect((err as TargetError).code).toBe('invalid_input');
    return (err as TargetError).field;
  }
  throw new Error('parseS3Input took the input');
}

describe('parseS3Input', () => {
  it('hetzner: the endpoint and the region come from the location, addressing dns', () => {
    for (const location of ['fsn1', 'nbg1', 'hel1'] as const) {
      const input = parseS3Input(body({ provider: 'hetzner', location, endpoint: undefined }));
      expect(input).toEqual({
        kind: 's3', name: 'Mein S3', provider: 'hetzner', location, endpoint: `${location}.your-objectstorage.com`, region: location,
        bucketLookup: 'dns', bucket: 'backup', accessKeyId: ID, secretAccessKey: SECRET, path: 'unraid-backup', uploadLimitMbit: null,
      });
    }
    // A given endpoint and region are ignored: only the location counts.
    const ignored = parseS3Input(body({ provider: 'hetzner', location: 'nbg1', endpoint: 'evil.example.test', region: 'eu-central-1' }));
    expect(ignored).toMatchObject({ endpoint: 'nbg1.your-objectstorage.com', region: 'nbg1', bucketLookup: 'dns', location: 'nbg1' });
    // Even an endpoint that would be refused elsewhere.
    expect(parseS3Input(body({ provider: 'hetzner', location: 'hel1', endpoint: 'https://x/y' })).endpoint).toBe('hel1.your-objectstorage.com');
    for (const location of [undefined, null, '', 'FSN1', 'fra1', ' fsn1x', 1]) {
      expect(refusedAt(body({ provider: 'hetzner', location })), String(location)).toBe('location');
    }
  });

  it('b2: the region comes from the endpoint; an endpoint of another provider is refused at endpoint', () => {
    const input = parseS3Input(body({ provider: 'b2', endpoint: 's3.eu-central-003.backblazeb2.com', region: 'us-west-1', location: 'fsn1' }));
    expect(input).toMatchObject({
      provider: 'b2', location: null, endpoint: 's3.eu-central-003.backblazeb2.com', region: 'eu-central-003', bucketLookup: 'auto',
    });
    // Trimmed and in lower case.
    expect(parseS3Input(body({ provider: 'b2', endpoint: '  S3.US-West-004.Backblazeb2.com ' }))).toMatchObject({
      endpoint: 's3.us-west-004.backblazeb2.com', region: 'us-west-004',
    });
    for (const endpoint of [
      'fsn1.your-objectstorage.com', 's3.wasabisys.com', 's3.example.test', 'backblazeb2.com', 's3.backblazeb2.com',
      's3.eu-central-003.backblazeb2.com:443', 'https://s3.eu-central-003.backblazeb2.com', 'x.s3.eu-central-003.backblazeb2.com', '', undefined,
    ]) {
      expect(refusedAt(body({ provider: 'b2', endpoint })), String(endpoint)).toBe('endpoint');
    }
  });

  it('wasabi: us-east-1 for s3.wasabisys.com, else the region of the endpoint', () => {
    expect(parseS3Input(body({ provider: 'wasabi', endpoint: 's3.wasabisys.com', region: 'eu-west-9' }))).toMatchObject({
      provider: 'wasabi', location: null, endpoint: 's3.wasabisys.com', region: 'us-east-1', bucketLookup: 'auto',
    });
    expect(parseS3Input(body({ provider: 'wasabi', endpoint: 's3.eu-central-2.wasabisys.com' }))).toMatchObject({
      endpoint: 's3.eu-central-2.wasabisys.com', region: 'eu-central-2', bucketLookup: 'auto',
    });
    for (const endpoint of ['s3.eu-central-003.backblazeb2.com', 'wasabisys.com', 'x.wasabisys.com', 's3.a.b.wasabisys.com', 's3.wasabisys.com:443', '']) {
      expect(refusedAt(body({ provider: 'wasabi', endpoint })), endpoint).toBe('endpoint');
    }
  });

  it('other: the typed region or us-east-1, addressing auto, a port is kept', () => {
    expect(parseS3Input(body({ endpoint: 's3.example.test' }))).toMatchObject({
      provider: 'other', location: null, endpoint: 's3.example.test', region: 'us-east-1', bucketLookup: 'auto',
    });
    for (const region of [undefined, null, '', '  ']) {
      expect(parseS3Input(body({ region })).region, String(region)).toBe('us-east-1');
    }
    expect(parseS3Input(body({ region: ' eu-central-1 ' })).region).toBe('eu-central-1');
    expect(parseS3Input(body({ endpoint: '127.0.0.1:9000', location: 'fsn1' }))).toMatchObject({ endpoint: '127.0.0.1:9000', location: null });
    expect(parseS3Input(body({ endpoint: 'Minio.Example.Test:65535' })).endpoint).toBe('minio.example.test:65535');
    // Even an address of Hetzner stays at auto with „Anderer Anbieter".
    expect(parseS3Input(body({ endpoint: 'fsn1.your-objectstorage.com' }))).toMatchObject({ region: 'us-east-1', bucketLookup: 'auto' });
    for (const region of ['EU-CENTRAL-1', 'eu_central_1', 'eu central', 'a'.repeat(41), 'eu.central', 5]) {
      expect(refusedAt(body({ region })), String(region)).toBe('region');
    }
    for (const port of ['0', '65536', '080', '', 'x', '-1']) {
      expect(refusedAt(body({ endpoint: `s3.example.test:${port}` })), port).toBe('endpoint');
    }
  });

  it('a scheme, a path, a space or a leading dash in the endpoint is refused at endpoint', () => {
    for (const endpoint of [
      'https://s3.example.test', 'http://s3.example.test', 's3://bucket', 's3.example.test/bucket', 's3.example.test/', 's3.exa mple.test',
      '-s3.example.test', 's3.-example.test', 's3..example.test', 's3.example.test.', 's3_example.test', '[::1]:9000', 'user@s3.example.test',
      `${'a'.repeat(250)}.test`, 's3.exam\tple.test', 42, null,
    ]) {
      expect(refusedAt(body({ endpoint })), JSON.stringify(endpoint)).toBe('endpoint');
    }
  });

  it('the bucket rules, lower case only at hetzner', () => {
    for (const bucket of ['abc', 'backup', 'Backup-2026', 'my.bucket.1', 'a'.repeat(63), '0b0']) {
      expect(parseS3Input(body({ bucket })).bucket, bucket).toBe(bucket);
    }
    expect(parseS3Input(body({ bucket: ' backup ' })).bucket).toBe('backup');
    for (const bucket of ['ab', 'a'.repeat(64), '-backup', 'backup-', '.backup', 'backup.', 'back_up', 'back up', 'bäckup', 'back/up', '', undefined, 3]) {
      expect(refusedAt(body({ bucket })), String(bucket)).toBe('bucket');
    }
    expect(parseS3Input(body({ provider: 'hetzner', location: 'fsn1', bucket: 'backup-2026' })).bucket).toBe('backup-2026');
    expect(refusedAt(body({ provider: 'hetzner', location: 'fsn1', bucket: 'Backup' }))).toBe('bucket');
    expect(parseS3Input(body({ provider: 'b2', endpoint: 's3.us-west-004.backblazeb2.com', bucket: 'Backup' })).bucket).toBe('Backup');
  });

  it('a key beginning with a quote or a backtick is refused at its field', () => {
    for (const first of ['"', "'", '`']) {
      expect(refusedAt(body({ accessKeyId: `${first}${ID}` })), first).toBe('accessKeyId');
      expect(refusedAt(body({ secretAccessKey: `${first}${SECRET}` })), first).toBe('secretAccessKey');
    }
    // Inside the key they are taken (Probe Q: rclone keeps them as they are).
    expect(parseS3Input(body({ secretAccessKey: 'ab"c\'d`e#;=+/' })).secretAccessKey).toBe('ab"c\'d`e#;=+/');
    expect(parseS3Input(body({ accessKeyId: '#AKID+/=' })).accessKeyId).toBe('#AKID+/=');
  });

  it('a key with a space, a control character, or too long is refused at its field', () => {
    const bad = ['', ' ', `${ID} `, ` ${ID}`, 'AK ID', 'AK\tID', 'AK\nID', 'AK\u0000ID', 'AK\u007fID', 'AKÄID', 'AK ID', undefined, null, 7];
    for (const accessKeyId of [...bad, 'A'.repeat(129)]) {
      expect(refusedAt(body({ accessKeyId })), JSON.stringify(accessKeyId)).toBe('accessKeyId');
    }
    for (const secretAccessKey of [...bad, 's'.repeat(257)]) {
      expect(refusedAt(body({ secretAccessKey })), JSON.stringify(secretAccessKey)).toBe('secretAccessKey');
    }
    expect(parseS3Input(body({ accessKeyId: 'A'.repeat(128), secretAccessKey: 's'.repeat(256) }))).toMatchObject({
      accessKeyId: 'A'.repeat(128), secretAccessKey: 's'.repeat(256),
    });
  });

  it("the name defaults to the provider's", () => {
    const named = (provider: string, name: unknown): string => {
      const extra = provider === 'hetzner' ? { location: 'fsn1' } : provider === 'b2' ? { endpoint: 's3.us-west-004.backblazeb2.com' }
        : provider === 'wasabi' ? { endpoint: 's3.wasabisys.com' } : {};
      return parseS3Input(body({ provider, name, ...extra })).name;
    };
    const defaults = { hetzner: 'Hetzner Object Storage', b2: 'Backblaze B2', wasabi: 'Wasabi', other: 'S3' };
    for (const [provider, name] of Object.entries(defaults)) {
      for (const missing of [undefined, null, '', '   ']) expect(named(provider, missing), `${provider} ${String(missing)}`).toBe(name);
    }
    expect(named('other', '  Mein Speicher  ')).toBe('Mein Speicher');
    expect(named('other', 'Verbindungstest')).toBe('Verbindungstest');
    expect(refusedAt(body({ name: 'n'.repeat(41) }))).toBe('name');
    expect(refusedAt(body({ name: 5 }))).toBe('name');
  });

  it('a cleaned input passes again unchanged', () => {
    const cleaned: S3Input[] = [
      parseS3Input(body({ provider: 'hetzner', location: 'fsn1', endpoint: undefined, uploadLimitMbit: 20 })),
      parseS3Input(body({ provider: 'b2', endpoint: 'S3.EU-CENTRAL-003.backblazeb2.com', path: '/a/b/' })),
      parseS3Input(body({ provider: 'wasabi', endpoint: 's3.wasabisys.com', name: '' })),
      parseS3Input(body({ provider: 'wasabi', endpoint: 's3.ap-northeast-1.wasabisys.com' })),
      parseS3Input(body({ provider: 'other', endpoint: '127.0.0.1:9000', region: 'garage', path: undefined })),
      parseS3Input(body({ provider: 'other', endpoint: 's3.example.test' })),
    ];
    for (const input of cleaned) expect(parseS3Input(input), input.provider).toEqual(input);
    expect(cleaned.map((input) => input.provider)).toEqual(['hetzner', 'b2', 'wasabi', 'wasabi', 'other', 'other']);
  });

  it('takes the folder as the SFTP targets do, and the upload limit', () => {
    expect(parseS3Input(body({ path: undefined })).path).toBe('unraid-backup');
    expect(parseS3Input(body({ path: '  ' })).path).toBe('unraid-backup');
    expect(parseS3Input(body({ path: '/server/backup/' })).path).toBe('server/backup');
    for (const path of ['a//b', 'a/../b', './a', 'a\\b', 'a\u0001b', 'x'.repeat(1025), 5]) {
      expect(refusedAt(body({ path })), JSON.stringify(path)).toBe('path');
    }
    // Review M2: restic reads an s3: location as a URL (# and ? cut it off, % is decoded or fails), rclone takes the
    // folder as it is: the two would name different places.
    for (const path of ['backup#2', 'a?b', 'a%41', 'a%zz', '/x/y#/', 'a/b?c=d']) {
      expect(refusedAt(body({ path })), path).toBe('path');
      expect(s3PathOk(path.replace(/^\//, '').replace(/\/$/, '')), path).toBe(false);
    }
    for (const path of ['unraid-backup', 'a/b-c_d.e']) {
      expect(parseS3Input(body({ path })).path, path).toBe(path);
      expect(s3PathOk(path), path).toBe(true);
    }
    expect(parseS3Input(body({ uploadLimitMbit: 50 })).uploadLimitMbit).toBe(50);
    expect(parseS3Input(body({ uploadLimitMbit: undefined })).uploadLimitMbit).toBeNull();
    for (const uploadLimitMbit of [0, -1, 1.5, 10_001, '50']) {
      expect(refusedAt(body({ uploadLimitMbit })), String(uploadLimitMbit)).toBe('uploadLimitMbit');
    }
  });

  it('checks the fields in the order of the design, after kind and provider', () => {
    expect(refusedAt(null)).toBe('kind');
    expect(refusedAt([])).toBe('kind');
    expect(refusedAt(body({ kind: 'nas' }))).toBe('kind');
    for (const provider of [undefined, 'aws', 'Hetzner', 1]) expect(refusedAt(body({ provider })), String(provider)).toBe('provider');
    const allBad = { endpoint: 'https://x', region: 'X', bucket: 'x', accessKeyId: '', secretAccessKey: '', path: 'a//b', uploadLimitMbit: 0, name: 5 };
    const order: TargetErrorField[] = ['endpoint', 'region', 'bucket', 'accessKeyId', 'secretAccessKey', 'path', 'uploadLimitMbit', 'name'];
    let bad: Record<string, unknown> = body(allBad);
    for (const field of order) {
      expect(refusedAt(bad)).toBe(field);
      bad = { ...bad, [field]: body()[field] ?? undefined };
    }
    expect(refusedAt(body({ provider: 'hetzner', location: 'x', bucket: 'x' }))).toBe('location');
  });

  it('no error of the parse names a value of the body', () => {
    const secrets = ['UBTESTKENNUNGGEHEIM', 'ub-test-geheim-wert-0123', 'geheimer-name', 'geheimes-ziel.example.test'];
    const bodies: unknown[] = [
      body({ kind: secrets[0] }),
      body({ provider: secrets[1] }),
      body({ provider: 'hetzner', location: secrets[2] }),
      body({ endpoint: `https://${secrets[3]}` }),
      body({ region: secrets[0] }),
      body({ bucket: `${secrets[1]}_` }),
      body({ accessKeyId: `${secrets[0]} ` }),
      body({ accessKeyId: secrets[0], secretAccessKey: `"${secrets[1]}` }),
      body({ accessKeyId: secrets[0], secretAccessKey: secrets[1], path: `${secrets[2]}//x` }),
      body({ accessKeyId: secrets[0], secretAccessKey: secrets[1], uploadLimitMbit: secrets[2] }),
      body({ accessKeyId: secrets[0], secretAccessKey: secrets[1], name: `${secrets[2]}${'x'.repeat(40)}` }),
    ];
    for (const input of bodies) {
      let error: unknown;
      try {
        parseS3Input(input);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(TargetError);
      const shown = `${String(error)} ${(error as Error).stack ?? ''} ${JSON.stringify(error)}`;
      for (const secret of secrets) expect(shown).not.toContain(secret);
      expect(shown).not.toContain(SECRET);
      expect(shown).not.toContain(ID);
    }
  });
});

describe('s3Defaults', () => {
  it('s3Defaults gives region and addressing from the endpoint alone', () => {
    expect(s3Defaults('fsn1.your-objectstorage.com')).toEqual({ region: 'fsn1', bucketLookup: 'dns' });
    expect(s3Defaults('HEL1.Your-ObjectStorage.com')).toEqual({ region: 'hel1', bucketLookup: 'dns' });
    expect(s3Defaults('s3.eu-central-003.backblazeb2.com')).toEqual({ region: 'eu-central-003', bucketLookup: 'auto' });
    expect(s3Defaults('s3.wasabisys.com')).toEqual({ region: 'us-east-1', bucketLookup: 'auto' });
    expect(s3Defaults('S3.EU-Central-2.Wasabisys.com')).toEqual({ region: 'eu-central-2', bucketLookup: 'auto' });
    for (const endpoint of ['s3.example.test', '127.0.0.1:9000', 'minio.lan:9000', '', 'your-objectstorage.com', 'x.backblazeb2.com']) {
      expect(s3Defaults(endpoint), endpoint).toEqual({ region: 'us-east-1', bucketLookup: 'auto' });
    }
  });

  it('gives what the parse writes for the same endpoint', () => {
    const hetzner = parseS3Input(body({ provider: 'hetzner', location: 'nbg1' }));
    const b2 = parseS3Input(body({ provider: 'b2', endpoint: 's3.us-west-004.backblazeb2.com' }));
    const wasabi = parseS3Input(body({ provider: 'wasabi', endpoint: 's3.eu-central-1.wasabisys.com' }));
    const other = parseS3Input(body({ provider: 'other', endpoint: 's3.example.test' }));
    for (const input of [hetzner, b2, wasabi, other]) {
      expect(s3Defaults(input.endpoint), input.provider).toEqual({ region: input.region, bucketLookup: input.bucketLookup });
    }
  });
});

describe('the single rules', () => {
  it('s3EndpointOk: a name or an IPv4 with an optional port, no scheme, no leading dash', () => {
    for (const ok of ['s3.example.test', 'S3.Example.Test', '127.0.0.1', '127.0.0.1:9000', 'localhost', 'a:1', 'a:65535']) {
      expect(s3EndpointOk(ok), ok).toBe(true);
    }
    for (const bad of ['', 'https://a', 'a/b', 'a b', '-a', 'a:', 'a:0', 'a:65536', 'a:01', ':9000', 'a_b', '[::1]', ' a']) {
      expect(s3EndpointOk(bad), bad).toBe(false);
    }
  });

  it('s3KeyOk: 1 to max visible ASCII characters, no space, not beginning with a quote or a backtick', () => {
    expect(s3KeyOk('A', 128)).toBe(true);
    expect(s3KeyOk('A'.repeat(128), 128)).toBe(true);
    expect(s3KeyOk('A'.repeat(129), 128)).toBe(false);
    expect(s3KeyOk('s'.repeat(256), 256)).toBe(true);
    expect(s3KeyOk('s'.repeat(257), 256)).toBe(false);
    for (const bad of ['', 'a b', '"a', "'a", '`a', 'a\u0000', 'ä']) expect(s3KeyOk(bad, 256), JSON.stringify(bad)).toBe(false);
    expect(s3KeyOk('a"\'`!~', 256)).toBe(true);
  });

  // The page keeps a twin of these rules (web/src/program/emergency.ts): the same examples stand in its test.
  const BUCKETS: [string, boolean, boolean][] = [
    // [bucket, ok with lowerOnly false, ok with lowerOnly true]
    ['abc', true, true],
    ['backup-2026', true, true],
    ['my.bucket.1', true, true],
    ['0b0', true, true],
    ['a'.repeat(63), true, true],
    ['Backup', true, false],
    ['ab', false, false],
    ['a'.repeat(64), false, false],
    ['-backup', false, false],
    ['backup-', false, false],
    ['.backup', false, false],
    ['backup.', false, false],
    ['back_up', false, false],
    ['back up', false, false],
    ['bäckup', false, false],
    ['', false, false],
  ];
  const REGIONS: [string, boolean][] = [
    ['us-east-1', true],
    ['fsn1', true],
    ['eu-central-003', true],
    ['garage', true],
    ['a'.repeat(40), true],
    ['', false],
    ['a'.repeat(41), false],
    ['EU-CENTRAL-1', false],
    ['eu_central_1', false],
    ['eu central', false],
    ['eu.central', false],
  ];

  it('s3BucketOk and s3RegionOk take the examples of the table', () => {
    for (const [bucket, any, lower] of BUCKETS) {
      expect(s3BucketOk(bucket, false), bucket).toBe(any);
      expect(s3BucketOk(bucket, true), bucket).toBe(lower);
    }
    for (const [region, ok] of REGIONS) expect(s3RegionOk(region), region).toBe(ok);
  });
});
