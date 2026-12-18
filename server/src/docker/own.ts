import { readFile } from 'node:fs/promises';
import { fileCall } from '../fs/bounded.ts';

// How the app finds its own container among the containers of Docker (Design 1, ED3). Without exactly one safe hit
// the app backs up no container at all.

const OWN_PATH = /\/containers\/([0-9a-f]{64})\//;
const SHORT_ID = /^[0-9a-f]{12}$/;

/** The 64-character id from the line of /proc/self/mountinfo whose mount point is /etc/hostname; null: none. */
export function ownIdFromMountinfo(text: string): string | null {
  for (const line of text.split('\n')) {
    // id parent major:minor root mountpoint options ... - fstype source superoptions
    const fields = line.trim().split(' ');
    if (fields.length < 5 || fields[4] !== '/etc/hostname') continue;
    const found = OWN_PATH.exec(fields[3]!);
    if (found) return found[1]!;
  }
  return null;
}

/** HOSTNAME is the short form (12 hex characters) of the id: the one id that starts so; none or several: null. */
export function ownIdFromHostname(hostname: string | undefined, ids: readonly string[]): string | null {
  const short = hostname?.trim().toLowerCase();
  if (short === undefined || !SHORT_ID.test(short)) return null;
  const hits = ids.filter((id) => id.toLowerCase().startsWith(short));
  return hits.length === 1 ? hits[0]! : null;
}

/** mountinfo first, HOSTNAME only when mountinfo found nothing; the id must be one of `ids`. */
export async function findOwnId(input: { mountinfoPath: string; hostname: string | undefined; ids: readonly string[] }): Promise<string | null> {
  let text: string | null = null;
  try {
    text = await fileCall(() => readFile(input.mountinfoPath, 'utf8'));
  } catch {
    text = null;
  }
  const fromMountinfo = text === null ? null : ownIdFromMountinfo(text);
  if (fromMountinfo !== null) return input.ids.includes(fromMountinfo) ? fromMountinfo : null;
  return ownIdFromHostname(input.hostname, input.ids);
}

/**
 * What the search for the own container saw, in one German line for the log: whether mountinfo could be read, whether it
 * holds a line for /etc/hostname with a container id, whether that id is among the listed containers, whether HOSTNAME
 * looks like a short id and matches one. Never more than the first 12 characters of an id, and no path.
 */
export async function explainOwnLookup(input: { mountinfoPath: string; hostname: string | undefined; ids: readonly string[] }): Promise<string> {
  let text: string | null = null;
  try {
    text = await fileCall(() => readFile(input.mountinfoPath, 'utf8'));
  } catch {
    text = null;
  }
  const fromMountinfo = text === null ? null : ownIdFromMountinfo(text);
  const parts: string[] = [];
  if (text === null) parts.push('mountinfo ließ sich nicht lesen');
  else if (fromMountinfo === null) parts.push('mountinfo gelesen, aber ohne Zeile für /etc/hostname mit einer Container-Kennung');
  else parts.push(`mountinfo gelesen, Zeile für /etc/hostname mit der Kennung ${fromMountinfo.slice(0, 12)}, ${input.ids.includes(fromMountinfo) ? 'sie steht unter den aufgelisteten Containern' : `sie steht nicht unter den ${input.ids.length} aufgelisteten Containern`}`);
  const short = input.hostname?.trim().toLowerCase();
  if (short === undefined || !SHORT_ID.test(short)) {
    parts.push('HOSTNAME sieht nicht aus wie eine kurze Kennung');
  } else {
    const hits = input.ids.filter((id) => id.toLowerCase().startsWith(short)).length;
    parts.push(`HOSTNAME sieht aus wie die kurze Kennung ${short} und passt zu ${hits} der ${input.ids.length} aufgelisteten Container`);
  }
  return `Docker: Der eigene Container wurde nicht gefunden (${parts.join('; ')}). Es wird kein Container gesichert.`;
}
