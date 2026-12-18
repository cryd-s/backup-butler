import type { EmergencyFile } from '@api';
import { describe, expect, it } from 'vitest';
import { EMERGENCY_FILE_MAX_BYTES, parseEmergencyFile } from './emergency.ts';

/** The example of task 9, word for word: the file the app writes. */
const APP_FILE =`{"format":"unraid-backup-notfall","version":1,"createdAt":"2026-12-01T10:00:00.000Z","appVersion":"0.1.0","targets":[
 {"name":"Lokale Platte","kind":"local","repoId":"4f8c2d9e1b7a6053c4e8f2a1d9b7c6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9","path":"/mnt/user/backup"},
 {"name":"Storage Box","kind":"storagebox","repoId":"9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5ef","path":"unraid-backup","host":"u123456.your-storagebox.de","port":23,"user":"u123456-sub1","knownHosts":["[u123456.your-storagebox.de]:23 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKxj4EpgfnS+2b3C4/I6RCmu3udIuJYDfOJ6BnJDMODh"]}]}
`;

const EXPECTED: EmergencyFile = {
  format: 'unraid-backup-notfall',
  version: 1,
  createdAt: '2026-12-01T10:00:00.000Z',
  appVersion: '0.1.0',
  targets: [
    { name: 'Lokale Platte', kind: 'local', repoId: '4f8c2d9e1b7a6053c4e8f2a1d9b7c6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9', path: '/mnt/user/backup' },
    {
      name: 'Storage Box',
      kind: 'storagebox',
      repoId: '9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5ef',
      path: 'unraid-backup',
      host: 'u123456.your-storagebox.de',
      port: 23,
      user: 'u123456-sub1',
      knownHosts: ['[u123456.your-storagebox.de]:23 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKxj4EpgfnS+2b3C4/I6RCmu3udIuJYDfOJ6BnJDMODh'],
    },
  ],
};

/** The example with one change made by `edit`. */
function changed(edit: (file: Record<string, unknown> & { targets: Record<string, unknown>[] }) => void): string {
  const file = JSON.parse(APP_FILE) as Record<string, unknown> & { targets: Record<string, unknown>[] };
  edit(file);
  return JSON.stringify(file);
}

describe('parseEmergencyFile', () => {
  it('parses the file the app writes', () => {
    expect(parseEmergencyFile(APP_FILE)).toEqual(EXPECTED);
    // Only the fields of the file: anything else in it is not taken over.
    expect(parseEmergencyFile(changed((file) => {
      file.extra = 'x';
      file.targets[0]!.password = 'geheim';
    }))).toEqual(EXPECTED);
  });

  it('refuses anything else', () => {
    expect(parseEmergencyFile(changed((file) => {
      file.format = 'unraid-backup';
    }))).toBeNull();
    expect(parseEmergencyFile(changed((file) => {
      file.version = 2;
    }))).toBeNull();
    expect(parseEmergencyFile(changed((file) => {
      file.targets[0]!.repoId = '4f8c2d9e';
    }))).toBeNull();
    expect(parseEmergencyFile(changed((file) => {
      file.targets[1]!.knownHosts = '[u123456.your-storagebox.de]:23 ssh-ed25519 AAAA';
    }))).toBeNull();
    // More that is no file of the app.
    expect(parseEmergencyFile('')).toBeNull();
    expect(parseEmergencyFile('kein JSON')).toBeNull();
    expect(parseEmergencyFile('null')).toBeNull();
    expect(parseEmergencyFile('[]')).toBeNull();
    expect(parseEmergencyFile(changed((file) => {
      (file as Record<string, unknown>).targets = {};
    }))).toBeNull();
    expect(parseEmergencyFile(changed((file) => {
      file.targets[0]!.repoId = '4F8C2D9E1B7A6053C4E8F2A1D9B7C6E5F4A3B2C1D0E9F8A7B6C5D4E3F2A1B0C9';
    }))).toBeNull();
    expect(parseEmergencyFile(changed((file) => {
      file.targets[0]!.kind = 'floppy';
    }))).toBeNull();
    expect(parseEmergencyFile(changed((file) => {
      delete file.targets[0]!.path;
    }))).toBeNull();
    expect(parseEmergencyFile(changed((file) => {
      file.targets[0]!.name = '';
    }))).toBeNull();
    expect(parseEmergencyFile(changed((file) => {
      file.targets[0]!.name = 'a\nb';
    }))).toBeNull();
    expect(parseEmergencyFile(changed((file) => {
      file.targets[1]!.port = 70_000;
    }))).toBeNull();
    expect(parseEmergencyFile(changed((file) => {
      delete file.targets[1]!.host;
    }))).toBeNull();
    expect(parseEmergencyFile(changed((file) => {
      file.targets[1]!.knownHosts = [42];
    }))).toBeNull();
    expect(parseEmergencyFile(changed((file) => {
      delete file.createdAt;
    }))).toBeNull();
  });

  it('bounds host, user, path and the host key lines as the program does', () => {
    const remote = (edit: (target: Record<string, unknown>) => void) => parseEmergencyFile(changed((file) => edit(file.targets[1]!)));
    const local = (edit: (target: Record<string, unknown>) => void) => parseEmergencyFile(changed((file) => edit(file.targets[0]!)));
    // At the limits: still a file of the app.
    expect(remote((target) => {
      target.knownHosts = Array.from({ length: 16 }, () => 'h'.repeat(2048));
      target.user = 'u'.repeat(64);
      target.path = 'p'.repeat(1024);
      target.host = 'a'.repeat(1024);
    })).not.toBeNull();
    expect(local((target) => {
      target.path = '/'.repeat(1024);
    })).not.toBeNull();
    // Beyond them, or with a control character: none.
    expect(remote((target) => {
      target.knownHosts = Array.from({ length: 17 }, () => 'h');
    })).toBeNull();
    expect(remote((target) => {
      target.knownHosts = ['h'.repeat(2049)];
    })).toBeNull();
    expect(remote((target) => {
      target.knownHosts = [];
    })).toBeNull();
    expect(remote((target) => {
      target.knownHosts = ['[host]:23 ssh-ed25519 AAAA\nzweite Zeile'];
    })).toBeNull();
    expect(remote((target) => {
      target.user = 'u'.repeat(65);
    })).toBeNull();
    expect(remote((target) => {
      target.user = 'zwei Wörter';
    })).toBeNull();
    expect(remote((target) => {
      target.user = '"quoted';
    })).toBeNull();
    expect(remote((target) => {
      target.host = '-oProxyCommand=x';
    })).toBeNull();
    expect(remote((target) => {
      target.host = 'host name';
    })).toBeNull();
    expect(remote((target) => {
      target.host = 'a'.repeat(1025);
    })).toBeNull();
    expect(remote((target) => {
      target.path = '';
    })).toBeNull();
    expect(remote((target) => {
      target.path = 'p'.repeat(1025);
    })).toBeNull();
    expect(remote((target) => {
      target.path = 'a\u0007b';
    })).toBeNull();
    expect(local((target) => {
      target.path = `/mnt/${'x'.repeat(1_000_000)}`;
    })).toBeNull();
    expect(local((target) => {
      target.path = '/mnt/user/backup\nNoch ein Satz';
    })).toBeNull();
  });

  it('takes over client id and secret of a Google Drive target only', () => {
    // Made-up values, shaped like Google's but shorter on purpose.
    const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com';
    const CLIENT_SECRET = 'GOCSPX-MadeUp-Secret-0005';
    const GDRIVE = {
      name: 'Google Drive', kind: 'gdrive', repoId: '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809', path: 'Unraid-Backup',
      clientId: CLIENT_ID, clientSecret: CLIENT_SECRET,
    };
    const withTarget = (target: Record<string, unknown>) => parseEmergencyFile(changed((file) => {
      file.targets.push(target);
    }));
    // A Google Drive target with both: taken over, and nothing else of it.
    expect(withTarget({ ...GDRIVE, token: '{"access_token":"geheim-erfunden"}' })?.targets[2]).toEqual(GDRIVE);
    // At the bounds of the secret: 10 and 100 visible ASCII characters.
    expect(withTarget({ ...GDRIVE, clientSecret: '!'.repeat(10) })?.targets[2]?.clientSecret).toBe('!'.repeat(10));
    expect(withTarget({ ...GDRIVE, clientSecret: '~'.repeat(100) })?.targets[2]?.clientSecret).toBe('~'.repeat(100));
    // A Google Drive target that names neither: taken over without them (he types them in).
    const bare = { name: GDRIVE.name, kind: GDRIVE.kind, repoId: GDRIVE.repoId, path: GDRIVE.path };
    expect(withTarget(bare)?.targets[2]).toEqual(bare);

    // Another kind that names them: the fields fall away (they belong to Google Drive only), also in a wrong form.
    const ONEDRIVE = { name: 'OneDrive', kind: 'onedrive', repoId: GDRIVE.repoId, path: 'Unraid-Backup' };
    expect(withTarget({ ...ONEDRIVE, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })?.targets[2]).toEqual(ONEDRIVE);
    expect(withTarget({ ...ONEDRIVE, clientId: 'kein Client', clientSecret: 42 })?.targets[2]).toEqual(ONEDRIVE);
    expect(parseEmergencyFile(changed((file) => {
      file.targets[0]!.clientSecret = CLIENT_SECRET;
    }))).toEqual(EXPECTED);

    // A client id or a secret of Google Drive without its form: no file of the app at all.
    for (const clientId of [
      '123456789012-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com.example.org',
      '123456789012-ABCDEFGHIJKLMNOPQRSTUVWXYZ.apps.googleusercontent.com',
      ' 123456789012-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com',
      'abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com',
      '',
      42,
      null,
    ]) {
      expect(withTarget({ ...GDRIVE, clientId })).toBeNull();
    }
    for (const clientSecret of ['!'.repeat(9), '~'.repeat(101), 'GOCSPX-mit Leerzeichen', 'GOCSPX-Zeile\nzwei', 'GOCSPX-\u00e4\u00f6\u00fc\u00df1234', '', 42, null]) {
      expect(withTarget({ ...GDRIVE, clientSecret })).toBeNull();
    }
  });

  // The twin of the server's rules (server/src/targets/s3-input.ts, s3BucketOk and s3RegionOk): the same examples as
  // in server/src/targets/s3-input.test.ts, word for word.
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
  /** An S3 target as handler.emergency writes it: `{ name, kind, repoId, path, host: endpoint, bucket, region, bucketLookup }`. */
  const S3 = {
    name: 'Hetzner Object Storage', kind: 's3', repoId: '2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a', path: 'unraid-backup',
    host: 'fsn1.your-objectstorage.com', bucket: 'mein-speicher', region: 'fsn1', bucketLookup: 'dns',
  };
  const withS3 = (target: Record<string, unknown>) => parseEmergencyFile(changed((file) => {
    file.targets.push(target);
  }));

  it('an s3 entry as the app writes it keeps bucket, region and bucketLookup', () => {
    expect(withS3(S3)?.targets[2]).toEqual(S3);
    // Another provider: an address with a port, a bucket with capitals, restic's addressing.
    const other = { ...S3, name: 'S3', host: 's3.example.test:9000', bucket: 'Mein.Speicher-1', region: 'us-east-1', bucketLookup: 'auto' };
    expect(withS3(other)?.targets[2]).toEqual(other);
    // Never a key, whatever the file holds; nor a field of another kind.
    const read = withS3({ ...S3, accessKeyId: 'UBTESTKENNUNG0000001', secretAccessKey: 'ub-test-s3-geheim-0123456789abcdefghijklmnop', clientId: 'x' });
    expect(read?.targets[2]).toEqual(S3);
    expect(JSON.stringify(read)).not.toMatch(/UBTESTKENNUNG|ub-test-s3-geheim/);
    // An entry of an S3 target without them: taken over without them (they are then typed).
    const bare = { name: S3.name, kind: 's3', repoId: S3.repoId, path: S3.path, host: S3.host };
    expect(withS3(bare)?.targets[2]).toEqual(bare);
    // The three fields belong to an S3 target only: another kind's fall away.
    expect(parseEmergencyFile(changed((file) => {
      Object.assign(file.targets[0]!, { bucket: 'mein-speicher', region: 'fsn1', bucketLookup: 'dns' });
    }))).toEqual(EXPECTED);
    // The examples of the server's table: with 'auto' any case, with 'dns' (the bucket in the host name) lower case only.
    for (const [bucket, any, lower] of BUCKETS) {
      expect(withS3({ ...S3, bucketLookup: 'auto', bucket }) !== null, `auto ${bucket}`).toBe(any);
      expect(withS3({ ...S3, bucketLookup: 'dns', bucket }) !== null, `dns ${bucket}`).toBe(lower);
    }
    for (const [region, ok] of REGIONS) expect(withS3({ ...S3, region }) !== null, `region ${region}`).toBe(ok);
  });

  it('an s3 entry with a bad bucket, region or bucketLookup is dropped', () => {
    // As with any other field of the wrong form: the file is no file of the app.
    for (const bad of [
      { bucket: 'ab' }, { bucket: 'Backup' }, { bucket: 42 }, { bucket: null },
      { region: 'EU' }, { region: '' }, { region: 1 },
      { bucketLookup: 'path' }, { bucketLookup: 'DNS' }, { bucketLookup: true }, { bucketLookup: null },
      { host: 'https://fsn1.your-objectstorage.com' },
    ]) {
      expect(withS3({ ...S3, ...bad }), JSON.stringify(bad)).toBeNull();
    }
    expect(withS3(S3)).not.toBeNull();
  });

  it('reads no file larger than the limit', () => {
    const padded = APP_FILE.replace('"appVersion"', `"pad":"${'x'.repeat(EMERGENCY_FILE_MAX_BYTES)}","appVersion"`);
    expect(parseEmergencyFile(padded)).toBeNull();
    expect(EMERGENCY_FILE_MAX_BYTES).toBeGreaterThan(APP_FILE.length * 100);
  });
});
