import { textsFor, type Texts } from './texts.ts';

// What the program does when it crashes (uncaughtException, unhandledRejection) or fails at the start: one line with
// the name of the error, never its message or Node's stack (both can name a path), and the end with 1. The handler of
// 'exit' (main.ts) still removes the session folder.

export function crashHandler(
  say: (line: string) => void,
  exit: (code: number) => void,
  texts: Texts = textsFor('de'),
): (err: unknown) => void {
  return (err) => {
    const name = err instanceof Error ? err.name : typeof err;
    say(texts.failed(String(name).replace(/\s+/g, ' ')));
    exit(1);
  };
}
