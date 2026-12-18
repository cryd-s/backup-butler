import { afterEach, describe, expect, it, vi } from 'vitest';

const root = document.documentElement;

afterEach(() => {
  delete root.dataset.ubLang;
  root.lang = 'de';
  vi.resetModules();
});

describe('the lang attribute of the page (Etappe 14, M3)', () => {
  it('is „en“ when the page shows English', async () => {
    root.dataset.ubLang = 'en';
    vi.resetModules();
    await import('./strings.ts');
    expect(root.lang).toBe('en');
  });

  it('is „en“ on „auto“ in an English browser', async () => {
    root.dataset.ubLang = 'auto';
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('en-GB');
    vi.resetModules();
    await import('./strings.ts');
    expect(root.lang).toBe('en');
    vi.restoreAllMocks();
  });

  it('is „de“ when the page shows German', async () => {
    root.lang = 'en';
    root.dataset.ubLang = 'de';
    vi.resetModules();
    await import('./strings.ts');
    expect(root.lang).toBe('de');
  });
});
