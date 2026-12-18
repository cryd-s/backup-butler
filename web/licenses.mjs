// Writes web/dist/licenses.txt, the list of the third-party packages the app is built from (the running app serves it
// at /licenses.txt). Started by the build of the page: `vite build && node licenses.mjs`.
//
// It reads only package-lock.json and node_modules of the repository root (the folder above web/), nothing from git and
// nothing from the current directory. It must never fail the build: every error is caught, printed as one line, and a
// file with the head and that line is written. The exit code is always 0. The same input gives the same bytes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HEAD = [
  'Third-party licences',
  '',
  'This file lists the packages from npm that the app is built from, with the licence each one names and the text of',
  'its licence file.',
  '',
  '',
].join('\n');

const FOOT = 'restic, rclone and the fonts are not listed here: they lie with their licence texts under /app/LIZENZEN in the image.\n';

const LICENSE_FILE = /^(licen[sc]e|copying)/i;

/** The licence file of a package folder: the first of LICENSE*, LICENCE*, COPYING* (any case, by name), or null. */
function licenseText(dir) {
  const names = fs.readdirSync(dir).filter((name) => LICENSE_FILE.test(name)).sort();
  for (const name of names) {
    const file = path.join(dir, name);
    if (!fs.statSync(file).isFile()) continue;
    return fs.readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n').trimEnd();
  }
  return null;
}

function licenseId(json) {
  const value = json.license ?? json.licenses;
  if (typeof value === 'string' && value !== '') return value;
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.type === 'string') return value.type;
  if (Array.isArray(value)) {
    const types = value.map((entry) => (typeof entry === 'string' ? entry : entry?.type)).filter((type) => typeof type === 'string');
    if (types.length > 0) return types.join(' OR ');
  }
  return 'unknown';
}

/**
 * The whole text for the repository at `root`: head, every package of root/package-lock.json that is not `dev`, not a
 * link and installed below root, sorted by name, then the closing sentence. Throws when the lock file cannot be read.
 */
export function collectLicenses(root) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const entries = [];
  for (const [key, info] of Object.entries(lock.packages ?? {})) {
    if (!key.startsWith('node_modules/') || !info || info.dev === true || info.link === true) continue;
    const dir = path.join(root, ...key.split('/'));
    if (!fs.existsSync(path.join(dir, 'package.json'))) continue;
    const json = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    entries.push({ key, name, version: json.version ?? info.version ?? '?', id: licenseId(json), text: licenseText(dir) });
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  let out = HEAD;
  for (const entry of entries) {
    out += `${'-'.repeat(78)}\n${entry.name} ${entry.version} (${entry.id})\n`;
    out += entry.text === null ? '\n' : `\n${entry.text}\n\n`;
  }
  return `${out}${'-'.repeat(78)}\n${FOOT}`;
}

/** Writes the list to `outFile`. Never throws; returns the text it tried to write (or the head and one error line). */
export function writeLicenses(root, outFile) {
  let text;
  try {
    text = collectLicenses(root);
  } catch (error) {
    const line = `Could not list the licences: ${String(error instanceof Error ? error.message : error).replace(/\s+/g, ' ')}`;
    console.error(line);
    text = `${HEAD}${line}\n`;
  }
  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, text);
  } catch (error) {
    console.error(`Could not write ${outFile}: ${String(error instanceof Error ? error.message : error).replace(/\s+/g, ' ')}`);
  }
  return text;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const web = path.dirname(fileURLToPath(import.meta.url));
  writeLicenses(path.resolve(web, '..'), path.join(web, 'dist', 'licenses.txt'));
}
