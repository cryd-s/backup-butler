import { describe, expect, it } from 'vitest';
import { parseReturnAddress } from './return-address.ts';

// Spec E5: the address the owner copies from the browser's error page after the sign-in at Microsoft. All codes and
// states here are made up.

const CODE = { kind: 'code', code: 'M.C540_BAY.2.U.abc', state: 'nEcL' } as const;

describe('parseReturnAddress', () => {
  it('reads the address of the error page in every form a browser copies', () => {
    const forms = [
      'http://localhost:53682/?code=M.C540_BAY.2.U.abc&state=nEcL',
      '  \n http://localhost:53682/?code=M.C540_BAY.2.U.abc&state=nEcL \n ',
      'localhost:53682/?code=M.C540_BAY.2.U.abc&state=nEcL',
      'http://127.0.0.1:53682/?code=M.C540_BAY.2.U.abc&state=nEcL',
      'http://localhost:53682/?code=M.C540_BAY.2.U.abc&state=nEcL&session_state=x',
      // F14: a browser that switched to https changes nothing; the scheme is never passed on.
      'https://localhost:53682/?code=M.C540_BAY.2.U.abc&state=nEcL',
    ];
    for (const form of forms) expect(parseReturnAddress(form), form).toEqual(CODE);
  });

  it('takes an error from Microsoft as cancelled', () => {
    expect(parseReturnAddress('http://localhost:53682/?error=access_denied&error_description=x&state=nEcL'))
      .toEqual({ kind: 'cancelled', state: 'nEcL' });
    expect(parseReturnAddress('http://localhost:53682/?error=access_denied')).toEqual({ kind: 'cancelled', state: null });
  });

  it('refuses every other address', () => {
    const tail = '&state=nEcL';
    const head = 'http://localhost:53682/?code=M.C540_BAY.2.U.abc&session_state=';
    const longest = head + 'x'.repeat(8192 - head.length - tail.length) + tail;
    expect(longest).toHaveLength(8192);
    expect(parseReturnAddress(longest)).toEqual(CODE);

    const refused: unknown[] = [
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?code=M.C540_BAY.2.U.abc&state=nEcL',
      'ftp://localhost:53682/?code=a&state=b',
      'http://example.org:53682/?code=M.C540_BAY.2.U.abc&state=nEcL',
      'http://localhost:53683/?code=M.C540_BAY.2.U.abc&state=nEcL',
      'http://localhost/?code=M.C540_BAY.2.U.abc&state=nEcL',
      'http://localhost:53682/auth?code=M.C540_BAY.2.U.abc&state=nEcL',
      'http://localhost:53682/?state=nEcL',
      'http://localhost:53682/?code=M.C540_BAY.2.U.abc',
      'http://localhost:53682/?code=&state=nEcL',
      'http://localhost:53682/?code=M.C540_BAY.2.U.abc&state=',
      'http://localhost:53682/?code=M.C540_BAY.2.U.abc&state=a b',
      'http://localhost:53682/?code=M.C540_BAY.2.U.abc&state=a%20b',
      `http://localhost:53682/?code=M.C540_BAY.2.U.abc&state=${'a'.repeat(101)}`,
      `http://localhost:53682/?code=${'c'.repeat(4097)}&state=nEcL`,
      'http://localhost:53682/?code=M.C540_BAY.2.U.abc&code=other&state=nEcL',
      'http://someone@localhost:53682/?code=M.C540_BAY.2.U.abc&state=nEcL',
      `${head}${'x'.repeat(8193 - head.length - tail.length)}${tail}`,
      '',
      '   ',
      42,
      null,
      undefined,
    ];
    for (const address of refused) {
      expect(parseReturnAddress(address), typeof address === 'string' ? address.slice(0, 120) : String(address)).toBeNull();
    }
  });
});
