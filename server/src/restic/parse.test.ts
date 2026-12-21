import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  backupEnd,
  errorKindForExit,
  errorKindOf,
  isFileLine,
  ItemTally,
  LineReader,
  parseForget,
  parseLine,
  parseLsLine,
  parseCopyProgress,
  parseCopySaved,
  parseCheckSummary,
  checkResult,
  parsePrune,
  parseRepositoryConfig,
  parseRepositoryId,
  parseRestoreLine,
  parseSnapshots,
  parseTotalSize,
  parseVersion,
  GoogleRefusal,
  googleRefusalOf,
  ownDiskFull,
  type ResolvedItem,
  type RestoreLine,
} from './parse.ts';

// Recorded with restic 0.20.0 (see the report of task 5); paths, host and
// user names were replaced with neutral values.
function fixture(name: string): string {
  return fs.readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8');
}

function lines(name: string): string[] {
  return fixture(name).split('\n').filter((l) => l !== '');
}

describe('parseLine', () => {
  it('turns every status line of a recorded backup into progress', () => {
    const status = lines('backup.jsonl').filter((l) => l.includes('"message_type":"status"'));
    expect(status).toHaveLength(22);
    const progress = status.map((l) => parseLine(l));
    for (const p of progress) expect(p?.type).toBe('status');
    expect(progress[0]).toEqual({
      type: 'status',
      progress: { percent: 0.04085682264739583, filesDone: 22, bytesDone: 520802, totalBytes: 12747002 },
      totalBytes: 12747002,
      totalFiles: 421,
    });
    expect(progress.at(-1)).toEqual({
      type: 'status',
      progress: { percent: 1, filesDone: 421, bytesDone: 12747002, totalBytes: 12747002 },
      totalBytes: 12747002,
      totalFiles: 421,
    });
  });

  it('reads the totals of a status line, 0 where restic leaves them out', () => {
    const line = JSON.stringify({ message_type: 'status', percent_done: 0.5, bytes_done: 50, files_done: 1 });
    expect(parseLine(line)).toEqual({ type: 'status', progress: { percent: null, filesDone: 1, bytesDone: 50, totalBytes: 0 }, totalBytes: 0, totalFiles: 0 });
    const withTotals = JSON.stringify({ message_type: 'status', percent_done: 0.5, total_bytes: 100, total_files: 3, bytes_done: 50, files_done: 1 });
    expect(parseLine(withTotals)).toEqual({
      type: 'status',
      progress: { percent: 0.5, filesDone: 1, bytesDone: 50, totalBytes: 100 },
      totalBytes: 100,
      totalFiles: 3,
    });
  });

  it('turns the recorded summary into the outcome values', () => {
    const last = lines('backup.jsonl').at(-1) ?? '';
    expect(parseLine(last)).toEqual({
      type: 'summary',
      summary: {
        snapshotId: '1a9529a032b3d5f28652f0739ab408a4da04d5254fc08e8d9725ec8a07625916',
        newBytes: 13042525,
        totalBytes: 12747002,
        files: 421,
        durationSeconds: 3,
      },
    });
  });

  it('rounds the duration to whole seconds, at least one', () => {
    const last = lines('backup.jsonl').at(-1) ?? '';
    const short = last.replace(/"total_duration":[0-9.]+/, '"total_duration":0.28');
    const long = last.replace(/"total_duration":[0-9.]+/, '"total_duration":61.5');
    expect(parseLine(short)).toMatchObject({ summary: { durationSeconds: 1 } });
    expect(parseLine(long)).toMatchObject({ summary: { durationSeconds: 62 } });
  });

  it('skips a summary without a stored state', () => {
    const last = lines('backup.jsonl').at(-1) ?? '';
    expect(parseLine(last.replace(/,"snapshot_id":"[0-9a-f]+"/, ''))).toBeNull();
  });

  it('has no percent while restic does not know the total yet', () => {
    const first = lines('backup.jsonl')[0] ?? '';
    const unknown = first.replace(/,"total_bytes":\d+/, '').replace(/"percent_done":[0-9.]+/, '"percent_done":0');
    expect(parseLine(unknown)).toEqual({
      type: 'status',
      progress: { percent: null, filesDone: 22, bytesDone: 520802, totalBytes: 0 },
      totalBytes: 0,
      totalFiles: 421,
    });
  });

  it('reads the id of a new target', () => {
    expect(parseLine(lines('init.jsonl')[0] ?? '')).toEqual({
      type: 'initialized',
      id: 'fbebbebacbc7e9b00d1f845accbaa1f68a678d39cc4a7f5690d6f23fb6549460',
    });
  });

  it.each([
    ['wrong-password.jsonl', 12, 'wrong_password'],
    ['repo-missing.jsonl', 10, 'repo_missing'],
    ['locked.jsonl', 11, 'locked'],
  ] as const)('reads the fatal error in %s', (name, code, kind) => {
    const msg = parseLine(lines(name)[0] ?? '');
    expect(msg).toMatchObject({ type: 'exit_error', code });
    expect(msg?.type === 'exit_error' && errorKindForExit(msg.code)).toBe(kind);
  });

  it('reads an error about a file restic could not read', () => {
    // Not recorded: this PC runs restic with the backup privilege, which reads
    // every file. Built from the format documented for restic 0.20 (scripting,
    // backup, "error"); the Linux run of client.int.test.ts covers the real case.
    const line =
      '{"message_type":"error","error":{"message":"open /mnt/user/Dokumente/gesperrt.txt: permission denied"},' +
      '"during":"archival","item":"/mnt/user/Dokumente/gesperrt.txt"}';
    expect(parseLine(line)).toEqual({
      type: 'error',
      item: '/mnt/user/Dokumente/gesperrt.txt',
      message: 'open /mnt/user/Dokumente/gesperrt.txt: permission denied',
    });
  });

  it('skips a line that is not JSON', () => {
    const [text] = lines('key-add.jsonl');
    expect(text).toMatch(/^saved new key with ID [0-9a-f]{64}$/);
    expect(parseLine(text ?? 'x')).toBeNull();
  });

  it.each(['', '   ', '{"message_type":', '[1,2]', '"status"', '42', 'null', '{"message_type":"verbose_status"}'])(
    'skips %j',
    (line) => {
      expect(parseLine(line)).toBeNull();
    },
  );
});

describe('errorKindForExit', () => {
  it.each([
    [12, 'wrong_password'],
    [10, 'repo_missing'],
    [11, 'locked'],
    [130, 'cancelled'],
    [1, 'other'],
    [2, 'other'],
    [3, 'other'],
    [null, 'other'],
  ] as const)('maps exit code %j to %s', (code, kind) => {
    expect(errorKindForExit(code)).toBe(kind);
  });
});

describe('ownDiskFull', () => {
  it('„no space left on device“ without Google\'s own words is the server\'s disk; with them, or without the phrase, it is not', () => {
    expect(ownDiskFull('Fatal: unable to save snapshot: write /config/cache/abc: no space left on device')).toBe(true);
    expect(ownDiskFull('write /tmp/restic-temp-pack-1: NO SPACE LEFT ON DEVICE')).toBe(true);
    expect(ownDiskFull([
      'rclone: googleapi: Error 403: The user\'s Drive storage quota has been exceeded., storageQuotaExceeded',
      'Fatal: no space left on device',
    ].join('\n'))).toBe(false);
    expect(ownDiskFull('Received upload limit error: googleapi: Error 403: User rate limit exceeded., userRateLimitExceeded\nno space left on device')).toBe(false);
    expect(ownDiskFull('Fatal: unable to save snapshot')).toBe(false);
    expect(ownDiskFull('')).toBe(false);
  });
});

describe('errorKindOf', () => {
  it.each([
    [{ code: 1, signal: null, detail: 'Fatal: write /mnt/disk1/ziel/x: No space left on device' }, 'target_full'],
    [{ code: null, signal: 'SIGKILL', detail: '' }, 'killed'],
    [{ code: 11, signal: null, detail: '' }, 'locked'],
    [{ code: 1, signal: null, detail: 'Fatal: etwas anderes' }, 'other'],
  ] as const)('names what ended restic: %j', (end, kind) => {
    expect(errorKindOf(end)).toBe(kind);
  });

  // Spec E15: Microsoft answers 507 with the code quotaLimitReached; restic passes rclone's line on. Unproven against
  // a real full OneDrive: the line below is built after Graph's documented error, not printed by one.
  it.each([
    'rclone: 2026/12/02 02:00:00 ERROR : data/3f/3f2a: Failed to copy: quotaLimitReached: Insufficient Space Available\nFatal: unable to save snapshot: server response unexpected: 500 Internal Server Error (500)',
    'rclone: \u2026 quotaLimitReached: Insufficient Space Available',
    'rclone: ERROR : x: QUOTALIMITREACHED: insufficient space',
  ])('takes quotaLimitReached for a full target: %j', (detail) => {
    expect(errorKindOf({ code: 1, signal: null, detail })).toBe('target_full');
    // Before a signal, as "no space left on device" does.
    expect(errorKindOf({ code: null, signal: 'SIGKILL', detail })).toBe('target_full');
  });

  it('does not take a quota without the code for a full target', () => {
    expect(errorKindOf({ code: 1, signal: null, detail: 'rclone: quota: 5 GB' })).toBe('other');
  });

  // Spec G16, probe P1 (rclone 1.76.0 with stop_on_upload_limit = true): rclone ends a full Drive with the same opening as
  // Google's daily limit, so the full Drive is asked first.
  const UPLOAD_LIMIT = 'rclone: 2026/12/03 08:49:13 ERROR : Google drive root \'\': Received upload limit error: googleapi: Error 403: User rate limit exceeded., userRateLimitExceeded';
  const DRIVE_FULL = 'rclone: 2026/12/03 08:49:13 ERROR : Google drive root \'\': Received upload limit error: googleapi: Error 403: The user\u2019s Drive storage quota has been exceeded., storageQuotaExceeded';
  it('takes a full Google Drive for full and the daily limit for its own', () => {
    expect(errorKindOf({ code: 1, signal: null, detail: DRIVE_FULL })).toBe('target_full');
    expect(errorKindOf({ code: 1, signal: null, detail: UPLOAD_LIMIT })).toBe('upload_limit');
    // Both in one detail: the full Drive wins, whichever line comes first.
    expect(errorKindOf({ code: 1, signal: null, detail: `${UPLOAD_LIMIT}\n${DRIVE_FULL}` })).toBe('target_full');
    expect(errorKindOf({ code: 1, signal: null, detail: `${DRIVE_FULL}\n${UPLOAD_LIMIT}` })).toBe('target_full');
    // OneDrive's full stays full, also beside the daily limit.
    expect(errorKindOf({ code: 1, signal: null, detail: 'rclone: \u2026 quotaLimitReached: Insufficient Space Available' })).toBe('target_full');
    expect(errorKindOf({ code: 1, signal: null, detail: `${UPLOAD_LIMIT}\nrclone: \u2026 quotaLimitReached` })).toBe('target_full');
    // A disk without space stays full, also beside the daily limit.
    expect(errorKindOf({ code: 1, signal: null, detail: `${UPLOAD_LIMIT}\nFatal: write /x: no space left on device` })).toBe('target_full');
  });

  it.each([
    ['the probe\'s whole rclone output, as restic passes it on', [
      '2026/12/03 08:49:13 ERROR : Google drive root \'\': Received upload limit error: googleapi: Error 403: User rate limit exceeded., userRateLimitExceeded',
      '2026/12/03 08:49:13 ERROR : a.txt: Post request rcat error: googleapi: Error 403: User rate limit exceeded., userRateLimitExceeded',
      'Fatal: unable to save snapshot: server response unexpected: 500 Internal Server Error (500)',
    ].join('\n'), 'upload_limit'],
    ['in another case', 'rclone: ERROR : x: RECEIVED UPLOAD LIMIT ERROR: GOOGLEAPI: Error 403: User rate limit exceeded.', 'upload_limit'],
    ['the full Drive in another case', 'rclone: ERROR : x: googleapi: Error 403: x, STORAGEQUOTAEXCEEDED', 'target_full'],
    ['a plain rate limit, which rclone retries and does not stop at', 'rclone: googleapi: Error 403: User rate limit exceeded., userRateLimitExceeded', 'other'],
    // restic prints paths (the files of a status line, an unreadable file): a file named so must not make a Google limit.
    ['the words in a file\'s path', '{"message_type":"status","current_files":["/mnt/user/Notizen/received upload limit error.txt"]}', 'other'],
    ['the words in a file\'s path, with a colon', '{"message_type":"error","error":{"message":"open /mnt/user/Received upload limit error: neu.txt: permission denied"},"item":"/mnt/user/Received upload limit error: neu.txt"}', 'other'],
  ] as const)('reads Google\'s daily limit from rclone\'s words only: %s', (_name, detail, kind) => {
    expect(errorKindOf({ code: 1, signal: null, detail })).toBe(kind);
  });

  // The last 20 lines (client.ts keeps no more) of restic 0.20.0 with rclone 1.76.0 against the stand-in for Google, as
  // measured for F12: restic retries its lock for about 15 minutes, then ends with exit code 1.
  it.each([
    [UPLOAD_LIMIT, 'User rate limit exceeded., userRateLimitExceeded', 'upload_limit'],
    [DRIVE_FULL, 'The user\u2019s Drive storage quota has been exceeded., storageQuotaExceeded', 'target_full'],
  ] as const)('reads what restic prints when it gives up at Google: %#', (opening, google, kind) => {
    const lock = 'locks/ab474edac9077b1f8da61afb6e08e52e7533faf8840a6545f2430d9846c3bc38';
    const block = (last: string): string[] => [
      opening.replace('Google drive root \'\'', 'Google drive root \'Unraid-Backup\''),
      `rclone: 2026/12/03 11:12:15 ERROR : ${lock}: Post request put error: googleapi: Error 403: ${google}`,
      `rclone: 2026/12/03 11:12:15 ERROR : ${lock}: Post request rcat error: googleapi: Error 403: ${google}`,
      last,
    ];
    const detail = [
      ...block('Save(<lock/ab474edac9>) returned error, retrying after 1m24.777844126s: unexpected HTTP response (500): 500 Internal Server Error'),
      ...block('Save(<lock/ab474edac9>) returned error, retrying after 1m11.394847532s: unexpected HTTP response (500): 500 Internal Server Error'),
      ...block('Save(<lock/ab474edac9>) returned error, retrying after 1m30.552315627s: unexpected HTTP response (500): 500 Internal Server Error'),
      ...block('Save(<lock/ab474edac9>) failed: unexpected HTTP response (500): 500 Internal Server Error'),
      '{"message_type":"exit_error","code":1,"message":"unable to create lock in backend: unexpected HTTP response (500): 500 Internal Server Error"}',
    ].slice(-20).join('\n');
    expect(errorKindOf({ code: 1, signal: null, detail })).toBe(kind);
  });

  // Fix round 1, B: Google's "full" only on rclone's own line, with the reason of Google's error; rclone 1.76.0 stops at
  // the upload limit for storageQuotaExceeded and quotaExceeded alike (backend/drive/drive.go).
  const QUOTA_EXCEEDED = 'rclone: 2026/12/03 08:49:13 ERROR : Google drive root \'Unraid-Backup\': Received upload limit error: googleapi: Error 403: The user has exceeded their Drive storage quota, quotaExceeded';
  it.each([
    ['rclone\'s line with quotaExceeded', QUOTA_EXCEEDED, 'target_full'],
    ['quotaExceeded beside the daily limit', `${UPLOAD_LIMIT}\n${QUOTA_EXCEEDED}`, 'target_full'],
    ['the word storageQuotaExceeded in a status line\'s path', '{"message_type":"status","current_files":["/mnt/user/Notizen/storageQuotaExceeded.txt"]}', 'other'],
    ['the word quotaExceeded in an error line\'s path', '{"message_type":"error","error":{"message":"open /mnt/user/a, quotaExceeded: permission denied"},"item":"/mnt/user/a, quotaExceeded"}', 'other'],
    ['the word storageQuotaExceeded in a plain line without Google\'s error', 'warning: /mnt/user/Notizen/storageQuotaExceeded.txt changed', 'other'],
    ['Google\'s error with another reason', 'rclone: ERROR : x: googleapi: Error 403: Rate Limit Exceeded, rateLimitExceeded', 'other'],
    ['the daily limit beside a path that holds storageQuotaExceeded', `${UPLOAD_LIMIT}\n{"message_type":"status","current_files":["/x/storageQuotaExceeded"]}`, 'upload_limit'],
  ] as const)('takes Google\'s full only from rclone\'s line: %s', (_name, detail, kind) => {
    expect(errorKindOf({ code: 1, signal: null, detail })).toBe(kind);
  });

  it('asks Google\'s two refusals in googleRefusalOf, and the released words only in errorKindOf', () => {
    expect(googleRefusalOf(UPLOAD_LIMIT)).toBe('upload_limit');
    expect(googleRefusalOf(DRIVE_FULL)).toBe('target_full');
    expect(googleRefusalOf(QUOTA_EXCEEDED)).toBe('target_full');
    expect(googleRefusalOf(`${DRIVE_FULL}\n${UPLOAD_LIMIT}`)).toBe('target_full');
    expect(googleRefusalOf('Fatal: etwas')).toBeNull();
    expect(googleRefusalOf('{"message_type":"status","current_files":["/x/received upload limit error: googleapi: y"]}')).toBeNull();
    // The released words are no refusal of Google: errorKindOf alone reads them, anywhere in the detail, as released.
    const noSpace = '{"message_type":"exit_error","code":1,"message":"Fatal: write x: No space left on device"}';
    expect(googleRefusalOf(noSpace)).toBeNull();
    expect(googleRefusalOf('rclone: \u2026 quotaLimitReached')).toBeNull();
    expect(errorKindOf({ code: 1, signal: null, detail: noSpace })).toBe('target_full');
    expect(errorKindOf({ code: 1, signal: null, detail: 'rclone: \u2026 quotaLimitReached' })).toBe('target_full');
  });

  // Fix round 2: googleapi.Error.Error() puts the reason on a later line after a block of details (", <reason>" alone)
  // or with several errors ("More details:" then "Reason: <reason>, Message: <message>"); restic passes each of rclone's
  // lines on with its prefix. A full Drive is read from those only after rclone's opening line of the upload limit.
  const OPENING = 'rclone: 2026/12/03 11:12:15 ERROR : Google drive root \'Unraid-Backup\': Received upload limit error: googleapi: Error 403: The user\'s Drive storage quota has been exceeded.';
  const detailsBlock = (reason: string): string => [
    OPENING,
    'rclone: Details:',
    'rclone: [',
    'rclone:   {',
    'rclone:     "@type": "type.googleapis.com/google.rpc.ErrorInfo",',
    `rclone:     "reason": "${reason}"`,
    'rclone:   }',
    'rclone: ]',
    `rclone: , ${reason}`,
    'Save(<lock/ab474edac9>) returned error, retrying after 674.722939ms: unexpected HTTP response (500): 500 Internal Server Error',
  ].join('\n');
  const moreDetails = (reason: string): string => [
    OPENING,
    'rclone: More details:',
    `rclone: Reason: ${reason}, Message: The user's Drive storage quota has been exceeded.`,
    'rclone: Reason: dailyLimitExceeded, Message: Daily Limit Exceeded',
    'Save(<lock/ab474edac9>) returned error, retrying after 674.722939ms: unexpected HTTP response (500): 500 Internal Server Error',
  ].join('\n');
  it.each([
    ['the details block with storageQuotaExceeded', detailsBlock('storageQuotaExceeded'), 'target_full'],
    ['the details block with quotaExceeded', detailsBlock('quotaExceeded'), 'target_full'],
    ['More details with storageQuotaExceeded', moreDetails('storageQuotaExceeded'), 'target_full'],
    ['More details with quotaExceeded', moreDetails('quotaExceeded'), 'target_full'],
    ['the details block with userRateLimitExceeded', detailsBlock('userRateLimitExceeded'), 'upload_limit'],
    ['More details with userRateLimitExceeded', moreDetails('userRateLimitExceeded'), 'upload_limit'],
    ['the reason line alone, without the opening', 'rclone: , storageQuotaExceeded', 'other'],
    ['the More details reason alone, without the opening', 'rclone: Reason: storageQuotaExceeded, Message: x', 'other'],
    ['the reason line before the opening', `rclone: , storageQuotaExceeded\n${OPENING}`, 'upload_limit'],
    ['the reason in a path of restic\'s JSON after the opening', `${OPENING}\n{"message_type":"status","current_files":["/x/, storageQuotaExceeded"]}`, 'upload_limit'],
  ] as const)('reads a full Drive from Google\'s reason on a later line: %s', (_name, detail, kind) => {
    expect(errorKindOf({ code: 1, signal: null, detail })).toBe(kind);
  });

  it('reads the same lines one by one in GoogleRefusal as googleRefusalOf reads the text', () => {
    for (const text of [UPLOAD_LIMIT, DRIVE_FULL, QUOTA_EXCEEDED, detailsBlock('storageQuotaExceeded'), moreDetails('quotaExceeded'),
      detailsBlock('userRateLimitExceeded'), 'rclone: , storageQuotaExceeded', 'Fatal: etwas']) {
      const refusal = new GoogleRefusal();
      for (const line of text.split('\n')) refusal.push(line);
      expect(refusal.kind, text).toBe(googleRefusalOf(text));
    }
    // clear() forgets the kind and the opening.
    const refusal = new GoogleRefusal();
    refusal.push(OPENING);
    refusal.clear();
    refusal.push('rclone: , storageQuotaExceeded');
    expect(refusal.kind).toBeNull();
  });

  it('names the daily limit before a signal, as a full target', () => {
    expect(errorKindOf({ code: null, signal: 'SIGKILL', detail: UPLOAD_LIMIT })).toBe('upload_limit');
    expect(errorKindOf({ code: null, signal: 'SIGKILL', detail: DRIVE_FULL })).toBe('target_full');
  });

  it('keeps the exit codes after the texts', () => {
    for (const [code, kind] of [[10, 'repo_missing'], [11, 'locked'], [12, 'wrong_password'], [130, 'cancelled'], [1, 'other']] as const) {
      expect(errorKindOf({ code, signal: null, detail: 'Fatal: etwas' })).toBe(kind);
      expect(errorKindOf({ code, signal: null, detail: UPLOAD_LIMIT })).toBe('upload_limit');
    }
  });
});

describe('backupEnd', () => {
  const summary = { snapshotId: 'a'.repeat(64), newBytes: 1, totalBytes: 2, files: 3, durationSeconds: 1 };

  // restic prints the summary only once the state is stored. 130 with a summary:
  // the cancel came after that, and restic still reports it (cmd/restic/main.go).
  it.each([
    [0, false, true],
    [0, true, true],
    [3, false, false],
    [3, true, false],
    [130, true, true],
    [130, false, true],
    // After an abort the app caused the end (a kill, or giving up on a restic that hangs after its summary).
    [1, true, true],
    [null, true, true],
  ] as const)('keeps the stored state for exit code %j (abort requested: %j)', (code, aborted, complete) => {
    expect(backupEnd(summary, code, aborted)).toEqual({ stored: true, summary, complete });
  });

  it.each([1, 2, null])('calls an aborted run without a summary cancelled (exit code %j)', (code) => {
    expect(backupEnd(null, code, true)).toEqual({ stored: false, kind: 'cancelled' });
  });

  it.each([
    [1, false],
    [2, false],
    [null, false],
  ] as const)('never calls a run with a summary cancelled (exit code %j, abort requested: %j)', (code, aborted) => {
    expect(backupEnd(summary, code, aborted)).toEqual({ stored: false, kind: 'other' });
  });

  it.each([
    [0, 'other'],
    [3, 'other'],
    [1, 'other'],
    [10, 'repo_missing'],
    [11, 'locked'],
    [12, 'wrong_password'],
    [130, 'cancelled'],
    [null, 'other'],
  ] as const)('maps exit code %j without abort and summary to %s', (code, kind) => {
    expect(backupEnd(null, code, false)).toEqual({ stored: false, kind });
  });
});

describe('whole outputs', () => {
  it('reads the id from the config', () => {
    expect(parseRepositoryId(fixture('cat-config.jsonl'))).toBe(
      'fbebbebacbc7e9b00d1f845accbaa1f68a678d39cc4a7f5690d6f23fb6549460',
    );
  });

  it('reads the stored states', () => {
    const list = parseSnapshots(fixture('snapshots.jsonl'));
    expect(list).toEqual([
      {
        id: '1a9529a032b3d5f28652f0739ab408a4da04d5254fc08e8d9725ec8a07625916',
        time: '2026-11-28T18:05:27.7225061+01:00',
        tags: ['kind-folder', 'item-1'],
        paths: ['/mnt/user/Dokumente'],
        host: 'unraid',
        tree: '6717232f9667a4fb06079b2094fba23f6db1b4e8d1a149c959e6a0e41da89ea9',
        summary: { sizeBytes: 12747002, addedBytes: 13042525, files: 421, endedAt: '2026-11-28T18:05:30.6345222+01:00' },
      },
      {
        id: '82ee8e7e9d4b5fbc1bbe7b7ebef325187e5d4bfb088c37187a57db0168a613f1',
        time: '2026-11-28T18:05:30.7595106+01:00',
        tags: ['kind-folder', 'item-1'],
        paths: ['/mnt/user/Dokumente'],
        host: 'unraid',
        tree: 'ed382fece4d8ae86094ed9750b1207f6ee062bd74240a445ef3134430b95b996',
        summary: { sizeBytes: 12747002, addedBytes: 4525, files: 421, endedAt: '2026-11-28T18:05:31.5373077+01:00' },
      },
    ]);
  });

  it('reads a stored state without tags and an empty list', () => {
    const one = '[{"time":"2026-11-28T18:05:27+01:00","paths":["/mnt/user/x"],"hostname":"unraid","id":"' + 'a'.repeat(64) + '"}]';
    expect(parseSnapshots(one)).toEqual([
      { id: 'a'.repeat(64), time: '2026-11-28T18:05:27+01:00', tags: [], paths: ['/mnt/user/x'], host: 'unraid', summary: null },
    ]);
    expect(parseSnapshots('[]\n')).toEqual([]);
  });

  it('reads the size of what the target holds', () => {
    expect(parseTotalSize(fixture('stats.jsonl'))).toBe(12799443);
  });

  it('reads the version', () => {
    expect(parseVersion(fixture('version.jsonl'))).toBe('0.20.0');
  });

  it.each(['', 'kein JSON', '{}', '[{"id":1}]', '{"total_size":"viel"}'])('returns null for %j', (text) => {
    expect(parseRepositoryId(text)).toBeNull();
    expect(parseSnapshots(text)).toBeNull();
    expect(parseTotalSize(text)).toBeNull();
    expect(parseVersion(text)).toBeNull();
  });
});

describe('LineReader', () => {
  it('joins a line that arrives in several chunks', () => {
    const reader = new LineReader();
    expect(reader.push(Buffer.from('{"message_type":"sta'))).toEqual([]);
    expect(reader.push(Buffer.from('tus"}\n{"a":'))).toEqual(['{"message_type":"status"}']);
    expect(reader.push(Buffer.from('1}\n'))).toEqual(['{"a":1}']);
    expect(reader.end()).toEqual([]);
  });

  it('keeps a character whose bytes are split across chunks', () => {
    const bytes = Buffer.from('Größe\n', 'utf8');
    const cut = bytes.indexOf(Buffer.from('ö', 'utf8')) + 1; // between the two bytes of ö
    const reader = new LineReader();
    expect(reader.push(bytes.subarray(0, cut))).toEqual([]);
    expect(reader.push(bytes.subarray(cut))).toEqual(['Größe']);
  });

  it('drops the carriage return of Windows line ends and returns the last unended line', () => {
    const reader = new LineReader();
    expect(reader.push(Buffer.from('eins\r\nzwei\r\n\r\ndrei'))).toEqual(['eins', 'zwei', '']);
    expect(reader.end()).toEqual(['drei']);
    expect(reader.end()).toEqual([]);
  });
});

describe('parseForget', () => {
  it('counts what forget removed and kept', () => {
    expect(parseForget(fixture('forget.jsonl'))).toEqual({ removed: 1, kept: 2 });
    expect(parseForget('')).toEqual({ removed: 0, kept: 0 });
    expect(parseForget('[{"tags":null,"host":"","paths":null,"keep":null,"remove":null,"reasons":null}]')).toEqual({
      removed: 0,
      kept: 0,
    });
    expect(parseForget('{"keep":[]}')).toBeNull();
    expect(parseForget('kein JSON')).toBeNull();
  });

  it('counts over all groups and refuses a group that does not fit', () => {
    const group = '{"keep":[{"id":"a"},{"id":"b"}],"remove":[{"id":"c"}]}';
    expect(parseForget(`[${group},${group}]`)).toEqual({ removed: 2, kept: 4 });
    expect(parseForget('[{"keep":"x","remove":null}]')).toBeNull();
    expect(parseForget('[1]')).toBeNull();
  });
});

describe('parsePrune', () => {
  it('reads how much a clean-up freed', () => {
    expect(parsePrune(fixture('prune.jsonl'))).toEqual({ freedBytes: 208_647_471 });
    expect(parsePrune('{"message_type":"summary","bytes":{"remove_total":0}}')).toEqual({ freedBytes: 0 });
    expect(parsePrune('{"message_type":"summary","bytes":{}}')).toBeNull();
    expect(parsePrune('{"message_type":"summary","bytes":{"remove_total":1.5}}')).toBeNull();
    expect(parsePrune('{"message_type":"summary","bytes":{"remove_total":1e30}}')).toBeNull();
    expect(parsePrune('')).toBeNull();
    expect(parsePrune('kein JSON')).toBeNull();
  });
});

describe('the summary of a stored state', () => {
  it('reads size, new data, files and end from the recorded list, and null for a summary that is missing or no object', () => {
    const list = parseSnapshots(fixture('snapshots-summary.json'));
    expect(list?.map((s) => s.summary)).toEqual([
      { sizeBytes: 35, addedBytes: 11767, files: 6, endedAt: '2026-12-01T02:59:14.7669549+01:00' },
      { sizeBytes: 50, addedBytes: 9160, files: 6, endedAt: '2026-12-01T02:59:15.5264534+01:00' },
    ]);
    const base = { time: '2026-11-28T18:05:27+01:00', paths: ['/x'], hostname: 'unraid', id: 'a'.repeat(64) };
    expect(parseSnapshots(JSON.stringify([{ ...base, summary: 'viel' }]))?.[0]?.summary).toBeNull();
    expect(parseSnapshots(JSON.stringify([{ ...base, summary: {} }]))?.[0]?.summary)
      .toEqual({ sizeBytes: 0, addedBytes: 0, files: 0, endedAt: null });
  });
});

describe('parseLsLine', () => {
  it('reads the state, a folder and a file of a recorded listing', () => {
    const recorded = lines('ls-dir.jsonl').map((l) => parseLsLine(l));
    expect(recorded[0]).toEqual({ kind: 'snapshot' });
    expect(recorded[1]).toEqual({
      kind: 'node', path: '/mnt/user/Dokumente', name: 'Dokumente', type: 'dir', size: null, mtime: '2026-12-01T02:59:10.8837525+01:00',
    });
    expect(recorded).toContainEqual({
      kind: 'node', path: '/mnt/user/Dokumente/Bild 1.jpg', name: 'Bild 1.jpg', type: 'file', size: 5, mtime: '2026-12-01T02:59:10.8821986+01:00',
    });
    expect(recorded.slice(1).map((n) => (n?.kind === 'node' ? n.name : null))).toEqual(['Dokumente', 'Bild 1.jpg', 'Neu', 'Verträge', 'notiz.txt']);
  });

  it('names a symbolic link link and anything else other', () => {
    const node = (type: string): string =>
      JSON.stringify({ name: 'x', type, path: '/a/x', mtime: '2026-12-01T02:59:10+01:00', message_type: 'node', struct_type: 'node' });
    expect(parseLsLine(node('symlink'))).toMatchObject({ type: 'link', size: null });
    expect(parseLsLine(node('fifo'))).toMatchObject({ type: 'other' });
    expect(parseLsLine(node('dev'))).toMatchObject({ type: 'other' });
  });

  it('returns null for lines it cannot read', () => {
    for (const line of ['', 'kein JSON', '{}', '{"message_type":"node","path":1,"name":"x","type":"file"}', '[1]']) {
      expect(parseLsLine(line), line).toBeNull();
    }
    expect(parseLsLine('{"message_type":"node","path":"/a","name":"a","type":"file","size":-1}')).toMatchObject({ size: null, mtime: null });
  });
});

describe('parseRestoreLine', () => {
  it('reads a status line, an entry, an error and the summary', () => {
    const recorded = lines('restore-progress.jsonl').map((l) => parseRestoreLine(l));
    expect(recorded.every((l) => l !== null)).toBe(true);
    expect(recorded).toContainEqual({
      kind: 'status', percent: 0.11971082687377929, doneBytes: 10042072, totalBytes: 83886080, filesDone: 4, totalFiles: 40,
    });
    expect(recorded).toContainEqual({ kind: 'item', action: 'restored', item: '/z00.bin', size: 2097152 });
    expect(recorded.at(-1)).toEqual({
      kind: 'summary', summary: { filesRestored: 40, filesSkipped: 0, bytesRestored: 83886080, bytesSkipped: 0, totalBytes: 83886080 },
    });
    const dry = lines('restore-dry-run.jsonl').map((l) => parseRestoreLine(l));
    expect(dry.at(-1)).toEqual({
      kind: 'summary', summary: { filesRestored: 6, filesSkipped: 2, bytesRestored: 35, bytesSkipped: 15, totalBytes: 35 },
    });
    const error = JSON.stringify({ message_type: 'error', error: { message: 'permission denied' }, during: 'restore', item: '/Verträge/a.pdf' });
    expect(parseRestoreLine(error)).toEqual({ kind: 'error', item: '/Verträge/a.pdf', message: 'permission denied' });
  });

  it('gives no percent before restic knows the total and keeps it between 0 and 1', () => {
    expect(parseRestoreLine('{"message_type":"status","percent_done":0}')).toEqual({
      kind: 'status', percent: null, doneBytes: 0, totalBytes: 0, filesDone: 0, totalFiles: 0,
    });
    expect(parseRestoreLine('{"message_type":"status","percent_done":1.5,"total_bytes":10,"bytes_restored":10}')).toMatchObject({ percent: 1 });
  });

  it.runIf(process.platform === 'win32')('writes the folders of an entry with / on Windows', () => {
    const line = JSON.stringify({ message_type: 'verbose_status', action: 'updated', item: '\\Verträge\\a.pdf', size: 3 });
    expect(parseRestoreLine(line)).toEqual({ kind: 'item', action: 'updated', item: '/Verträge/a.pdf', size: 3 });
  });

  it.runIf(process.platform !== 'win32')('keeps a backslash in a name outside Windows', () => {
    const line = JSON.stringify({ message_type: 'verbose_status', action: 'updated', item: '/back\\slash.txt', size: 3 });
    expect(parseRestoreLine(line)).toEqual({ kind: 'item', action: 'updated', item: '/back\\slash.txt', size: 3 });
  });

  it('returns null for other lines', () => {
    for (const line of ['', 'kein JSON', '{"message_type":"verbose_status","action":"deleted","item":"/a","size":1}',
      '{"message_type":"verbose_status","action":"restored","size":1}', '{"message_type":"exit_error","code":1}']) {
      expect(parseRestoreLine(line), line).toBeNull();
    }
  });
});

describe('ItemTally', () => {
  type Item = Extract<RestoreLine, { kind: 'item' }>;
  const item = (action: Item['action'], path: string, size: number): Item => ({ kind: 'item', action, item: path, size });

  it('counts files, not folders, with folders after their content as restic writes them', () => {
    const tally = new ItemTally();
    const resolved: ResolvedItem[] = [];
    tally.onResolved = (r) => resolved.push(r);
    for (const line of lines('restore-dry-run.jsonl').map((l) => parseRestoreLine(l))) {
      if (line?.kind === 'item') tally.push(line);
    }
    tally.end();
    expect(tally.counts).toEqual({ restored: 3, updated: 1, unchanged: 2 });
    expect(resolved.filter((r) => r.isDir).map((r) => r.item).sort()).toEqual(['/Neu', '/Verträge']);
    expect(resolved).toHaveLength(8);
  });

  it('counts files, not folders, with folders before their content', () => {
    const tally = new ItemTally();
    const resolved: ResolvedItem[] = [];
    tally.onResolved = (r) => resolved.push(r);
    tally.push(item('restored', '/Neu', 0));
    expect(resolved).toEqual([]);
    tally.push(item('restored', '/Neu/Tief', 0));
    expect(resolved).toEqual([{ item: '/Neu', action: 'restored', isDir: true, size: 0 }]);
    tally.push(item('restored', '/Neu/Tief/x.txt', 2));
    tally.push(item('unchanged', '/Neu/y.txt', 2));
    tally.push(item('updated', '/leer.txt', 0));
    expect(resolved.map((r) => [r.item, r.isDir])).toEqual([['/Neu', true], ['/Neu/Tief', true], ['/Neu/Tief/x.txt', false], ['/Neu/y.txt', false]]);
    tally.end();
    expect(resolved.at(-1)).toEqual({ item: '/leer.txt', action: 'updated', isDir: false, size: 0 });
    expect(tally.counts).toEqual({ restored: 1, updated: 1, unchanged: 1 });
  });

  it('keeps only folders and empty entries, never every file', () => {
    const tally = new ItemTally();
    for (let i = 0; i < 1000; i++) tally.push(item('restored', `/Ordner-${i % 10}/datei-${i}.bin`, 10));
    const held = tally as unknown as { dirs: Set<string>; pending: Map<string, unknown> };
    expect(held.dirs.size).toBe(10);
    expect(held.pending.size).toBe(0);
    tally.end();
    expect(tally.counts.restored).toBe(1000);
  });
});

describe('the copy of a state and the config of a target', () => {
  it('parseSnapshots sets tree, and original only for a copy', () => {
    const list = parseSnapshots(fixture('snapshots-copy.json'));
    expect(list).toHaveLength(2);
    const [first, second] = list!;
    expect(first!.tree).toBe('3f1c0a5be2d94c7a8b6e4d2f1a0c9b8e7d6f5a4b3c2d1e0f9a8b7c6d5e4f3a2b');
    expect(first).not.toHaveProperty('original');
    expect(second!.original).toBe(first!.id);
    expect(second!.tree).toBe(first!.tree);
    expect({ ...second, id: first!.id, original: undefined }).toEqual({ ...first, original: undefined });
  });

  it('a state without tree has no tree and still parses', () => {
    const one = '[{"time":"2026-11-28T18:05:27+01:00","paths":["/mnt/user/x"],"hostname":"unraid","id":"' + 'a'.repeat(64) + '"}]';
    const list = parseSnapshots(one);
    expect(list).toHaveLength(1);
    expect(list![0]).not.toHaveProperty('tree');
    expect(list![0]).not.toHaveProperty('original');
  });

  it('parseRepositoryConfig reads id and chunker_polynomial', () => {
    expect(parseRepositoryConfig(fixture('cat-config.jsonl'))).toEqual({
      id: 'fbebbebacbc7e9b00d1f845accbaa1f68a678d39cc4a7f5690d6f23fb6549460',
      chunkerPolynomial: '2438eaeab5161b',
    });
  });

  it('a config without chunker_polynomial gives null for it', () => {
    expect(parseRepositoryConfig(`{"version":2,"id":"${'b'.repeat(64)}"}`)).toEqual({ id: 'b'.repeat(64), chunkerPolynomial: null });
    expect(parseRepositoryConfig(`{"id":"${'b'.repeat(64)}","chunker_polynomial":"nicht hex"}`)?.chunkerPolynomial).toBeNull();
  });

  it('a config without a valid id gives null', () => {
    expect(parseRepositoryConfig('{"chunker_polynomial":"2438eaeab5161b"}')).toBeNull();
    expect(parseRepositoryConfig('{"id":"abc","chunker_polynomial":"2438eaeab5161b"}')).toBeNull();
    expect(parseRepositoryConfig('kein JSON')).toBeNull();
  });

  it('parseRepositoryId is the id of parseRepositoryConfig', () => {
    expect(parseRepositoryId(fixture('cat-config.jsonl'))).toBe(parseRepositoryConfig(fixture('cat-config.jsonl'))?.id);
    expect(parseRepositoryId('{}')).toBeNull();
  });

  it('parseCopyProgress reads the lines of the probes', () => {
    expect(parseCopyProgress('[0:04] 83.33%  10 / 12 packs copied')).toEqual({ percent: expect.closeTo(0.8333, 6), packsDone: 10, packsTotal: 12 });
    expect(parseCopyProgress('[1:02:03] 5.00%  1 / 20 packs copied')).toEqual({ percent: 0.05, packsDone: 1, packsTotal: 20 });
    expect(parseCopyProgress('[0:00] 100.00%  12 / 12 packs copied')).toEqual({ percent: 1, packsDone: 12, packsTotal: 12 });
    expect(parseCopyProgress('  [0:04] 83.33%  10 / 12 packs copied \r')).toEqual({ percent: expect.closeTo(0.8333, 6), packsDone: 10, packsTotal: 12 });
  });

  it('a foreign line is no progress', () => {
    for (const line of [
      '{"message_type":"error"}', 'snapshot 1a2b3c4d saved, copied from source snapshot 5e6f7a8b',
      '[0:04] 83.33%  10 / 12 files', '', '   ',
    ]) expect(parseCopyProgress(line), line).toBeNull();
  });

  it('parseCopySaved reads the saved line', () => {
    expect(parseCopySaved('snapshot 1a2b3c4d saved, copied from source snapshot 5e6f7a8b')).toEqual({ id8: '1a2b3c4d', sourceId8: '5e6f7a8b' });
    expect(parseCopySaved('  snapshot 1a2b3c4d saved, copied from source snapshot 5e6f7a8b\r')).toEqual({ id8: '1a2b3c4d', sourceId8: '5e6f7a8b' });
  });

  it('a saved line with another word or a short id is null', () => {
    for (const line of [
      'snapshot 1a2b3c4d saved', 'snapshot 1a2b3c4 saved, copied from source snapshot 5e6f7a8b',
      'snapshot 1a2b3c4d saved, copied from source snapshot 5e6f7a8', 'snapshot 1a2b3c4d kept, copied from source snapshot 5e6f7a8b',
      'snapshot 1A2B3C4D saved, copied from source snapshot 5e6f7a8b', '',
    ]) expect(parseCopySaved(line), line).toBeNull();
  });
});

// Recorded with restic 0.20.0 on 10.12.2026 (task 3 of stage 7): `check --json --read-data-subset=2/100` of a target
// with one pack changed by one byte; stdout and stderr apart. Paths and hashes as restic printed them.
const BROKEN = '0191627fbe047e9f30055c6110bf36277fe473f1d38007c58c69cdc17da99632';
const CHECK_STDOUT_DAMAGED =
  `{"message_type":"summary","num_errors":2,"broken_packs":["${BROKEN}"],"suggest_repair_index":false,"suggest_prune":false}`;
const CHECK_STDERR_DAMAGED = [
  '{"message_type":"error","message":"error for tree f8e43d36:\\n"}',
  `{"message_type":"error","message":"  decrypting blob \\u003ctree/f8e43d36\\u003e from pack ${BROKEN} failed: ciphertext verification failed\\n"}`,
  `{"message_type":"error","message":"restic repair packs ${BROKEN}\\nrestic repair snapshots --forget\\n\\n"}`,
  '{"message_type":"exit_error","code":1,"message":"Fatal: repository contains errors"}',
].join('\n');
const CHECK_STDOUT_HEALTHY = '{"message_type":"summary","num_errors":0,"broken_packs":null,"suggest_repair_index":false,"suggest_prune":false}';

describe('the check summary (stage 7)', () => {
  it('parses the check summary from stdout and ignores error lines on stderr', () => {
    expect(parseCheckSummary(CHECK_STDOUT_DAMAGED)).toEqual({ numErrors: 2, brokenPacks: [BROKEN], suggestRepairIndex: false, suggestPrune: false });
    // stderr holds only error lines: no summary there, and none of them is taken for one.
    expect(parseCheckSummary(CHECK_STDERR_DAMAGED)).toBeNull();
    // An error line before the summary on the same stream changes nothing.
    expect(parseCheckSummary(`${CHECK_STDERR_DAMAGED}\n${CHECK_STDOUT_DAMAGED}\n`)).toEqual(parseCheckSummary(CHECK_STDOUT_DAMAGED));
    // broken_packs null is none; a name that is no pack id is left out; the two hints are read as given.
    expect(parseCheckSummary(CHECK_STDOUT_HEALTHY)).toEqual({ numErrors: 0, brokenPacks: [], suggestRepairIndex: false, suggestPrune: false });
    const hints = '{"message_type":"summary","num_errors":1,"broken_packs":["kaputt"],"suggest_repair_index":true,"suggest_prune":true}';
    expect(parseCheckSummary(hints)).toEqual({ numErrors: 1, brokenPacks: [], suggestRepairIndex: true, suggestPrune: true });
  });

  it('a summary that does not fit is no summary', () => {
    for (const output of [
      '', 'no errors were found', '{"message_type":"summary"}', '{"message_type":"summary","num_errors":-1}',
      '{"message_type":"summary","num_errors":1.5}', '{"message_type":"summary","num_errors":"2"}',
      '{"message_type":"summary","num_errors":1,"broken_packs":"x"}',
    ]) expect(parseCheckSummary(output), output).toBeNull();
  });

  it('a summary with num_errors 0 and an exit code 0 is ok', () => {
    expect(checkResult(parseCheckSummary(CHECK_STDOUT_HEALTHY), 0, '')).toEqual({ ok: true });
    // Exit code 0 is ok without a summary too (plan, „restic").
    expect(checkResult(null, 0, '')).toEqual({ ok: true });
    // No finding and not 0: no answer here, the client throws a ResticError.
    for (const code of [1, 11, 12, 130, null]) {
      expect(checkResult(parseCheckSummary(CHECK_STDOUT_HEALTHY), code, CHECK_STDERR_DAMAGED), String(code)).toBeNull();
    }
    expect(checkResult(null, 1, CHECK_STDERR_DAMAGED)).toBeNull();
  });

  it('a finding is exit code 1 with the exit_error line "repository contains errors", nothing else (review A2, Important 1)', () => {
    const damaged = parseCheckSummary(CHECK_STDOUT_DAMAGED)!;
    // The damage task 3 recorded: exit 1, the summary, and the exit_error line last on stderr.
    expect(checkResult(damaged, 1, CHECK_STDERR_DAMAGED)).toEqual({ ok: false, summary: damaged });
    // The line among other output (the tail of both streams): the last exit_error line counts.
    expect(checkResult(damaged, 1, `${CHECK_STDOUT_DAMAGED}\n${CHECK_STDERR_DAMAGED}\n`)).toEqual({ ok: false, summary: damaged });

    // restic 0.20.0 sets num_errors to 1 for any error of the check (cmd_check.go), so a failure prints a summary too.
    const one = parseCheckSummary('{"message_type":"summary","num_errors":1,"broken_packs":null,"suggest_repair_index":false,"suggest_prune":false}')!;
    const lines: [number | null, string][] = [
      [10, '{"message_type":"exit_error","code":10,"message":"Fatal: repository does not exist: unable to open config file"}'],
      [11, '{"message_type":"exit_error","code":11,"message":"unable to create lock in backend: repository is already locked"}'],
      [12, '{"message_type":"exit_error","code":12,"message":"Fatal: wrong password or no key found"}'],
      [130, ''],
      [null, ''],
    ];
    for (const [code, line] of lines) {
      expect(checkResult(one, code, line), String(code)).toBeNull();
      // Even restic's words of a damage do not make one of another exit code.
      expect(checkResult(damaged, code, CHECK_STDERR_DAMAGED), String(code)).toBeNull();
    }
    // Exit 1 without the line: a connection, rclone or a read that failed, no finding.
    expect(checkResult(one, 1, '')).toBeNull();
    expect(checkResult(one, 1, '{"message_type":"exit_error","code":1,"message":"Fatal: unable to open repository: connection refused"}')).toBeNull();
    expect(checkResult(damaged, 1, 'repository contains errors')).toBeNull();
    // The line with another code, or not the last exit_error line, does not count either.
    expect(checkResult(damaged, 1, '{"message_type":"exit_error","code":11,"message":"Fatal: repository contains errors"}')).toBeNull();
    expect(checkResult(damaged, 1, `${CHECK_STDERR_DAMAGED}\n{"message_type":"exit_error","code":1,"message":"Fatal: other"}`)).toBeNull();
    // Exit 0 with errors counted is no answer either: neither a finding nor in order.
    expect(checkResult(damaged, 0, CHECK_STDERR_DAMAGED)).toBeNull();
    // The line without a summary that counts errors: no finding.
    expect(checkResult(null, 1, CHECK_STDERR_DAMAGED)).toBeNull();
    expect(checkResult(parseCheckSummary(CHECK_STDOUT_HEALTHY), 1, CHECK_STDERR_DAMAGED)).toBeNull();
  });
});

// A first upload asks restic for one line per finished file (--verbose=2): what it added to the target, packed, is
// what really went over the line (the owner's remark of 21.12.2026: the amount shown was the one read, not the one sent).
describe('the line of a finished file', () => {
  const fileLine = (over: Record<string, unknown> = {}): string => JSON.stringify({
    message_type: 'verbose_status', action: 'new', item: '/mnt/user/Fotos/2024/a.jpg', duration: 0.1,
    data_size: 100, data_size_in_repo: 60, metadata_size: 20, metadata_size_in_repo: 8, total_files: 0, ...over,
  });

  it('gives what the file added to the target, packed: its data and its metadata', () => {
    expect(parseLine(fileLine())).toEqual({ type: 'file', addedBytes: 68 });
  });

  it('counts a changed file and a folder alike, and an unchanged file adds nothing', () => {
    expect(parseLine(fileLine({ action: 'modified', data_size_in_repo: 5, metadata_size_in_repo: 0 }))).toEqual({ type: 'file', addedBytes: 5 });
    expect(parseLine(fileLine({ item: '/mnt/user/Fotos/2024/', data_size: 0, data_size_in_repo: 0 }))).toEqual({ type: 'file', addedBytes: 8 });
    expect(parseLine(fileLine({ action: 'unchanged', data_size: 0, data_size_in_repo: 0, metadata_size: 0, metadata_size_in_repo: 0 })))
      .toEqual({ type: 'file', addedBytes: 0 });
  });

  it('takes numbers that are missing or no numbers as zero', () => {
    expect(parseLine(JSON.stringify({ message_type: 'verbose_status', action: 'new', item: '/a' }))).toEqual({ type: 'file', addedBytes: 0 });
    expect(parseLine(fileLine({ data_size_in_repo: '60', metadata_size_in_repo: -3 }))).toEqual({ type: 'file', addedBytes: 0 });
  });

  it('the end of the scan is no file: its sizes are the total of the source', () => {
    expect(parseLine(fileLine({ action: 'scan_finished', item: '', data_size: 5_000_000, data_size_in_repo: 0 }))).toBeNull();
  });

  it('never carries the path', () => {
    expect(JSON.stringify(parseLine(fileLine()))).not.toContain('Fotos');
  });

  it('isFileLine knows the line by its start, before anything is parsed', () => {
    expect(isFileLine(fileLine())).toBe(true);
    expect(isFileLine(JSON.stringify({ message_type: 'status', percent_done: 0.5 }))).toBe(false);
    expect(isFileLine('rclone: {"message_type":"verbose_status"}')).toBe(false);
    expect(isFileLine('')).toBe(false);
  });
});
