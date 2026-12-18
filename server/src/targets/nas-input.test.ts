import { describe, expect, it } from 'vitest';
import { parseNasInput } from './nas-input.ts';
import { TargetError } from './service.ts';

// Design 3, „Eingabe": what a person types for a NAS or PC in the home network, checked before anything is called.

const PASSWORD = 'ein-langes-erfundenes-passwort-für-das-nas-0001';
const BODY = {
  kind: 'nas', name: 'NAS', host: 'nas.fritz.box', share: 'backup', user: 'unraid-app', password: PASSWORD, path: 'unraid-backup',
};

/** The field the input is refused at, or 'ok'. */
function refusedAt(body: unknown): string {
  try {
    parseNasInput(body);
    return 'ok';
  } catch (err) {
    if (!(err instanceof TargetError) || err.code !== 'invalid_input') throw err;
    return err.field ?? '(none)';
  }
}

describe('parseNasInput', () => {
  it('takes a full input and fills in port 445', () => {
    expect(parseNasInput(BODY)).toEqual({ ...BODY, port: 445, guest: false });
  });

  it('fills in the name NAS and the folder unraid-backup', () => {
    const { name: _name, path: _path, ...rest } = BODY;
    expect(parseNasInput(rest)).toMatchObject({ name: 'NAS', path: 'unraid-backup' });
    expect(parseNasInput({ ...BODY, name: '   ', path: ' ' })).toMatchObject({ name: 'NAS', path: 'unraid-backup' });
    expect(parseNasInput({ ...BODY, path: null })).toMatchObject({ path: 'unraid-backup' });
  });

  it('passes a cleaned input again unchanged', () => {
    const once = parseNasInput({ ...BODY, host: '  \\\\NAS.Fritz.Box\\ ', share: ' Daten ', path: '/a/b/', name: ' Mein NAS ' });
    expect(once).toEqual({ ...BODY, host: 'nas.fritz.box', share: 'Daten', path: 'a/b', name: 'Mein NAS', port: 445, guest: false });
    expect(parseNasInput(once)).toEqual(once);
  });

  // Etappe 10 (Design 1.1): a share without login.
  describe('without login (guest: true)', () => {
    const { user: _user, password: _password, ...WITHOUT_LOGIN } = BODY;

    it('takes guest: true without user and password: the user guest, no password', () => {
      expect(parseNasInput({ ...WITHOUT_LOGIN, guest: true })).toEqual({ ...WITHOUT_LOGIN, port: 445, guest: true, user: 'guest', password: '' });
    });

    it('reads neither the user nor the password of a guest, not even to check them', () => {
      const guest = { ...WITHOUT_LOGIN, port: 445, guest: true, user: 'guest', password: '' };
      expect(parseNasInput({ ...WITHOUT_LOGIN, guest: true, user: 'a b', password: '' })).toEqual(guest);
      expect(parseNasInput({ ...BODY, guest: true })).toEqual(guest);
      for (const user of ['', 'u'.repeat(65), 3, null]) expect(parseNasInput({ ...WITHOUT_LOGIN, guest: true, user, password: 'zwei\nzeilen' })).toEqual(guest);
    });

    it('is a login for every other value of guest: without a user invalid_input at user', () => {
      for (const guest of [false, undefined, 'true', 1, null]) {
        expect(refusedAt({ ...WITHOUT_LOGIN, guest }), JSON.stringify(guest)).toBe('user');
        expect(parseNasInput({ ...BODY, guest }), JSON.stringify(guest)).toMatchObject({ guest: false, user: BODY.user, password: PASSWORD });
      }
    });

    it('passes a cleaned guest input again unchanged', () => {
      const once = parseNasInput({ ...WITHOUT_LOGIN, guest: true, host: ' \\\\NAS ', path: '/a/b/' });
      expect(once).toEqual({ ...WITHOUT_LOGIN, host: 'nas', path: 'a/b', port: 445, guest: true, user: 'guest', password: '' });
      expect(parseNasInput(once)).toEqual(once);
    });

    it('checks the other fields of a guest as those of a login, in the same order', () => {
      expect(refusedAt({ ...WITHOUT_LOGIN, guest: true, host: '', share: '' })).toBe('host');
      expect(refusedAt({ ...WITHOUT_LOGIN, guest: true, share: '', path: '../x' })).toBe('share');
      expect(refusedAt({ ...WITHOUT_LOGIN, guest: true, path: '../x' })).toBe('path');
      expect(refusedAt({ ...WITHOUT_LOGIN, guest: true, kind: 'sftp' })).toBe('kind');
    });
  });

  it('takes the host as a name or IPv4, without smb:// or \\\\ at the start, in lower case', () => {
    expect(parseNasInput({ ...BODY, host: 'smb://NAS.local' }).host).toBe('nas.local');
    expect(parseNasInput({ ...BODY, host: '\\\\DESKTOP-PC' }).host).toBe('desktop-pc');
    expect(parseNasInput({ ...BODY, host: '192.168.178.20' }).host).toBe('192.168.178.20');
    expect(parseNasInput({ ...BODY, host: '//nas/' }).host).toBe('nas');
    for (const host of ['', '  ', 'nas fritz', '-nas', 'nas_1', 'nas/backup', '\\\\nas\\backup', 'a'.repeat(254), 7, null, undefined]) {
      expect(refusedAt({ ...BODY, host }), String(host)).toBe('host');
    }
  });

  it('takes a port of 1 to 65535 (only the tests send one)', () => {
    expect(parseNasInput({ ...BODY, port: 1445 }).port).toBe(1445);
    expect(parseNasInput({ ...BODY, port: null }).port).toBe(445);
    for (const port of [0, 65_536, 1.5, '445', -1]) expect(refusedAt({ ...BODY, port }), String(port)).toBe('port');
  });

  it('takes a share of 1 to 80 characters without \\ / : * ? " < > | and control characters, never IPC$', () => {
    expect(parseNasInput({ ...BODY, share: 'Öffentlich & Bilder' }).share).toBe('Öffentlich & Bilder');
    expect(parseNasInput({ ...BODY, share: 'C$' }).share).toBe('C$');
    expect(parseNasInput({ ...BODY, share: 'x'.repeat(80) }).share).toBe('x'.repeat(80));
    for (const share of ['', '   ', 'x'.repeat(81), 'a\\b', 'a/b', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\tb', 'a\nb', 'IPC$', 'ipc$', 5, undefined]) {
      expect(refusedAt({ ...BODY, share }), JSON.stringify(share)).toBe('share');
    }
  });

  it('takes a user of 1 to 64 characters without white space and control characters; an address with @ goes', () => {
    expect(parseNasInput({ ...BODY, user: 'ich@example.com' }).user).toBe('ich@example.com');
    expect(parseNasInput({ ...BODY, user: 'Jürgen' }).user).toBe('Jürgen');
    expect(parseNasInput({ ...BODY, user: 'u'.repeat(64) }).user).toBe('u'.repeat(64));
    for (const user of ['', 'u'.repeat(65), 'mein name', ' ich', 'ich ', 'a\tb', 'a\u0007b', '"ich', '`ich', 3, undefined]) {
      expect(refusedAt({ ...BODY, user }), JSON.stringify(user)).toBe('user');
    }
  });

  it('takes a password of 1 to 1024 characters as it is: spaces, quotes, #, =, backslash and umlauts', () => {
    const special = ' Ein "Pass" wort #1 = \\ äöü ß \'x\' Ende ';
    expect(parseNasInput({ ...BODY, password: special }).password).toBe(special);
    expect(parseNasInput({ ...BODY, password: 'p'.repeat(1024) }).password).toBe('p'.repeat(1024));
    // rclone reads the password to obscure as one line.
    for (const password of ['', 'p'.repeat(1025), 'zwei\nzeilen', 'zwei\rzeilen', 12345, undefined, null]) {
      expect(refusedAt({ ...BODY, password }), JSON.stringify(password)).toBe('password');
    }
  });

  it('takes the folder in the share as the folder of an SFTP target', () => {
    expect(parseNasInput({ ...BODY, path: 'Backups/Unraid Server' }).path).toBe('Backups/Unraid Server');
    for (const path of ['a//b', '../a', 'a/./b', 'a\u0000b', 'x'.repeat(1025), 5]) {
      expect(refusedAt({ ...BODY, path }), JSON.stringify(path)).toBe('path');
    }
  });

  it('takes a backslash in the folder as a slash, as the app shows the place with backslashes', () => {
    expect(parseNasInput({ ...BODY, path: 'ordner\\unter' }).path).toBe('ordner/unter');
    // A backslash at either end, or doubled, behaves as the same input with slashes.
    for (const [typed, slashed] of [
      ['\\ordner\\unter\\', '/ordner/unter/'], ['\\ordner', '/ordner'], ['a\\\\b', 'a//b'], ['\\\\a', '//a'], ['a\\..\\b', 'a/../b'],
    ] as const) {
      expect(refusedAt({ ...BODY, path: typed }), typed).toBe(refusedAt({ ...BODY, path: slashed }));
      if (refusedAt({ ...BODY, path: slashed }) === 'ok') expect(parseNasInput({ ...BODY, path: typed }).path).toBe(parseNasInput({ ...BODY, path: slashed }).path);
    }
    expect(refusedAt({ ...BODY, path: 'a\\\\b' })).toBe('path');
  });

  it('refuses a folder with which share, / and folder are longer than 1024 characters (the line of the emergency file)', () => {
    // 'backup' and '/' are 7 characters.
    expect(parseNasInput({ ...BODY, path: 'x'.repeat(1017) }).path).toBe('x'.repeat(1017));
    expect(refusedAt({ ...BODY, path: 'x'.repeat(1018) })).toBe('path');
    expect(refusedAt({ ...BODY, share: 's'.repeat(80), path: 'x'.repeat(943) })).toBe('ok');
    expect(refusedAt({ ...BODY, share: 's'.repeat(80), path: 'x'.repeat(944) })).toBe('path');
  });

  it('takes a name of 1 to 40 characters', () => {
    expect(parseNasInput({ ...BODY, name: 'n'.repeat(40) }).name).toBe('n'.repeat(40));
    for (const name of ['n'.repeat(41), 5]) expect(refusedAt({ ...BODY, name }), JSON.stringify(name)).toBe('name');
  });

  it('refuses another kind and a body that is no object at kind', () => {
    expect(refusedAt({ ...BODY, kind: 'sftp' })).toBe('kind');
    expect(refusedAt(null)).toBe('kind');
    expect(refusedAt('nas')).toBe('kind');
  });

  it('checks the fields in the order of the form, and its error never carries a value', () => {
    expect(refusedAt({ ...BODY, name: 5, host: '', share: '', user: '', password: '' })).toBe('name');
    expect(refusedAt({ ...BODY, host: '', share: '', user: '', password: '' })).toBe('host');
    expect(refusedAt({ ...BODY, share: '', user: '', password: '' })).toBe('share');
    expect(refusedAt({ ...BODY, user: '', password: '' })).toBe('user');
    expect(refusedAt({ ...BODY, password: '', path: '../x' })).toBe('password');
    try {
      parseNasInput({ ...BODY, password: `${PASSWORD}\n` });
    } catch (err) {
      expect(String(err)).not.toContain('ein-langes');
      expect(JSON.stringify(err)).not.toContain('ein-langes');
    }
  });
});
