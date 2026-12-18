import { describe, expect, it } from 'vitest';
import { badName, foldedKey, numberedName, WINDOWS_NAME_MAX, windowsName } from './windows-names.ts';

/** Names Windows takes as they are (the brief's list). */
const TAKEN = [
  'Gr\u00fc\u00dfe \u00e4\u00f6\u00fc \u00df.txt', 'Foto.jpg', '.bashrc', 'a~b.txt', 'Concert.txt', 'COM10', 'x\u{1F600}.txt',
  '\ufffd.txt', 'a'.repeat(255), 'a b', 'a\u00a0b', 'a\u3000b.txt', 'Meine Bilder 2024',
];
/** Blanks the Explorer's ZIP folder drops at the start or the end of a name (probes 5 and 6 of the final review), and the rest of the class. */
const BLANKS = ['\u00a0', '\u2000', '\u2005', '\u200a', '\u200b', '\u3000', '\ufeff', '\u1680', '\u2028', '\u2029', '\u202f', '\u205f'];
/** Names that need a change, from every step of the rule. */
const CHANGED = [
  'Bericht: 2026?.txt', 'a\\b', 'x<y>z|"*', '\u0001a\u007f', 'ende.', 'raum ', 'a. .', '...', 'CON.', 'CON', 'con.txt',
  'CON .txt', 'COM\u00b9.log', 'conin$', 'BERICH~1.TXT', 'ABC~12', 'CON .', ' ', '.', '..', 'nul', 'LPT\u00b3 .x',
  'AUX.tar.gz', '\u0000', '  ', '. .', 'cOn.txt', 'Lpt1 .tar.gz', 'conout$.x', 'Nul  .txt', 'aux', 'abcdef~7',
  'CON.' + 'a'.repeat(251), 'CON.' + 'a'.repeat(249) + '\u{1F600}', 'CON' + ' '.repeat(248) + '.txt',
  'ABCDEF~' + '1'.repeat(244) + '.txt', 'ABCDEF~' + '1'.repeat(248), 'a\ud800b', '',
  ' Foto.jpg', '   Ordner', ' CON.txt', '\u00a0CON', 'x.\u00a0', 'x\u00a0.', 'x . \u3000.', '\u00a0 \ufeff', '\u200b',
  ...BLANKS.flatMap((blank) => [`${blank}a.txt`, `a${blank}`]),
  'a'.repeat(254) + '\u00a0b', ' ' + 'a'.repeat(260) + '.txt',
];

/** The Explorer's ZIP folder, written here as a rule of its own: it drops blanks at both ends of a name (A1). */
const EXPLORER_TRIMS = /^[\p{White_Space}\u200b\ufeff]+|[\p{White_Space}\u200b\ufeff]+$/gu;

/** What every name in a ZIP for Windows must be. */
function expectTaken(r: string): void {
  expect(r).not.toBe('');
  expect(badName(r, 'win32')).toBe(false);
  expect(r.length).toBeLessThanOrEqual(WINDOWS_NAME_MAX);
  expect(r.isWellFormed()).toBe(true);
  // The Explorer takes it as it is.
  expect(r.replace(EXPLORER_TRIMS, '')).toBe(r);
}

describe('windowsName', () => {
  it('replaces each character Windows does not allow by an underscore', () => {
    expect(windowsName('Bericht: 2026?.txt')).toBe('Bericht_ 2026_.txt');
    expect(windowsName('a\\b')).toBe('a_b');
    expect(windowsName('x<y>z|"*')).toBe('x_y_z___');
    expect(windowsName('\u0001a\u007f')).toBe('_a_');
  });

  it('makes a dot or a space at the end harmless', () => {
    expect(windowsName('ende.')).toBe('ende_');
    expect(windowsName('raum ')).toBe('raum_');
    expect(windowsName('a. .')).toBe('a___');
    expect(windowsName('...')).toBe('___');
    expect(windowsName('CON.')).toBe('CON_');
    // Several at the end, and a name of only dots or spaces: each one becomes an underscore.
    expect(windowsName('Bericht . . ')).toBe('Bericht_____');
    expect(windowsName(' ')).toBe('_');
    expect(windowsName('  ')).toBe('__');
    expect(windowsName('.')).toBe('_');
    expect(windowsName('..')).toBe('__');
    expect(windowsName('. .')).toBe('___');
    expect(windowsName('CON .')).toBe('CON__');
  });

  it('makes a blank at the start, and blanks of every kind at the end, harmless', () => {
    // The Explorer's ZIP folder drops them when it unpacks: ' Foto.jpg' beside 'Foto.jpg' would become one file (A1).
    expect(windowsName(' Foto.jpg')).toBe('_Foto.jpg');
    expect(windowsName('   Ordner')).toBe('___Ordner');
    for (const blank of BLANKS) {
      expect(windowsName(`${blank}a.txt`), blank.codePointAt(0)!.toString(16)).toBe('_a.txt');
      expect(windowsName(`a${blank}`), blank.codePointAt(0)!.toString(16)).toBe('a_');
    }
    // Dots and blanks at the end are one class: neither can be left over behind the other.
    expect(windowsName('x.\u00a0')).toBe('x__');
    expect(windowsName('x\u00a0.')).toBe('x__');
    expect(windowsName('x . \u3000.')).toBe('x_____');
    // Before step 3: a blank in front of a reserved stem makes it no reserved stem; a space before its dot is as before.
    expect(windowsName(' CON.txt')).toBe('_CON.txt');
    expect(windowsName('\u00a0CON')).toBe('_CON');
    expect(windowsName('CON .txt')).toBe('CON _.txt');
    // A name of only such characters, and one alone.
    expect(windowsName('\u00a0 \ufeff')).toBe('___');
    expect(windowsName('\u200b')).toBe('_');
    // Inside a name nothing changes.
    for (const n of ['a b', 'a\u00a0b', 'a\u3000b.txt', 'a\ufeffb', 'Meine Bilder 2024']) expect(Object.is(windowsName(n), n)).toBe(true);
  });

  it('puts an underscore after a reserved stem or a short name', () => {
    expect(windowsName('CON')).toBe('CON_');
    expect(windowsName('con.txt')).toBe('con_.txt');
    expect(windowsName('CON .txt')).toBe('CON _.txt');
    expect(windowsName('COM\u00b9.log')).toBe('COM\u00b9_.log');
    expect(windowsName('conin$')).toBe('conin$_');
    expect(windowsName('BERICH~1.TXT')).toBe('BERICH~1_.TXT');
    expect(windowsName('ABC~12')).toBe('ABC~12_');
    // In any case, with several extensions, with spaces before the dot.
    expect(windowsName('cOn.txt')).toBe('cOn_.txt');
    expect(windowsName('Lpt1 .tar.gz')).toBe('Lpt1 _.tar.gz');
    expect(windowsName('conout$.x')).toBe('conout$_.x');
    expect(windowsName('Nul  .txt')).toBe('Nul  _.txt');
    expect(windowsName('aux')).toBe('aux_');
    expect(windowsName('AUX.tar.gz')).toBe('AUX_.tar.gz');
    expect(windowsName('LPT\u00b3 .x')).toBe('LPT\u00b3 _.x');
    expect(windowsName('abcdef~7')).toBe('abcdef~7_');
  });

  it('leaves a name Windows takes untouched', () => {
    for (const n of TAKEN) {
      expect(Object.is(windowsName(n), n)).toBe(true);
      expect(badName(n, 'win32')).toBe(false);
    }
  });

  it('never makes a name Windows refuses', () => {
    for (const n of [...TAKEN, ...CHANGED]) expectTaken(windowsName(n));
  });

  it('cuts a name longer than Windows takes, never into its first eight characters', () => {
    expect(windowsName('CON.' + 'a'.repeat(251))).toBe('CON_.' + 'a'.repeat(250));
    // The part before the last dot is cut first, down to its first eight characters.
    expect(windowsName('Bericht: ' + 'x'.repeat(250) + '.pdf')).toBe('Bericht_ ' + 'x'.repeat(242) + '.pdf');
    expect(windowsName('abcdefghij.' + 'x'.repeat(250))).toBe('abcdefgh.' + 'x'.repeat(246));
    // A cut that ends on a dot or a space: step 2 once more; also on a blank of another kind.
    expect(windowsName('nul.' + 'a'.repeat(249) + ' b')).toBe('nul_.' + 'a'.repeat(249) + '_');
    expect(windowsName('a'.repeat(254) + '\u00a0b')).toBe('a'.repeat(254) + '_');
    // A blank at the start stays an underscore through the cut.
    expect(windowsName(' ' + 'a'.repeat(260) + '.txt')).toBe('_' + 'a'.repeat(250) + '.txt');
  });

  it('cuts by whole characters when the cut falls inside a surrogate pair', () => {
    const r = windowsName('CON.' + 'a'.repeat(249) + '\u{1F600}');
    expect(r).toBe('CON_.' + 'a'.repeat(249));
    expect(r.length).toBe(254);
    expect(r.isWellFormed()).toBe(true);
  });

  it('never makes a reserved stem or a short name by the cut', () => {
    // Decision (brief open): the cut takes the underscore of step 3 away again; the rule then cuts one character more
    // and puts the underscore back as in step 3.
    expect(windowsName('CON' + ' '.repeat(248) + '.txt')).toBe('CON' + ' '.repeat(247) + '_.txt');
    expect(windowsName('ABCDEF~' + '1'.repeat(244) + '.txt')).toBe('ABCDEF~' + '1'.repeat(243) + '_.txt');
    expect(windowsName('ABCDEF~' + '1'.repeat(248))).toBe('ABCDEF~' + '1'.repeat(247) + '_');
    for (const n of ['CON' + ' '.repeat(248) + '.txt', 'ABCDEF~' + '1'.repeat(244) + '.txt', 'ABCDEF~' + '1'.repeat(248)]) {
      expect(windowsName(n).length).toBe(WINDOWS_NAME_MAX);
    }
  });

  it('reads a half surrogate pair as an unreadable character and never gives an empty name', () => {
    // Decision (brief open): a ZIP holds UTF-8, which has no half pair; without this two such names would fall
    // together in the ZIP unnoticed. An empty name Windows does not take.
    expect(windowsName('a\ud800b')).toBe('a\ufffdb');
    expect(windowsName('\udfff')).toBe('\ufffd');
    expect(windowsName('')).toBe('_');
  });

  it('gives the same name for the same name every time', () => {
    for (const n of [...TAKEN, ...CHANGED]) expect(windowsName(n)).toBe(windowsName(n));
    // Applied to its own result it changes nothing more.
    for (const n of [...TAKEN, ...CHANGED]) expect(windowsName(windowsName(n))).toBe(windowsName(n));
  });
});

describe('numberedName', () => {
  it('numbers a twin before its extension, a folder at its end', () => {
    expect(numberedName('foto.jpg', 2, false)).toBe('foto (2).jpg');
    expect(numberedName('archiv.tar.gz', 3, false)).toBe('archiv.tar (3).gz');
    expect(numberedName('.bashrc', 2, false)).toBe('.bashrc (2)');
    expect(numberedName('ohne', 2, false)).toBe('ohne (2)');
    expect(numberedName('Fotos 2024.1', 2, true)).toBe('Fotos 2024.1 (2)');
    expect(numberedName('ohne', 12, true)).toBe('ohne (12)');
    expect(numberedName('CON_.txt', 2, false)).toBe('CON_ (2).txt');
  });

  it('keeps a numbered name within 255 characters by whole characters', () => {
    expect(numberedName('a'.repeat(251) + '.txt', 2, false)).toBe('a'.repeat(247) + ' (2).txt');
    const r = numberedName('\u{1F600}'.repeat(125) + 'b.txt', 2, false);
    expect(r).toBe('\u{1F600}'.repeat(123) + ' (2).txt');
    expect(r.length).toBe(254);
    expect(r.isWellFormed()).toBe(true);
    // A file without an extension, and one whose cut ends on a space (step 2 once more).
    expect(numberedName('x'.repeat(255), 10, false)).toBe('x'.repeat(250) + ' (10)');
    expect(numberedName('a.' + 'b'.repeat(248) + ' cccc', 2, false)).toBe('a (2).' + 'b'.repeat(248) + '_');
  });

  it('cuts a numbered folder from the end of its whole name', () => {
    const r = numberedName('a.' + 'b'.repeat(253), 2, true);
    expect(r).toBe('a.' + 'b'.repeat(249) + ' (2)');
    expect(r.length).toBe(255);
  });

  it('never makes a name Windows refuses', () => {
    const safe = [...TAKEN, ...CHANGED].map(windowsName);
    for (const s of safe) {
      for (const n of [2, 3, 10, 1_000_000]) {
        for (const isDir of [false, true]) {
          const r = numberedName(s, n, isDir);
          expectTaken(r);
          expect(r).toBe(numberedName(s, n, isDir));
        }
      }
    }
  });

  it('can give back the name it was given: only the caller\'s check per folder makes a number a new name', () => {
    // The cut takes ' (2)' away and the number puts it back; the caller raises n until the folded key is free.
    const file = 'a'.repeat(247) + ' (2).txt';
    const folder = 'a'.repeat(251) + ' (2)';
    expect(numberedName(file, 2, false)).toBe(file);
    expect(numberedName(folder, 2, true)).toBe(folder);
    expect(foldedKey(numberedName(file, 3, false), 'win32')).not.toBe(foldedKey(file, 'win32'));
    expect(foldedKey(numberedName(folder, 3, true), 'win32')).not.toBe(foldedKey(folder, 'win32'));
  });
});

describe('the rule moved from the program', () => {
  it('folds names as Windows does and leaves other systems alone', () => {
    expect(foldedKey('Foto.jpg', 'win32')).toBe(foldedKey('foto.JPG', 'win32'));
    expect(foldedKey('stra\u00dfe', 'win32')).not.toBe(foldedKey('STRASSE', 'win32'));
    expect(foldedKey('a', 'linux')).toBeNull();
    expect(badName('a:b', 'linux')).toBe(false);
  });
});
