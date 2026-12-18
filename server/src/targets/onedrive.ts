import type { OneDriveTargetInput } from '../api-types.ts';
// service.ts imports this file too: TargetError is only used when a function here is called, never while the modules load.
import { TargetError } from './service.ts';

// What a person gives for a OneDrive target (Spec E13): the folder in OneDrive, the name, the upload limit, and the
// sign-in it was made with. Checked and cleaned before anything is called; an error names the field, never its value.

/** The folder in OneDrive when none is given. */
export const DEFAULT_ONEDRIVE_PATH = 'Unraid-Backup';

const NAME_MAX = 40;
const UPLOAD_LIMIT_MAX = 10_000;
const PARTS_MAX = 3;
/** Characters of one part of the folder. */
const PART_MAX = 100;
/** Characters of the whole folder with its /: OneDrive takes a whole path below 400, and restic adds up to 80. */
const PATH_MAX = 200;
/** Letters, digits, space and - _ . ( ); begins with a letter or a digit, ends with neither a dot nor a space. */
const PART = /^[\p{L}\p{Nd}](?:[\p{L}\p{Nd} ._()-]*[\p{L}\p{Nd}_()-])?$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function field(name: 'name' | 'path' | 'uploadLimitMbit'): TargetError {
  return new TargetError('invalid_input', name);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Spec E13; '' / missing: the default. TargetError('invalid_input', 'path') otherwise; the error never carries the value. */
export function parseOneDrivePath(raw: unknown): string {
  if (raw === undefined || raw === '') return DEFAULT_ONEDRIVE_PATH;
  if (typeof raw !== 'string' || !raw.isWellFormed()) throw field('path');
  // One / at either end falls away; nothing else is changed but the form of the characters.
  const folder = raw.normalize('NFC').replace(/^\//, '').replace(/\/$/, '');
  if ([...folder].length > PATH_MAX) throw field('path');
  const parts = folder.split('/');
  if (parts.length > PARTS_MAX || parts.some((part) => [...part].length > PART_MAX || !PART.test(part))) throw field('path');
  return folder;
}

/** name (1–40, trimmed), path, uploadLimitMbit (null or 1–10000), signInId (UUID); fields checked in this order. */
export function parseOneDriveInput(body: unknown): Omit<OneDriveTargetInput, 'kind'> {
  const input = isObject(body) ? body : {};

  if (typeof input.name !== 'string') throw field('name');
  const name = input.name.trim();
  if (name.length < 1 || name.length > NAME_MAX) throw field('name');

  const path = parseOneDrivePath(input.path);

  let uploadLimitMbit: number | null = null;
  if (input.uploadLimitMbit !== undefined && input.uploadLimitMbit !== null) {
    const limit = input.uploadLimitMbit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > UPLOAD_LIMIT_MAX) throw field('uploadLimitMbit');
    uploadLimitMbit = limit;
  }

  // The sign-in is no field the owner types: a wrong one is invalid_input without a field.
  const signInId = input.signInId;
  if (typeof signInId !== 'string' || !UUID.test(signInId)) throw new TargetError('invalid_input');

  return { name, path, uploadLimitMbit, signInId };
}
