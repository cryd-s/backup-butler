import { parseConfig, REMOTE } from '../rclone/config.ts';
import type { Target } from '../store/targets.ts';
import { isPathKind } from './kinds.ts';

// "Zwei Ziele in einem Aufruf" (Spec 2.6): a new target gets the chunker of an existing one, so that `restic copy`
// between them stores nothing twice. When both lie over rclone, restic reaches both through one config file that holds
// the source as [quelle] and the new target as [ziel]; whatever rclone renews in it (a token) goes back to the files of
// the targets afterwards.

/** The name of the source in a merged config file. */
export const SOURCE = 'quelle';

/** Ob restic Quelle und Ziel in einem Aufruf öffnen kann (Vorschlag 2.6). Immer true, auch für zwei S3-Ziele. */
export function combinable(_source: Pick<Target, 'kind'>, _dest: Pick<Target, 'kind'>): boolean {
  // Always true, two S3 targets too: restic reads the keys of both from the same variables (AWS_*), so TargetService then
  // reads the source over rclone's s3, with its key in a section [quelle] of a file of the call, and the destination as
  // always over AWS_* (SD3, sourceConfig below).
  return true;
}

const LINE_BREAK = /[\r\n\u0000\u0085\u2028\u2029]/;

/** A key of a line of rclone's config as sourceConfig writes it. */
const SOURCE_KEY = /^[a-z_]+$/;
/** What may not stand in a value of sourceConfig: the line would end there. */
const SOURCE_VALUE_REFUSED = /[\r\n\u0000]/;

/**
 * `[quelle]` and one `key = value` line per entry, in the order of the record, each line ending in \n. TypeError (naming
 * no value) for an empty record, a key outside /^[a-z_]+$/, or a value that is empty or holds \r, \n or \0.
 */
export function sourceConfig(section: Readonly<Record<string, string>>): string {
  const entries = Object.entries(section);
  if (entries.length === 0) throw new TypeError(`rclone config: the section [${SOURCE}] has no line`);
  const lines = [`[${SOURCE}]`];
  for (const [key, value] of entries) {
    if (!SOURCE_KEY.test(key)) throw new TypeError(`rclone config: a key of the section [${SOURCE}] is not a name`);
    if (typeof value !== 'string' || value === '' || SOURCE_VALUE_REFUSED.test(value)) {
      throw new TypeError(`rclone config: a value of the section [${SOURCE}] is empty or not one line`);
    }
    lines.push(`${key} = ${value}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Oldest first: createdAt, then id. */
function byAge(a: Target, b: Target): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Das älteste erreichbare Ziel ohne rclone (isPathKind), sonst das älteste erreichbare; null ohne erreichbares. Asks
 * one target after the other, in that order, and stops at the first reachable one; a check that throws means not
 * reachable.
 */
export async function chunkerSource(targets: Target[], reachable: (target: Target) => Promise<boolean>): Promise<Target | null> {
  const ordered = [...targets].sort(byAge);
  const candidates = [...ordered.filter((t) => isPathKind(t.kind)), ...ordered.filter((t) => !isPathKind(t.kind))];
  for (const candidate of candidates) {
    let up = false;
    try {
      up = await reachable(candidate);
    } catch {
      up = false;
    }
    if (up) return candidate;
  }
  return null;
}

/** The section [ziel] of a config file of a target; TypeError without it. */
function sectionOf(conf: string): Record<string, string> {
  const section = parseConfig(conf)[REMOTE];
  if (section === undefined) throw new TypeError(`rclone config: no section [${REMOTE}]`);
  return section;
}

function renderSection(name: string, keys: Record<string, string>): string[] {
  const lines = [`[${name}]`];
  for (const [key, value] of Object.entries(keys)) {
    if (LINE_BREAK.test(key) || LINE_BREAK.test(value)) throw new TypeError('rclone config: a key or value has a line break');
    lines.push(`${key} = ${value}`);
  }
  return lines;
}

/** [quelle] aus dem [ziel] der Quelle, [ziel] aus dem [ziel] des neuen Ziels. */
export function mergedConfig(sourceConf: string, targetConf: string): string {
  return `${[...renderSection(SOURCE, sectionOf(sourceConf)), ...renderSection(REMOTE, sectionOf(targetConf))].join('\n')}\n`;
}

/** Je Eintrag ein token, das sich gegenüber seiner Datei geändert hat. */
export function changedTokens(merged: string, files: { source: string; target: string }): { source?: string; target?: string } {
  const sections = parseConfig(merged);
  const changed: { source?: string; target?: string } = {};
  const now = { source: sections[SOURCE]?.token, target: sections[REMOTE]?.token };
  for (const which of ['source', 'target'] as const) {
    const token = now[which];
    if (token !== undefined && token !== '' && token !== sectionOf(files[which]).token) changed[which] = token;
  }
  return changed;
}

/**
 * The config file of a target with `token` in its section [ziel]: the line replaced where there is one, else added at
 * the end of the section. Every other line stays as it is.
 */
export function withToken(conf: string, token: string): string {
  if (typeof token !== 'string' || token === '' || LINE_BREAK.test(token)) throw new TypeError('rclone config: the token is not one line');
  const lines = conf.split('\n');
  let inSection = false;
  let sectionEnd = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    const header = /^\[(.+)\]$/.exec(line);
    if (header !== null) {
      if (inSection) break;
      inSection = header[1] === REMOTE;
      if (inSection) sectionEnd = i + 1;
      continue;
    }
    if (!inSection) continue;
    if (/^token\s*=/.test(line)) {
      lines[i] = `token = ${token}`;
      return lines.join('\n');
    }
    if (line !== '') sectionEnd = i + 1;
  }
  if (sectionEnd === -1) throw new TypeError(`rclone config: no section [${REMOTE}]`);
  lines.splice(sectionEnd, 0, `token = ${token}`);
  return lines.join('\n');
}
