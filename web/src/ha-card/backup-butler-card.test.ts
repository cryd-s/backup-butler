import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HaStatus } from '@api';
import { de } from '../strings.de.ts';
import { en } from '../strings.en.ts';
// The card is a plain browser module that registers itself; the test gets the class from the registry.
import '../../../homeassistant/custom_components/backup_butler/frontend/backup-butler-card.js';

const fixture: HaStatus = JSON.parse(
  // Vitest runs with the folder of the web package as the working directory.
  readFileSync(resolve(process.cwd(), '../homeassistant/tests/fixtures/status.json'), 'utf8'),
);

const SENSOR = 'sensor.tower_backup_butler';
const HEALTH_TO_STATE = { ok: 'ok', warning: 'warning', error: 'problem', waiting: 'waiting', idle: 'idle' } as const;

type Card = HTMLElement & {
  setConfig(config: Record<string, unknown>): void;
  hass: unknown;
  getCardSize(): number;
  getGridOptions(): Record<string, unknown>;
};
type CardClass = {
  new (): Card;
  getStubConfig(hass: unknown): Record<string, unknown>;
  getConfigForm(): { schema: unknown[]; computeLabel(s: { name: string }): string | undefined };
};

const Cls = customElements.get('backup-butler-card') as unknown as CardClass;

function sensor(status: HaStatus, state?: string) {
  const { api: _api, app, health, ...rest } = status;
  return {
    state: state ?? HEALTH_TO_STATE[health],
    attributes: { integration: 'backup_butler', ...rest, health, server: app.server, appVersion: app.version },
  };
}

function makeHass(states: Record<string, unknown>, language = 'de') {
  return { language, locale: { language }, config: { time_zone: 'Europe/Berlin' }, states };
}

function mount(config: Record<string, unknown>, status: HaStatus = fixture, language = 'de', state?: string) {
  const el = new Cls();
  el.setConfig({ entity: SENSOR, ...config });
  el.hass = makeHass({ [SENSOR]: sensor(status, state) }, language);
  document.body.append(el);
  return el;
}

const text = (el: HTMLElement, sel: string) => el.shadowRoot!.querySelector(sel)?.textContent ?? '';
const all = (el: HTMLElement, sel: string) => [...el.shadowRoot!.querySelectorAll<HTMLElement>(sel)];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-19T10:00:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('registration', () => {
  it('registers the element and the picker entry', () => {
    expect(Cls).toBeTypeOf('function');
    const cards = (window as unknown as { customCards: { type: string; preview: boolean }[] }).customCards;
    expect(cards.find((c) => c.type === 'backup-butler-card')?.preview).toBe(true);
  });
});

describe('status headline', () => {
  const cases: [HaStatus['health'], string, string][] = [
    ['ok', 'Alles gesichert', 'Everything is backed up'],
    ['warning', 'Etwas braucht deine Aufmerksamkeit', 'Something needs your attention'],
    ['error', 'Ein Backup ist fehlgeschlagen', 'A backup has failed'],
    ['waiting', 'Wartet auf das erste Backup', 'Waiting for the first backup'],
    ['idle', 'Noch nichts eingerichtet', 'Nothing set up yet'],
  ];
  for (const [health, de, en] of cases) {
    it(`${health}: German and English`, () => {
      const status = { ...fixture, health };
      expect(text(mount({}, status, 'de'), '.headline')).toBe(de);
      expect(text(mount({}, status, 'en'), '.headline')).toBe(en);
    });
  }

  it('marks the state by shape: every health has its own glyph', () => {
    const shapes = new Set<string>();
    for (const health of ['ok', 'warning', 'error', 'waiting', 'idle'] as const) {
      const el = mount({}, { ...fixture, health });
      const mark = el.shadowRoot!.querySelector('.mark')!;
      expect(mark.querySelector('svg')).not.toBeNull();
      shapes.add(mark.innerHTML);
    }
    expect(shapes.size).toBe(5);
  });

  it('tells last, next and protected in German', () => {
    const el = mount({});
    const t = text(el, '.facts');
    expect(t).toContain('heute um 03:12');
    expect(t).toContain('heute um 21:00');
    expect(t).toContain('OneDrive');
    expect(t).toContain('1,3\u00a0TB');
  });

  it('tells the times in English with English words', () => {
    const t = text(mount({}, fixture, 'en'), '.facts');
    expect(t).toContain('today at');
    expect(t).not.toContain('heute');
  });

  it('names the amount with the word the app uses on its overview, in both languages', () => {
    expect(text(mount({}), '.facts')).toContain(de.overview.protected);
    expect(text(mount({}, fixture, 'en'), '.facts')).toContain(en.overview.protected);
  });

  it('says yesterday, days ago and the date for older backups', () => {
    const at = (iso: string) => text(mount({}, { ...fixture, lastBackupAt: iso }), '.facts');
    expect(at('2026-12-18T10:00:00.000Z')).toContain('gestern um');
    expect(at('2026-12-16T10:00:00.000Z')).toContain('vor 3 Tagen');
    expect(at('2026-11-01T10:00:00.000Z')).toMatch(/1\.\s*Nov/);
  });

  it('lists the first reason prominently and at most three, then "and N more"', () => {
    const reasons = [1, 2, 3, 4, 5].map((n) => ({ level: 'warning' as const, text: `Grund ${n}` }));
    const el = mount({}, { ...fixture, reasons });
    expect(all(el, '.reasons li').map((li) => li.textContent)).toEqual(['Grund 1', 'Grund 2', 'Grund 3']);
    expect(el.shadowRoot!.querySelector('.reasons li:first-child')!.classList.contains('first')).toBe(true);
    expect(text(el, '.more')).toBe('und 2 weitere');
    expect(text(mount({}, { ...fixture, reasons }, 'en'), '.more')).toBe('and 2 more');
  });

  it('shows the running backup with a progress bar, indeterminate without percent', () => {
    const el = mount({});
    expect(text(el, '.running')).toContain('Sichert gerade Plex nach USB-Platte');
    // The number stands beside the bar as well: a bar alone says "some", not "how far".
    expect(text(el, '.running .percent')).toBe('42\u00a0%');
    expect(text(mount({}, fixture, 'en'), '.running .percent')).toBe('42%');
    const bar = el.shadowRoot!.querySelector('.running [role="progressbar"]')!;
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
    const unknown = mount({}, { ...fixture, running: { entry: 'Plex', destination: 'USB-Platte', percent: null } });
    expect(unknown.shadowRoot!.querySelector('.running .percent')).toBeNull();
    const none = mount({}, { ...fixture, running: { entry: 'Plex', destination: 'USB-Platte', percent: null } });
    const bar2 = none.shadowRoot!.querySelector('.running [role="progressbar"]')!;
    expect(bar2.hasAttribute('aria-valuenow')).toBe(false);
    expect(bar2.classList.contains('indeterminate')).toBe(true);
    expect(mount({}, { ...fixture, running: null }).shadowRoot!.querySelector('.running')).toBeNull();
  });
});

describe('entries', () => {
  const names = (el: HTMLElement) => all(el, '.entry .name').map((n) => n.textContent);

  it('groups by kind with labels, and puts the entries that are not ok first', () => {
    const el = mount({ show: ['entries'] });
    expect(all(el, '.group-label').map((n) => n.textContent)).toEqual(['Ordner', 'Docker']);
    // Fotos (warning) before Dokumente (ok); Kometa (waiting) before Plex (ok); the switched-off VM is not listed.
    expect(names(el)).toEqual(['Fotos', 'Dokumente', 'Kometa', 'Plex']);
  });

  it('names the groups in English', () => {
    expect(all(mount({ show: ['entries'] }, fixture, 'en'), '.group-label').map((n) => n.textContent)).toEqual(['Folders', 'Docker']);
  });

  it('shows only entries that are not ok with entries: problems', () => {
    expect(names(mount({ entries: 'problems' }))).toEqual(['Fotos', 'Kometa']);
  });

  it('says so when there is no problem', () => {
    const ok = { ...fixture, entries: fixture.entries.filter((e) => e.level === 'ok') };
    expect(text(mount({ entries: 'problems', show: ['entries'] }, ok), '.empty')).toBe('Keine Probleme');
  });

  it('lists switched-off entries only with show_off', () => {
    const el = mount({ show_off: true, show: ['entries'] });
    expect(all(el, '.group-label').map((n) => n.textContent)).toEqual(['Ordner', 'Docker', 'VMs']);
    expect(names(el)).toContain('Linux-VM');
    expect(text(el, '.entry.off')).toContain('ausgeschaltet');
  });

  it('shows one chip per copy with the destination, the glyph and the state in words', () => {
    const el = mount({ show: ['entries'] });
    const fotos = all(el, '.entry').find((r) => r.querySelector('.name')!.textContent === 'Fotos')!;
    const chips = [...fotos.querySelectorAll<HTMLElement>('.chip')];
    expect(chips.map((c) => c.dataset.state)).toEqual(['ok', 'overdue']);
    expect(chips[0]!.textContent).toBe('Storage Box');
    expect(chips[1]!.textContent).toContain('OneDrive');
    // A destination is often simply called „USB-Platte“: the word beside it must not repeat the name.
    const copy = { ...fixture.entries[2]!.copies[0]!, state: 'usb_missing' as const, level: 'warning' as const };
    const missing = { ...fixture, entries: [{ ...fixture.entries[2]!, level: 'warning' as const, copies: [copy] }] };
    expect(mount({ show: ['entries'] }, missing).shadowRoot!.querySelector('.chip')!.textContent).toBe('USB-Platte nicht angeschlossen');
    expect(mount({ show: ['entries'] }, missing, 'en').shadowRoot!.querySelector('.chip')!.textContent).toBe('USB-Platte not connected');
    expect(chips[1]!.textContent).toContain('überfällig');
    expect(chips.every((c) => c.querySelector('svg'))).toBe(true);
  });

  it('says no word for an unknown copy state', () => {
    const entries = structuredClone(fixture.entries);
    (entries[0]!.copies[0] as { state: string }).state = 'something_new';
    const el = mount({ show: ['entries'] }, { ...fixture, entries });
    const chip = el.shadowRoot!.querySelector('.entry .chip')!;
    expect(chip.querySelector('.state-word')).toBeNull();
  });

  it('shows when it was last backed up, and "noch nie" when never', () => {
    const el = mount({ show: ['entries'] });
    const rows = all(el, '.entry');
    const kometa = rows.find((r) => r.querySelector('.name')!.textContent === 'Kometa')!;
    expect(kometa.querySelector('.when')!.textContent).toBe('noch nie');
    const plex = rows.find((r) => r.querySelector('.name')!.textContent === 'Plex')!;
    expect(plex.querySelector('.when')!.textContent).toBe('gestern 04:30');
  });

  it('keeps names with HTML as text', () => {
    const entries = structuredClone(fixture.entries);
    entries[0]!.name = '<img src=x onerror=alert(1)>';
    const reasons = [{ level: 'warning' as const, text: '<b>fett</b>' }];
    const el = mount({}, { ...fixture, entries, reasons });
    expect(el.shadowRoot!.querySelector('img')).toBeNull();
    expect(el.shadowRoot!.querySelector('b')).toBeNull();
    expect(names(el)).toContain('<img src=x onerror=alert(1)>');
  });

  it('gives the full name in a title attribute', () => {
    const el = mount({ show: ['entries'] });
    expect(el.shadowRoot!.querySelector<HTMLElement>('.entry .name')!.title).toBe('Fotos');
  });
});

describe('destinations', () => {
  it('shows a bar and "used of total" when the size is known', () => {
    const el = mount({ show: ['destinations'] });
    const rows = all(el, '.dest');
    expect(rows.map((r) => r.querySelector('.name')!.textContent)).toEqual(['Storage Box', 'OneDrive', 'USB-Platte']);
    const box = rows[0]!;
    expect(box.querySelector('.size')!.textContent).toBe('612\u00a0GB von 1\u00a0TB');
    expect(box.querySelector('[role="meter"]')!.getAttribute('aria-valuenow')).toBe('61');
    expect(box.textContent).toContain('heute um 03:12');
  });

  it('shows only the used size without total, and no bar', () => {
    const usb = all(mount({ show: ['destinations'] }), '.dest')[2]!;
    expect(usb.querySelector('.size')!.textContent).toBe('21,5\u00a0GB belegt');
    expect(usb.querySelector('[role="meter"]')).toBeNull();
  });

  it('shows nothing about the size when nothing is known, and English words in English', () => {
    const destinations = fixture.destinations.map((d) => ({ ...d, usedBytes: null, totalBytes: null, lastSuccessAt: null }));
    const el = mount({ show: ['destinations'] }, { ...fixture, destinations }, 'en');
    expect(el.shadowRoot!.querySelector('.size')).toBeNull();
    expect(text(el, '.dest .when')).toBe('nothing written yet');
    const en = all(mount({ show: ['destinations'] }, fixture, 'en'), '.dest')[0]!;
    expect(en.querySelector('.size')!.textContent).toBe('612\u00a0GB of 1\u00a0TB');
  });
});

describe('show', () => {
  it('shows only the sections asked for', () => {
    const only = (show: string[]) => all(mount({ show }), 'section').map((s) => s.dataset.section);
    expect(only(['status'])).toEqual(['status']);
    expect(only(['entries'])).toEqual(['entries']);
    expect(only(['destinations'])).toEqual(['destinations']);
    expect(only(['status', 'entries', 'destinations'])).toEqual(['status', 'entries', 'destinations']);
    expect(all(mount({}), 'section').map((s) => s.dataset.section)).toEqual(['status', 'entries', 'destinations']);
  });

  it('shows the title as heading only when given', () => {
    expect(mount({}).shadowRoot!.querySelector('.card-title')).toBeNull();
    expect(text(mount({ title: 'Sicherung' }), '.card-title')).toBe('Sicherung');
  });
});

describe('no data', () => {
  it('says what to do when the sensor does not exist', () => {
    const el = new Cls();
    el.setConfig({});
    el.hass = makeHass({ 'light.kitchen': { state: 'on', attributes: {} } });
    expect(text(el, '.notice')).toContain('Integration');
    expect(el.shadowRoot!.querySelector('.headline')).toBeNull();
  });

  it('says that the app does not answer when the sensor is unavailable', () => {
    const el = mount({}, fixture, 'de', 'unavailable');
    expect(text(el, '.notice')).toContain('antwortet nicht');
    expect(text(mount({}, fixture, 'en', 'unavailable'), '.notice')).toContain('not answering');
  });

  it('finds the sensor itself without an entity in the config', () => {
    const el = new Cls();
    el.setConfig({});
    el.hass = makeHass({ 'sensor.other': { state: '1', attributes: {} }, [SENSOR]: sensor(fixture) });
    expect(text(el, '.headline')).toBe('Etwas braucht deine Aufmerksamkeit');
  });
});

describe('config and editor', () => {
  it('throws a readable error on a wrong config', () => {
    const el = new Cls();
    expect(() => el.setConfig({ show: ['nonsense'] })).toThrow(/show/);
    expect(() => el.setConfig({ entries: 'some' })).toThrow(/entries/);
    expect(() => el.setConfig({ show: 'status' })).toThrow(/show/);
    expect(() => el.setConfig({ entity: 5 })).toThrow(/entity/);
    expect(() => el.setConfig(null as unknown as Record<string, unknown>)).toThrow();
  });

  it('getStubConfig finds the sensor', () => {
    const hass = makeHass({ 'sensor.other': { state: '1', attributes: {} }, [SENSOR]: sensor(fixture) });
    expect(Cls.getStubConfig(hass)).toEqual({ entity: SENSOR });
    expect(Cls.getStubConfig(makeHass({}))).toEqual({});
  });

  it('offers a form for the visual editor with every option and labels', () => {
    const form = Cls.getConfigForm();
    expect((form.schema as { name: string }[]).map((s) => s.name)).toEqual(['entity', 'title', 'show', 'entries', 'show_off']);
    expect(form.computeLabel({ name: 'show_off' })).toBeTypeOf('string');
  });

  it('gives a size to the dashboard', () => {
    const el = mount({});
    expect(el.getCardSize()).toBeGreaterThan(1);
    expect(el.getGridOptions()).toMatchObject({ columns: 12 });
  });
});

describe('re-render', () => {
  it('renders again only when the sensor object or the language changed', () => {
    const el = mount({});
    const head = el.shadowRoot!.querySelector('.headline');
    const state = sensor(fixture);
    const same = { [SENSOR]: state };
    el.hass = makeHass(same);
    const afterFirst = el.shadowRoot!.querySelector('.headline');
    expect(afterFirst).not.toBe(head);
    el.hass = makeHass(same); // other hass object, same state object: nothing to do
    expect(el.shadowRoot!.querySelector('.headline')).toBe(afterFirst);
    el.hass = makeHass({ [SENSOR]: sensor(fixture), 'light.x': { state: 'on', attributes: {} } });
    expect(el.shadowRoot!.querySelector('.headline')).not.toBe(afterFirst);
    const before = el.shadowRoot!.querySelector('.headline');
    el.hass = makeHass({ [SENSOR]: sensor(fixture) }, 'en');
    expect(el.shadowRoot!.querySelector('.headline')).not.toBe(before);
    expect(text(el, '.headline')).toBe('Something needs your attention');
  });
});
