import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { textsFor } from './texts.ts';
import { addressLines, endWithInput, WINDOW_LINE_PREFIX, WINDOW_SWITCH, windowMode } from './window-mode.ts';

// The program's own lines in German: no test depends on the language of the machine.
const texts = textsFor('de');

const MAIN = fs.readFileSync(path.join(import.meta.dirname, 'main.ts'), 'utf8');

/** An address as main.ts makes it: the server's address and a key of 32 random bytes as base64url. */
function address(): string {
  return `http://127.0.0.1:51234/?k=${crypto.randomBytes(32).toString('base64url')}`;
}

describe('the window mode', () => {
  it('windowMode is true only with --window', () => {
    expect(WINDOW_SWITCH).toBe('--window');
    expect(windowMode(['node', 'program.mjs', '--window'])).toBe(true);
    expect(windowMode(['node', 'program.mjs'])).toBe(false);
    expect(windowMode(['node', 'program.mjs', '--version'])).toBe(false);
    // Only the switch itself, never a word that starts or ends like it.
    expect(windowMode(['node', 'program.mjs', '--windows'])).toBe(false);
    expect(windowMode(['node', 'program.mjs', '-window'])).toBe(false);
    expect(windowMode(['node', 'program.mjs', 'window'])).toBe(false);
  });

  it('addressLines without window are texts.start and texts.address as today', () => {
    const url = address();
    expect(addressLines(url, 10, false)).toEqual([texts.start, texts.address(url, 10)]);
    expect(addressLines(url, 7, false)[1]).toBe(texts.address(url, 7));
  });

  it('with --window the only line with the key is UB-ADRESSE', () => {
    const url = address();
    const key = new URL(url).searchParams.get('k')!;
    const lines = addressLines(url, 10, true);
    expect(WINDOW_LINE_PREFIX).toBe('UB-ADRESSE ');
    expect(lines).toEqual([`UB-ADRESSE ${url}`]);
    expect(lines.filter((line) => line.includes(key))).toEqual([`UB-ADRESSE ${url}`]);
    // None of the lines for a person before a text window (N9).
    expect(lines).not.toContain(texts.start);
    expect(lines.some((line) => line.startsWith('Falls sich der Browser'))).toBe(false);

    // main.ts prints the address only through addressLines, says texts.connected only without the window, and opens
    // no browser in it.
    expect(MAIN).not.toMatch(/texts\.address\(/);
    expect(MAIN).not.toMatch(/say\(texts\.start\)/);
    expect(MAIN).toMatch(/for \(const line of addressLines\(address, PROGRAM_KEY_MS \/ 60_000, inWindow, texts\)\) say\(line\);/);
    expect(MAIN).toMatch(/if \(!inWindow\) say\(texts\.connected\(url\)\);/);
    expect(MAIN).toMatch(/if \(inWindow\) endWithInput\(process\.stdin, end\);/);
    expect(MAIN).toMatch(/if \(!inWindow && process\.env\.UB_PROGRAM_NO_BROWSER !== '1'\) openBrowser\(address, process\.platform\);/);
  });

  it('says the lines for a person in the language it is given, and main.ts reads the language of the system once', () => {
    const en = textsFor('en');
    const url = address();
    expect(addressLines(url, 10, false, en)).toEqual([en.start, en.address(url, 10)]);
    expect(addressLines(url, 10, false)).toEqual([texts.start, texts.address(url, 10)]);
    expect(addressLines(url, 10, true, en)).toEqual([`UB-ADRESSE ${url}`]);
    expect(MAIN.match(/systemLang\(/g)).toHaveLength(1);
    expect(MAIN).toMatch(/textsFor\(systemLang\(process\.env, Intl\.DateTimeFormat\(\)\.resolvedOptions\(\)\.locale\)\)/);
  });

  it('endWithInput resumes the input and calls end once on end and on close', async () => {
    for (const events of [['end'], ['close'], ['end', 'close'], ['close', 'end', 'end']]) {
      const input = Object.assign(new EventEmitter(), { resume: vi.fn() });
      const end = vi.fn(() => Promise.resolve());
      endWithInput(input as unknown as NodeJS.ReadableStream, end);
      expect(input.resume).toHaveBeenCalledTimes(1);
      expect(end).not.toHaveBeenCalled();
      for (const event of events) input.emit(event);
      await Promise.resolve();
      expect(end, events.join(',')).toHaveBeenCalledTimes(1);
    }
    // An end without a promise is taken the same way.
    const input = Object.assign(new EventEmitter(), { resume: vi.fn() });
    const end = vi.fn();
    endWithInput(input as unknown as NodeJS.ReadableStream, end);
    input.emit('close');
    expect(end).toHaveBeenCalledTimes(1);
  });
});
