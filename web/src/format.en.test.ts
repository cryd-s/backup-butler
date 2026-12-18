import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatPart } from './strings.en/format.ts';

const f = formatPart.format;

describe('format in English (ruling R11)', () => {
  it('writes lists as „A, B and C“', () => {
    expect(f.list([])).toBe('');
    expect(f.list(['A'])).toBe('A');
    expect(f.list(['A', 'B'])).toBe('A and B');
    expect(f.list(['A', 'B', 'C'])).toBe('A, B and C');
  });

  it('writes days as „3 Dec“ and „3 Dec 2026“, without a leading zero', () => {
    expect(f.dayMonth(3, 12)).toBe('3 Dec');
    expect(f.dayMonth(21, 1)).toBe('21 Jan');
    expect(f.date(3, 12, 2026)).toBe('3 Dec 2026');
    expect(f.date(1, 5, 2027)).toBe('1 May 2027');
  });

  it('writes the time in 24 hours', () => {
    expect(f.clock(14, 5)).toBe('14:05');
    expect(f.clock(0, 0)).toBe('00:00');
    expect(f.clockSeconds(3, 5, 9)).toBe('03:05:09');
  });

  it('writes numbers with a decimal point and commas between thousands', () => {
    expect(f.decimal(1.2)).toBe('1.2');
    expect(f.decimal(48)).toBe('48');
    expect(f.thousands(1234567)).toBe('1,234,567');
    expect(f.percent(50)).toBe('50%');
  });
});

describe('format.ts under English', () => {
  afterEach(() => {
    vi.doUnmock('./lang.ts');
    vi.resetModules();
  });

  it('takes the separators and the order from the English group', async () => {
    vi.resetModules();
    vi.doMock('./lang.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('./lang.ts')>()), currentLang: () => 'en' }));
    const format = await import('./format.ts');
    expect(format.formatList(['A', 'B', 'C'])).toBe('A, B and C');
    expect(format.formatBytes(1_400_000_000)).toBe('1.4 GB');
    expect(format.formatStateSize(48_200_000_000)).toBe('48.2 GB');
    expect(format.formatPercent(0.5)).toBe('50%');
    // Local time: the same moment is built from its parts, so the test does not depend on the time zone.
    const iso = new Date(2026, 11, 3, 14, 5, 9).toISOString();
    expect(format.formatDate(iso)).toBe('3 Dec 2026');
    expect(format.formatTimeOfDay(iso)).toBe('14:05');
    expect(format.formatTime(iso)).toBe('14:05:09');
    expect(format.formatStateTime(iso, new Date(2026, 11, 20), 'full')).toMatch(/ 3 Dec 2026 14:05$/);
    expect(format.formatClock(iso, new Date(2026, 11, 20))).toBe('3 Dec 14:05');
    expect(format.formatClock(iso, new Date(2027, 5, 20))).toBe('3 Dec 2026 14:05');
    expect(format.formatFolderStamp(iso)).toBe('2026-12-03 14-05');
  });
});

describe('the durations of a VM under English (Etappe 14, M2)', () => {
  afterEach(() => {
    vi.doUnmock('./lang.ts');
    vi.resetModules();
  });

  it('keeps the hedge out of the words of a held VM, and in the estimate', async () => {
    vi.resetModules();
    vi.doMock('./lang.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('./lang.ts')>()), currentLang: () => 'en' }));
    const { vmDuration } = await import('./components/VmConfirm.tsx');
    const format = await import('./format.ts');
    expect(vmDuration(60)).toBe('1 minute');
    expect(vmDuration(3600)).toBe('1 hour');
    expect(vmDuration(3 * 3600)).toBe('3 hours');
    expect(vmDuration(86_400 * 3)).toBe('3 days');
    expect(format.formatDurationEstimate(3 * 3600)).toBe('about 3 hours');
  });
});
