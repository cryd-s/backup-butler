// Backup Butler card for Home Assistant: is everything fine, what is backed up where, when was it last backed up.
//
// One plain custom element with a shadow root: no build step, no dependency, no import. It reads the attributes of the
// one sensor of the integration (see the integration's `sensor.py`) and draws them with the colours, radius and font of
// the user's theme. Text that comes from the app (names, reasons) only ever goes in through textContent.

const CARD_TYPE = 'backup-butler-card';
const INTEGRATION = 'backup_butler';
const SECTIONS = ['status', 'entries', 'destinations', 'history'];
const KIND_ORDER = ['folders', 'docker', 'vms'];
const REASONS_SHOWN = 3;
// How many runs the history shows: the default, and the most the app tells (HA_RECENT_MAX).
const HISTORY_DEFAULT = 5;
const HISTORY_MAX = 10;
const DAY_MS = 86_400_000;

const TEXTS = {
  de: {
    headline: {
      ok: 'Alles gesichert',
      warning: 'Etwas braucht deine Aufmerksamkeit',
      problem: 'Ein Backup ist fehlgeschlagen',
      waiting: 'Wartet auf das erste Backup',
      idle: 'Noch nichts eingerichtet',
    },
    last: 'Zuletzt',
    next: 'Als Nächstes',
    protected: 'Gesichert',
    never: 'noch nie',
    to: 'nach',
    runningLine: 'Sichert gerade',
    percent: (n) => `${n}\u00a0%`,
    more: (n) => `und ${n} ${n === 1 ? 'weiteres' : 'weitere'}`,
    entriesTitle: 'Was wohin',
    destinationsTitle: 'Ziele',
    historyTitle: 'Verlauf',
    noRuns: 'Noch kein Lauf.',
    newBytes: (size) => `${size} neu`,
    nothingNew: 'nichts Neues',
    results: { ok: 'in Ordnung', warning: 'mit Warnung', error: 'fehlgeschlagen', cancelled: 'abgebrochen', interrupted: 'unterbrochen' },
    groups: { folders: 'Ordner', docker: 'Docker', vms: 'VMs' },
    noProblems: 'Keine Probleme',
    noEntries: 'Noch nichts eingerichtet',
    off: 'ausgeschaltet',
    noDestination: 'kein Ziel gewählt',
    used: 'belegt',
    of: 'von',
    freeOf: 'frei von',
    held: 'Backups:',
    written: 'zuletzt geschrieben',
    notWritten: 'noch nichts geschrieben',
    today: 'heute',
    yesterday: 'gestern',
    tomorrow: 'morgen',
    at: 'um',
    daysAgo: (n) => `vor ${n} Tagen`,
    noSensor: 'Kein Backup-Butler-Sensor gefunden. Richte die Integration „Backup Butler“ in Home Assistant ein.',
    unavailable: 'Backup Butler antwortet nicht. Prüfe, ob die App auf deinem Server läuft.',
    states: {
      ok: 'in Ordnung',
      overdue: 'überfällig',
      failed: 'fehlgeschlagen',
      waiting: 'wartet',
      first_upload: 'erstes Hochladen läuft',
      first_upload_paused: 'erstes Hochladen pausiert',
      first_upload_stalled: 'erstes Hochladen hängt',
      usb_missing: 'nicht angeschlossen',
      never: 'noch nie gesichert',
      unreadable: 'nicht lesbar',
      warning: 'mit Warnung',
    },
    config: {
      entity: 'Sensor',
      title: 'Überschrift',
      show: 'Abschnitte',
      entries: 'Einträge',
      show_off: 'Ausgeschaltete Einträge zeigen',
      history: 'Läufe im Verlauf (1 bis 10)',
      sections: { status: 'Status', entries: 'Was wohin', destinations: 'Ziele', history: 'Verlauf' },
      entriesOptions: { all: 'Alle', problems: 'Nur Einträge mit Problemen' },
    },
    description: 'Zeigt, ob alles gesichert ist, was wohin gesichert wird und wann zuletzt.',
  },
  en: {
    headline: {
      ok: 'Everything is backed up',
      warning: 'Something needs your attention',
      problem: 'A backup has failed',
      waiting: 'Waiting for the first backup',
      idle: 'Nothing set up yet',
    },
    last: 'Last',
    next: 'Next',
    protected: 'Backed up',
    never: 'never',
    to: 'to',
    runningLine: 'Backing up',
    percent: (n) => `${n}%`,
    more: (n) => `and ${n} more`,
    entriesTitle: 'What goes where',
    destinationsTitle: 'Destinations',
    historyTitle: 'History',
    noRuns: 'No run yet.',
    newBytes: (size) => `${size} new`,
    nothingNew: 'nothing new',
    results: { ok: 'ok', warning: 'with a warning', error: 'failed', cancelled: 'cancelled', interrupted: 'interrupted' },
    groups: { folders: 'Folders', docker: 'Docker', vms: 'VMs' },
    noProblems: 'No problems',
    noEntries: 'Nothing set up yet',
    off: 'switched off',
    noDestination: 'no destination chosen',
    used: 'used',
    of: 'of',
    freeOf: 'free of',
    held: 'Backups:',
    written: 'last written',
    notWritten: 'nothing written yet',
    today: 'today',
    yesterday: 'yesterday',
    tomorrow: 'tomorrow',
    at: 'at',
    daysAgo: (n) => `${n} days ago`,
    noSensor: 'No Backup Butler sensor found. Set up the Backup Butler integration in Home Assistant.',
    unavailable: 'Backup Butler is not answering. Check that the app is running on your server.',
    states: {
      ok: 'ok',
      overdue: 'overdue',
      failed: 'failed',
      waiting: 'waiting',
      first_upload: 'first upload running',
      first_upload_paused: 'first upload paused',
      first_upload_stalled: 'first upload stuck',
      usb_missing: 'not connected',
      never: 'never backed up',
      unreadable: 'unreadable',
      warning: 'with a warning',
    },
    config: {
      entity: 'Sensor',
      title: 'Heading',
      show: 'Sections',
      entries: 'Entries',
      show_off: 'Show switched-off entries',
      history: 'Runs in the history (1 to 10)',
      sections: { status: 'Status', entries: 'What goes where', destinations: 'Destinations', history: 'History' },
      entriesOptions: { all: 'All', problems: 'Only entries with problems' },
    },
    description: 'Shows whether everything is backed up, what goes where and when it was last backed up.',
  },
};

const textsFor = (lang) => (String(lang ?? '').toLowerCase().startsWith('de') ? TEXTS.de : TEXTS.en);
const isGerman = (lang) => String(lang ?? '').toLowerCase().startsWith('de');

// The language the editor form should speak: the editor is built without a hass object, so remember the last one seen.
let lastLanguage = null;
const hassLanguage = (hass) => hass?.locale?.language ?? hass?.language ?? null;

// ---- Glyphs: drawn here, `currentColor`, each with its own shape, so no meaning rides on colour alone. ----

const SVG_NS = 'http://www.w3.org/2000/svg';
const RING = ['circle', { cx: 12, cy: 12, r: 9 }];
const GLYPHS = {
  ok: [RING, ['path', { d: 'M8 12.5l3 3 5-6' }]],
  warn: [['path', { d: 'M12 4l9.5 16.5h-19z' }], ['path', { d: 'M12 10v4.5M12 17.6h.01' }]],
  cross: [RING, ['path', { d: 'M9 9l6 6M15 9l-6 6' }]],
  clock: [RING, ['path', { d: 'M12 7v5l3 2' }]],
  dash: [RING, ['path', { d: 'M8 12h8' }]],
  info: [RING, ['path', { d: 'M12 11v5M12 8h.01' }]],
  chevron: [['path', { d: 'M9 6l6 6-6 6' }]],
};
// The glyph (by level) of a finished run: cancelled and interrupted say nothing about the data, as in the app's log.
const RESULT_LEVEL = { ok: 'ok', warning: 'warning', error: 'error', cancelled: 'off', interrupted: 'off' };
const LEVEL_GLYPH = { ok: 'ok', warning: 'warn', error: 'cross', waiting: 'clock', off: 'dash', note: 'info' };
const HEALTH_GLYPH = { ok: 'ok', warning: 'warn', problem: 'cross', waiting: 'clock', idle: 'dash' };
const HEALTH_LEVEL = { ok: 'ok', warning: 'warning', problem: 'error', waiting: 'waiting', idle: 'off' };

function glyph(name, size) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'glyph');
  for (const [tag, attrs] of GLYPHS[name]) {
    const part = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) part.setAttribute(key, String(value));
    svg.append(part);
  }
  return svg;
}

/** Element builder; strings become text nodes, never markup. */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.className = value;
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  el.append(...children.flat(2).filter((child) => child !== null && child !== undefined && child !== false));
  return el;
}

// ---- Formatting: Intl with the language of Home Assistant and its time zone. ----

function makeFormat(lang, timeZone) {
  const de = isGerman(lang);
  const t = textsFor(lang);
  let zone = timeZone || undefined;
  try {
    new Intl.DateTimeFormat(lang, { timeZone: zone });
  } catch {
    zone = undefined;
  }
  const clockFmt = new Intl.DateTimeFormat(lang, { hour: de ? '2-digit' : 'numeric', minute: '2-digit', timeZone: zone });
  const dayFmt = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: zone });
  const dateFmt = new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short', timeZone: zone });
  const dateYearFmt = new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short', year: 'numeric', timeZone: zone });
  const dayNumber = (date) => {
    const [y, m, d] = dayFmt.format(date).split('-').map(Number);
    return Date.UTC(y, m - 1, d) / DAY_MS;
  };
  const yearOf = (date) => Number(dayFmt.format(date).slice(0, 4));

  /** A point in time in words; `long` reads as a sentence part („heute um 03:12“), else compact („heute 03:12“). */
  const when = (iso, long) => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const now = new Date();
    const diff = dayNumber(date) - dayNumber(now);
    const clock = clockFmt.format(date);
    const joiner = long ? ` ${t.at} ` : ' ';
    if (diff === 0) return `${t.today}${joiner}${clock}`;
    if (diff === -1) return `${t.yesterday}${joiner}${clock}`;
    if (diff === 1) return `${t.tomorrow}${joiner}${clock}`;
    if (diff < 0 && diff >= -6) return t.daysAgo(-diff);
    const day = (yearOf(date) === yearOf(now) ? dateFmt : dateYearFmt).format(date);
    return diff > 0 ? `${day}${joiner}${clock}` : day;
  };

  const decimal = new Intl.NumberFormat(lang, { maximumFractionDigits: 1 });
  /** As the app's formatStateSize: KB to TB, one decimal, a protected space between number and unit. */
  const bytes = (value) => {
    const units = ['KB', 'MB', 'GB', 'TB'];
    let unit = 0;
    let v = value / 1000;
    while (unit < units.length - 1 && v >= 1000) {
      v /= 1000;
      unit += 1;
    }
    let rounded = Math.round(v * 10) / 10;
    if (rounded >= 1000 && unit < units.length - 1) {
      rounded = 1;
      unit += 1;
    }
    return `${decimal.format(rounded)}\u00a0${units[unit]}`;
  };
  return { when, bytes };
}

// ---- Config ----

function validateConfig(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) throw new Error('The card needs a configuration object.');
  if (config.entity !== undefined && typeof config.entity !== 'string') throw new Error('"entity" must be the id of the Backup Butler sensor, as text.');
  if (config.title !== undefined && typeof config.title !== 'string') throw new Error('"title" must be text.');
  if (config.show !== undefined) {
    if (!Array.isArray(config.show) || config.show.length === 0 || config.show.some((s) => !SECTIONS.includes(s))) {
      throw new Error(`"show" must be a list with one or more of: ${SECTIONS.join(', ')}.`);
    }
  }
  if (config.entries !== undefined && config.entries !== 'all' && config.entries !== 'problems') {
    throw new Error('"entries" must be "all" or "problems".');
  }
  if (config.show_off !== undefined && typeof config.show_off !== 'boolean') throw new Error('"show_off" must be true or false.');
  if (config.history !== undefined && (!Number.isInteger(config.history) || config.history < 1 || config.history > HISTORY_MAX)) {
    throw new Error(`"history" must be a whole number from 1 to ${HISTORY_MAX}.`);
  }
  return {
    entity: config.entity ?? '',
    title: config.title ?? '',
    show: SECTIONS.filter((s) => (config.show ?? SECTIONS).includes(s)),
    entries: config.entries ?? 'all',
    show_off: config.show_off === true,
    history: config.history ?? HISTORY_DEFAULT,
  };
}

const isOurSensor = (id, state) =>
  id.startsWith('sensor.') && state?.attributes?.integration === INTEGRATION && Array.isArray(state.attributes.entries);

function findSensorId(hass) {
  for (const [id, state] of Object.entries(hass?.states ?? {})) if (isOurSensor(id, state)) return id;
  return null;
}

// ---- Styles: everything from the theme, nothing of our own brand. ----

const STYLE = `
:host { display: block; }
.wrap { container-type: inline-size; padding: 16px; color: var(--primary-text-color); font-family: inherit; line-height: 1.4; }
.lv-ok { color: var(--success-color, #43a047); }
.lv-warning { color: var(--warning-color, #ffa600); }
.lv-error { color: var(--error-color, #db4437); }
.lv-waiting, .lv-note { color: var(--info-color, #039be5); }
.lv-off { color: var(--disabled-text-color, #9e9e9e); }
.glyph { display: block; flex: none; }
.card-title { font-size: 1.25rem; font-weight: 500; margin: 0 0 12px; }
section + section { margin-top: 24px; }
.section-title { font-size: 1rem; font-weight: 500; margin: 0 0 4px; }
.head { display: flex; align-items: center; gap: 12px; }
.mark { flex: none; display: flex; }
.mark .glyph { width: 40px; height: 40px; }
.headline { font-size: 1.5rem; font-weight: 500; line-height: 1.2; margin: 0; overflow-wrap: anywhere; }
.running { margin-top: 12px; font-size: 0.9375rem; }
.running .line { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
.running .percent { flex: none; color: var(--secondary-text-color, #727272); font-variant-numeric: tabular-nums; }
.bar { height: 4px; border-radius: 2px; background: var(--divider-color, rgba(127,127,127,.3)); overflow: hidden; margin-top: 6px; }
.fill { height: 100%; border-radius: 2px; background: var(--primary-color, #03a9f4); }
.indeterminate .fill { width: 35%; margin-left: 32%; }
@media (prefers-reduced-motion: no-preference) {
  .indeterminate .fill { margin-left: 0; animation: slide 1.6s ease-in-out infinite; }
}
@keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(290%); } }
.facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 2px 12px; margin: 12px 0 0; font-size: 0.875rem; }
.facts dt { color: var(--secondary-text-color); }
.facts dd { margin: 0; overflow-wrap: anywhere; }
.reasons { list-style: none; margin: 14px 0 0; padding: 0; display: grid; gap: 6px; }
.reasons li { display: flex; gap: 8px; align-items: flex-start; font-size: 0.875rem; color: var(--secondary-text-color); }
.reasons li.first { font-size: 1rem; font-weight: 500; color: var(--primary-text-color); }
.reasons .glyph { margin-top: 0.15em; }
.reasons li span { min-width: 0; overflow-wrap: anywhere; }
.reasons li span.gl, .chip span.gl, .dest span.gl { flex: none; }
.more { margin: 6px 0 0 28px; font-size: 0.875rem; color: var(--secondary-text-color); }
.group-label { margin: 14px 0 2px; font-size: 0.8125rem; font-weight: 500; color: var(--secondary-text-color); }
.entry { display: grid; grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "name when" "chips chips"; gap: 4px 12px; align-items: baseline; padding: 8px 0; border-top: 1px solid var(--divider-color, rgba(127,127,127,.3)); }
.entry .name { grid-area: name; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.entry .when { grid-area: when; font-size: 0.8125rem; color: var(--secondary-text-color); white-space: nowrap; text-align: right; }
.entry .chips { grid-area: chips; display: flex; flex-wrap: wrap; gap: 4px 6px; min-width: 0; }
.entry.off .name { color: var(--secondary-text-color); }
.note-text { font-size: 0.8125rem; color: var(--secondary-text-color); }
@container (min-width: 520px) {
  .entry { grid-template-columns: minmax(6em, 10em) minmax(0, 1fr) auto; grid-template-areas: "name chips when"; align-items: center; }
}
@container (max-width: 340px) {
  .headline { font-size: 1.25rem; }
  .mark .glyph { width: 32px; height: 32px; }
}
.chip { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; padding: 1px 8px 1px 5px; border: 1px solid var(--divider-color, rgba(127,127,127,.3)); border-radius: 999px; font-size: 0.8125rem; }
.chip .glyph { width: 14px; height: 14px; }
.chip .dest-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip .state-word { color: var(--secondary-text-color); white-space: nowrap; }
.dest { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 2px 8px; align-items: center; padding: 8px 0; border-top: 1px solid var(--divider-color, rgba(127,127,127,.3)); }
.dest .glyph { width: 18px; height: 18px; }
.dest .name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dest .size { font-size: 0.8125rem; color: var(--secondary-text-color); white-space: nowrap; }
.dest .meter { grid-column: 2 / 4; height: 4px; border-radius: 2px; background: var(--divider-color, rgba(127,127,127,.3)); overflow: hidden; margin: 2px 0; }
.dest .foot { grid-column: 2 / 4; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0 12px; font-size: 0.8125rem; color: var(--secondary-text-color); }
.dest .held { white-space: nowrap; }
.run { border-top: 1px solid var(--divider-color, rgba(127,127,127,.3)); }
.run-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto 14px; grid-template-areas: "mark what when more" ". meta meta ."; gap: 0 8px; align-items: center; padding: 8px 0; }
.run-row .gl { grid-area: mark; }
.run-row .glyph { width: 18px; height: 18px; }
.run-row .what { grid-area: what; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.run-row .when { grid-area: when; font-size: 0.8125rem; color: var(--secondary-text-color); white-space: nowrap; text-align: right; }
.run-row .meta { grid-area: meta; font-size: 0.8125rem; color: var(--secondary-text-color); }
.run-row .chev { grid-area: more; display: flex; color: var(--secondary-text-color); }
.run-row .chev .glyph { width: 14px; height: 14px; }
summary.run-row { cursor: pointer; list-style: none; border-radius: 4px; }
summary.run-row::-webkit-details-marker { display: none; }
summary.run-row:focus-visible { outline: 2px solid var(--primary-color, #03a9f4); outline-offset: 2px; }
@media (prefers-reduced-motion: no-preference) { .chev .glyph { transition: transform 0.15s; } }
details[open] > summary .chev .glyph { transform: rotate(90deg); }
.done { list-style: none; margin: 0 0 8px 26px; padding: 0; display: grid; gap: 2px; font-size: 0.8125rem; color: var(--secondary-text-color); }
.done li { min-width: 0; overflow-wrap: anywhere; }
.done .more { margin: 0; }
.notice { display: flex; gap: 12px; align-items: flex-start; }
.notice span { min-width: 0; }
.empty { padding: 8px 0; font-size: 0.875rem; color: var(--secondary-text-color); }
`;

// ---- The card ----

class BackupButlerCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._config = null;
    this._hass = null;
    this._rendered = false;
    this._stateObj = undefined;
    this._lang = null;
    this._hourBucket = 0;
    this._size = 4;
  }

  static getStubConfig(hass) {
    const entity = findSensorId(hass);
    return entity ? { entity } : {};
  }

  static getConfigForm() {
    const t = textsFor(lastLanguage ?? document.documentElement.lang ?? globalThis.navigator?.language).config;
    return {
      schema: [
        { name: 'entity', selector: { entity: { domain: 'sensor', integration: INTEGRATION } } },
        { name: 'title', selector: { text: {} } },
        {
          name: 'show',
          selector: { select: { multiple: true, mode: 'list', options: SECTIONS.map((value) => ({ value, label: t.sections[value] })) } },
        },
        {
          name: 'entries',
          selector: { select: { mode: 'dropdown', options: Object.entries(t.entriesOptions).map(([value, label]) => ({ value, label })) } },
        },
        { name: 'show_off', selector: { boolean: {} } },
        { name: 'history', selector: { number: { min: 1, max: HISTORY_MAX, step: 1, mode: 'box' } } },
      ],
      computeLabel: (schema) => t[schema.name],
    };
  }

  setConfig(config) {
    this._config = validateConfig(config);
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    const lang = hassLanguage(hass);
    if (lang) lastLanguage = lang;
    const stateObj = this._sensor()?.state;
    // The sensor's state object is replaced by Home Assistant whenever anything in it changes, so identity is the test.
    // The hour keeps "today" and "yesterday" true across midnight without a timer.
    const hourBucket = Math.floor(Date.now() / 3_600_000);
    if (this._rendered && stateObj === this._stateObj && lang === this._lang && hourBucket === this._hourBucket) return;
    this._render();
  }

  get hass() {
    return this._hass;
  }

  getCardSize() {
    return this._size;
  }

  getGridOptions() {
    return { columns: 12, min_columns: 3, rows: 'auto' };
  }

  _sensor() {
    const states = this._hass?.states;
    if (!states) return null;
    const wanted = this._config?.entity;
    const id = wanted || findSensorId(this._hass);
    const state = id ? states[id] : undefined;
    return id && state ? { id, state } : null;
  }

  _render() {
    const hass = this._hass;
    if (!hass || !this._config) return;
    const lang = hassLanguage(hass) ?? 'en';
    const found = this._sensor();
    this._stateObj = found?.state;
    this._lang = hassLanguage(hass);
    this._hourBucket = Math.floor(Date.now() / 3_600_000);
    this._rendered = true;

    const t = textsFor(lang);
    const fmt = makeFormat(lang, hass.config?.time_zone);
    const cfg = this._config;
    const wrap = h('div', { class: 'wrap' }, cfg.title ? h('div', { class: 'card-title' }, cfg.title) : null);

    const attrs = found?.state?.attributes;
    const mapped = { error: 'problem' };
    const stateText = found?.state?.state;
    const health = HEALTH_GLYPH[stateText] ? stateText : mapped[attrs?.health] ?? (HEALTH_GLYPH[attrs?.health] ? attrs.health : null);
    const usable = found && stateText !== 'unavailable' && stateText !== 'unknown' && health && Array.isArray(attrs?.entries);

    let size = 3;
    if (!usable) {
      const message = found ? t.unavailable : t.noSensor;
      wrap.append(h('div', { class: 'notice' }, glyph('info', 24), h('span', {}, message)));
      this._size = 2;
    } else {
      for (const name of cfg.show) {
        if (name === 'status') {
          wrap.append(this._status(attrs, health, t, fmt));
          size += 2 + Math.min((attrs.reasons ?? []).length, REASONS_SHOWN);
        } else if (name === 'entries') {
          const section = this._entries(attrs, t, fmt);
          wrap.append(section.node);
          size += 1 + section.rows * 1.2;
        } else if (name === 'destinations') {
          wrap.append(this._destinations(attrs, t, fmt));
          size += 1 + (attrs.destinations ?? []).length * 1.4;
        } else {
          // An older app tells no runs: no history then, and no notice either.
          const section = this._history(attrs, t, fmt);
          if (section !== null) {
            wrap.append(section.node);
            size += 1 + section.rows * 1.2;
          }
        }
      }
      this._size = Math.max(2, Math.round(size));
    }
    const style = h('style', {}, STYLE);
    this.shadowRoot.replaceChildren(style, h('ha-card', {}, wrap));
  }

  _status(attrs, health, t, fmt) {
    const section = h('section', { 'data-section': 'status' });
    section.append(
      h(
        'div',
        { class: 'head' },
        h('span', { class: `mark lv-${HEALTH_LEVEL[health]}` }, glyph(HEALTH_GLYPH[health], 40)),
        h('h2', { class: 'headline' }, t.headline[health]),
      ),
    );

    const running = attrs.running;
    if (running) {
      let line = t.runningLine;
      if (running.entry) line += ` ${running.entry}`;
      if (running.destination) line += ` ${t.to} ${running.destination}`;
      const percent = typeof running.percent === 'number' ? Math.max(0, Math.min(100, Math.round(running.percent))) : null;
      const fill = h('div', { class: 'fill' });
      if (percent !== null) fill.style.width = `${percent}%`;
      section.append(
        h(
          'div',
          { class: 'running' },
          // The number beside the sentence: a bar alone says that it moves, not how far it is.
          h('div', { class: 'line' }, h('span', {}, line), percent === null ? null : h('span', { class: 'percent' }, t.percent(percent))),
          h(
            'div',
            { class: percent === null ? 'bar indeterminate' : 'bar', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': percent },
            fill,
          ),
        ),
      );
    }

    const facts = [];
    if (attrs.lastBackupAt) facts.push([t.last, fmt.when(attrs.lastBackupAt, true)]);
    else if (health !== 'idle') facts.push([t.last, t.never]);
    if (attrs.nextBackupAt) {
      const where = attrs.nextBackupDestination ? ` ${t.to} ${attrs.nextBackupDestination}` : '';
      facts.push([t.next, fmt.when(attrs.nextBackupAt, true) + where]);
    }
    if (attrs.protectedBytes > 0) facts.push([t.protected, fmt.bytes(attrs.protectedBytes)]);
    if (facts.length) section.append(h('dl', { class: 'facts' }, facts.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])));

    const reasons = Array.isArray(attrs.reasons) ? attrs.reasons : [];
    if (reasons.length) {
      section.append(
        h(
          'ul',
          { class: 'reasons' },
          reasons.slice(0, REASONS_SHOWN).map((reason, i) =>
            h(
              'li',
              { class: i === 0 ? 'first' : null },
              h('span', { class: `gl lv-${reason.level === 'note' ? 'note' : reason.level}`, style: 'display:flex' }, glyph(LEVEL_GLYPH[reason.level] ?? 'info', 18)),
              h('span', {}, String(reason.text ?? '')),
            ),
          ),
        ),
      );
      if (reasons.length > REASONS_SHOWN) section.append(h('div', { class: 'more' }, t.more(reasons.length - REASONS_SHOWN)));
    }
    return section;
  }

  _entries(attrs, t, fmt) {
    const cfg = this._config;
    const section = h('section', { 'data-section': 'entries' }, h('h3', { class: 'section-title' }, t.entriesTitle));
    const rank = { error: 0, warning: 1, waiting: 2, ok: 3, off: 4 };
    let list = (Array.isArray(attrs.entries) ? attrs.entries : []).filter((e) => (e.enabled === false || e.level === 'off' ? cfg.show_off && cfg.entries === 'all' : true));
    if (cfg.entries === 'problems') list = list.filter((e) => e.level !== 'ok' && e.level !== 'off');

    if (list.length === 0) {
      const none = (attrs.entries ?? []).length === 0 ? t.noEntries : cfg.entries === 'problems' ? t.noProblems : t.noEntries;
      section.append(h('div', { class: 'empty' }, none));
      return { node: section, rows: 1 };
    }

    const kinds = [...new Set([...KIND_ORDER, ...list.map((e) => e.kind)])];
    for (const kind of kinds) {
      // Sort is stable: entries of equal rank keep the order of the app.
      const group = list.filter((e) => e.kind === kind).sort((a, b) => (rank[a.level] ?? 3) - (rank[b.level] ?? 3));
      if (group.length === 0) continue;
      section.append(h('div', { class: 'group-label' }, t.groups[kind] ?? String(kind)));
      for (const entry of group) section.append(this._entry(entry, t, fmt));
    }
    return { node: section, rows: list.length + kinds.length };
  }

  _entry(entry, t, fmt) {
    const off = entry.enabled === false || entry.level === 'off';
    const name = String(entry.name ?? '');
    let middle;
    if (off) middle = h('div', { class: 'chips' }, h('span', { class: 'note-text' }, t.off));
    else if (!entry.copies?.length) middle = h('div', { class: 'chips' }, h('span', { class: 'note-text' }, t.noDestination));
    else middle = h('div', { class: 'chips' }, entry.copies.map((copy) => this._chip(copy, t)));
    return h(
      'div',
      { class: off ? 'entry off' : 'entry', 'data-level': entry.level },
      h('div', { class: 'name', title: name }, name),
      middle,
      h('div', { class: 'when' }, entry.lastBackupAt ? fmt.when(entry.lastBackupAt, false) : t.never),
    );
  }

  _chip(copy, t) {
    const level = LEVEL_GLYPH[copy.level] ? copy.level : 'waiting';
    const word = copy.state !== 'ok' ? t.states[copy.state] : undefined;
    const name = String(copy.destination ?? '');
    const label = `${name}: ${t.states[copy.state] ?? ''}`.replace(/: $/, '');
    return h(
      'span',
      { class: 'chip', 'data-state': copy.state, title: label, 'aria-label': label },
      h('span', { class: `gl lv-${level}`, style: 'display:flex' }, glyph(LEVEL_GLYPH[level], 14)),
      h('span', { class: 'dest-name' }, name),
      word ? [' ', h('span', { class: 'state-word' }, word)] : null,
    );
  }

  /** The last runs, newest first: when, what, how it ended and how much was newly saved; a backup unfolds to its entries. */
  _history(attrs, t, fmt) {
    if (!Array.isArray(attrs.recent)) return null;
    const section = h('section', { 'data-section': 'history' }, h('h3', { class: 'section-title' }, t.historyTitle));
    const runs = attrs.recent.filter((run) => run !== null && typeof run === 'object').slice(0, this._config.history);
    if (runs.length === 0) {
      section.append(h('div', { class: 'empty' }, t.noRuns));
      return { node: section, rows: 1 };
    }
    for (const run of runs) section.append(this._run(run, t, fmt));
    return { node: section, rows: runs.length };
  }

  _run(run, t, fmt) {
    const level = RESULT_LEVEL[run.result] ?? 'off';
    const word = t.results[run.result] ?? '';
    const size = typeof run.newBytes === 'number' && run.kind === 'backup' ? (run.newBytes > 0 ? t.newBytes(fmt.bytes(run.newBytes)) : t.nothingNew) : '';
    const what = String(run.what ?? '');
    const at = run.finishedAt || run.startedAt;
    const done = Array.isArray(run.done) ? run.done.filter((d) => d !== null && typeof d === 'object' && d.entry) : [];
    const expandable = done.length > 0;
    const row = [
      h('span', { class: `gl lv-${level}`, style: 'display:flex' }, glyph(LEVEL_GLYPH[level], 18)),
      h('div', { class: 'what', title: what }, what),
      h('div', { class: 'when' }, at ? fmt.when(at, false) : ''),
      h('div', { class: 'meta' }, [word, size].filter(Boolean).join(' \u00b7 ')),
      h('span', { class: 'chev' }, expandable ? glyph('chevron', 14) : null),
    ];
    if (!expandable) return h('div', { class: 'run run-row', 'data-result': run.result }, ...row);
    const more = typeof run.more === 'number' && run.more > 0 ? run.more : 0;
    const lines = done.map((d) => {
      const amount = typeof d.newBytes === 'number' ? (d.newBytes > 0 ? t.newBytes(fmt.bytes(d.newBytes)) : t.nothingNew) : '';
      const target = d.destination ? ` \u2192 ${d.destination}` : '';
      return h('li', {}, [`${d.entry}${target}`, amount].filter(Boolean).join(' \u00b7 '));
    });
    return h(
      'details',
      { class: 'run', 'data-result': run.result },
      h('summary', { class: 'run-row' }, ...row),
      h('ul', { class: 'done' }, lines, more > 0 ? h('li', { class: 'more' }, t.more(more)) : null),
    );
  }

  _destinations(attrs, t, fmt) {
    const section = h('section', { 'data-section': 'destinations' }, h('h3', { class: 'section-title' }, t.destinationsTitle));
    const list = Array.isArray(attrs.destinations) ? attrs.destinations : [];
    if (list.length === 0) section.append(h('div', { class: 'empty' }, t.noEntries));
    for (const dest of list) {
      // As in the app: a destination that tells its total (not S3, whose total means nothing) has a bar. With its free
      // space the bar says how full the destination is, whoever filled it, and the line says what is still free; what
      // the backups take stands below. Without the free space only what the backups take of the total is known.
      const held = typeof dest.usedBytes === 'number' ? dest.usedBytes : null;
      const total = dest.kind !== 's3' && typeof dest.totalBytes === 'number' && dest.totalBytes > 0 ? dest.totalBytes : null;
      const free = total !== null && typeof dest.freeBytes === 'number' ? dest.freeBytes : null;
      const filled = free !== null ? total - free : total !== null ? held : null;
      let sizeText = '';
      if (free !== null) sizeText = `${fmt.bytes(free)} ${t.freeOf} ${fmt.bytes(total)}`;
      else if (filled !== null) sizeText = `${fmt.bytes(held)} ${t.of} ${fmt.bytes(total)}`;
      else if (held !== null) sizeText = `${fmt.bytes(held)} ${t.used}`;
      let meter = null;
      if (filled !== null) {
        const percent = Math.max(0, Math.min(100, Math.round((filled / total) * 100)));
        const fill = h('div', { class: 'fill' });
        fill.style.width = `${percent}%`;
        meter = h('div', { class: 'meter', role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': percent, 'aria-label': sizeText }, fill);
      }
      const level = LEVEL_GLYPH[dest.level] ? dest.level : 'waiting';
      const name = String(dest.name ?? '');
      section.append(
        h(
          'div',
          { class: 'dest', 'data-level': dest.level },
          h('span', { class: `gl lv-${level}`, style: 'display:flex' }, glyph(LEVEL_GLYPH[level], 18)),
          h('div', { class: 'name', title: name }, name),
          sizeText ? h('div', { class: 'size' }, sizeText) : h('div'),
          meter,
          h(
            'div',
            { class: 'foot' },
            h('span', { class: 'when' }, dest.lastSuccessAt ? `${t.written} ${fmt.when(dest.lastSuccessAt, true)}` : t.notWritten),
            free !== null && held !== null ? h('span', { class: 'held' }, `${t.held} ${fmt.bytes(held)}`) : null,
          ),
        ),
      );
    }
    return section;
  }
}

if (!customElements.get(CARD_TYPE)) customElements.define(CARD_TYPE, BackupButlerCard);

window.customCards = window.customCards || [];
if (!window.customCards.some((card) => card.type === CARD_TYPE)) {
  window.customCards.push({
    type: CARD_TYPE,
    name: 'Backup Butler',
    description: `${TEXTS.en.description} / ${TEXTS.de.description}`,
    preview: true,
    documentationURL: 'https://github.com/cryd-s/backup-butler-homeassistant',
  });
}
