import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { de } from './strings.de.ts';

// The rules of the English texts (Etappe 14), for every part under strings.en/: each module there exports one object
// whose name ends in „Part“ (a Pick of `Texts`). That the parts are complete and take the same arguments as the German
// functions is the compiler's job (strings.en.ts); here: no German word is left, no backup jargon, nothing personal.

// Private words (a name, a folder of the owner) are not written into the code: they lie in a file of the private
// repository that the public copy does not carry. Where that file is missing, this check has nothing to do.
const privateWordsFile = join(import.meta.dirname, '..', '..', 'store', 'private', 'deny-words.txt');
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

const modules = import.meta.glob<Record<string, unknown>>('./strings.en/*.ts', { eager: true });
const parts = Object.entries(modules).flatMap(([file, exports]) =>
  Object.entries(exports)
    .filter(([name]) => name.endsWith('Part'))
    .map(([name, value]) => ({ file: file.replace('./strings.en/', ''), name, value })),
);

/** Arguments for the text functions; several values reach singular and plural branches. */
const SAMPLE_ARGUMENTS = [1, 2, 90];

/** Every text of a part with the path of its key: plain strings, arrays, groups and what the functions return. */
function textsOf(value: unknown, at: string): [string, string][] {
  if (typeof value === 'string') return [[at, value]];
  if (typeof value === 'function') {
    const fn = value as (...args: unknown[]) => unknown;
    return SAMPLE_ARGUMENTS.flatMap((sample) => {
      const same = Array.from({ length: fn.length }, () => sample);
      try {
        return textsOf(fn(...same), at);
      } catch {
        // A function over a list: a list of the sample, as strings.
        try {
          return textsOf(fn(...same.map((one) => [String(one)])), at);
        } catch {
          return [];
        }
      }
    });
  }
  if (Array.isArray(value)) return value.flatMap((one, i) => textsOf(one, `${at}[${i}]`));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, one]) => textsOf(one, at === '' ? key : `${at}.${key}`));
  }
  return [];
}

/** Names that stay German in English sentences (R4, R5 of the design): files, folders and addresses. */
const KEPT_NAMES = [
  '.unraid-backup-nicht-sichern', 'Geänderte Namen.txt', 'Anleitung.txt', 'einstellungen.json', 'backup-notfall.json',
  'unraid-backup-notfallschluessel.txt', 'Wiederherstellen.cmd', 'Wiederherstellen.exe', 'Wiederherstellen.command',
  'wiederherstellen.sh', 'Wiederherstellen',
];
const withoutKeptNames = (text: string): string => KEPT_NAMES.reduce((rest, name) => rest.split(name).join(' '), text);

/** Common German words that are no English words; a hit means a sentence was left untranslated. */
const GERMAN_WORDS = [
  'der', 'das', 'und', 'ist', 'nicht', 'ein', 'eine', 'einen', 'einem', 'einer', 'für', 'mit', 'auf', 'wird', 'werden', 'wurde',
  'noch', 'kein', 'keine', 'oder', 'aber', 'auch', 'bei', 'nach', 'von', 'zum', 'zur', 'sich', 'sind', 'haben', 'kann', 'wenn',
  'dann', 'dass', 'nur', 'schon', 'hier', 'dort', 'alle', 'alles', 'mehr', 'bitte', 'heute', 'gestern', 'morgen', 'seit', 'vor',
  'über', 'unter', 'ohne', 'weil', 'damit', 'dieser', 'diese', 'dieses', 'dein', 'deine', 'du', 'wir', 'ihr',
];
const GERMAN_WORD = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${GERMAN_WORDS.flatMap((word) => [word, word[0]!.toUpperCase() + word.slice(1)]).join('|')})(?![\\p{L}\\p{N}])`,
  'u',
);

/**
 * Backup jargon the English interface never shows, with an optional plural. „Key“ and „check“ are plain English words
 * and allowed. „Snapshot“ is allowed only where the German text names Unraid's snapshots of a VM (see snapshotAllowed).
 * „Target“: the place backups go to is a „destination“ everywhere in the English interface (Etappe 16).
 */
const FORBIDDEN: [string, string][] = [
  ['repository', 'repositor(?:y|ies)'], ['backend', 'backends?'], ['snapshot', 'snapshots?'],
  ['retention', 'retentions?'], ['policy', '(?:policy|policies)'], ['prune', 'prunes?'], ['target', 'targets?'],
];
const forbiddenIn = (text: string, allowSnapshot = false): string[] =>
  FORBIDDEN.filter(
    ([word, pattern]) =>
      !(allowSnapshot && word === 'snapshot') && new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'iu').test(text),
  ).map(([word]) => word);

/** The German texts by key path (walked like the English ones). */
const germanAt = new Map(textsOf(de, ''));
/** English may say „snapshot(s)“ at a key path only where the German text at the same key path says „Snapshot“. */
const snapshotAllowed = (at: string): boolean => /snapshot/i.test(germanAt.get(at) ?? '');

describe('the rules themselves', () => {
  it('find a German rest, and leave English and the kept names alone', () => {
    expect(GERMAN_WORD.test('Das Backup ist fertig.')).toBe(true);
    expect(GERMAN_WORD.test('Noch nie gesichert')).toBe(true);
    expect(GERMAN_WORD.test('The backup is done. You can die another day, in the den, with a hat.')).toBe(false);
    expect(GERMAN_WORD.test(withoutKeptNames('The folder holds the file .unraid-backup-nicht-sichern.'))).toBe(false);
    expect(/[äöüÄÖÜß]/.test(withoutKeptNames('See Geänderte Namen.txt in the folder.'))).toBe(false);
  });

  it('find backup jargon as whole words in any case', () => {
    expect(forbiddenIn('The Snapshot was pruned by the retention policy.')).toEqual(['snapshot', 'retention', 'policy']);
    expect(forbiddenIn('Two Snapshots, three repositories, backends and policies.')).toEqual(['repository', 'backend', 'snapshot', 'policy']);
    expect(forbiddenIn('Show emergency key. Check now. Part of another word: snapshotting.')).toEqual([]);
    expect(forbiddenIn('The target is busy. Two Targets. Not: targeted.')).toEqual(['target']);
    expect(forbiddenIn('This VM has snapshots.', true)).toEqual([]);
    expect(forbiddenIn('This VM has snapshots and a policy.', true)).toEqual(['policy']);
  });

  it('allow snapshot only where the German text at the same key path names it', () => {
    expect(snapshotAllowed('vms.disks.chain')).toBe(true);
    expect(snapshotAllowed('vms.row.snapshots')).toBe(true);
    expect(snapshotAllowed('overview.title')).toBe(false);
    expect(snapshotAllowed('no.such.key')).toBe(false);
  });

  it('read every module under strings.en/', () => {
    const files = readdirSync(join(import.meta.dirname, 'strings.en')).filter((name) => name.endsWith('.ts'));
    expect(Object.keys(modules).map((file) => file.replace('./strings.en/', '')).sort()).toEqual(files.sort());
    expect(files).toContain('base.ts');
  });
});

describe.each(parts)('$file › $name', ({ value }) => {
  const texts = textsOf(value, '');

  it('has texts', () => {
    expect(texts.length).toBeGreaterThan(0);
  });

  it('leaves no German letter and no German word', () => {
    const left = texts.filter(([, text]) => {
      const rest = withoutKeptNames(text);
      return /[äöüÄÖÜß]/.test(rest) || GERMAN_WORD.test(rest);
    });
    expect(left).toEqual([]);
  });

  it('uses no backup jargon, and says snapshot only where the German text at the same key path does', () => {
    const hits = texts.flatMap(([at, text]) => forbiddenIn(text, snapshotAllowed(at)).map((word) => `${at}: ${word}`));
    expect(hits).toEqual([]);
  });

  it('writes English quotation marks, never the German ones', () => {
    expect(texts.filter(([, text]) => /[„‚]/.test(text))).toEqual([]);
  });

  it('keeps nothing personal', () => {
    expect(texts.filter(([, text]) => /cryd/i.test(text) || privateWordsIn(text).length > 0)).toEqual([]);
  });
});

describe('the Help page in English (Etappe 14)', () => {
  const help = (parts.find((part) => 'help' in (part.value as object))!.value as Pick<typeof de, 'help'>).help;

  it('carries the long form of the naming policy of Unraid, word for word (R23)', () => {
    expect(help.trademark).toBe(
      'Unraid® is a registered trademark of Lime Technology, Inc. This application is not affiliated with, endorsed, or sponsored by Lime Technology, Inc.',
    );
  });

  it('says where the program for the PC comes from, without an address (Etappe 19: the downloads are the page’s)', () => {
    const text = help.sections.emergencyPc.paragraphs.join(' ');
    expect(text).toContain(
      'from the downloads at the end of this section, or on the app’s project page on GitHub under “Releases”',
    );
    expect(text).not.toMatch(/https?:|github\.com/);
  });

  it('names the downloads of the program for the PC (Etappe 19)', () => {
    expect(help.downloads.title).toBe('Download the restore program for the PC');
    expect(help.downloads.text('1.2.3')).toBe(
      'Version 1.2.3, as a ZIP from the app’s project page, about 90 MB each. Unpack the ZIP and read the guide in it.',
    );
    expect(help.downloads.systems).toEqual({
      windows: 'Windows',
      'mac-apple': 'Mac with Apple chip',
      'mac-intel': 'Mac with Intel chip',
      linux: 'Linux',
    });
    expect(help.downloads.all).toBe('All versions:');
  });
});

describe('the source of the parts', () => {
  it('holds no carriage return', () => {
    const dir = join(import.meta.dirname, 'strings.en');
    for (const name of readdirSync(dir).filter((one) => one.endsWith('.ts'))) {
      const source = readFileSync(join(dir, name), 'utf8');
      expect(source.includes('\r'), name).toBe(false);
    }
  });
});
