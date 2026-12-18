import fs, { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { textsDe, textsEn, textsFor } from './texts.ts';

// Private words (a name, a folder of the owner) are not written into the code: they lie in a file of the private
// repository that the public copy does not carry. Where that file is missing, this check has nothing to do.
const privateWordsFile = path.resolve(import.meta.dirname, '../../store/private/deny-words.txt');
const privateWords = existsSync(privateWordsFile)
  ? readFileSync(privateWordsFile, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line !== '' && !line.startsWith('#'))
      .flatMap((line): { word: string; pattern?: RegExp }[] => {
        // `=word` counts only as a whole word (no letter before or after), as in ci/export-public.mjs.
        if (!line.startsWith('=')) return [{ word: line }];
        const whole = line.slice(1).trim();
        if (whole === '') return [];
        return [{ word: whole, pattern: new RegExp(`(?<!\\p{L})${whole.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\p{L})`, 'iu') }];
      })
  : [];
const privateWordsIn = (text: string): string[] =>
  privateWords.filter(({ word, pattern }) => (pattern ? pattern.test(text) : text.toLowerCase().includes(word))).map(({ word }) => word);

// The German rules ask for German themselves: no test depends on the language of the machine.
const texts = textsFor('de');

describe('texts', () => {
  it('says of leftovers what is true on every system', () => {
    expect(texts.leftovers(1)).toBe(
      '1 Ordner eines früheren Laufs ließ sich nicht entfernen (er gehört einem anderen Benutzer oder wird gerade benutzt). '
        + 'Das Programm lässt ihn liegen und versucht es beim nächsten Start wieder.',
    );
    expect(texts.leftovers(3)).toBe(
      '3 Ordner früherer Läufe ließen sich nicht entfernen (sie gehören einem anderen Benutzer oder werden gerade benutzt). '
        + 'Das Programm lässt sie liegen und versucht es beim nächsten Start wieder.',
    );
  });

  it('asks to close the window before the PC is shut down (Windows ends the program then without a clean-up)', () => {
    expect(texts.start).toBe(
      'Dieses Fenster offen lassen, solange du zurückholst. Zum Beenden schließen, auch bevor du den PC herunterfährst oder neu startest.',
    );
  });

  it('writes the page after the return in German, without anything personal', () => {
    const page = texts.signInPage;
    expect(page.title).toBe('Wiederherstellen');
    expect(page.ok).toBe(
      'Microsoft hat die Anmeldung an das Programm übergeben. Schließ diesen Tab und geh zurück zur Seite des Programms; dort steht, ob alles geklappt hat.',
    );
    expect(page.failed).toBe(
      'Die Anmeldung bei Microsoft wurde nicht abgeschlossen. Schließ diesen Tab und versuch es auf der Seite des Programms noch einmal.',
    );
    expect(page.ok).toContain('Microsoft hat die Anmeldung');
    expect(page.ok).toContain('Schließ diesen Tab');
    expect(page.failed).toContain('Schließ diesen Tab');
    expect(texts.signInFailed('port_busy')).toBe('Anmeldung bei Microsoft gescheitert (port_busy)');
    expect(texts.signInFailed('drive_other')).toBe('Anmeldung bei Microsoft gescheitert (drive_other)');

    const sentences = [page.title, page.ok, page.failed, texts.signInFailed('onedrive_no_drive')];
    const forbidden = ['Repository', 'Backend', 'Snapshot', 'Remote', 'Token', 'OAuth', 'Bucket', 'Retention', 'Policy', 'Prune', 'Check',
      'Key', 'Lock', 'Restore', 'Dump', 'Fenster', 'Server'];
    for (const text of sentences) {
      for (const word of forbidden) expect(text, word).not.toMatch(new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu'));
      // Nothing personal: no address, no mail, no name of a host or a repository.
      expect(text).not.toMatch(/\d+\.\d+\.\d+\.\d+|@|https?:|github|\.(com|de|net|org)\b/i);
      expect(privateWordsIn(text)).toEqual([]);
      // German quotation marks only as escapes in the source: none here, so no byte can slip in.
      expect(text).not.toMatch(/[\u201e\u201c"]/);
    }
  });

  it('names a failed sign-in at Google by its kind', () => {
    // The kind of the device flow; with Google's error name after it when Google gave one (F11).
    expect(texts.googleSignInFailed('denied')).toBe('Anmeldung bei Google gescheitert (denied)');
    expect(texts.googleSignInFailed('bad_answer (invalid_scope)')).toBe('Anmeldung bei Google gescheitert (bad_answer (invalid_scope))');
    const line = texts.googleSignInFailed('client_not_found');
    const forbidden = ['Repository', 'Backend', 'Snapshot', 'Remote', 'Token', 'OAuth', 'Bucket', 'Retention', 'Policy', 'Prune', 'Check',
      'Key', 'Lock', 'Restore', 'Dump', 'Server', 'Microsoft', 'OneDrive'];
    for (const word of forbidden) expect(line, word).not.toMatch(new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu'));
    // Nothing personal: no address, no mail, no name of a host or a repository.
    expect(line).not.toMatch(/\d+\.\d+\.\d+\.\d+|@|https?:|github|\.(com|de|net|org)\b/i);
    expect(privateWordsIn(line)).toEqual([]);
    expect(line).not.toMatch(/[\u201e\u201c"]/);
  });

  it('says how long a read at the destination took, with one decimal, and when it failed', () => {
    expect(texts.readAtDestination('listStates', 1.25, true)).toBe('Lesen am Ziel (listStates): 1,3 s');
    expect(texts.readAtDestination('listDir', 12, true)).toBe('Lesen am Ziel (listDir): 12,0 s');
    expect(texts.readAtDestination('walkState', 0.04, false)).toBe('Lesen am Ziel (walkState): nach 0,0 s gescheitert');
  });

  it('says that the page is missing as it says that restic is', () => {
    expect(texts.noPage).toBe('Das Programm findet seine Seite nicht. Entpacke das ZIP noch einmal ganz und starte es von dort.');
  });
});

describe('textsEn', () => {
  const en = textsFor('en');

  it('is chosen by the language and the German ones stay the default of every test', () => {
    expect(textsFor('en')).toBe(textsEn);
    expect(textsFor('de')).toBe(textsDe);
    expect(en.lang).toBe('en');
    expect(texts.lang).toBe('de');
  });

  it('says of leftovers what is true on every system, in the singular and the plural', () => {
    expect(en.leftovers(1)).toBe(
      '1 folder from an earlier run could not be removed (it belongs to another user or is in use). '
        + 'The restore program leaves it and tries again at the next start.',
    );
    expect(en.leftovers(3)).toBe(
      '3 folders from earlier runs could not be removed (they belong to another user or are in use). '
        + 'The restore program leaves them and tries again at the next start.',
    );
  });

  it('asks to close the window before the PC is shut down', () => {
    expect(en.start).toBe('Keep this window open while you restore. Close it to quit, also before you shut down or restart your PC.');
  });

  it('writes the page after the return in English, without anything personal', () => {
    const page = en.signInPage;
    expect(page.title).toBe('Restore');
    expect(page.ok).toContain('Microsoft has handed the sign-in over');
    expect(page.failed).toContain('was not completed');
    expect(en.signInFailed('port_busy')).toBe('Sign-in with Microsoft failed (port_busy)');
    expect(en.googleSignInFailed('denied')).toBe('Sign-in with Google failed (denied)');
    expect(en.noPage).toBe('The restore program cannot find its page. Unzip the ZIP completely again and start it from there.');
  });

  it('says how long a read at the destination took, with one decimal, and when it failed', () => {
    expect(en.readAtDestination('listStates', 1.25, true)).toBe('Reading at the destination (listStates): 1.3 s');
    expect(en.readAtDestination('walkState', 0.04, false)).toBe('Reading at the destination (walkState): failed after 0.0 s');
  });

  it('has the same shape as the German ones: the same names, and functions that take the same arguments', () => {
    expect(Object.keys(en)).toEqual(Object.keys(texts));
    expect(Object.keys(en.signInPage)).toEqual(Object.keys(texts.signInPage));
    for (const key of Object.keys(texts) as (keyof typeof texts)[]) expect(typeof en[key], key).toBe(typeof texts[key]);
  });

  it('uses no jargon, no address, nothing personal and no German letter or quotation mark', () => {
    const all: string[] = [];
    const collect = (value: unknown): void => {
      if (typeof value === 'string') all.push(value);
      else if (typeof value === 'function') {
        const f = value as (...args: unknown[]) => unknown;
        // Every function of the texts takes text and numbers; each shape is called with both.
        for (const args of [['abc', 1, 'abc'], [1, 'abc'], [3], [1], ['abc'], ['abc', null, 'abc'], ['abc', 5, 'abc']]) {
          try {
            const out = f(...args);
            if (typeof out === 'string') all.push(out);
          } catch { /* a shape this function does not take */ }
        }
      } else if (typeof value === 'object' && value !== null) Object.values(value).forEach(collect);
    };
    collect(en);
    expect(all.length).toBeGreaterThan(20);
    const forbidden = ['repository', 'backend', 'snapshot', 'remote', 'token', 'oauth', 'bucket', 'retention', 'policy', 'prune', 'dump'];
    for (const text of all) {
      for (const word of forbidden) expect(text, word).not.toMatch(new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu'));
      expect(text).not.toMatch(/[\u00e4\u00f6\u00fc\u00c4\u00d6\u00dc\u00df]/);
      expect(text).not.toMatch(/\b(der|die|das|und|nicht|Fenster|Ordner|Programm)\b/);
      expect(text).not.toMatch(/\d+\.\d+\.\d+\.\d+|@|https?:|github|\.(com|de|net|org)\b/i);
      expect(privateWordsIn(text)).toEqual([]);
      expect(text).not.toMatch(/[\u201e\u201c\u201d"]/);
    }
  });

  it('writes no quotation mark and no apostrophe as a character, only as escapes in its source', () => {
    const whole = fs.readFileSync(new URL('./texts.ts', import.meta.url), 'utf8');
    const source = whole.slice(whole.indexOf('export const textsEn'));
    expect(source.length).toBeGreaterThan(500);
    expect(source).not.toMatch(/[\u2018\u2019\u201c\u201d\u201e]/);
  });
});
