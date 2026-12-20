import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText } from './copy-text.ts';

describe('copyText', () => {
  const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const commandBefore = Object.getOwnPropertyDescriptor(document, 'execCommand');

  afterEach(() => {
    if (clipboardBefore === undefined) delete (navigator as { clipboard?: unknown }).clipboard;
    else Object.defineProperty(navigator, 'clipboard', clipboardBefore);
    if (commandBefore === undefined) delete (document as { execCommand?: unknown }).execCommand;
    else Object.defineProperty(document, 'execCommand', commandBefore);
  });

  const withClipboard = (value: unknown) => Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
  const withCommand = (value: unknown) => Object.defineProperty(document, 'execCommand', { value, configurable: true });

  it('writes to the clipboard of the browser where there is one, and marks nothing', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const command = vi.fn().mockReturnValue(true);
    withClipboard({ writeText });
    withCommand(command);
    const mark = vi.fn();
    expect(await copyText('bb1.code', mark)).toBe(true);
    expect(writeText).toHaveBeenCalledExactlyOnceWith('bb1.code');
    expect(mark).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  });

  // Over plain HTTP in the home network, which is how the app is usually opened, the browser has no clipboard at all.
  it('without a clipboard (no HTTPS) marks the value and copies it with the copy command of the browser', async () => {
    withClipboard(undefined);
    const order: string[] = [];
    const mark = vi.fn(() => order.push('mark'));
    const command = vi.fn((name: string) => {
      order.push(name);
      return true;
    });
    withCommand(command);
    expect(await copyText('bb1.code', mark)).toBe(true);
    expect(order).toEqual(['mark', 'copy']);
  });

  it('takes the copy command when the clipboard refuses', async () => {
    withClipboard({ writeText: vi.fn().mockRejectedValue(new Error('NotAllowedError')) });
    const mark = vi.fn();
    const command = vi.fn().mockReturnValue(true);
    withCommand(command);
    expect(await copyText('bb1.code', mark)).toBe(true);
    expect(mark).toHaveBeenCalledOnce();
    expect(command).toHaveBeenCalledExactlyOnceWith('copy');
  });

  it('says no when the copy command copies nothing, and leaves the value marked', async () => {
    withClipboard(undefined);
    withCommand(vi.fn().mockReturnValue(false));
    const mark = vi.fn();
    expect(await copyText('bb1.code', mark)).toBe(false);
    expect(mark).toHaveBeenCalledOnce();
  });

  it('says no when the copy command throws', async () => {
    withClipboard(undefined);
    withCommand(
      vi.fn(() => {
        throw new Error('not allowed');
      }),
    );
    const mark = vi.fn();
    expect(await copyText('bb1.code', mark)).toBe(false);
    expect(mark).toHaveBeenCalledOnce();
  });

  it('says no in a browser that has neither', async () => {
    withClipboard(undefined);
    withCommand(undefined);
    const mark = vi.fn();
    expect(await copyText('bb1.code', mark)).toBe(false);
    expect(mark).toHaveBeenCalledOnce();
  });
});
