import type { EmergencyFile, EmergencyFileTarget } from './api-types.ts';
import type { GoogleClient } from './google/device-flow.ts';
import { handlerOf, isHandledKind } from './targets/kind-handler.ts';
import { isPathKind } from './targets/kinds.ts';
import type { RemoteSettings, Target } from './store/targets.ts';

// backup-notfall.json (Spec 3b): where each target is and the public host keys of its server, so that the program for
// the PC can find and check a target once the server is gone. It is built field by field from what is listed here;
// nothing else of a target (no password, no key, no config file, no login way) is ever copied into it. The one secret
// it holds (Spec G18, F3): the owner's Google client, at a Google Drive target, so that the program can sign in at
// Google with it after the server is gone; it comes from secrets/google-client.json, never from a target's file (which
// holds the sign-in).

type HostKeyLines = (id: string) => string[] | Promise<string[]>;

async function fileTargetOf(target: Target, knownHostLines: HostKeyLines, googleClient: GoogleClient | null): Promise<EmergencyFileTarget> {
  // usb, nas, s3: as their handler says (never a password or a key).
  if (isHandledKind(target.kind)) return handlerOf(target.kind).emergency(target).file;
  if (isPathKind(target.kind)) {
    return { name: target.name, kind: target.kind, repoId: target.repoId, path: target.location };
  }
  if (target.kind === 'gdrive') {
    const folder = (target.settings as { path?: unknown }).path;
    const entry: EmergencyFileTarget = { name: target.name, kind: target.kind, repoId: target.repoId, path: typeof folder === 'string' ? folder : '' };
    // Both or neither: without a stored client the program asks for it.
    if (googleClient !== null) {
      entry.clientId = googleClient.clientId;
      entry.clientSecret = googleClient.clientSecret;
    }
    return entry;
  }
  const s = target.settings as Partial<RemoteSettings>;
  const entry: EmergencyFileTarget = { name: target.name, kind: target.kind, repoId: target.repoId, path: s.path ?? '' };
  if (s.host !== undefined) entry.host = s.host;
  if (s.port !== undefined) entry.port = s.port;
  if (s.user !== undefined) entry.user = s.user;
  if (target.kind === 'storagebox' || target.kind === 'sftp') entry.knownHosts = await knownHostLines(target.id);
  return entry;
}

/**
 * The emergency file for `targets`, in their order; `knownHostLines` is asked only for targets over the internet, one
 * after the other. When it fails for one, this fails: there is never a file with host keys silently missing.
 * `googleClient`: the stored Google client, written into Google Drive targets only; null: they get neither field.
 */
export async function emergencyFile(
  targets: readonly Target[], knownHostLines: HostKeyLines, appVersion: string, now: Date, googleClient: GoogleClient | null = null,
): Promise<EmergencyFile> {
  const entries: EmergencyFileTarget[] = [];
  for (const target of targets) entries.push(await fileTargetOf(target, knownHostLines, googleClient));
  return {
    format: 'unraid-backup-notfall',
    version: 1,
    createdAt: now.toISOString(),
    appVersion,
    targets: entries,
  };
}
