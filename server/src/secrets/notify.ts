import fs from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir, readPrivateFile, writePrivateFile } from '../store/private-files.ts';

// The secrets of the notifications (Design 13): the password of the mail server, the access key of Home Assistant and
// the bot token of Telegram, each a file readable by root alone in a folder only root enters. Never in the database,
// the log, or an answer.

export type NotifySecretName = 'email-password' | 'ha-token' | 'telegram-token';

const NAMES: ReadonlySet<string> = new Set<NotifySecretName>(['email-password', 'ha-token', 'telegram-token']);

/** The message names no value. */
function checkName(name: NotifySecretName): void {
  if (!NAMES.has(name)) throw new TypeError('notify secrets: no such name');
}

export class NotifySecrets {
  private readonly secretsDir: string;
  private readonly dir: string;

  /** Ordner <configDir>/secrets/notify. */
  constructor(configDir: string) {
    this.secretsDir = path.join(configDir, 'secrets');
    this.dir = path.join(this.secretsDir, 'notify');
  }

  get(name: NotifySecretName): string | null {
    checkName(name);
    return readPrivateFile(path.join(this.dir, name));
  }

  /** ensurePrivateDir 0700 (secrets and secrets/notify), writePrivateFile 0600. */
  set(name: NotifySecretName, value: string): void {
    checkName(name);
    ensurePrivateDir(this.secretsDir);
    ensurePrivateDir(this.dir);
    writePrivateFile(path.join(this.dir, name), value);
  }

  /** fehlt die Datei: nichts. */
  remove(name: NotifySecretName): void {
    checkName(name);
    fs.rmSync(path.join(this.dir, name), { force: true });
  }
}
