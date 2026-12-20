import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// The rules of the look that a machine can check in the style files (design A2, A4, A5, A8 of „Klartext", changed by
// T2 and T9.1 of stage 11, direction C „Datenfluss"), for every file in this folder. `UB_STYLE_FILES=<file>,<file> npm test -w web -- src/styles/styles.test.ts` (names without the folder)
// checks only the files named.

const STYLES = import.meta.dirname;
const WEB = join(STYLES, '../..');
const SRC = join(STYLES, '..');

/** Every style file of the app. */
const CHECKED = readdirSync(STYLES).filter((name) => name.endsWith('.css')).sort();

/** The files to check: those named in UB_STYLE_FILES, else CHECKED. */
function checkedFiles(): string[] {
  const named = process.env['UB_STYLE_FILES'];
  if (named === undefined || named.trim() === '') return CHECKED;
  return named.split(',').map((name) => name.trim()).filter((name) => name !== '');
}

/** The text of a style file without its comments. */
function cssOf(name: string): string {
  return readFileSync(join(STYLES, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
}

/** The sources of the page under `dir` (.ts and .tsx), without tests and the fixtures of tests. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => !relative(dir, file).split(/[\\/]/).includes('test'));
}

/** The class names in the selectors of a text (not in at-rules such as `@container it-list (…)`). */
function classesOf(css: string): string[] {
  return [...css.matchAll(/([^{};]+)\{/g)]
    .map((match) => match[1]!.trim())
    .filter((selector) => !selector.startsWith('@'))
    .flatMap((selector) => [...selector.matchAll(/\.(-?[a-zA-Z_][\w-]*)/g)].map((match) => match[1]!));
}

/** The text without the blocks `@media print { … }`: paper is light, so the print rules may name white and black. */
function withoutPrint(css: string): string {
  return withoutBlocks(css, /@media\s+print\s*\{/);
}

/** The text without every block whose head `start` finds, with all the blocks inside it. */
function withoutBlocks(css: string, start: RegExp): string {
  let out = '';
  let rest = css;
  for (;;) {
    const at = rest.search(start);
    if (at === -1) return out + rest;
    out += rest.slice(0, at);
    let depth = 0;
    let end = rest.indexOf('{', at);
    for (; end < rest.length; end += 1) {
      if (rest[end] === '{') depth += 1;
      if (rest[end] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    rest = rest.slice(end + 1);
  }
}

/** The rules of a text: selector and body (blocks without further blocks inside; the selector of a rule inside an
 * at-rule is its own). */
function rulesOf(css: string): { selector: string; body: string }[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({ selector: match[1]!.trim(), body: match[2]! }));
}

type Declaration = { file: string; property: string; value: string };

/** Every declaration in the rule bodies of a text (blocks without further blocks inside). */
function declarationsOf(file: string, css: string): Declaration[] {
  const found: Declaration[] = [];
  for (const block of css.matchAll(/\{([^{}]*)\}/g)) {
    for (const part of block[1]!.split(';')) {
      const colon = part.indexOf(':');
      if (colon === -1) continue;
      const property = part.slice(0, colon).trim().toLowerCase();
      const value = part.slice(colon + 1).trim();
      if (property !== '') found.push({ file, property, value });
    }
  }
  return found;
}

const files = checkedFiles();
const texts = files.map((file) => ({ file, css: cssOf(file) }));
const declarations = texts.flatMap(({ file, css }) => declarationsOf(file, css));

const OLD_NAMES = ['--surface', '--rail', '--rail-active', '--switch-off', '--switch-knob-off', '--switch-knob-on', '--radius', '--radius-lg'];
const oldName = new RegExp(`(${OLD_NAMES.join('|')})(?![a-z0-9-])`, 'g');

/** The colours of the Unraid look (stage 12, wave U1: the theme „black" of the Unraid web interface), by name, written
 * small. --brand-red stands only in the gradient and in lines, never as the colour of text, so it is in no pair. */
const COLOURS: Record<string, string> = {
  '--bg': '#1d1b1b',
  '--panel': '#262626',
  '--panel-2': '#303030',
  '--line': '#404040',
  '--field-line': '#8c8c8c',
  '--text': '#f2f2f2',
  '--muted': '#b0b0b0',
  '--folders': '#ff8c2f',
  '--docker': '#5aa7ff',
  '--vms': '#d3d3d3',
  '--accent': '#ff8c2f',
  '--accent-hover': '#ffa257',
  '--on-accent': '#1d1b1b',
  '--link': '#ffb070',
  '--brand-red': '#e22828',
  '--ok': '#4fd15a',
  '--warn': '#f5c518',
  '--error': '#ff7a70',
  '--run': '#f2f2f2',
  '--focus': '#ffc08a',
  '--ok-tint': '#1f3322',
  '--error-tint': '#3d2422',
  '--warn-tint': '#3a3218',
  '--scrim': '#000000b8',
};

/** The pairs of T2.2 with their least ratio: text 4.5, the ring of the focus and the border of a field 3. */
const PAIRS: { fore: string; back: string; least: number }[] = [
  ...['--bg', '--panel', '--panel-2'].flatMap((back) => [
    ...['--text', '--muted', '--folders', '--docker', '--vms', '--accent', '--link', '--ok', '--warn', '--error'].map(
      (fore) => ({ fore, back, least: 4.5 }),
    ),
    { fore: '--focus', back, least: 3 },
    { fore: '--field-line', back, least: 3 },
  ]),
  { fore: '--on-accent', back: '--accent', least: 4.5 },
  { fore: '--on-accent', back: '--accent-hover', least: 4.5 },
  { fore: '--on-accent', back: '--warn', least: 4.5 },
  { fore: '--on-accent', back: '--error', least: 4.5 },
  { fore: '--ok', back: '--ok-tint', least: 4.5 },
  { fore: '--text', back: '--ok-tint', least: 4.5 },
  { fore: '--muted', back: '--ok-tint', least: 4.5 },
  { fore: '--text', back: '--error-tint', least: 4.5 },
  { fore: '--muted', back: '--error-tint', least: 4.5 },
  { fore: '--error', back: '--error-tint', least: 4.5 },
  { fore: '--text', back: '--warn-tint', least: 4.5 },
  { fore: '--muted', back: '--warn-tint', least: 4.5 },
  { fore: '--warn', back: '--warn-tint', least: 4.5 },
];

/** The relative luminance of WCAG 2.1 of a colour #rrggbb. */
function luminance(hex: string): number {
  const channel = (at: number) => {
    const value = parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** The contrast ratio of WCAG 2.1 of two colours #rrggbb. */
function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** The named colours of CSS (Color 4), without transparent and currentColor; system colours are not among them. */
const NAMED_COLOURS = (
  'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood ' +
  'cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray ' +
  'darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen ' +
  'darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue ' +
  'firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew ' +
  'hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan ' +
  'lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray ' +
  'lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue ' +
  'mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred ' +
  'midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid ' +
  'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple ' +
  'rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue ' +
  'slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white ' +
  'whitesmoke yellow yellowgreen'
).split(' ');

const NAMED = new RegExp(`(?<![a-z-])(${NAMED_COLOURS.join('|')})(?![a-z-])`, 'i');
const COLOUR_FUNCTION = /#[0-9a-f]{3,8}(?![0-9a-z_-])|(?<![a-z-])(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\(/i;

/**
 * A `color-mix()` that mixes only tokens and transparent (P1): `color-mix(in srgb, var(--folders) 16%, transparent)`.
 * It names no colour of its own, so a tinted area of a kind may stand outside tokens.css.
 */
const TOKEN_MIX = /color-mix\(\s*in\s+[a-z0-9-]+(?:\s*,\s*(?:var\(--[\w-]+\)|transparent)(?:\s+\d+(?:\.\d+)?%)?){2}\s*\)/gi;

/**
 * Whether a value names a colour in any form CSS writes one: hex, a colour function (also inside a gradient or a
 * shadow), a named colour. Quoted text (a font's name such as 'Red Hat Text') is no colour, and neither is a
 * `color-mix()` of tokens and transparent (P1).
 */
function isColour(value: string): boolean {
  const unquoted = value.replace(/'[^']*'|"[^"]*"/g, '').replace(TOKEN_MIX, 'transparent');
  return COLOUR_FUNCTION.test(unquoted) || NAMED.test(unquoted);
}

describe('the style files', () => {
  it('check at least one file, and each exists', () => {
    expect(files.length).toBeGreaterThan(0);
    for (const { css } of texts) expect(typeof css).toBe('string');
  });

  it('tokens.css holds every colour of the Unraid look with its value, and no --top', () => {
    const tokens = declarationsOf('tokens.css', cssOf('tokens.css'));
    const value = (name: string) => tokens.find((d) => d.property === name)?.value.toLowerCase();
    for (const [name, colour] of Object.entries(COLOURS)) expect(value(name), name).toBe(colour);
    expect(value('--top')).toBeUndefined();
  });

  it('every pair of T2.2 meets its ratio', () => {
    // Computed from the values in tokens.css, so no token can slip below its threshold unseen. --scrim is no pair.
    const tokens = declarationsOf('tokens.css', cssOf('tokens.css'));
    const value = (name: string) => {
      const found = tokens.find((d) => d.property === name)?.value.toLowerCase() ?? '';
      expect(found, name).toMatch(/^#[0-9a-f]{6}$/);
      return found;
    };
    const short = PAIRS.map(({ fore, back, least }) => ({ pair: `${fore} on ${back}`, ratio: contrast(value(fore), value(back)), least }))
      .filter(({ ratio, least }) => ratio < least)
      .map(({ pair, ratio }) => `${pair}: ${ratio.toFixed(2)}`);
    expect(short).toEqual([]);
    expect(PAIRS).toHaveLength(3 * 12 + 13);
    // The formula itself: black on white is 21, a colour on itself 1, and two values of the table of T2.2.
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#16132a', '#16132a')).toBeCloseTo(1, 5);
    expect(contrast('#f3f1fa', '#16132a')).toBeCloseTo(16.17, 1);
    expect(contrast('#7a74a3', '#2b2650')).toBeCloseTo(3.25, 1);
  });

  it('no checked file names a colour outside tokens.css and the print rules', () => {
    const offending = texts
      .filter(({ file }) => file !== 'tokens.css')
      .flatMap(({ file, css }) => declarationsOf(file, file === 'setup-backup.css' ? withoutPrint(css) : css))
      .filter((d) => isColour(d.value))
      .map((d) => `${d.file}: ${d.property}: ${d.value}`);
    expect(offending).toEqual([]);
  });

  it('sees a colour in every form it may be written in', () => {
    // The guard above, tried on values it must refuse and on values it must let through.
    for (const value of ['#fff', 'hwb(0 0% 0%)', 'lab(50% 0 0)', 'lch(50% 0 0)', 'oklch(0.5 0 0)', 'color(srgb 1 1 1)',
      '0 0 4px red', 'linear-gradient(navy, var(--bg))', 'White', 'rebeccapurple',
      // P1: a colour-mix that names a colour of its own is a colour.
      'color-mix(in srgb, red 16%, transparent)', 'color-mix(in srgb, #fff 10%, transparent)',
      'color-mix(in srgb, var(--folders, red) 16%, transparent)', 'color-mix(in srgb, var(--text) 10%, rgb(0 0 0))',
      'color-mix(in srgb, var(--text) 10%, transparent) 0 0 4px red']) {
      expect(isColour(value), value).toBe(true);
    }
    for (const value of ['var(--warn-tint)', "'Red Hat Text', system-ui", 'transparent', 'currentColor', 'CanvasText',
      'inline-size', 'var(--error)',
      // P1: tokens and transparent mixed name no colour.
      'color-mix(in srgb, var(--folders) 16%, transparent)', 'color-mix(in srgb, var(--text) 12%, var(--panel))',
      '1px solid color-mix(in srgb, var(--vms) 40%, transparent)']) {
      expect(isColour(value), value).toBe(false);
    }
  });

  it('no checked file uses the font shorthand, which would slip past the checks of weight and size', () => {
    const offending = declarations
      .filter((d) => d.property === 'font' && d.value !== 'inherit')
      .map((d) => `${d.file}: font: ${d.value}`);
    expect(offending).toEqual([]);
  });

  it('drops the focus ring only on headings and on parts a script focuses so that they are read out', () => {
    // Each of these is nothing to operate: the focus lands there when it appears (a step, the key, a line of Google),
    // a screen reader reads it out, and the next Tab goes on from it. Every control keeps the ring of base.css.
    const allowed: Record<string, string[]> = {
      'base.css': [":is(h1, h2, h3)[tabindex='-1']:focus"],
      'google.css': ['.st-google-line:focus'],
      'settings.css': ['.st-key:focus'],
      'setup-backup.css': ['.sb-title:focus', '.sb-key:focus'],
    };
    for (const { file, css } of texts) {
      const dropping = rulesOf(css)
        .filter(({ body }) => /(^|;)\s*outline(-style)?:\s*(none|0)\s*(!important\s*)?(;|$)/.test(body))
        .map(({ selector }) => selector);
      expect(dropping, file).toEqual(allowed[file] ?? []);
    }
  });

  it('a row at the edge of a list that clips with room for the ring takes the list’s inner corners', () => {
    // The list clips 6 px outside its rounded border (room for a focus ring), so the fill of a chosen, hovered or opened
    // first or last row would else paint square corners past it (fix 9 for .it, the same for the other lists).
    const rows: { file: string; first: string; last: string; corner: string }[] = [
      { file: 'items.css', first: '.it:first-child', last: '.it:last-child', corner: '--r-l' },
      {
        file: 'controls.css',
        first: '.ov-choices:not(.ov-choices-cards) > .ov-choice:first-child',
        last: '.ov-choices:not(.ov-choices-cards) > .ov-choice:last-child',
        corner: '--r-m',
      },
      { file: 'restore.css', first: '.it-list > .rs-entry:first-child', last: '.it-list > .rs-entry:last-child', corner: '--r-l' },
      { file: 'setup-backup.css', first: '.fp-list > li:first-child > .fp-entry', last: '.fp-list > li:last-child > .fp-entry', corner: '--r-l' },
    ];
    for (const { file, first, last, corner } of rows) {
      const rules = rulesOf(cssOf(file));
      const body = (selector: string) => rules.find((rule) => rule.selector === selector)?.body ?? '';
      const inner = `calc(var(${corner}) - 1px)`;
      for (const side of ['top-left', 'top-right']) expect(body(first), `${file} ${first}`).toContain(`border-${side}-radius: ${inner}`);
      for (const side of ['bottom-left', 'bottom-right']) expect(body(last), `${file} ${last}`).toContain(`border-${side}-radius: ${inner}`);
    }
    // The log is a table, whose cells take no radius: its frame clips at its own rounded inner edge.
    const frame = rulesOf(cssOf('log.css')).find((rule) => rule.selector === '.lg-part')?.body ?? '';
    expect(frame).toMatch(/overflow:\s*clip;/);
    expect(frame).toMatch(/overflow-clip-margin:\s*0;/);
  });

  it('no checked file names a font-weight other than 400 and 700', () => {
    const offending = declarations
      .filter((d) => d.property === 'font-weight' && !/^(400|700)(\s*!important)?$/.test(d.value))
      .map((d) => `${d.file}: ${d.value}`);
    expect(offending).toEqual([]);
  });

  it('buttons, the menu and the heads of tables speak in small capitals; numbers and technical words in the fixed face', () => {
    // Rules 3, 6, 7 and 9 of the Unraid look (stage 12, U1). Capitals come from CSS only, never from a sentence.
    const capitals = /font-size:\s*var\(--fs-label\);[\s\S]*font-weight:\s*700;[\s\S]*letter-spacing:\s*\.(08|1)em;[\s\S]*text-transform:\s*uppercase;/;
    const bodyOf = (file: string, selector: string) =>
      rulesOf(cssOf(file)).find((rule) => rule.selector.split(',').map((part) => part.trim()).includes(selector))?.body ?? '';
    if (files.includes('controls.css')) expect(bodyOf('controls.css', '.sb-btn')).toMatch(capitals);
    if (files.includes('shell.css')) expect(bodyOf('shell.css', '.top-link')).toMatch(capitals);
    if (files.includes('base.css')) {
      expect(bodyOf('base.css', 'thead th')).toMatch(/text-transform:\s*uppercase;/);
      expect(bodyOf('base.css', '.num')).toMatch(/font-family:\s*var\(--font-mono\);[\s\S]*font-variant-numeric:\s*tabular-nums;/);
    }
  });

  it('a rule with font-family var(--font-display) sets font-weight 700', () => {
    // The display face is bold wherever it stands (it was Sora, which ships only 700; since stage 12 it is Red Hat Text).
    const offending = texts.flatMap(({ file, css }) =>
      rulesOf(css)
        .filter(({ body }) => /(^|;)\s*font-family:\s*var\(--font-display\)/.test(body))
        .filter(({ body }) => !/(^|;)\s*font-weight:\s*700\s*(;|$)/.test(body))
        .map(({ selector }) => `${file}: ${selector}`),
    );
    expect(offending).toEqual([]);
  });

  it('no box-shadow and no filter other than none', () => {
    // No glow, no neon (T1 anti-goals): depth comes from the panels' colours and borders.
    const offending = declarations
      .filter((d) => /^(-webkit-)?(box-shadow|filter)$/.test(d.property) && d.value !== 'none')
      .map((d) => `${d.file}: ${d.property}: ${d.value}`);
    expect(offending).toEqual([]);
  });

  it('the gradient red → orange stands only where the list allows it: the fill of a progress, the frame of the ordinary buttons, the line under the top bar', () => {
    // The signature of the Unraid look (stage 12, U1, rule 2): three places and no other; no gradient as a background.
    const allowed: Record<string, string[]> = {
      'controls.css': ['.pr-fill', '.pr-striped .pr-fill', '.sb-btn-quiet'],
      'shell.css': ['.top::after'],
    };
    const gradient = /(?<![\w-])(repeating-)?(linear|radial|conic)-gradient\(/i;
    for (const { file, css } of texts) {
      const found = rulesOf(withoutBlocks(css, /@media\s*\(forced-colors:\s*active\)\s*\{/))
        .filter(({ body }) => gradient.test(body))
        .map(({ selector }) => selector);
      expect(found.filter((selector) => !(allowed[file] ?? []).includes(selector)), file).toEqual([]);
    }
    // Each place of the list has its gradient, and every gradient of the look goes from --brand-red to --accent (the
    // stripes of a first upload aside, which stay in the colours of the text).
    if (files.includes('controls.css')) {
      const rules = rulesOf(cssOf('controls.css'));
      const body = (selector: string) => rules.find((rule) => rule.selector === selector)?.body ?? '';
      expect(body('.pr-fill')).toMatch(/linear-gradient\(90deg, var\(--brand-red\), var\(--accent\)\)/);
      expect(body('.sb-btn-quiet')).toMatch(/border-image:\s*linear-gradient\(90deg, var\(--brand-red\), var\(--accent\)\) 1;/);
    }
    if (files.includes('shell.css')) {
      const line = rulesOf(cssOf('shell.css')).find((rule) => rule.selector === '.top::after')?.body ?? '';
      expect(line).toMatch(/linear-gradient\(90deg, var\(--brand-red\), var\(--accent\)\)/);
      expect(line).toMatch(/height:\s*2px;/);
    }
  });

  it('below 700 px the top bar has a gap of 8 px, so that logo, name and „Abmelden“ share the first line down to 320 px (Etappe 14)', () => {
    // The name grew from „Backup“ to „Backup Butler“: with the wide gap of the PC, „Abmelden“ fell into a line of its
    // own at 320 px (16 + 157 + 24 + 110 + 16 px). Measured with a picture of the real page, not here.
    if (!files.includes('shell.css')) return;
    const narrow = cssOf('shell.css').split('@media (max-width: 699.98px)')[1] ?? '';
    const top = rulesOf(narrow).find((rule) => rule.selector.endsWith('.top'))?.body ?? '';
    expect(top).toMatch(/gap:\s*0 var\(--s8\);/);
  });

  it('„Projekt unterstützen“ stands in the flow at the end of the page and is never fixed to the window', () => {
    // Fixed in the bottom right corner it lay on the buttons of the bar that sticks to the bottom of „Wiederherstellen“
    // (.rs-bar), on every window too narrow to leave room beside the page (seen in a picture, 20.12.2026).
    if (!files.includes('shell.css')) return;
    const rules = rulesOf(cssOf('shell.css')).filter((rule) => rule.selector.endsWith('.shell-support'));
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule.body).not.toMatch(/position:\s*(fixed|sticky|absolute)/);
    for (const rule of rules) expect(rule.body).not.toMatch(/z-index/);
  });

  it('one break for the layout: every @media with a max-width is 699.98px, and tokens.css has none (P3, E11-6)', () => {
    const offending = texts.flatMap(({ file, css }) =>
      [...css.matchAll(/@media[^{]*max-width:\s*([\d.]+px)/g)].filter((match) => match[1] !== '699.98px').map((match) => `${file}: ${match[0]}`),
    );
    expect(offending).toEqual([]);
    expect(cssOf('tokens.css')).not.toContain('@media');
  });

  it('the new motion of T2.7 stands only inside @media (prefers-reduced-motion: no-preference)', () => {
    // An animation, and a transition that uses one of the tokens of T2.7, only where the person wants motion.
    const outside = texts.flatMap(({ file, css }) => {
      const motion = withoutBlocks(css, /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{/);
      return declarationsOf(file, motion)
        .filter((d) => /^animation(-name)?$/.test(d.property) || (/^transition/.test(d.property) && /--t-(fold|chevron|draw|flow)/.test(d.value)))
        .filter((d) => !/^none(\s*!important)?$/.test(d.value))
        .map((d) => `${d.file}: ${d.property}: ${d.value}`);
    });
    expect(outside).toEqual([]);
    expect(cssOf('tokens.css')).toMatch(/--t-fold:\s*\.3s;[\s\S]*--t-chevron:\s*\.25s;[\s\S]*--t-draw:\s*1\.6s;[\s\S]*--t-flow:\s*\.9s;/);
  });

  it('no checked file names a font-size below 12px', () => {
    // 12 px is --fs-label (stage 12, U1): the small capitals of buttons, the menu, the heads of tables and small labels.
    const allowed = (value: string): boolean => {
      const plain = value.replace(/\s*!important$/, '');
      if (/^var\(--fs-[a-z0-9]+\)$/.test(plain) || plain === 'inherit' || plain === '1em') return true;
      const px = /^(\d+(?:\.\d+)?)px$/.exec(plain);
      return px !== null && Number(px[1]) >= 12;
    };
    const offending = declarations
      .filter((d) => d.property === 'font-size' && !allowed(d.value))
      .map((d) => `${d.file}: ${d.value}`);
    expect(offending).toEqual([]);
  });

  it('no file names an old token name', () => {
    const offending = texts.flatMap(({ file, css }) => [...css.matchAll(oldName)].map((match) => `${file}: ${match[0]}`));
    expect(offending).toEqual([]);
  });

  it('no file has a rule for a class no code names', () => {
    // Each class of a selector must be named by a source under web/src (not a test): as a word, or built by a template
    // such as `si si-${kind}` (then it matches the template with any word for the part in braces).
    // Comments do not count: a class a comment names but no element carries is not used.
    const sources = sourceFiles(SRC).map((file) =>
      readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, ''),
    );
    const code = sources.join('\n');
    const built = sources.flatMap((source) =>
      [...source.matchAll(/`([^`]*)`/g)].flatMap((match) =>
        match[1]!
          .split(/\s+/)
          .filter((token) => /^[a-z][\w-]*\$\{[^}]*\}[\w${}-]*$/.test(token))
          .map((token) => new RegExp(`^${token.split(/\$\{[^}]*\}/).map((part) => part.replace(/[-]/g, '\\-')).join('[\\w-]+')}$`)),
      ),
    );
    const named = (name: string): boolean =>
      new RegExp(`(?<![\\w-])${name.replace(/-/g, '\\-')}(?![\\w-])`).test(code) || built.some((pattern) => pattern.test(name));
    const offending = texts.flatMap(({ file, css }) =>
      [...new Set(classesOf(css))].filter((name) => !named(name)).map((name) => `${file}: .${name}`),
    );
    expect(offending).toEqual([]);
  });

  it('a heading that only a script focuses shows no ring; everything else keeps the ring of base.css', () => {
    const base = cssOf('base.css');
    expect(base).toMatch(/(^|\n):focus-visible\s*\{\s*outline:\s*3px solid var\(--focus\);\s*outline-offset:\s*2px;\s*\}/);
    expect(base).toMatch(/:is\(h1, h2, h3\)\[tabindex='-1'\]:focus\s*\{\s*outline:\s*none;\s*\}/);
    // The only other rule of base.css that drops the ring is none: rows and radios with tabindex="-1" keep theirs.
    expect([...base.matchAll(/([^{}]+)\{[^{}]*outline:\s*none/g)].map((match) => match[1]!.trim())).toEqual([
      ":is(h1, h2, h3)[tabindex='-1']:focus",
    ]);
  });

  it('no checked file names IBM Plex', () => {
    const offending = texts.filter(({ css }) => /IBM\s*Plex|ibm-plex/i.test(css)).map(({ file }) => file);
    expect(offending).toEqual([]);
  });

  it('no checked file names a radius other than the three corners (or their inner corner), round and square', () => {
    // The inner corner of a bordered box: what an entry at the edge of a list takes, `calc(var(--r-l) - 1px)`. Square
    // (0) since the Unraid look (stage 12, U1).
    const allowed = /^(var\(--r-[sml]\)|calc\(var\(--r-[sml]\) - 1px\)|50%|999px|0)$/;
    const offending = declarations
      .filter((d) => /^border(-[a-z]+)*-radius$/.test(d.property))
      .filter((d) => !(d.value.match(/calc\([^()]*\([^()]*\)[^()]*\)|[^\s]+/g) ?? []).every((part) => allowed.test(part)))
      .map((d) => `${d.file}: ${d.property}: ${d.value}`);
    expect(offending).toEqual([]);
    // The three corners of the Unraid look: small and angular.
    const tokens = declarationsOf('tokens.css', cssOf('tokens.css'));
    const value = (name: string) => tokens.find((d) => d.property === name)?.value;
    expect([value('--r-s'), value('--r-m'), value('--r-l')]).toEqual(['2px', '4px', '6px']);
  });

  it('font-family names only the three faces of tokens.css, or inherit', () => {
    // The faces themselves are declared in fonts.css (@font-face) and named in tokens.css; every other file takes a token.
    const allowed = /^(var\(--font-(text|display|mono)\)|inherit)$/;
    const offending = texts
      .filter(({ file }) => file !== 'fonts.css' && file !== 'tokens.css')
      .flatMap(({ file, css }) => declarationsOf(file, css))
      .filter((d) => d.property === 'font-family' && !allowed.test(d.value))
      .map((d) => `${d.file}: font-family: ${d.value}`);
    expect(offending).toEqual([]);
  });

  it('a field on a device with a coarse pointer keeps 16 px, so Safari does not zoom when it is tapped', () => {
    if (!files.includes('base.css')) return;
    expect(cssOf('base.css')).toMatch(/@media \(pointer: coarse\)\s*\{\s*:root\s*\{\s*--fs-field:\s*16px;\s*\}\s*\}/);
  });
});

describe('fonts, pages and logo', () => {
  it('fonts.css has six faces, woff2 only, with font-display swap', () => {
    const css = cssOf('fonts.css');
    const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((match) => match[1]!);
    expect(faces).toHaveLength(6);
    const seen = new Set<string>();
    for (const face of faces) {
      expect(face).toMatch(/font-display:\s*swap;/);
      expect(face).toMatch(/unicode-range:\s*U\+/);
      const urls = [...face.matchAll(/url\('([^']+)'\)\s*format\('([^']+)'\)/g)];
      expect(urls).toHaveLength(1);
      const url = urls[0]![1]!;
      const format = urls[0]![2]!;
      expect(format).toBe('woff2');
      expect(url).toMatch(/^@fontsource\/(red-hat-text|sora)\/files\/\1-(latin|latin-ext)-(400|700)-normal\.woff2$/);
      const family = /font-family:\s*'([^']+)'/.exec(face)![1]!;
      const weight = /font-weight:\s*(\d+)/.exec(face)![1]!;
      expect(url).toContain(`-${weight}-normal`);
      expect(url).toContain(family === 'Red Hat Text' ? 'red-hat-text/' : 'sora/');
      seen.add(`${family} ${weight} ${/-(latin(?:-ext)?)-\d/.exec(url)![1]}`);
    }
    expect([...seen].sort()).toEqual([
      'Red Hat Text 400 latin',
      'Red Hat Text 400 latin-ext',
      'Red Hat Text 700 latin',
      'Red Hat Text 700 latin-ext',
      'Sora 700 latin',
      'Sora 700 latin-ext',
    ]);
    expect(css).not.toMatch(/\.woff'|format\('woff'\)/);
    expect(css).not.toMatch(/red-hat-display|Red Hat Display/);
  });

  it('tokens.css names Red Hat Text for the text and the display face (Sora is no longer used), and the fixed face of the device', () => {
    const tokens = declarationsOf('tokens.css', cssOf('tokens.css'));
    const value = (name: string) => tokens.find((d) => d.property === name)?.value;
    expect(value('--font-text')).toBe("'Red Hat Text', system-ui, sans-serif");
    expect(value('--font-display')).toBe("'Red Hat Text', system-ui, sans-serif");
    expect(value('--font-mono')).toBe("ui-monospace, 'Cascadia Mono', 'Cascadia Code', Consolas, 'SF Mono', Menlo, 'DejaVu Sans Mono', monospace");
    // The sizes of the Unraid look, --fs-label the new one for the small capitals.
    expect(value('--fs-label')).toBe('12px');
    expect(value('--fs-body')).toBe('14px');
    expect(value('--fs-field')).toBe('14px');
    // No style file names Sora any more (fonts.css keeps the faces until they are cleaned up).
    expect(texts.filter(({ file, css }) => file !== 'fonts.css' && /Sora/.test(css)).map(({ file }) => file)).toEqual([]);
  });

  it('index.html and program.html say color-scheme dark and theme-color #1D1B1B', () => {
    for (const page of ['index.html', 'program.html']) {
      const html = readFileSync(join(WEB, page), 'utf8');
      expect(html, page).toContain('<meta name="color-scheme" content="dark" />');
      expect(html, page).toContain('<meta name="theme-color" content="#1D1B1B" />');
    }
  });

  it('logo-128.png is a PNG of 128 by 128', () => {
    const png = readFileSync(join(WEB, 'public/logo-128.png'));
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.subarray(12, 16).toString('latin1')).toBe('IHDR');
    expect(png.readUInt32BE(16)).toBe(128);
    expect(png.readUInt32BE(20)).toBe(128);
  });

  it('the two entries import the style files of the foundation in their order, and no IBM Plex', () => {
    for (const entry of ['src/main.tsx', 'src/program/main.tsx']) {
      const source = readFileSync(join(WEB, entry), 'utf8');
      const styles = [...source.matchAll(/^import '[./]*\/?styles\/([a-z-]+\.css)';$/gm)].map((match) => match[1]);
      expect(styles, entry).toEqual(['fonts.css', 'tokens.css', 'base.css', 'controls.css', 'items.css']);
      expect(source, entry).not.toContain('ibm-plex');
    }
  });
});

describe('the log', () => {
  it('its column „Auslöser" holds „Wiederherstellen" in one piece', () => {
    // „Wiederherstellen" in Red Hat Text 400 at 14 px is about 106 px wide (measured in Chromium), the cell's padding
    // 2 × 12 px: 130 px at least, with room for another system's rendering.
    const css = cssOf('log.css');
    const width = /\.lg-col-trigger\s*\{\s*width:\s*(\d+)px;/.exec(css)?.[1];
    expect(Number(width)).toBeGreaterThanOrEqual(150);
    // Dense rows as the tables of Unraid (stage 12, U2b): 6 px above and below, 12 px at the sides, about 34 px a row.
    expect(/\.lg-table th,\s*\.lg-table td\s*\{[^}]*padding: var\(--s6\) var\(--s12\);/.test(css)).toBe(true);
  });
});

describe('the cards of the settings', () => {
  it('the line of a card and the answer of „Test senden" break a fingerprint or a long address at 360 px', () => {
    const wraps = (selector: string) =>
      rulesOf(cssOf('settings.css')).some(
        (rule) => rule.selector.split(',').map((part) => part.trim()).includes(selector) && /overflow-wrap:\s*anywhere/.test(rule.body),
      );
    expect(wraps('.st-details > .st-text')).toBe(true);
    expect(wraps('.st-test')).toBe(true);
  });
});
