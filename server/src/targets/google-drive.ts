import type { GoogleDriveTargetInput } from '../api-types.ts';
import { parseOneDriveInput, parseOneDrivePath } from './onedrive.ts';
// service.ts imports this file too: TargetError is only used when a function here is called, never while the modules load.
import { TargetError } from './service.ts';

// What a person gives for a Google Drive target: the folder in "Meine Ablage", the name, the upload limit, and the
// sign-in it was made with. The rule of OneDrive (onedrive.ts, unchanged), with one level only (Spec G9): with drive.file
// the app does not see a folder the owner made himself, so a path Backups/Server would put a second Backups beside his.
// An error names the field, never its value.

/** The folder in Google Drive when none is given. */
export const DEFAULT_GDRIVE_PATH = 'Unraid-Backup';

function pathError(): TargetError {
  return new TargetError('invalid_input', 'path');
}

/** Spec G9: parseOneDrivePath(raw), then a / inside → TargetError('invalid_input', 'path'), never with the value (F24). */
export function parseGoogleDrivePath(raw: unknown): string {
  const folder = raw === undefined || raw === '' ? DEFAULT_GDRIVE_PATH : parseOneDrivePath(raw);
  if (folder.includes('/')) throw pathError();
  return folder;
}

/**
 * parseOneDriveInput(body) with this check of the folder (F24), the fields in the same order: name, path, upload limit,
 * sign-in. A folder that only Google Drive's rule refuses counts before a later field that does not fit either.
 */
export function parseGoogleDriveInput(body: unknown): Omit<GoogleDriveTargetInput, 'kind'> {
  let input: ReturnType<typeof parseOneDriveInput>;
  try {
    input = parseOneDriveInput(body);
  } catch (err) {
    // A field after the folder failed: the folder comes first.
    if (err instanceof TargetError && err.field !== 'name' && err.field !== 'path') {
      parseGoogleDrivePath(typeof body === 'object' && body !== null ? (body as { path?: unknown }).path : undefined);
    }
    throw err;
  }
  if (input.path.includes('/')) throw pathError();
  return input;
}
