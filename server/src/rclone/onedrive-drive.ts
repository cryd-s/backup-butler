import { readPrivateFile } from '../store/private-files.ts';
import { type ConfigQuestion, isConfigResult, type RcloneClient, RcloneError } from './client.ts';
import { parseConfig, REMOTE } from './config.ts';

// The drive of a OneDrive target (Spec E6): rclone asks Microsoft itself with its own questions for programs, with the
// access only in the config file, never in an argument and never in the app's own request to Microsoft. The three
// states are internals of rclone 1.76.0; onedrive.int.test.ts shows when a new rclone changes them.

export type DriveType = 'personal' | 'business';

/**
 * What rclone listed when the app could choose none of it. Numbers only, never a name: a drive's name is Microsoft's
 * text and can name a person.
 */
export interface DrivesSeen {
  /** Every choice of rclone. */
  all: number;
  /** Of them, the drives of the account's own kind ("personal" or "business"). */
  own: number;
  /** Of those, the ones called "OneDrive". */
  main: number;
  /** Of those, Microsoft's hidden stores. */
  hidden: number;
}

/** No drive the app can use: none, several it cannot tell apart, one of another type, or one whose id rclone cannot be given. The message is the code. */
export class OneDriveDriveError extends Error {
  readonly code = 'onedrive_no_drive' as const;
  /** The numbers of rclone's list when the app could choose none of several; null for every other reason. */
  readonly seen: DrivesSeen | null;

  constructor(seen: DrivesSeen | null = null) {
    super('onedrive_no_drive');
    this.name = 'OneDriveDriveError';
    this.seen = seen;
  }
}

/**
 * The kind for the one log line of a sign-in that found no drive: the code, and behind it the numbers of rclone's list
 * when there was one. They say why the choice failed without a name of the account.
 */
export function driveFailureKind(err: OneDriveDriveError): string {
  const seen = err.seen;
  if (seen === null) return err.code;
  return `${err.code} (drives ${seen.all}, own ${seen.own}, onedrive ${seen.main}, hidden ${seen.hidden})`;
}

/** rclone's help of a choice: "<name of the drive> (<type>)". */
const OWN_DRIVE = /^(.*) \((personal|business)\)$/s;

/** The name Microsoft gives the drive a person sees as their OneDrive, in a private and in a business account. */
const MAIN_NAME = 'OneDrive';

/**
 * Stores of Microsoft's own that a private account lists beside the real drive, with the same type "personal" (seen
 * since Microsoft moved private accounts to new servers): no person ever sees them, and nothing is backed up there.
 */
const HIDDEN_STORE = /^(Bundles(_[0-9a-f]+)?|ODCMetadataArchive|PersonalCacheLibrary|PreservationHoldLibrary)$/i;

/** The name in rclone's help of a drive of the account's own kind; null for any other choice. */
function ownName(help: string): string | null {
  const match = OWN_DRIVE.exec(help);
  return match === null ? null : match[1]!;
}

/**
 * The one drive to use among rclone's choices, or null, and the numbers of the list. One choice: that one. Else among
 * the drives of the account's own kind ("personal" or "business"): the only one; else the only one called "OneDrive";
 * else the only one that is none of Microsoft's hidden stores. Never the first of the list: rclone's own default is
 * whatever Microsoft lists first, and for a private account that is a hidden store.
 */
function chooseAmong<T extends { help: string }>(choices: readonly T[]): { chosen: T | null; seen: DrivesSeen } {
  const own = choices.flatMap((choice) => {
    const name = ownName(choice.help);
    return name === null ? [] : [{ choice, name }];
  });
  const main = own.filter(({ name }) => name === MAIN_NAME);
  const visible = own.filter(({ name }) => !HIDDEN_STORE.test(name));
  const seen: DrivesSeen = {
    all: choices.length, own: own.length, main: main.length, hidden: own.length - visible.length,
  };
  const only = (list: readonly { choice: T }[]): T | null => (list.length === 1 ? list[0]!.choice : null);
  if (choices.length === 1) return { chosen: choices[0]!, seen };
  if (own.length === 1 || main.length > 0) return { chosen: only(own.length === 1 ? own : main), seen };
  return { chosen: only(visible), seen };
}

/** A failure of rclone's questions. Nothing of rclone's words is kept: its Error can carry Microsoft's text. */
function questionFailed(): RcloneError {
  return new RcloneError('rclone config', 'other', 0, '');
}

/** The question, if it has no error and is the one expected next. */
function answered(question: ConfigQuestion, state: string): ConfigQuestion {
  if (question.error !== '' || question.state !== state) throw questionFailed();
  return question;
}

/**
 * rclone's fixed answer when an account has no drive at all (backend/onedrive, chooseDrive), e.g. a business account
 * without a OneDrive licence: {"State":"choose_type","Option":null,"Error":"No drives found"}. Nothing secret in it.
 */
function isNoDrive(question: ConfigQuestion): boolean {
  return question.state === 'choose_type' && question.option === null && question.error === 'No drives found';
}

/**
 * Spec E6: asks rclone's own three questions with the token in `configFile`; afterwards drive_id and drive_type stand in
 * the file. Which of rclone's choices: chooseAmong; none: OneDriveDriveError with the numbers of the list. No drive at
 * all, or a drive whose id rclone cannot be given as an answer: OneDriveDriveError. A question with another `error` not
 * empty: RcloneError('rclone config', 'other', 0, '').
 *
 * Only on the file of a sign-in, never on a target's file: `config update` saves rclone's whole configuration as it
 * stands, also a drive_id/drive_type of a drive the app then refuses.
 */
export async function findDrive(
  rclone: Pick<RcloneClient, 'configUpdate'>,
  configFile: string,
  signal: AbortSignal,
): Promise<{ driveId: string; driveType: DriveType }> {
  const first = await rclone.configUpdate(configFile, 'choose_type_done', 'onedrive', signal);
  if (isNoDrive(first)) throw new OneDriveDriveError();
  const drives = answered(first, 'driveid_final');
  const { chosen, seen } = chooseAmong(drives.option?.choices ?? []);
  if (chosen === null) throw new OneDriveDriveError(seen);
  if (!isConfigResult(chosen.value)) throw new OneDriveDriveError();

  answered(await rclone.configUpdate(configFile, 'driveid_final', chosen.value, signal), 'driveid_final_end');
  answered(await rclone.configUpdate(configFile, 'driveid_final_end', 'true', signal), '');

  // What rclone wrote is what it will use: drive_type comes from the root of the drive, not from the list.
  const text = readPrivateFile(configFile);
  const section = text === null ? undefined : parseConfig(text)[REMOTE];
  if (section === undefined || section.drive_id !== chosen.value) throw questionFailed();
  const driveType = section.drive_type;
  if (driveType !== 'personal' && driveType !== 'business') throw new OneDriveDriveError();
  return { driveId: chosen.value, driveType };
}
