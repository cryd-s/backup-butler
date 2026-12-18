import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LIMITS, limitSignal, type Limits } from '../limits.ts';
import { ResticError, type RepoAccess, type ResticClient } from '../restic/client.ts';
import { writePrivateFile } from '../store/private-files.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import { EmergencyKeyPresentError, type SecretStore } from './store.ts';
import type { TargetSecrets } from './targets.ts';

// „Schlüssel vom Ausdruck zurücklegen" (Etappe 8, Design 4.2 Schritte 3, 5, 6; QD12 to QD14). The typed key is proven at
// every target that has it, one after another, before it is stored: one target that refuses it refuses everything. It
// goes to restic only as a file below secrets/tmp (0600), which is gone after each outcome; no message, no log line and
// no error names it.

export type PutBackRefusal = 'emergency_key_wrong' | 'emergency_key_unproven' | 'emergency_key_present';

/** Why the key was not put back. The message names the code only. */
export class PutBackError extends Error {
  readonly code: PutBackRefusal;

  constructor(code: PutBackRefusal) {
    super(`Der Notfallschlüssel wurde nicht zurückgelegt: ${code}`);
    this.name = 'PutBackError';
    this.code = code;
  }
}

export interface EmergencyKeyPutBack {
  /** Design 4.2 Schritte 3, 5, 6: `key` ist schon normalisiert. Wirft PutBackError; nie mit dem Schlüssel im Text. */
  putBack(key: string, now: Date, signal?: AbortSignal): Promise<{ proven: number; unreachable: number }>;
}

export interface EmergencyKeyPutBackDeps {
  /** The targets as stored: `emergencyKeyPending` and `repoId` are read. */
  targets: Pick<TargetStore, 'list'>;
  secrets: Pick<SecretStore, 'emergencyKeyState' | 'putBackEmergencyKey'>;
  /** Only reads the configuration of a repository and locks nothing: no gate of the queue (Design 4.2, last sentence). */
  restic: Pick<ResticClient, 'repositoryId'>;
  /** How restic reaches a target (TargetService.access); its password file is replaced by the key's. */
  access: (target: Target) => RepoAccess;
  /** The folder of one call below secrets/tmp, 0700. */
  targetSecrets: Pick<TargetSecrets, 'tmpDir'>;
  /** Without it, LIMITS: each target in limits.of('repositoryId', kind). */
  limits?: Limits;
  log: (line: string) => void;
  /**
   * Prüfung M5: whether a target of kind nas gets through its check (TargetService.check: the pause after a refused
   * login, then one try of the login). Asked before restic is started there, so that a password changed at the device
   * costs at most that one failed login, never the retries of rclone and restic that lock the account at a Windows PC.
   */
  nasReachable: (target: Target, signal?: AbortSignal) => Promise<boolean>;
}

/** The name of an error, and the kind of a restic error: never a message, never restic's output. */
function nameOf(err: unknown): string {
  if (err instanceof ResticError) return `${err.name} ${err.kind}`;
  return err instanceof Error ? err.name : typeof err;
}

export function createEmergencyKeyPutBack(deps: EmergencyKeyPutBackDeps): EmergencyKeyPutBack {
  const limits = deps.limits ?? LIMITS;

  function store(key: string, now: Date): void {
    try {
      deps.secrets.putBackEmergencyKey(key, now);
    } catch (err) {
      // Put back meanwhile (a second request at the same time): the file is in order, nothing is overwritten.
      if (err instanceof EmergencyKeyPresentError) throw new PutBackError('emergency_key_present');
      throw err;
    }
  }

  /**
   * Prüfung M5: why restic is not started at this NAS, or null. The stored state of a refused login first (no login at
   * all), then its check; a check that throws counts as not getting through. Only the caller's own end is thrown on.
   */
  async function nasRefusal(target: Target, signal: AbortSignal | undefined): Promise<string | null> {
    if (target.reachProblem === 'auth') return 'Anmeldung am NAS abgelehnt';
    let through = false;
    try {
      through = await deps.nasReachable(target, limitSignal(limits.of('check', target.kind), signal));
    } catch (err) {
      if (signal?.aborted === true) throw err;
    }
    return through ? null : 'NAS nicht erreichbar';
  }

  /** Each target that has the key, one after another (QD14): wrong_password ends everything at once. */
  async function prove(key: string, asked: Target[], signal: AbortSignal | undefined): Promise<{ proven: number; unreachable: number }> {
    const dir = deps.targetSecrets.tmpDir(randomUUID());
    let proven = 0;
    let unreachable = 0;
    try {
      const keyFile = path.join(dir, 'key');
      writePrivateFile(keyFile, key);
      for (const target of asked) {
        try {
          if (target.kind === 'nas') {
            const why = await nasRefusal(target, signal);
            if (why !== null) {
              deps.log(`Notfallschlüssel zurücklegen: Ziel ${target.id} nicht geprüft (${why})`);
              unreachable += 1;
              continue;
            }
          }
          const limit = limitSignal(limits.of('repositoryId', target.kind), signal);
          const id = await deps.restic.repositoryId({ ...deps.access(target), passwordFile: keyFile }, limit);
          if (id === target.repoId) {
            proven += 1;
            continue;
          }
          // The key opens a backup at that place, but not this target's: not proven here.
          deps.log(`Notfallschlüssel zurücklegen: Ziel ${target.id} nicht geprüft (andere Kennung)`);
          unreachable += 1;
        } catch (err) {
          if (err instanceof ResticError && err.kind === 'wrong_password') {
            deps.log(`Notfallschlüssel nicht zurückgelegt: er öffnet das Ziel ${target.id} nicht`);
            throw new PutBackError('emergency_key_wrong');
          }
          // The caller gave up: no answer is owed.
          if (signal?.aborted === true) throw err;
          deps.log(`Notfallschlüssel zurücklegen: Ziel ${target.id} nicht geprüft (${nameOf(err)})`);
          unreachable += 1;
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return { proven, unreachable };
  }

  return {
    async putBack(key, now, signal) {
      if (deps.secrets.emergencyKeyState() === 'ok') throw new PutBackError('emergency_key_present');
      const asked = deps.targets.list().filter((target) => !target.emergencyKeyPending);
      let result = { proven: 0, unreachable: 0 };
      // QD12: no target that has the key: taken without proof, there is no backup it could open wrongly.
      if (asked.length > 0) {
        result = await prove(key, asked, signal);
        if (result.proven === 0) throw new PutBackError('emergency_key_unproven');
      }
      store(key, now);
      deps.log(`Notfallschlüssel zurückgelegt, an ${result.proven} Zielen geprüft`);
      return result;
    },
  };
}
