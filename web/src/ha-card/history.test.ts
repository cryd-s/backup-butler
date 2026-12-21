import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HaStatus } from '@api';
import '../../../homeassistant/custom_components/backup_butler/frontend/backup-butler-card.js';

const fixture: HaStatus = JSON.parse(readFileSync(resolve(process.cwd(), '../homeassistant/tests/fixtures/status.json'), 'utf8'));
const SENSOR = 'sensor.tower_backup_butler';
type Card = HTMLElement & { setConfig(c: Record<string, unknown>): void; hass: unknown; getCardSize(): number };
type CardClass = { new (): Card; getConfigForm(): { schema: { name: string }[]; computeLabel(s: { name: string }): string | undefined } };
const Cls = customElements.get('backup-butler-card') as unknown as CardClass;

function mount(config: Record<string, unknown>, attrsOver: Record<string, unknown> = {}, language = 'de') {
  const { api: _a, app, health, ...rest } = fixture;
  const state = { state: 'warning', attributes: { integration: 'backup_butler', ...rest, health, server: app.server, appVersion: app.version, ...attrsOver } };
  const el = new Cls();
  el.setConfig({ entity: SENSOR, ...config });
  el.hass = { language, locale: { language }, config: { time_zone: 'Europe/Berlin' }, states: { [SENSOR]: state } };
  document.body.append(el);
  return el;
}
const all = (el: HTMLElement, sel: string) => [...el.shadowRoot!.querySelectorAll<HTMLElement>(sel)];
const text = (el: HTMLElement, sel: string) => el.shadowRoot!.querySelector(sel)?.textContent ?? '';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-19T10:00:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('history', () => {
  it('is the last section by default, titled Verlauf / History', () => {
    expect(all(mount({}), 'section').map((s) => s.dataset.section)).toEqual(['status', 'entries', 'destinations', 'history']);
    expect(text(mount({ show: ['history'] }), 'h3')).toBe('Verlauf');
    expect(text(mount({ show: ['history'] }, {}, 'en'), 'h3')).toBe('History');
  });

  it('shows one row per run with what, when, result word and the new bytes', () => {
    const rows = all(mount({ show: ['history'] }), '.run');
    expect(rows).toHaveLength(4);
    expect(rows[0]!.querySelector('.what')!.textContent).toBe('Storage Box');
    expect(rows[0]!.querySelector('.when')!.textContent).toBe('heute 03:12');
    expect(rows[0]!.querySelector('.meta')!.textContent).toBe('in Ordnung · 1,2\u00a0GB neu');
    expect(rows[1]!.querySelector('.meta')!.textContent).toBe('mit Warnung · 52\u00a0MB neu');
    expect(rows[2]!.querySelector('.meta')!.textContent).toBe('fehlgeschlagen · nichts Neues');
    // A check has no "new" amount.
    expect(rows[3]!.querySelector('.meta')!.textContent).toBe('in Ordnung');
    expect(all(mount({ show: ['history'] }, {}, 'en'), '.run')[0]!.querySelector('.meta')!.textContent).toBe('ok · 1.2\u00a0GB new');
  });

  it('draws a glyph per result, not only a colour', () => {
    const rows = all(mount({ show: ['history'] }), '.run');
    expect(rows.map((r) => r.querySelector('.gl')!.className)).toEqual(['gl lv-ok', 'gl lv-warning', 'gl lv-error', 'gl lv-ok']);
    expect(rows[0]!.querySelector('svg')).not.toBeNull();
  });

  it('unfolds a run with finished backups as details/summary, listing them and "und N weitere"', () => {
    const el = mount({ show: ['history'] });
    const details = all(el, 'details.run');
    expect(details).toHaveLength(3);
    expect(details[0]!.querySelector('summary')).not.toBeNull();
    expect([...details[0]!.querySelectorAll('.done li')].map((li) => li.textContent)).toEqual([
      'Nextcloud → Storage Box · 840\u00a0MB neu', 'Paperless → Storage Box · 360\u00a0MB neu', 'Dokumente → Storage Box · nichts Neues',
    ]);
    expect(details[2]!.querySelector('.done .more')!.textContent).toBe('und 11 weitere');
    expect(all(el, 'div.run')).toHaveLength(1);
  });

  it('shows history runs as given: default 5, history: n limits, and 1 to 10 only', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ ...fixture.recent[3]!, what: `Lauf ${i}` }));
    expect(all(mount({ show: ['history'] }, { recent: many }), '.run')).toHaveLength(5);
    expect(all(mount({ show: ['history'], history: 2 }, { recent: many }), '.run')).toHaveLength(2);
    expect(all(mount({ show: ['history'], history: 10 }, { recent: many }), '.run')).toHaveLength(10);
    const el = new Cls();
    for (const bad of [0, 11, 2.5, '3', null]) expect(() => el.setConfig({ history: bad }), String(bad)).toThrow(/history/);
  });

  it('leaves the section out without a notice when the attribute is missing, and says so when the list is empty', () => {
    expect(all(mount({}, { recent: undefined }), 'section').map((s) => s.dataset.section)).toEqual(['status', 'entries', 'destinations']);
    expect(all(mount({ show: ['history'] }, { recent: null }), 'section')).toHaveLength(0);
    const empty = mount({ show: ['history'] }, { recent: [] });
    expect(text(empty, '.empty')).toBe('Noch kein Lauf.');
    expect(text(mount({ show: ['history'] }, { recent: [] }, 'en'), '.empty')).toBe('No run yet.');
  });

  it('puts names in as text, never as markup', () => {
    const run = { ...fixture.recent[0]!, what: '<img src=x onerror=alert(1)>' };
    const el = mount({ show: ['history'] }, { recent: [run] });
    expect(el.shadowRoot!.querySelector('img')).toBeNull();
    expect(text(el, '.what')).toBe('<img src=x onerror=alert(1)>');
  });

  it('survives odd runs', () => {
    const el = mount({ show: ['history'] }, { recent: [null, 5, { what: 'x' }, { kind: 'backup', what: 'y', done: 'z', result: 'wat' }] });
    expect(all(el, '.run').length).toBeGreaterThan(0);
  });

  it('grows the height estimate and offers the number in the editor', () => {
    expect(mount({ show: ['history'], history: 10 }).getCardSize()).toBeGreaterThanOrEqual(mount({ show: ['history'], history: 1 }).getCardSize());
    const form = Cls.getConfigForm();
    expect(form.schema.map((s) => s.name)).toContain('history');
    expect(form.computeLabel({ name: 'history' })).toBeTruthy();
  });
});
