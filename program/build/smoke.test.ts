import crypto from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { describe, expect, it } from 'vitest';
import { programCookieName } from '../src/guard.ts';
import { ZipWriter } from '../../server/src/restore/zip-writer.ts';
import { fingerprintOf, knownHostsLines } from '../src/host-keys.ts';
import { SESSION_PREFIX } from '../src/session-dir.ts';
import { textsFor } from '../src/texts.ts';
import { layoutOf } from './package.ts';
import { RCLONE_AUTH_PORT, RCLONE_ONEDRIVE_CLIENT_ID } from '../../server/src/rclone/authorize.ts';
import { parseGoogleClient } from '../../server/src/google/client-store.ts';
import { addressLines, WINDOW_LINE_PREFIX, WINDOW_SWITCH } from '../src/window-mode.ts';
import {
  ADDRESS_LINE, cookieNameOf, GOOGLE_SIGN_IN_ROUTE, googleSignInOutcome, hostKeyLine, loginUrlProblem, packageLayout,
  SESSION_PREFIX as SMOKE_SESSION_PREFIX, SIGN_IN_PORT, SIGN_IN_CLIENT_ID, SMOKE_GOOGLE_CLIENT, WINDOW_LINE,
  WINDOW_SWITCH as SMOKE_WINDOW_SWITCH, windowFilesOn, withoutKey, zipNames, zipNamesOn,
} from './smoke.ts';

// German, whatever the machine speaks; the address line is the same in both languages (a test below asks both).
const texts = textsFor('de');

// The smoke test runs with the Node of a package and sees no other file of the repository (F34): what it must agree on
// with the program is pinned here, against the program's own code.

/** RFC 8032, 7.1, test 1: an Ed25519 key whose public half is known from outside this code. */
const RFC_SEED = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const RFC_PUBLIC = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
/** The PKCS#8 form of an Ed25519 private key without its 32 bytes (RFC 8410). */
const PKCS8_PREFIX = '302e020100300506032b657004220420';

describe('the smoke test', () => {
  it('reads the address line the program prints', () => {
    const url = 'http://127.0.0.1:5/?k=abc_-1';
    expect(ADDRESS_LINE.exec(texts.address(url, 10))?.[1]).toBe(url);
    // A key as main.ts makes it: 32 random bytes as base64url.
    const real = `http://127.0.0.1:51234/?k=${crypto.randomBytes(32).toString('base64url')}`;
    expect(ADDRESS_LINE.exec(texts.address(real, 10))?.[1]).toBe(real);
    // The other lines of the text window carry no key.
    expect(ADDRESS_LINE.test(texts.connected('http://127.0.0.1:51234/'))).toBe(false);
    expect(ADDRESS_LINE.test(texts.start)).toBe(false);
    // The same in English: the program speaks the language of the system, and the smoke test runs on any.
    const en = textsFor('en');
    expect(ADDRESS_LINE.exec(en.address(url, 10))?.[1]).toBe(url);
    expect(ADDRESS_LINE.test(en.connected('http://127.0.0.1:51234/'))).toBe(false);
    expect(ADDRESS_LINE.test(en.start)).toBe(false);
  });

  it('builds the known_hosts line of an Ed25519 key as ssh-keyscan writes it', () => {
    const privateKey = crypto.createPrivateKey({ key: Buffer.from(PKCS8_PREFIX + RFC_SEED, 'hex'), format: 'der', type: 'pkcs8' });
    const built = hostKeyLine(crypto.createPublicKey(privateKey), 2222);
    // ssh-keyscan writes a port other than 22 as [host]:port; the key is the SSH form of the public key.
    const blob = Buffer.concat([
      Buffer.from('0000000b', 'hex'), Buffer.from('ssh-ed25519'), Buffer.from('00000020', 'hex'), Buffer.from(RFC_PUBLIC, 'hex'),
    ]);
    expect(built.line).toBe(`[127.0.0.1]:2222 ssh-ed25519 ${blob.toString('base64')}`);
    expect(built.line).toBe('[127.0.0.1]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINdamAGCsQq31Uv+08lkBzoO4XLz2qYjJa8CGmj3B1Ea');
    // The program takes the line (task 4) and names the same fingerprint for it.
    expect(knownHostsLines([built.line])).toEqual([built.line]);
    expect(built.fingerprint).toBe(fingerprintOf(built.line));

    const fresh = hostKeyLine(crypto.generateKeyPairSync('ed25519').publicKey, 40_001);
    expect(knownHostsLines([fresh.line])).toEqual([fresh.line]);
    expect(fresh.fingerprint).toBe(fingerprintOf(fresh.line));
  });

  it('looks for the session folder and the cookie under the names the program gives them', () => {
    expect(SMOKE_SESSION_PREFIX).toBe(SESSION_PREFIX);
    expect(cookieNameOf(51234)).toBe(programCookieName(51234));
  });

  it('starts the launcher and the tools where the ZIP of each system puts them', () => {
    const systems = [['win32', 'win-x64'], ['darwin', 'darwin-arm64'], ['darwin', 'darwin-x64'], ['linux', 'linux-x64']] as const;
    for (const [platform, system] of systems) {
      const layout = layoutOf(system);
      expect(packageLayout(platform)).toEqual({ launcher: layout.launcher, node: layout.node, rclone: layout.rclone });
    }
  });

  it('the window case finds the address in the UB-ADRESSE line and prints it without its key', () => {
    const url = `http://127.0.0.1:51234/?k=${crypto.randomBytes(32).toString('base64url')}`;
    const lines = addressLines(url, 10, true);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.startsWith(WINDOW_LINE_PREFIX)).toBe(true);
    expect(WINDOW_LINE.exec(lines[0]!)?.[1]).toBe(url);
    expect(SMOKE_WINDOW_SWITCH).toBe(WINDOW_SWITCH);
    // The address as a line of the test names it: no key.
    expect(withoutKey(url)).toBe('http://127.0.0.1:51234/');
    expect(withoutKey('http://127.0.0.1:51234/')).toBe('http://127.0.0.1:51234/');
    // Only that line: the lines of the text window are no line for the window.
    for (const line of addressLines(url, 10, false)) expect(WINDOW_LINE.test(line)).toBe(false);
    expect(WINDOW_LINE.test(`${lines[0]} und mehr`)).toBe(false);
  });

  it('zipNamesOn win32 lists Wiederherstellen.exe and the three DLLs', () => {
    // The plan names zipNamesOn; that function lists the ZIP of a restored folder, so the files of the window in the
    // package have their own: windowFilesOn, pinned against the layout of the ZIP for Windows.
    const window = layoutOf('win-x64').window!;
    expect(windowFilesOn('win32')).toEqual([window.exe, ...window.files.map((file) => `${layoutOf('win-x64').programDir}/${file}`)]);
    expect(windowFilesOn('win32')).toEqual([
      'Wiederherstellen.exe', 'programm/Microsoft.Web.WebView2.Core.dll', 'programm/Microsoft.Web.WebView2.WinForms.dll', 'programm/WebView2Loader.dll',
    ]);
    expect(windowFilesOn('linux')).toEqual([]);
    expect(windowFilesOn('darwin')).toEqual([]);
    // The ZIP of a restored folder stays as it is.
    expect(zipNamesOn('win32')).not.toContain('Wiederherstellen.exe');
  });

  it('reads the names of a ZIP as the smoke test needs them', async () => {
    const writer = new ZipWriter();
    const zip = buffer(writer.stream);
    const mtime = 1_764_547_200;
    await writer.addDir('Dokumente/Bilder', 0o755, mtime);
    const small = async function* (text: string): AsyncGenerator<Buffer> {
      yield Buffer.from(text, 'utf8');
    };
    await writer.addFile('Dokumente/Bilder/foto (2).jpg', 0o644, mtime, 6, small('klein\n'));
    const list = '\ufeffGe\u00e4nderte Namen\r\n';
    await writer.addFile('Ge\u00e4nderte Namen.txt', 0o644, mtime, Buffer.byteLength(list, 'utf8'), small(list));
    await writer.finish();
    expect(zipNames(await zip)).toEqual(['Dokumente/Bilder/', 'Dokumente/Bilder/foto (2).jpg', 'Ge\u00e4nderte Namen.txt']);
    // Anything that is no ZIP: an error, never a list.
    expect(() => zipNames(Buffer.from('kein ZIP'))).toThrow();
  });

  it('reads the start of a OneDrive sign-in as the smoke test needs it', () => {
    // What the smoke test expects is rclone's own: its port and its client id at Microsoft.
    expect(SIGN_IN_PORT).toBe(RCLONE_AUTH_PORT);
    expect(SIGN_IN_CLIENT_ID).toBe(RCLONE_ONEDRIVE_CLIENT_ID);
    // rclone's real redirect with the blob of the app (probe O4, p4-scopes.txt).
    const real = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?access_type=offline'
      + '&client_id=b15665d9-eda6-4092-8539-0eec376afd59&redirect_uri=http%3A%2F%2Flocalhost%3A53682%2F&response_type=code'
      + '&scope=Files.Read+Files.ReadWrite+Files.Read.All+Files.ReadWrite.All+offline_access&state=_EjbDzsqNuV8NMWfvf2szg';
    expect(loginUrlProblem(real)).toBeNull();
    // rclone without the blob asks for SharePoint as well (probe O1).
    expect(loginUrlProblem(real.replace('offline_access', 'offline_access+Sites.Read.All'))).toMatch(/Sites.Read.All/);
    expect(loginUrlProblem(real.replace('+offline_access', ''))).toMatch(/offline_access/);
    expect(loginUrlProblem(real.replace('b15665d9', 'a15665d9'))).toMatch(/client_id/);
    expect(loginUrlProblem(real.replace('https://login.microsoftonline.com/', 'https://login.example/'))).toMatch(/Anfang/);
    expect(loginUrlProblem(42)).not.toBeNull();
    // The problem never names the address itself: it carries the state of the sign-in.
    expect(loginUrlProblem(real.replace('offline_access', 'Sites.Read.All'))).not.toContain('_EjbDzsqNuV8NMWfvf2szg');
  });

  it('reads the refusal of an unknown client as the smoke test needs it', () => {
    // The invented client has the form the program takes, so the program asks Google with it (and Google, P3, does not
    // know it): the smoke test sends nothing of the owner's and no real client.
    expect(SMOKE_GOOGLE_CLIENT).toEqual({
      clientId: '123456789012-rauchtestrauchtestrauchtest00.apps.googleusercontent.com', clientSecret: 'GOCSPX-Rauchtest00000000000000',
    });
    expect(parseGoogleClient(SMOKE_GOOGLE_CLIENT)).toEqual(SMOKE_GOOGLE_CLIENT);
    expect(GOOGLE_SIGN_IN_ROUTE).toBe('/api/program/gdrive/signin');

    const refusal = (code: string, field?: string) => ({ error: field === undefined ? { code } : { code, field } });
    // Google's answer to a client it does not know, as the program answers it: the line `ok`.
    expect(googleSignInOutcome(409, refusal('gdrive_client_not_found'))).toEqual({ pass: true, line: 'SMOKE gdrive-signin ok' });
    // Google not reachable from the runner: its own line, and the smoke test fails (the controller lets it run once more).
    for (const [status, code] of [[409, 'gdrive_unreachable'], [504, 'timed_out']] as const) {
      expect(googleSignInOutcome(status, refusal(code)), code).toEqual({ pass: false, line: 'SMOKE gdrive-signin: Google nicht erreichbar' });
    }
    // Everything else fails with what was seen: the status and the code, never the body.
    const expected = 'erwartet 409 gdrive_client_not_found';
    expect(googleSignInOutcome(409, refusal('gdrive_client_wrong_type'))).toEqual({
      pass: false, line: `SMOKE gdrive-signin FEHLER ${expected}; gesehen 409 gdrive_client_wrong_type`,
    });
    expect(googleSignInOutcome(400, refusal('invalid_input', 'clientId'))).toEqual({
      pass: false, line: `SMOKE gdrive-signin FEHLER ${expected}; gesehen 400 invalid_input (clientId)`,
    });
    expect(googleSignInOutcome(500, refusal('gdrive_signin_failed'))).toEqual({
      pass: false, line: `SMOKE gdrive-signin FEHLER ${expected}; gesehen 500 gdrive_signin_failed`,
    });
    // A code at another status, and a sign-in that started after all (Google took the invented client).
    expect(googleSignInOutcome(404, refusal('gdrive_client_not_found')).pass).toBe(false);
    const started = googleSignInOutcome(201, { signInId: '0123456789abcdef', userCode: 'WDJB-MJHT', verificationUrl: 'https://www.google.com/device' });
    expect(started).toEqual({ pass: false, line: `SMOKE gdrive-signin FEHLER ${expected}; gesehen 201` });
    expect(googleSignInOutcome(502, null)).toEqual({ pass: false, line: `SMOKE gdrive-signin FEHLER ${expected}; gesehen 502` });
  });
});
