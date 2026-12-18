import fs from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir, readPrivateFile, writePrivateFile } from '../store/private-files.ts';
import type { GoogleClient } from './device-flow.ts';

// The owner's own Google client, once per app (Spec G3): secrets/google-client.json, 0600 in the folder secrets
// (0700), { "clientId", "clientSecret" }. Never in the database, a log line, an argument or an answer of the API;
// only the client id is no secret. The store only keeps it: checking it at Google (checkClient) and the rule that a
// client is replaced only with the same client id while Google Drive targets exist (Spec G4, F40) belong to the route
// that calls set() and remove() (task 11). Errors never carry a value that was typed.

const CLIENT_ID = /^[0-9]{6,30}-[0-9a-z]{20,64}\.apps\.googleusercontent\.com$/;
const CLIENT_SECRET = /^[\x21-\x7e]{10,100}$/;

/** A client id or secret of the wrong form. The message names the field, never what was typed. */
export class GoogleClientInputError extends Error {
  readonly field: 'clientId' | 'clientSecret';

  constructor(field: 'clientId' | 'clientSecret') {
    super(`google client: invalid ${field}`);
    this.name = 'GoogleClientInputError';
    this.field = field;
  }
}

/** Trimmed; clientId /^[0-9]{6,30}-[0-9a-z]{20,64}\.apps\.googleusercontent\.com$/, clientSecret /^[\x21-\x7e]{10,100}$/; in this order. */
export function parseGoogleClient(body: unknown): GoogleClient {
  const fields = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const clientId = typeof fields.clientId === 'string' ? fields.clientId.trim() : null;
  if (clientId === null || !CLIENT_ID.test(clientId)) throw new GoogleClientInputError('clientId');
  const clientSecret = typeof fields.clientSecret === 'string' ? fields.clientSecret.trim() : null;
  if (clientSecret === null || !CLIENT_SECRET.test(clientSecret)) throw new GoogleClientInputError('clientSecret');
  // A new object with the two values only: nothing else of the body travels on.
  return { clientId, clientSecret };
}

/** secrets/google-client.json (0600), { clientId, clientSecret }; null when there is none or it is unreadable. */
export class GoogleClientStore {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  /**
   * The stored client, or null: when the file is missing, cannot be read, is no JSON or holds no client of the right
   * form. Never half a client. With null the app has no Google client (the page offers to enter one; a sign-in answers
   * gdrive_client_missing), and the route takes the client id from a target's file as the stored one (F40).
   */
  get(): GoogleClient | null {
    let text: string | null;
    try {
      text = readPrivateFile(this.file);
    } catch {
      return null;
    }
    if (text === null) return null;
    try {
      return parseGoogleClient(JSON.parse(text));
    } catch {
      return null;
    }
  }

  /** Checks the form again (GoogleClientInputError), then replaces the file as a whole: 0600, its folder 0700. */
  set(client: GoogleClient): void {
    const valid = parseGoogleClient(client);
    ensurePrivateDir(path.dirname(this.file));
    writePrivateFile(this.file, `${JSON.stringify({ clientId: valid.clientId, clientSecret: valid.clientSecret })}\n`);
  }

  /** Removes the file; no error when there is none. */
  remove(): void {
    fs.rmSync(this.file, { force: true });
  }
}
