import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../strings.ts';
import { programErrorText, programHost } from './host.ts';

describe('programHost', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('programHost sets roots and whole false', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ roots: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const host = programHost({ name: 'Lokale Platte', kind: 'local' });
    // Etappe 8 (Design 5.6): no whole container, no whole VM in the program.
    expect(host.whole).toBe(false);
    // The top level of a container's or a VM's state from the program's own route, under the opened target.
    expect(await host.roots!('c1', 't1', 'a'.repeat(64))).toEqual({ roots: [] });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`/api/restore/targets/t1/folders/c1/states/${'a'.repeat(64)}/roots`, expect.anything());
    // The sentences of Etappe 8 reach the views of the restore.
    expect(host.texts.containerDone).toBe(t.program.restore.containerDone);
    expect(host.texts.vmDone).toBe(t.program.restore.vmDone);
    expect(host.texts.diskNoDownload).toBe(t.program.restore.diskNoDownload);
    expect(host.texts.diskSize?.('1 GB')).toBe(t.program.restore.diskSize('1 GB'));
    expect(host.texts.spaceShort?.('2 GB', '1 GB')).toBe(t.program.restore.spaceShort('2 GB', '1 GB'));
  });

  it('treats Google Drive as a target over the internet', () => {
    const host = programHost({ name: 'Google Drive', kind: 'gdrive' });
    expect(host.downloadLockedWhileRestoring).toBe(true);
    expect(host.loadingFolders).toBe(t.program.restore.opening('Google Drive'));
    // The others as before: over the internet SFTP and OneDrive, a folder of this PC not.
    for (const kind of ['storagebox', 'sftp', 'onedrive'] as const) expect(programHost({ name: 'a', kind }).downloadLockedWhileRestoring).toBe(true);
    // An S3 store too (INTERNET_KINDS of the server, as the program's isInternetKind takes it).
    const s3 = programHost({ name: 'mein-speicher', kind: 's3' });
    expect(s3.downloadLockedWhileRestoring).toBe(true);
    expect(s3.loadingFolders).toBe(t.program.restore.opening('mein-speicher'));
    for (const kind of ['local', 'usb', 'nas'] as const) {
      expect(programHost({ name: 'a', kind }).downloadLockedWhileRestoring).toBe(false);
      expect(programHost({ name: 'a', kind }).loadingFolders).toBeNull();
    }
  });
});

type WithChrome = { chrome?: unknown };
const inTheWindow = () => {
  (globalThis as WithChrome).chrome = { webview: { postMessage: () => undefined } };
};

describe('the sentences that name a text window', () => {
  afterEach(() => {
    delete (globalThis as WithChrome).chrome;
  });

  const WHY =
    'Der Grund ist nicht bekannt. Welcher Fehler es war, zeigt dieses Fenster nicht: Starte dafür „Wiederherstellen.cmd“ im selben Ordner und hol es dort noch einmal zurück; in seinem Textfenster steht es dann.';
  const failedWhyOf = (reason: string) => (programHost({ name: 'a', kind: 'local' }).texts.failedWhy as Record<string, string>)[reason];

  for (const reason of ['locked', 'upload_limit', 'killed', 'other'] as const) {
    it(`restore.failedWhy.${reason}: in the window the window's sentence, in the browser the old one`, () => {
      expect(failedWhyOf(reason)).toBe(t.program.restore.failedWhy[reason]);
      expect(failedWhyOf(reason)).toContain('Im Textfenster des Programms');
      inTheWindow();
      expect(failedWhyOf(reason)).toBe(WHY);
      delete (globalThis as WithChrome).chrome;
      expect(failedWhyOf(reason)).toBe(t.program.restore.failedWhy[reason]);
    });
  }

  it('keeps the sentences of the other reasons in the window', () => {
    inTheWindow();
    expect(failedWhyOf('stalled')).toBe(t.program.restore.failedWhy.stalled);
    expect(failedWhyOf('wrong_password')).toBe(t.program.restore.failedWhy.wrong_password);
  });

  const ERRORS: Array<[string, string]> = [
    ['network', 'Das Programm antwortet nicht. Versuch es noch einmal; hilft das nicht, schließ dieses Fenster und starte „Wiederherstellen“ in seinem Ordner neu.'],
    ['internal_error', 'Das hat nicht geklappt. Welcher Fehler es war, zeigt dieses Fenster nicht: Starte dafür „Wiederherstellen.cmd“ im selben Ordner und versuch es dort noch einmal; in seinem Textfenster steht es dann.'],
    ['signin_failed', 'Die Anmeldung bei Microsoft hat nicht geklappt. Versuch es noch einmal. Woran es lag, zeigt dieses Fenster nicht: Starte dafür „Wiederherstellen.cmd“ im selben Ordner und melde dich dort an; in seinem Textfenster steht es dann.'],
    ['gdrive_signin_failed', 'Google hat anders geantwortet, als das Programm es erwartet. Versuch es noch einmal. Woran es lag, zeigt dieses Fenster nicht: Starte dafür „Wiederherstellen.cmd“ im selben Ordner und melde dich dort an; in seinem Textfenster steht es dann.'],
  ];
  for (const [code, windowText] of ERRORS) {
    it(`errors.${code}: in the window the window's sentence, in the browser the old one`, () => {
      const old = programErrorText(code as never);
      expect(old).toBe((t.program.errors as Record<string, string>)[code]);
      expect(old).not.toBe(windowText);
      inTheWindow();
      expect(programErrorText(code as never)).toBe(windowText);
      delete (globalThis as WithChrome).chrome;
      expect(programErrorText(code as never)).toBe(old);
    });
  }
});
