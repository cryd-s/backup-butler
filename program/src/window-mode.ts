import { textsFor, type Texts } from './texts.ts';

// The program inside the window of Windows (Wiederherstellen.exe, program/window/): the window starts Node hidden with
// `--window`, reads the one line with the address, shows the page itself, and asks Node to end by closing its input.
// Without the switch everything stays as it is in a text window (the launch scripts and smoke.ts start without it).

/** The switch the window starts the program with. */
export const WINDOW_SWITCH = '--window';

/** The start of the one line for the window: the address with the one-time key. Not for a person. */
export const WINDOW_LINE_PREFIX = 'UB-ADRESSE ';

/** True when the program was started with exactly `--window` among its arguments. */
export function windowMode(argv: readonly string[]): boolean {
  return argv.includes(WINDOW_SWITCH);
}

/**
 * The lines with the address (`address` carries the one-time key). Without the window the two lines of the text window,
 * as before; with it only the line for the window (N9): the lines for a person before a text window would carry the
 * key a second time.
 */
export function addressLines(address: string, minutes: number, window: boolean, texts: Texts = textsFor('de')): string[] {
  if (window) return [`${WINDOW_LINE_PREFIX}${address}`];
  return [texts.start, texts.address(address, minutes)];
}

/**
 * The end of the input is the window's request to end: `end` once, at its 'end' or 'close' (the window closed the
 * pipe, or it is gone). The input is resumed, or Node would never see its end.
 */
export function endWithInput(stdin: NodeJS.ReadableStream, end: () => void | Promise<void>): void {
  let ended = false;
  const once = (): void => {
    if (ended) return;
    ended = true;
    void end();
  };
  stdin.on('end', once);
  stdin.on('close', once);
  stdin.resume();
}
