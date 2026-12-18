import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Anleitung.txt (German) and Guide.txt (English) lie in every public ZIP of the program (layoutOf().guide): the guide
// for the emergency at a PC. It is read by someone who is not a programmer, in the Windows editor, without the README.
// This test keeps both plain, self-contained and free of anything personal. Every rule below runs over both files; the
// last block holds what only Guide.txt must satisfy (it has the sections of the German file and no German left).

const DIR = import.meta.dirname;
const ROOT = path.resolve(DIR, '..', '..');
const STRINGS_DE = path.join(ROOT, 'web', 'src', 'strings.de.ts');
const PROGRAM_EN = path.join(ROOT, 'web', 'src', 'strings.en', 'program.ts');
const BASE_EN = path.join(ROOT, 'web', 'src', 'strings.en', 'base.ts');
const TEXTE_CS = path.join(ROOT, 'program', 'window', 'Texte.cs');
const TEXTS_TS = path.join(ROOT, 'program', 'src', 'texts.ts');

/** The only addresses the files may name: none of them personal, each one needed in the emergency. */
const ALLOWED_ADDRESSES = [
  'https://drive.google.com',
  'https://github.com/restic/restic/releases',
  'https://rclone.org/downloads/',
];

/** A command line of the last chapter: indented by four spaces, typed as it stands (restic's own words are allowed there). */
const COMMAND_LINE = /^ {4,}(restic|rclone) /;

/** What differs between the two files. */
interface Variant {
  file: string;
  /** The heading of the section about Google Drive, and the kinds of target and the last chapter. */
  headings: string[];
  /** The file with the sentences of the program that send the reader to a heading of the guide, and the start of its block. */
  sentences: string;
  /** The text that stands before the heading in such a sentence, and how the heading is introduced. */
  sentenceStart: string;
  sentenceHeading: RegExp;
  firstLine: string;
  /** Words the reader does not know, as regular expression sources; whole words, any case, outside the command lines. */
  forbidden: string[];
  /** The one quoted word that may stand in the prose, and forms of it that must still be refused. */
  quoted: { allowed: string; word: RegExp; others: string[] };
}

const DE: Variant = {
  file: 'Anleitung.txt',
  headings: ['Aus Google Drive', 'Aus der Storage Box', 'Aus OneDrive', 'Aus einem S3-Speicher', 'Von der USB-Platte', 'Vom NAS oder PC', 'Wenn das Programm nicht startet'],
  sentences: STRINGS_DE,
  sentenceStart: 'in der Datei „Anleitung.txt“ im Ordner des Programms unter „',
  sentenceHeading: /unter „([^“]+)“/g,
  firstLine: 'Wiederherstellen: die Anleitung für den Notfall',
  forbidden: ['Repository', 'Backend', 'Snapshot', 'Remote', 'Token', 'OAuth', 'Bucket', 'Retention', 'Prune', 'Restore', 'Dump'],
  quoted: { allowed: '„bucket“', word: /\bbucket\b/i, others: ['bucket', 'Bucket', '„Bucket“', '"bucket"', '„bucket'] },
};

// In English "Restore" and "Bucket" are words of the pages the guide quotes (Restore, Bucket, Folder in the bucket), so they
// are allowed. The six words of the glossary stay forbidden; the folder “snapshots” of a backup is the one exception.
const EN: Variant = {
  file: 'Guide.txt',
  headings: ['From Google Drive', 'From the Storage Box', 'From OneDrive', 'From an S3 storage', 'From the USB drive', 'From the NAS or PC', 'If the program doesn’t start'],
  sentences: PROGRAM_EN,
  sentenceStart: 'in the file “Guide.txt” in the folder of the program under “',
  sentenceHeading: /under “([^”]+)”/g,
  firstLine: 'Restore: the guide for an emergency',
  forbidden: ['repositor(?:y|ies)', 'backends?', 'snapshots?', 'retentions?', 'policy|policies', 'prunes?', 'remote', 'token', 'oauth', 'dump'],
  quoted: { allowed: '“snapshots”', word: /\bsnapshots?\b/i, others: ['snapshots', 'Snapshots', '“Snapshots”', '"snapshots"', '“snapshots'] },
};

function read(variant: Variant): string {
  return fs.readFileSync(path.join(DIR, variant.file), 'utf8');
}

/** The file without the allowed addresses: what is left must not name any other place. */
function withoutAllowed(text: string): string {
  let rest = text;
  for (const address of ALLOWED_ADDRESSES) rest = rest.split(address).join('');
  return rest;
}

/** The text outside the command lines and without the one allowed quoted word. */
function proseOf(text: string, variant: Variant): string {
  return text.split('\n').filter((line) => !COMMAND_LINE.test(line)).join('\n').split(variant.quoted.allowed).join('');
}

/** A heading is a line with a line of only `=` or `-` under it, at least as long as the heading. */
function headingsOf(text: string): string[] {
  const lines = text.split('\n');
  const headings: string[] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    const line = lines[i]!;
    const under = lines[i + 1]!;
    if (line.trim() !== '' && /^(=+|-+)$/.test(under) && under.length >= line.length) headings.push(line);
  }
  return headings;
}

/** The marks under the headings, in order: `=` for a chapter, `-` for a section. */
function levelsOf(text: string): string[] {
  const lines = text.split('\n');
  const levels: string[] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (lines[i]!.trim() !== '' && /^(=+|-+)$/.test(lines[i + 1]!) && lines[i + 1]!.length >= lines[i]!.length) levels.push(lines[i + 1]![0]!);
  }
  return levels;
}

/** The \u escapes of a source file as the characters they stand for. */
function unescaped(text: string): string {
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_all, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** The sentence at `key:` in the program's part of a strings file (the app has its own), with its \u escapes as characters. */
function sentenceOf(file: string, key: string): string {
  const all = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const start = all.indexOf('  program: {');
  expect(start).toBeGreaterThan(0);
  const lines = all.slice(start).filter((line) => line.trimStart().startsWith(`${key}:`));
  expect(lines, key).toHaveLength(1);
  return unescaped(lines[0]!);
}

describe.each([DE, EN])('$file', (variant) => {
  it('exists, in UTF-8 without BOM, with LF line ends only and no tab', () => {
    const bytes = fs.readFileSync(path.join(DIR, variant.file));
    expect(bytes.length).toBeGreaterThan(1000);
    expect([...bytes.subarray(0, 3)]).not.toEqual([0xef, 0xbb, 0xbf]);
    const text = bytes.toString('utf8');
    expect(text).not.toContain('\r');
    expect(text).not.toContain('\t');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('has no line longer than 100 characters', () => {
    const long = read(variant).split('\n').map((line, index) => ({ line: index + 1, length: [...line].length })).filter((entry) => entry.length > 100);
    expect(long).toEqual([]);
  });

  it('has the heading for Google Drive and one heading per kind of target', () => {
    const headings = headingsOf(read(variant));
    for (const heading of variant.headings) {
      expect(headings, heading).toContain(heading);
    }
  });

  it('has every heading that the sentences of the program send the reader to', () => {
    const headings = headingsOf(read(variant));
    for (const key of ['gdrivePathNotFound', 'gdrive_folder_twice']) {
      const sentence = sentenceOf(variant.sentences, key);
      expect(sentence, key).toContain(variant.sentenceStart);
      const named = [...sentence.matchAll(variant.sentenceHeading)].map((match) => match[1]!);
      expect(named, key).not.toEqual([]);
      for (const heading of named) expect(headings, `${key}: ${heading}`).toContain(heading);
    }
  });

  it('names nothing personal and no place the reader cannot reach', () => {
    // The one allowed registry name in the German file: step 1 of the emergency steps says to log in at ghcr.io before the
    // install (no account, no address of the image); it may stand once. The English file is written for the public image.
    const registry = read(variant).split('ghcr.io').length - 1;
    expect(registry).toBeLessThanOrEqual(variant === DE ? 1 : 0);
    const rest = withoutAllowed(read(variant)).split('ghcr.io').join('');
    for (const pattern of [/github/i, /ghcr/i, /http:\/\//i, /https:\/\//i, /\b\d{1,3}(\.\d{1,3}){3}\b/, /Abschnitt \d/, /\bsection \d/i, /README/i, /\brepo(sitor|\b)/i]) {
      expect(rest, String(pattern)).not.toMatch(pattern);
    }
  });

  it('is plain text: no Markdown marks', () => {
    const text = read(variant);
    expect(text).not.toContain('`');
    expect(text).not.toContain('**');
    expect(text.split('\n').filter((line) => /^\s*#/.test(line))).toEqual([]);
  });

  it('uses none of the technical words outside the command lines', () => {
    const prose = proseOf(read(variant), variant);
    for (const word of variant.forbidden) expect(prose, word).not.toMatch(new RegExp(`\\b(?:${word})\\b`, 'i'));
  });

  it('allows the one quoted word only in exactly its quoted form; the word in any other form is refused', () => {
    const text = read(variant);
    expect(text).toContain(variant.quoted.allowed);
    expect(proseOf(text, variant)).not.toMatch(variant.quoted.word);
    // Exactly this form is taken out: no quotes, other quotes, a capital or a missing closing quote still count.
    for (const other of variant.quoted.others) {
      expect(proseOf(`${text}\n${other}`, variant), other).toMatch(variant.quoted.word);
    }
  });

  it('starts with what it is for and names no version of the program', () => {
    const text = read(variant);
    expect(text.split('\n')[0]).toBe(variant.firstLine);
    expect(text).not.toMatch(/Version \d/);
  });
});

describe('t.help and the emergency sheet', () => {
  it('name no host, no address but 127.0.0.1, no account and no address of the source', () => {
    const text = fs.readFileSync(STRINGS_DE, 'utf8');
    const lines = text.split(/\r?\n/);
    // The block of t.help ends at the first line with two spaces and `},` after its start; EMERGENCY_STEPS ends at `];`.
    const helpStart = lines.indexOf('  help: {');
    expect(helpStart).toBeGreaterThan(0);
    const helpEnd = lines.indexOf('  },', helpStart);
    expect(helpEnd).toBeGreaterThan(helpStart);
    const stepsStart = lines.findIndex((line) => line.startsWith('const EMERGENCY_STEPS'));
    expect(stepsStart).toBeGreaterThan(0);
    const stepsEnd = lines.indexOf('];', stepsStart);
    expect(stepsEnd).toBeGreaterThan(stepsStart);
    const parts = [lines.slice(helpStart, helpEnd + 1).join('\n'), lines.slice(stepsStart, stepsEnd + 1).join('\n')];
    for (const part of parts) {
      // The one allowed registry name (the update sentence of the help page), the one sentence that tells how to
      // write the variable ALLOWED_HOSTS and (Etappe 14) the one place that says where the program for the PC comes
      // from, by the name of the platform and without an address, are taken out; nothing else of this kind may stand
      // there.
      const rest = part
        .split('ghcr.io').join('')
        .split('ohne http:// oder https://').join('')
        .split('auf der Projektseite der App bei GitHub unter „Releases“').join('');
      expect(rest).not.toMatch(/https?:\/\//i);
      expect(rest).not.toMatch(/github/i);
      expect(rest).not.toMatch(/@/);
      for (const ip of rest.match(/\b\d{1,3}(\.\d{1,3}){3}\b/g) ?? []) expect(ip).toBe('127.0.0.1');
      expect(rest).not.toMatch(/\b[a-z0-9-]+\.(io|com|de|net|org|local|lan|home|internal)\b/i);
    }
  });
});

// What only Guide.txt must satisfy.

const GUIDE_EN = (): string => read(EN);
const GUIDE_DE = (): string => read(DE);

/** The numbers at the start of the numbered lines, in order (the steps of the lists). */
function numbersOf(text: string): string[] {
  return text.split('\n').flatMap((line) => {
    const match = line.match(/^( *)(\d+)\. /);
    return match ? [`${match[1]!.length}:${match[2]!}`] : [];
  });
}

function squash(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Names that stay German in the English guide (R5): files, folders and addresses, as they are on disk. */
const KEPT_NAMES = [
  '.unraid-backup-nicht-sichern', 'Geänderte Namen.txt', 'Anleitung.txt', 'einstellungen.json', 'backup-notfall.json',
  'unraid-backup-notfallschluessel.txt', 'Wiederherstellen.cmd', 'Wiederherstellen.exe', 'Wiederherstellen.command',
  'wiederherstellen.sh', 'ub-wiederherstellen-…-fenster', 'ub-wiederherstellen-…', 'unraid-backup-programm', 'Wiederherstellen',
];
const withoutKeptNames = (text: string): string => KEPT_NAMES.reduce((rest, name) => rest.split(name).join(' '), text);

/** Common German words that are no English words (the list of web/src/strings.en.test.ts); a hit means a sentence was left untranslated. */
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

/** The value after `key:` in a strings file: on its line or on the next one; a single-quoted or double-quoted string. */
function valueOf(file: string, key: string, prefix = ''): string {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const start = new RegExp(`^\\s*${prefix}${key}\\s*[:=]\\s*`);
  const at = lines.findIndex((line) => start.test(line));
  expect(at, `${key} in ${path.basename(file)}`).toBeGreaterThanOrEqual(0);
  let rest = lines[at]!.replace(start, '');
  if (rest === '') rest = lines[at + 1]!.trim();
  const quote = rest[0]!;
  expect(["'", '"']).toContain(quote);
  const end = rest.lastIndexOf(quote);
  return unescaped(rest.slice(1, end));
}

describe('Guide.txt, as the English version of Anleitung.txt', () => {
  it('has the sections of Anleitung.txt: the same count, the same order, the same levels and the same numbering', () => {
    const de = headingsOf(GUIDE_DE());
    const en = headingsOf(GUIDE_EN());
    expect(en).toHaveLength(de.length);
    expect(levelsOf(GUIDE_EN())).toEqual(levelsOf(GUIDE_DE()));
    expect(numbersOf(GUIDE_EN())).toEqual(numbersOf(GUIDE_DE()));
    // The headings are English: none of them is the German one.
    for (const [index, heading] of en.entries()) expect(heading, `heading ${index + 1}`).not.toBe(de[index]);
  });

  it('has as many command lines, as many lines of code and as many numbered steps as Anleitung.txt', () => {
    const count = (text: string, pattern: RegExp): number => text.split('\n').filter((line) => pattern.test(line)).length;
    for (const pattern of [COMMAND_LINE, /^ {4,}\S/, /^\s*\d+\. /, /^- /, /^ {4}- /]) {
      expect(count(GUIDE_EN(), pattern), String(pattern)).toBe(count(GUIDE_DE(), pattern));
    }
    // The tools stay what they are, in the same places: restic and rclone with their options.
    const options = (text: string): string[] => [...text.matchAll(/ (--[a-z-]+|-o s3\.bucket-lookup=dns|-r|-t)\b/g)].map((match) => match[1]!);
    expect(options(GUIDE_EN())).toEqual(options(GUIDE_DE()));
  });

  it('keeps the file and folder names, and names the guide Guide.txt where it names itself', () => {
    const text = GUIDE_EN();
    for (const name of ['Wiederherstellen.cmd', 'Wiederherstellen.exe', 'Wiederherstellen.command', 'wiederherstellen.sh', 'backup-notfall.json', 'Geänderte Namen.txt', 'unraid-backup-programm']) {
      expect(text, name).toContain(name);
    }
    expect(text).toContain('Wiederherstellen-<Version>-windows.zip');
    expect(text).not.toMatch(/Anleitung/);
  });

  it('has no German letter or word left outside the kept names', () => {
    // A kept name may be broken over two lines (“Geänderte” / “Namen.txt”): look at it with the line breaks closed up first.
    const rest = withoutKeptNames(GUIDE_EN().replace(/Geänderte\s+Namen\.txt/g,'Geänderte Namen.txt'));
    expect(rest.match(/[äöüÄÖÜß]/g) ?? []).toEqual([]);
    const hits = rest.split('\n').flatMap((line, index) => {
      const match = line.match(GERMAN_WORD);
      return match ? [`${index + 1}: ${match[0]} (${line.trim()})`] : [];
    });
    expect(hits).toEqual([]);
  });

  it('is written for the public image: the install is from the Apps tab, with no sign-in at a registry', () => {
    const text = squash(GUIDE_EN());
    expect(text).not.toMatch(/ghcr|registry|log ?in at|sign(?:ing)? in at/i);
    expect(text).toContain('You install the app from the “Apps” tab in Unraid');
  });

  it('uses English quotation marks and apostrophes in the prose', () => {
    const text = GUIDE_EN();
    expect(text).not.toMatch(/[„‚«»‹›]/);
    expect(text.split('“').length).toBe(text.split('”').length);
    // Every opening mark comes before its closing mark, line by line over the whole file (nesting is allowed).
    let depth = 0;
    for (const char of text) {
      if (char === '“') depth++;
      if (char === '”') depth--;
      expect(depth).toBeGreaterThanOrEqual(0);
    }
    expect(depth).toBe(0);
    // Apostrophes are written as ’; a straight one stands only in the lines of code (PowerShell and shell quotes).
    const prose = text.split('\n').filter((line) => !/^ {4,}\S/.test(line)).join('\n');
    expect(prose).not.toContain("'");
  });

  it('uses the wording of the glossary', () => {
    // „TPM state“ is the label the page shows; it is no „state“ of a backup.
    const prose = proseOf(GUIDE_EN(), EN).split('TPM state').join('TPM');
    for (const [bad, why] of [
      [/\bgoal\b|\btargets?\b/i, 'destination, not target'],
      [/\bstates?\b/i, 'version, not state'],
      [/\btick(ed)?\b/i, 'select, not tick'],
      [/\bcreate a backup of\b/i, 'back up'],
      [/\bsave (the )?backups?\b/i, 'back up'],
    ] as const) {
      expect(prose, why).not.toMatch(bad);
    }
  });

  it('quotes the sentences and labels of the English program word for word', () => {
    const guide = squash(GUIDE_EN());
    const quoted: [string, string][] = [];
    // The window (Texte.cs, the En… constants).
    for (const name of ['EnM1', 'EnM2Start', 'EnM2End', 'EnM3', 'EnM4Start', 'EnM4End', 'EnM5', 'EnF1', 'EnF1Open', 'EnF1Quit']) {
      quoted.push([name, valueOf(TEXTE_CS, name, 'public const string ')]);
    }
    // The text window (texts.ts, textsEn).
    const textsEn = fs.readFileSync(TEXTS_TS, 'utf8').split('export const textsEn')[1]!;
    for (const key of ['start', 'ended']) {
      const line = textsEn.split(/\r?\n/).find((one) => one.trimStart().startsWith(`${key}:`))!;
      quoted.push([`textsEn.${key}`, unescaped(line.slice(line.indexOf("'") + 1, line.lastIndexOf("'")))]);
    }
    // The page of the program (programPart, its group `program`): a key with its string on the same line.
    const programLines = fs.readFileSync(PROGRAM_EN, 'utf8').split(/\r?\n/);
    const programBlock = programLines.slice(programLines.indexOf('  program: {')).join('\n');
    for (const key of [
      'where', 'kindSftp', 'kindFolder', 'kindOneDrive', 'kindGoogleDrive', 'kindS3', 'openFile', 'fileTarget', 'fileUnused', 'fileBad', 'fileNone',
      'notAnsweringWindow', 'quitDone', 'oneDrivePath', 'gdrivePath', 'gdriveClientId', 'gdriveClientSecret', 'signedIn', 'gdriveSignedIn',
      'folderPath', 'choose', 'open', 'quit', 'another', 'password', 'secret', 'host', 'port', 'user', 'folder',
    ]) {
      const match = programBlock.match(new RegExp(`(?:^|[\\s,{])${key}: '((?:[^'\\\\]|\\\\.)*)'`, 'm'));
      expect(match, key).not.toBeNull();
      quoted.push([`program.${key}`, unescaped(match![1]!)]);
    }
    // Sentences of the errors (program.errors and the shared ones).
    for (const [file, key] of [
      [PROGRAM_EN, 'path_not_found'], [PROGRAM_EN, 'target_unreachable'], [PROGRAM_EN, 'signin_port_busy'], [PROGRAM_EN, 'target_host_key_changed'],
      [PROGRAM_EN, 'target_wrong_password'], [BASE_EN, 'target_auth_failed'], [BASE_EN, 'program_not_a_target'], [BASE_EN, 's3_key_refused'], [BASE_EN, 's3_unreachable'],
    ] as const) {
      // The guide may stop a long sentence of the page after its first part and write „…“ for the rest.
      quoted.push([`${path.basename(file)}.${key}`, valueOf(file, key).replace(/ Quit it or restart the PC.*$/, '')]);
    }
    const missing = quoted.filter(([, text]) => !guide.includes(squash(text))).map(([name, text]) => `${name}: ${text}`);
    expect(missing).toEqual([]);
  });
});
