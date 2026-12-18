import { describe, expect, it, vi } from 'vitest';
import { crashHandler } from './crash.ts';
import { textsFor } from './texts.ts';

// The program's own lines in German: no test depends on the language of the machine.
const texts = textsFor('de');

describe('crashHandler', () => {
  it('prints the name of the error and never its message, then ends with 1', () => {
    const say = vi.fn<(line: string) => void>();
    const exit = vi.fn<(code: number) => void>();
    const onCrash = crashHandler(say, exit);

    onCrash(new TypeError("ENOENT: no such file, open 'C:\\Users\\x\\AppData\\Local\\Temp\\ub-wiederherstellen-1-a\\password'"));
    expect(say).toHaveBeenCalledExactlyOnceWith(texts.failed('TypeError'));
    expect(say.mock.calls[0]![0]).not.toMatch(/Users|ENOENT|password/);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);

    // A rejection with something that is no Error; a name with line breaks stays one line.
    onCrash('C:\\Users\\x');
    expect(say).toHaveBeenLastCalledWith(texts.failed('string'));
    const strange = new Error('geheim');
    strange.name = 'Mein\nFehler';
    onCrash(strange);
    expect(say).toHaveBeenLastCalledWith(texts.failed('Mein Fehler'));
    expect(exit).toHaveBeenCalledTimes(3);
  });

  it('says it in English when it is given the English sentences', () => {
    const say = vi.fn();
    crashHandler(say, vi.fn(), textsFor('en'))(new TypeError('x'));
    expect(say).toHaveBeenCalledExactlyOnceWith('The restore program ended with an error (TypeError).');
  });
});
