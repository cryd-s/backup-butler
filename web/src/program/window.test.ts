import { afterEach, describe, expect, it, vi } from 'vitest';
import { inWindow, tellWindow } from './window.ts';

type WithChrome = { chrome?: unknown };

afterEach(() => {
  delete (globalThis as WithChrome).chrome;
});

describe('the page in the window of the program', () => {
  it('inWindow is false without window.chrome.webview and true with it', () => {
    expect(inWindow()).toBe(false);
    (globalThis as WithChrome).chrome = {};
    expect(inWindow()).toBe(false);
    (globalThis as WithChrome).chrome = { webview: {} };
    expect(inWindow()).toBe(false);
    (globalThis as WithChrome).chrome = { webview: { postMessage: vi.fn() } };
    expect(inWindow()).toBe(true);
  });

  it('tellWindow posts the message only in the window', () => {
    expect(() => tellWindow('zurueckholen:an')).not.toThrow();
    const postMessage = vi.fn();
    (globalThis as WithChrome).chrome = { webview: { postMessage } };
    tellWindow('zurueckholen:an');
    tellWindow('zurueckholen:aus');
    expect(postMessage.mock.calls).toEqual([['zurueckholen:an'], ['zurueckholen:aus']]);
  });
});
