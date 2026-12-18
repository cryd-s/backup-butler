import { describe, expect, it } from 'vitest';
import {
  CONFIG_KEYS, type GoogleDriveSection, keptConfig, networkEnv, type OneDriveEndpoints, type OneDriveSection, parseConfig, REMOTE, renderConfig, type SftpSection,
  type SmbSection,
  withClientSecret,
} from './config.ts';

describe('renderConfig', () => {
  const withPassword: SftpSection = {
    type: 'sftp', host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1',
    knownHostsFile: '/config/secrets/targets/t1/known_hosts', obscuredPass: 'Zr2bT1vQd8a7hM',
  };

  it('renders an sftp section with password and reads it back', () => {
    const text = renderConfig({ [REMOTE]: withPassword });
    expect(REMOTE).toBe('ziel');
    expect(text).toBe([
      '[ziel]',
      'type = sftp',
      'host = u123456.your-storagebox.de',
      'user = u123456-sub1',
      'port = 23',
      'pass = Zr2bT1vQd8a7hM',
      'known_hosts_file = /config/secrets/targets/t1/known_hosts',
      'shell_type = unix',
      'md5sum_command = none',
      'sha1sum_command = none',
      '',
    ].join('\n'));
    expect(parseConfig(text)).toEqual({
      ziel: {
        type: 'sftp', host: 'u123456.your-storagebox.de', user: 'u123456-sub1', port: '23', pass: 'Zr2bT1vQd8a7hM',
        known_hosts_file: '/config/secrets/targets/t1/known_hosts', shell_type: 'unix', md5sum_command: 'none', sha1sum_command: 'none',
      },
    });
  });

  it('renders a key section without pass', () => {
    const text = renderConfig({
      quelle: { type: 'sftp', host: 'nas.lan', port: 22, user: 'backup', knownHostsFile: '/k/known_hosts', keyFile: '/k/ssh-key' },
      [REMOTE]: withPassword,
    });
    const sections = parseConfig(text);
    expect(Object.keys(sections)).toEqual(['quelle', 'ziel']);
    expect(sections.quelle).toEqual({
      type: 'sftp', host: 'nas.lan', user: 'backup', port: '22', key_file: '/k/ssh-key', known_hosts_file: '/k/known_hosts',
      shell_type: 'unix', md5sum_command: 'none', sha1sum_command: 'none',
    });
    expect(text).not.toMatch(/^\[quelle\][^[]*pass =/m);
    expect(sections.ziel!.pass).toBe('Zr2bT1vQd8a7hM');
  });

  it.each([
    ['host', { host: 'a\nb' }],
    ['user', { user: 'u\r' }],
    ['knownHostsFile', { knownHostsFile: '/k\n[ziel]' }],
    ['keyFile', { keyFile: '/k\nx' }],
    ['obscuredPass', { obscuredPass: 'a\u2028b\nc' }],
  ] as const)('refuses a value with a line break: %s', (_name, change) => {
    expect(() => renderConfig({ [REMOTE]: { ...withPassword, ...change } })).toThrow(TypeError);
  });

  it.each([
    ['a port that is no port', { port: 0 }],
    ['a port that is no whole number', { port: 22.5 }],
    ['an empty host', { host: '' }],
  ] as const)('refuses %s', (_name, change) => {
    expect(() => renderConfig({ [REMOTE]: { ...withPassword, ...change } })).toThrow(TypeError);
  });

  it.each(['', 'a b', 'x]', 'z\n'])('refuses the section name %j', (name) => {
    expect(() => renderConfig({ [name]: withPassword })).toThrow(TypeError);
  });
});

describe('renderConfig for OneDrive', () => {
  // Made up, in the form rclone writes them.
  const TOKEN = '{"access_token":"made-up-ACCESS/OneDrive-0001","token_type":"Bearer","refresh_token":"made-up-REFRESH.OneDrive-0001","expiry":"2026-12-02T03:00:00Z"}';
  const section: OneDriveSection = { type: 'onedrive', token: '{"access_token":"A"}', driveId: 'abc123', driveType: 'personal' };
  const endpoints: OneDriveEndpoints = {
    authUrl: 'http://127.0.0.1:50001/authorize', tokenUrl: 'http://127.0.0.1:50001/token', apiUrl: 'http://127.0.0.1:50001/_api',
  };

  it('renders exactly the keys of a OneDrive target, and the endpoints only when given', () => {
    const lines = [
      '[ziel]',
      'type = onedrive',
      'token = {"access_token":"A"}',
      'drive_id = abc123',
      'drive_type = personal',
      'disable_site_permission = true',
      'hard_delete = true',
    ];
    expect(renderConfig({ [REMOTE]: section })).toBe(`${lines.join('\n')}\n`);
    expect(renderConfig({ [REMOTE]: { ...section, endpoints } })).toBe(`${[
      ...lines,
      'auth_url = http://127.0.0.1:50001/authorize',
      'token_url = http://127.0.0.1:50001/token',
      'tenant_url = http://127.0.0.1:50001/_api',
      'tenant_api_version = v2.0',
    ].join('\n')}\n`);
    // Without a drive (before rclone's own questions found it): no drive_id, no drive_type.
    expect(renderConfig({ [REMOTE]: { type: 'onedrive', token: TOKEN } })).toBe(
      ['[ziel]', 'type = onedrive', `token = ${TOKEN}`, 'disable_site_permission = true', 'hard_delete = true', ''].join('\n'),
    );
    expect(parseConfig(renderConfig({ [REMOTE]: { ...section, token: TOKEN } })).ziel!.token).toBe(TOKEN);
    // Next to a Storage Box in one file.
    const both = parseConfig(renderConfig({
      quelle: { type: 'sftp', host: 'nas.lan', port: 22, user: 'backup', knownHostsFile: '/k/known_hosts', keyFile: '/k/ssh-key' },
      [REMOTE]: section,
    }));
    expect(Object.keys(both)).toEqual(['quelle', 'ziel']);
    expect(both.ziel!.type).toBe('onedrive');
  });

  it('renders no endpoint unless one is given', () => {
    for (const given of [undefined, null]) {
      const text = renderConfig({ [REMOTE]: { ...section, endpoints: given } });
      for (const key of ['auth_url', 'token_url', 'tenant_url', 'tenant_api_version']) expect(text).not.toContain(key);
    }
  });

  it('refuses a token with a line break or one that is no JSON object', () => {
    for (const token of ['{"a":1}\n', 'x', '[1]', '', '"text"', 'null', ' {"a":1}', `${TOKEN}\r`, '{"a":"\u2028"}']) {
      let thrown: unknown = null;
      try {
        renderConfig({ [REMOTE]: { ...section, token } });
      } catch (err) {
        thrown = err;
      }
      expect(thrown, JSON.stringify(token)).toBeInstanceOf(TypeError);
      const message = (thrown as Error).message;
      if (token.trim().length > 3) expect(message).not.toContain(token.trim());
    }
    // JSON.parse quotes its input in its own message; the message here names the key only.
    const broken = TOKEN.slice(0, -1);
    let thrown: unknown = null;
    try {
      renderConfig({ [REMOTE]: { ...section, token: broken } });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).not.toContain('made-up-ACCESS');
    expect((thrown as Error).message).not.toContain('made-up-REFRESH');
    expect((thrown as Error).cause).toBeUndefined();
  });

  it.each([
    ['a drive id with a line break', { driveId: 'abc\n123' }],
    ['an empty drive id', { driveId: '' }],
    ['a drive type of another kind', { driveType: 'documentLibrary' as 'personal' }],
    ['an endpoint with a line break', { endpoints: { ...endpoints, tokenUrl: 'http://127.0.0.1:1/token\n[x]' } }],
  ] as const)('refuses %s', (_name, change) => {
    expect(() => renderConfig({ [REMOTE]: { ...section, ...change } })).toThrow(TypeError);
  });
});

describe('renderConfig for Google Drive', () => {
  // Made up, shaped like Google's but shorter on purpose (the values of TEST_CLIENT in test-google.test-helper.ts).
  const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com';
  const CLIENT_SECRET = 'GOCSPX-MadeUp-Secret-0001';
  const section: GoogleDriveSection = { type: 'drive', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, token: '{"access_token":"A"}' };

  it('renders exactly the keys of a Google Drive target', () => {
    const text = renderConfig({ [REMOTE]: section });
    expect(text).toBe(`${[
      '[ziel]',
      'type = drive',
      `client_id = ${CLIENT_ID}`,
      `client_secret = ${CLIENT_SECRET}`,
      'scope = drive.file',
      'token = {"access_token":"A"}',
      'use_trash = false',
      'stop_on_upload_limit = true',
    ].join('\n')}\n`);
    // The file of the running app: no other address for Google, no folder id, no shared drive (Spec G7).
    for (const key of ['auth_url', 'token_url', 'root_folder_id', 'team_drive']) expect(text).not.toContain(key);
    expect(parseConfig(text).ziel).toEqual({
      type: 'drive', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope: 'drive.file', token: '{"access_token":"A"}',
      use_trash: 'false', stop_on_upload_limit: 'true',
    });
    // Next to a OneDrive target in one file, each with its own keys.
    const both = parseConfig(renderConfig({ quelle: { type: 'onedrive', token: '{"access_token":"B"}' }, [REMOTE]: section }));
    expect(Object.keys(both)).toEqual(['quelle', 'ziel']);
    expect(both.quelle!.type).toBe('onedrive');
    expect(both.ziel!.client_id).toBe(CLIENT_ID);
  });

  it.each([
    ['a client id with a line break', { clientId: `${CLIENT_ID}\n[x]` }],
    ['an empty client id', { clientId: '' }],
    ['a client secret with a line break', { clientSecret: `${CLIENT_SECRET}\r` }],
    ['an empty client secret', { clientSecret: '' }],
    ['a token that is no JSON object', { token: 'x' }],
    ['a token with a line break', { token: '{"a":1}\n' }],
  ] as const)('refuses %s, without the value in the message', (_name, change) => {
    let thrown: unknown = null;
    try {
      renderConfig({ [REMOTE]: { ...section, ...change } });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).not.toContain('GOCSPX');
    expect((thrown as Error).message).not.toContain('123456789012');
  });
});

describe('withClientSecret', () => {
  const OLD = 'GOCSPX-MadeUp-Secret-0001';
  const NEW = 'GOCSPX-MadeUp-Secret-0006';
  // What rclone 1.76.0 wrote after a renewal (probe P1): its own token line, and CRLF under Windows.
  const LINES = [
    '[ziel]',
    'type = drive',
    'client_id = 123456789012-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com',
    `client_secret = ${OLD}`,
    'scope = drive.file',
    'token = {"access_token":"A1","token_type":"Bearer","refresh_token":"R0","expiry":"2026-12-03T09:49:08.9795783+01:00","expires_in":3599}',
    'use_trash = false',
    'stop_on_upload_limit = true',
    '',
    '',
  ];

  it('replaces only the client_secret line', () => {
    for (const eol of ['\n', '\r\n']) {
      const conf = LINES.join(eol);
      const changed = withClientSecret(conf, NEW);
      const before = conf.split(eol);
      const after = changed.split(eol);
      expect(after).toHaveLength(before.length);
      // Every other line byte for byte, with its own line ending.
      expect(after.filter((_, i) => i !== 3)).toEqual(before.filter((_, i) => i !== 3));
      expect(after[3]).toBe(`client_secret = ${NEW}`);
      expect(changed).toBe(conf.replace(OLD, NEW));
      expect(parseConfig(changed).ziel!.client_secret).toBe(NEW);
    }
    // Only the line of [ziel]: the same key of another section stays.
    const two = `[quelle]\nclient_secret = andere\n${LINES.join('\n')}`;
    expect(withClientSecret(two, NEW)).toBe(`[quelle]\nclient_secret = andere\n${LINES.join('\n').replace(OLD, NEW)}`);
  });

  it('refuses a file without the line and a value that is not one line, without the value in the message', () => {
    const conf = LINES.join('\n');
    const cases: [string, string][] = [
      [conf.replace(`client_secret = ${OLD}\n`, ''), NEW],
      [conf.replace('[ziel]', '[quelle]'), NEW],
      ['', NEW],
      [conf, `${NEW}\nscope = drive`],
      [conf, `${NEW}\r`],
      [conf, ''],
      [conf, ` ${NEW}`],
    ];
    for (const [file, secret] of cases) {
      let thrown: unknown = null;
      try {
        withClientSecret(file, secret);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, JSON.stringify(secret)).toBeInstanceOf(TypeError);
      expect((thrown as Error).message).not.toContain('GOCSPX');
    }
  });
});

describe('networkEnv', () => {
  it('gives the proxy and the certificate of a test, and nothing without one', () => {
    expect(networkEnv({ httpsProxy: 'http://127.0.0.1:50002', caFile: '/k/ca.pem' })).toEqual({
      HTTPS_PROXY: 'http://127.0.0.1:50002', RCLONE_CA_CERT: '/k/ca.pem',
    });
    expect(networkEnv(null)).toEqual({});
    expect(networkEnv(undefined)).toEqual({});
  });
});

describe('parseConfig', () => {
  it('skips comments and empty lines and trims around the equals sign', () => {
    expect(parseConfig('# comment\n; other\n\n[a]\nkey=value\n  spaced  =  x = y  \n')).toEqual({ a: { key: 'value', spaced: 'x = y' } });
  });

  it('reads lines with CRLF', () => {
    expect(parseConfig('[ziel]\r\ntype = local\r\n')).toEqual({ ziel: { type: 'local' } });
  });
});

describe('renderConfig for a NAS or PC (smb)', () => {
  const nas: SmbSection = { type: 'smb', host: 'nas.fritz.box', user: 'ich@example.com', obscuredPass: 'Zr2bT1vQd8a7hM', port: 445 };

  it('renders exactly the five lines of the design, the password only obscured', () => {
    const text = renderConfig({ [REMOTE]: nas });
    expect(text).toBe(['[ziel]', 'type = smb', 'host = nas.fritz.box', 'user = ich@example.com', 'pass = Zr2bT1vQd8a7hM', 'port = 445', ''].join('\n'));
    expect(parseConfig(text)).toEqual({ ziel: { type: 'smb', host: 'nas.fritz.box', user: 'ich@example.com', pass: 'Zr2bT1vQd8a7hM', port: '445' } });
    expect(renderConfig({ [REMOTE]: { ...nas, port: 1445 } })).toContain('\nport = 1445\n');
  });

  it('renders a share without login (obscuredPass null) as type, host, user = guest and port, with no pass line (Etappe 10)', () => {
    const text = renderConfig({ [REMOTE]: { ...nas, user: 'guest', obscuredPass: null } });
    expect(text).toBe(['[ziel]', 'type = smb', 'host = nas.fritz.box', 'user = guest', 'port = 445', ''].join('\n'));
    expect(text.split('\n').some((line) => line.startsWith('pass'))).toBe(false);
    expect(parseConfig(text)).toEqual({ ziel: { type: 'smb', host: 'nas.fritz.box', user: 'guest', port: '445' } });
    // An empty obscured password is still no password at all.
    expect(() => renderConfig({ [REMOTE]: { ...nas, obscuredPass: '' } })).toThrow(TypeError);
  });

  it('passes a file of a share without login through keptConfig unchanged', () => {
    const text = renderConfig({ [REMOTE]: { ...nas, user: 'guest', obscuredPass: null } });
    expect(keptConfig(text, 'smb')).toEqual({ text, dropped: 0 });
  });

  it('refuses a port that is none, an empty value and a value with a line break, without the value in the message', () => {
    for (const port of [0, 65_536, 1.5]) expect(() => renderConfig({ [REMOTE]: { ...nas, port } })).toThrow(TypeError);
    for (const change of [{ host: '' }, { user: '' }, { obscuredPass: '' }]) {
      expect(() => renderConfig({ [REMOTE]: { ...nas, ...change } })).toThrow(TypeError);
    }
    for (const change of [{ user: 'ich\nport = 1' }, { obscuredPass: 'geheim-obscured\r\nx' }, { obscuredPass: ' geheim-obscured' }]) {
      const error = (() => {
        try {
          renderConfig({ [REMOTE]: { ...nas, ...change } });
          return null;
        } catch (err) {
          return err as Error;
        }
      })();
      expect(error).toBeInstanceOf(TypeError);
      expect(error!.message).not.toContain('geheim');
      expect(error!.message).not.toContain('ich');
    }
  });
});

describe('keptConfig: a config file of a target that came from elsewhere (stage 7, saved settings)', () => {
  const sftp = renderConfig({
    [REMOTE]: {
      type: 'sftp', host: 'box.example.invalid', port: 23, user: 'u1', knownHostsFile: '/alt/known_hosts', keyFile: '/alt/ssh-key',
      obscuredPass: 'test-obscured-1',
    },
  });
  const smb = renderConfig({ [REMOTE]: { type: 'smb', host: 'nas.example.invalid', user: 'u2', obscuredPass: 'test-obscured-2', port: 445 } });
  const onedrive = renderConfig({ [REMOTE]: { type: 'onedrive', token: '{"access_token":"test-a"}', driveId: 'd1', driveType: 'personal' } });
  const drive = renderConfig({ [REMOTE]: { type: 'drive', clientId: 'test-id', clientSecret: 'test-secret', token: '{"access_token":"test-g"}' } });

  it('passes a file as the app writes it for each type unchanged', () => {
    expect(keptConfig(sftp, 'sftp')).toEqual({ text: sftp, dropped: 0 });
    expect(keptConfig(smb, 'smb')).toEqual({ text: smb, dropped: 0 });
    expect(keptConfig(onedrive, 'onedrive')).toEqual({ text: onedrive, dropped: 0 });
    expect(keptConfig(drive, 'drive')).toEqual({ text: drive, dropped: 0 });
    // The password login without a key, and the sign-in file of OneDrive as it becomes the target's (no drive_id yet).
    const password = renderConfig({ [REMOTE]: { type: 'sftp', host: 'h', port: 22, user: 'u', knownHostsFile: '/k', obscuredPass: 'p' } });
    expect(keptConfig(password, 'sftp')).toEqual({ text: password, dropped: 0 });
    const signIn = renderConfig({ [REMOTE]: { type: 'onedrive', token: '{"a":1}' } });
    expect(keptConfig(signIn, 'onedrive')).toEqual({ text: signIn, dropped: 0 });
  });

  it('passes what rclone itself writes back: a renewed token, the root folder of Google, its own line endings', () => {
    const renewed = drive.replace('{"access_token":"test-g"}', '{"access_token":"test-g2","expiry":"2026-12-10T10:00:00Z"}');
    const back = `${renewed.replaceAll('\n', '\r\n')}root_folder_id = 0AbCdEf\r\n\r\n`;
    expect(keptConfig(back, 'drive')).toEqual({ text: back, dropped: 0 });
    const oneBack = `${onedrive}\n`;
    expect(keptConfig(oneBack, 'onedrive')).toEqual({ text: oneBack, dropped: 0 });
  });

  it('drops ssh, bearer_token_command and every key the app does not write, without a word of them', () => {
    const crafted = `${sftp}ssh = /bin/sh -c test-boese-1\nbearer_token_command = test-boese-2\nkey_file_pass = test-boese-3\n`;
    const kept = keptConfig(crafted, 'sftp')!;
    expect(kept).toEqual({ text: sftp, dropped: 3 });
    const drives = keptConfig(`${drive}service_account_file = /etc/test-boese\nimpersonate = x\n`, 'drive')!;
    expect(drives).toEqual({ text: drive, dropped: 2 });
    // Comments, lines before the section and other sections go too; another section's keys never count.
    const other = `# test-kommentar\nglobal = 1\n${smb}[zweites]\ntype = sftp\nssh = /bin/sh\n`;
    expect(keptConfig(other, 'smb')).toEqual({ text: smb, dropped: 5 });
    // A key in another case or with other spaces is another key for this rule: it goes.
    expect(keptConfig(`${smb}SSH = x\nh ost = y\n`, 'smb')).toEqual({ text: smb, dropped: 2 });
  });

  it('writes the app\'s value for a key with one value', () => {
    const changed = sftp.replace('md5sum_command = none', 'md5sum_command = rm -rf test').replace('shell_type = unix', 'shell_type = cmd');
    expect(keptConfig(changed, 'sftp')!.text).toBe(sftp);
    const trash = drive.replace('use_trash = false', 'use_trash = true').replace('scope = drive.file', 'scope = drive');
    expect(keptConfig(trash, 'drive')!.text).toBe(drive);
  });

  it('refuses a file without [ziel], with another type, with [ziel] twice or a key twice', () => {
    expect(keptConfig('', 'sftp')).toBeNull();
    expect(keptConfig(sftp.replace('[ziel]', '[anders]'), 'sftp')).toBeNull();
    expect(keptConfig(sftp.replace('type = sftp', 'type = smb'), 'sftp')).toBeNull();
    expect(keptConfig(sftp.replace('type = sftp\n', ''), 'sftp')).toBeNull();
    expect(keptConfig(smb, 'sftp')).toBeNull();
    expect(keptConfig(`${smb}${smb}`, 'smb')).toBeNull();
    expect(keptConfig(`${smb}host = zweiter\n`, 'smb')).toBeNull();
    expect(keptConfig(`${smb}type = sftp\n`, 'smb')).toBeNull();
  });

  it('names its lists in one place per type', () => {
    expect(Object.keys(CONFIG_KEYS).sort()).toEqual(['drive', 'onedrive', 'sftp', 'smb']);
    for (const keys of Object.values(CONFIG_KEYS)) {
      for (const never of ['ssh', 'bearer_token_command', 'service_account_file', 'key_file_pass', 'auth_url', 'token_url']) {
        expect([...keys.written, ...keys.writtenBack]).not.toContain(never);
      }
      for (const key of Object.keys(keys.fixed)) expect(keys.written).toContain(key);
    }
  });
});
