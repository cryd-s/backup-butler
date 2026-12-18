import fs from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir, readPrivateFile, writePrivateFile } from '../store/private-files.ts';

// The secrets of each target over the internet (Spec 2.7): one folder per target that only root enters, each file in
// it readable by root alone. A call with two targets over rclone writes their merged config file into a folder of its
// own under secrets/tmp, which is removed after the call and, for whatever a hard stop left, at the next start.

/** s3.json: the access key of a target in an S3 store, `{ "accessKeyId", "secretAccessKey" }` (targets/kinds/s3.ts). */
export type TargetSecretFile = 'rclone.conf' | 'ssh-key' | 'ssh-key.pub' | 'known_hosts' | 's3.json';

const FILES: ReadonlySet<string> = new Set<TargetSecretFile>(['rclone.conf', 'ssh-key', 'ssh-key.pub', 'known_hosts', 's3.json']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Only a UUID names a folder here: nothing given can lead out of it. The message names no value. */
function checkId(what: string, id: string): void {
  if (typeof id !== 'string' || !UUID.test(id)) throw new TypeError(`target secrets: the ${what} is no UUID`);
}

function checkName(name: TargetSecretFile): void {
  if (!FILES.has(name)) throw new TypeError('target secrets: no such file');
}

export class TargetSecrets {
  private readonly secretsDir: string;
  private readonly targetsDir: string;
  private readonly tmpRoot: string;

  constructor(configDir: string) {
    this.secretsDir = path.join(configDir, 'secrets');
    this.targetsDir = path.join(this.secretsDir, 'targets');
    this.tmpRoot = path.join(this.secretsDir, 'tmp');
  }

  /** <configDir>/secrets/targets/<id>, made 0700 by write; id muss eine UUID sein (sonst TypeError). */
  dir(id: string): string {
    checkId('id', id);
    return path.join(this.targetsDir, id);
  }

  file(id: string, name: TargetSecretFile): string {
    checkName(name);
    return path.join(this.dir(id), name);
  }

  /** 0600 über writePrivateFile, in a folder 0700 (and every folder above it up to secrets). */
  write(id: string, name: TargetSecretFile, content: string): void {
    const file = this.file(id, name);
    this.ensureDirs(path.dirname(file));
    writePrivateFile(file, content);
  }

  read(id: string, name: TargetSecretFile): string | null {
    return readPrivateFile(this.file(id, name));
  }

  /** The names of the folders of targets (each a UUID); nothing there is none. Folders of another name are not listed. */
  ids(): string[] {
    try {
      return fs.readdirSync(this.targetsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && UUID.test(entry.name))
        .map((entry) => entry.name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  /** The folder and everything in it; nothing there is no error. */
  remove(id: string): void {
    fs.rmSync(this.dir(id), { recursive: true, force: true });
  }

  /** <configDir>/secrets/tmp/<callId>, 0700; the caller writes the file in it with writePrivateFile (0600). */
  tmpDir(callId: string): string {
    checkId('call id', callId);
    const dir = path.join(this.tmpRoot, callId);
    this.ensureDirs(dir);
    return dir;
  }

  /** At the start: everything under secrets/tmp. */
  clearTmp(): void {
    fs.rmSync(this.tmpRoot, { recursive: true, force: true });
  }

  /** secrets, its sub-folder and `dir`, each 0700. */
  private ensureDirs(dir: string): void {
    ensurePrivateDir(this.secretsDir);
    ensurePrivateDir(path.dirname(dir));
    ensurePrivateDir(dir);
  }
}
