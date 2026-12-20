import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TargetKind } from './api-types.ts';
import { NAMES_SHOWN } from './notify/texts.ts';
import {
  AUTHORIZED_KEYS_MS, CHECK_MS, GDRIVE_POLL_MIN_MS, GDRIVE_REQUEST_MS, GDRIVE_SIGN_IN_MS, GDRIVE_SLOW_DOWN_MS, CONNECTION_TEST_MS, ONEDRIVE_DRIVE_MS,
  SIGN_IN_EXCHANGE_MS, SIGN_IN_MS, SIGN_IN_START_MS, SIGNED_IN_KEEP_MS, COUNT_STATES_MS, CREATE_TARGET_MS, DOWNLOAD_SILENCE_MS, FOLDER_CHECK_MS, FORGET_ALL_MS,
  FORGET_MS, LIMIT_SETTLE_MS, LIMITS, LIST_DIR_MS, MEASURE_USED_MS, PREVIEW_VALID_MS, PRUNE_RATE_BYTES_PER_SECOND, RCLONE_OBSCURE_MS,
  READ_GATE_ABORT_WAIT_MS, READ_GATE_DRAIN_MS, READ_GATE_WAIT_MS, READS_PER_TARGET, REPOSITORY_ID_MS, RESTORE_PREVIEW_MS,
  RESTORE_SILENCE_MS, RUN_CHECK_MS, SEARCH_MS, SILENCE_BUFFER_BYTES, SILENCE_MS, SLOWEST_UPLOAD_BYTES_PER_SECOND, SSH_KEYSCAN_MS,
  STATES_CACHE_MS, TimeLimitError, UNLOCK_MS, VERIFY_BASE_MS, VERIFY_PER_FILE_MS, VERIFY_RATE_BYTES_PER_SECOND, limitSignal, limitStruck, testLimits,
  uniformLimits, uploadBytesPerSecond, uploadLimitKib, type TargetCall,
  CONTAINER_META_MAX_BYTES, DOCKER_LIMITS, DOCKER_LIST_CACHE_MS, DOCKER_LIST_WAIT_MS, DOCKER_REQUEST_MS, DOCKER_START_MS,
  DOCKER_STOP_GRACE_MS, HEALTH_POLL_MS, HEALTH_WAIT_MS, RECHECK_BEFORE_STOP_MS, RECOVERY_RETRY_MS, RECOVERY_START_MS,
  START_RETRY_MS, START_SETTLE_MS, STOP_WAIT_DEFAULT_S, STOP_WAIT_MAX_S, STOP_WAIT_MIN_S,
  NEEDS_MAX, SET_ASIDE_SIZE_MS, SET_ASIDE_SUFFIX_MAX, SUGGESTIONS_CACHE_MS, SUGGESTIONS_PARALLEL, WHOLE_SIZE_MS, WHOLE_SPACE_FACTOR,
  WHOLE_UNDO_DOCKER_PAUSE_MS, WHOLE_UNDO_DOCKER_TRIES,
  QCOW2_CHAIN_MAX, QCOW2_HEADER_READ_BYTES, SHUTDOWN_WAIT_DEFAULT_S, SHUTDOWN_WAIT_MAX_S, SHUTDOWN_WAIT_MIN_S, VM_DESCRIPTION_MAX_BYTES, VM_DESCRIPTION_MAX_DEPTH,
  VM_ESTIMATE_DEFAULT_MBIT, VM_ESTIMATE_STEP_S, VM_LIMITS, VM_META_MAX_BYTES, VM_NVRAM_MAX_BYTES, VM_READ_DATA_BPS, VM_READ_HOLE_BPS,
  VM_RESTORE_SPACE_FACTOR, VM_RESTORE_SPACE_SPARE, VM_SNAPSHOTDB_MAX_BYTES, VM_START_RETRY_MS, VM_TPM_MAX_BYTES,
  COPY_ESTIMATE_FACTOR, COPY_SIZE_CACHE_MS, COPY_SIZE_WAIT_MS, COPY_STATS_MS, MANUAL_RHYTHM_MS,
  NOTIFY_EVAL_EVERY_MS, NOTIFY_CONFIRM_MS, NOTIFY_RUN_DEBOUNCE_MS, NOTIFY_BUNDLE_MAX_MS, NOTIFY_RETRY_OFFSETS_MS,
  NOTIFY_GIVE_UP_MS, NOTIFY_FAILING_WARN_MS, NOTIFY_TICK_MS, START_EVAL_DELAY_MS, SMTP_CONNECT_MS, SMTP_REPLY_MS,
  SMTP_TOTAL_MS, HA_CONNECT_MS, HA_TOTAL_MS, HA_MAX_BODY_BYTES, HA_MESSAGE_MAX, MESSAGE_MAX_NAMES, TARGET_DAILY_CHECK_MS,
  TARGET_RECHECK_MS, ALMOST_FULL_BELOW, ALMOST_FULL_CLEAR, SPACE_FRESH_MS, WEEKLY_DAY, WEEKLY_HOUR, WEEKLY_CATCH_UP_MS,
  APP_SETTINGS_MS, CHECK_EVERY_MS, CHECK_OVERDUE_MS, CHECK_PART_BASE_MS, CHECK_PART_MAX_MS, CHECK_RATE_BYTES_PER_SECOND, CHECK_PERCENTS,
  APP_SETTINGS_KEEP, APP_SETTINGS_FAILING_AFTER, PRUNE_FAILING_AFTER, CONNECT_IDLE_MS, CONNECT_DOCUMENT_MAX_BYTES,
  TELEGRAM_CONNECT_MS, TELEGRAM_TOTAL_MS, TELEGRAM_MAX_BODY_BYTES, TELEGRAM_MESSAGE_MAX, TELEGRAM_MAX_CHATS, TELEGRAM_CHAT_LABEL_MAX,
} from './limits.ts';

const CALLS: readonly TargetCall[] = [
  'check', 'runCheck', 'folderCheck', 'unlock', 'repositoryId', 'countStates', 'forget', 'forgetAll', 'createTarget', 'measureUsed',
  'listDir', 'search', 'restorePreview', 'restoreSilence',
];

afterEach(() => {
  vi.useRealTimers();
});

describe('LIMITS', () => {
  it.each([
    ['check', 60_000], ['runCheck', 120_000], ['folderCheck', 120_000], ['unlock', 120_000], ['repositoryId', 120_000], ['countStates', 120_000], ['forget', 300_000],
    ['forgetAll', 120_000], ['createTarget', 300_000], ['measureUsed', 600_000],
  ] as const)('LIMITS.of(%s, local) is %d', (call, ms) => { expect(LIMITS.of(call, 'local')).toBe(ms); });

  it('gives the check at the start of a run 2 minutes, every other check of the target 60 seconds', () => {
    expect(RUN_CHECK_MS.local).toBe(120_000);
    expect(CHECK_MS.local).toBe(60_000);
  });

  // Columns: local and usb | nas | storagebox, sftp, s3 | onedrive, gdrive.
  const TABLE: readonly [string, Readonly<Record<TargetKind, number>>, readonly [number, number, number, number]][] = [
    ['CHECK_MS', CHECK_MS, [60_000, 90_000, 90_000, 120_000]],
    ['RUN_CHECK_MS', RUN_CHECK_MS, [120_000, 180_000, 180_000, 240_000]],
    ['FOLDER_CHECK_MS', FOLDER_CHECK_MS, [120_000, 120_000, 120_000, 120_000]],
    ['UNLOCK_MS', UNLOCK_MS, [120_000, 180_000, 180_000, 300_000]],
    ['REPOSITORY_ID_MS', REPOSITORY_ID_MS, [120_000, 180_000, 180_000, 300_000]],
    ['COUNT_STATES_MS', COUNT_STATES_MS, [120_000, 300_000, 300_000, 600_000]],
    ['FORGET_MS', FORGET_MS, [300_000, 300_000, 300_000, 600_000]],
    ['FORGET_ALL_MS', FORGET_ALL_MS, [120_000, 300_000, 300_000, 600_000]],
    ['CREATE_TARGET_MS', CREATE_TARGET_MS, [300_000, 600_000, 600_000, 900_000]],
    ['MEASURE_USED_MS', MEASURE_USED_MS, [600_000, 1_200_000, 1_200_000, 1_800_000]],
    ['SILENCE_MS', SILENCE_MS, [900_000, 900_000, 900_000, 900_000]],
    ['PRUNE_RATE_BYTES_PER_SECOND', PRUNE_RATE_BYTES_PER_SECOND, [50_000_000, 10_000_000, 5_000_000, 5_000_000]],
    ['LIST_DIR_MS', LIST_DIR_MS, [60_000, 120_000, 180_000, 300_000]],
    ['SEARCH_MS', SEARCH_MS, [300_000, 600_000, 600_000, 900_000]],
    ['RESTORE_PREVIEW_MS', RESTORE_PREVIEW_MS, [600_000, 900_000, 900_000, 1_200_000]],
    ['RESTORE_SILENCE_MS', RESTORE_SILENCE_MS, [900_000, 900_000, 900_000, 900_000]],
  ];

  it.each([
    ['listDir', 'local', 60_000], ['listDir', 'nas', 120_000], ['listDir', 'storagebox', 180_000], ['listDir', 'gdrive', 300_000],
    ['search', 'usb', 300_000], ['search', 'sftp', 600_000], ['search', 'onedrive', 900_000],
    ['restorePreview', 'local', 600_000], ['restorePreview', 's3', 900_000], ['restorePreview', 'gdrive', 1_200_000],
    ['restoreSilence', 'storagebox', 900_000],
  ] as const)('LIMITS.of(%s, %s) is %d', (call, kind, ms) => expect(LIMITS.of(call, kind)).toBe(ms));

  it('gives the check after a restore 15 minutes, the bytes at 20 MB/s and 10 ms per file', () => {
    expect(LIMITS.verifyMs(0, 0)).toBe(900_000);
    expect(LIMITS.verifyMs(20_000_000_000, 0)).toBe(1_900_000);
    // M3: a million small files, 5 GB.
    expect(LIMITS.verifyMs(5_000_000_000, 1_000_000)).toBe(900_000 + 250_000 + 10_000_000);
    expect(LIMITS.verifyMs(0, 1)).toBe(900_010);
    expect(READS_PER_TARGET).toMatchObject({ local: 2, usb: 2, nas: 2, storagebox: 1, sftp: 1, s3: 1, onedrive: 1, gdrive: 1 });
    expect([DOWNLOAD_SILENCE_MS, STATES_CACHE_MS, PREVIEW_VALID_MS, READ_GATE_DRAIN_MS, READ_GATE_WAIT_MS, READ_GATE_ABORT_WAIT_MS])
      .toEqual([900_000, 60_000, 900_000, 30_000, 10_000, 25_000]);
  });

  it('rounds the limit of the check up to whole milliseconds and gives the download its silence', () => {
    expect([VERIFY_BASE_MS, VERIFY_RATE_BYTES_PER_SECOND, VERIFY_PER_FILE_MS]).toEqual([900_000, 20_000_000, 10]);
    expect(LIMITS.verifyMs(1, 0)).toBe(900_001);
    expect(LIMITS.downloadSilenceMs).toBe(900_000);
    expect(Object.keys(READS_PER_TARGET).sort()).toEqual(Object.keys(COLUMN).sort());
  });
  const COLUMN: Readonly<Record<TargetKind, 0 | 1 | 2 | 3>> = {
    local: 0, usb: 0, nas: 1, storagebox: 2, sftp: 2, s3: 2, onedrive: 3, gdrive: 3,
  };
  it.each(TABLE.flatMap(([name, row, values]) =>
    (Object.keys(COLUMN) as TargetKind[]).map((kind) => [name, kind, row, values[COLUMN[kind]]] as const)))(
    '%s for %s', (_name, kind, row, ms) => {
      expect(row[kind]).toBe(ms);
    });

  it('has a value for exactly the eight kinds in every row', () => {
    for (const [name, row] of TABLE) expect(Object.keys(row).sort(), name).toEqual(Object.keys(COLUMN).sort());
  });

  it('gives 10 000 ms for a file access', () => {
    expect(LIMITS.fileAccessMs).toBe(10_000);
  });

  it('uniformLimits(50) gives 50 for every call, for a file access, for the silence and for a clean-up', () => {
    const limits = uniformLimits(50);
    for (const call of CALLS) expect(limits.of(call, 'local')).toBe(50);
    expect(limits.fileAccessMs).toBe(50);
    expect(limits.silenceMs({ kind: 'sftp', uploadLimitMbit: 1 })).toBe(50);
    expect(limits.pruneMs(51_200, { kind: 'storagebox', uploadLimitMbit: 20 })).toBe(50);
    expect(limits.verifyMs(20_000_000_000, 1_000_000)).toBe(50);
    expect(limits.downloadSilenceMs).toBe(50);
  });

  it('testLimits takes what it is given and the rest from LIMITS', () => {
    const limits = testLimits({ fileAccessMs: 1 });
    expect(limits.fileAccessMs).toBe(1);
    expect(limits.of('check', 'nas')).toBe(90_000);
    expect(limits.silenceMs({ kind: 'sftp', uploadLimitMbit: 1 })).toBe(1_073_742);
    expect(limits.pruneMs(5_120, { kind: 'local', uploadLimitMbit: null })).toBe(7_414_749);
    const silenceMs = (): number => 7;
    expect(testLimits({ silenceMs }).silenceMs).toBe(silenceMs);
  });

  it('calls of, silenceMs and pruneMs without this', () => {
    const { of, silenceMs, pruneMs, verifyMs } = LIMITS;
    expect(verifyMs(0, 0)).toBe(900_000);
    expect(of('check', 'local')).toBe(60_000);
    expect(silenceMs({ kind: 'local', uploadLimitMbit: null })).toBe(900_000);
    expect(pruneMs(0, { kind: 'local', uploadLimitMbit: null })).toBe(7_200_000);
    const { of: uniformOf } = uniformLimits(50);
    expect(uniformOf('check', 'local')).toBe(50);
  });

  it('has the limits and numbers of targets over the internet', () => {
    expect(CONNECTION_TEST_MS).toBe(120_000);
    expect(RCLONE_OBSCURE_MS).toBe(10_000);
    expect(SSH_KEYSCAN_MS).toBe(15_000);
    expect(AUTHORIZED_KEYS_MS).toBe(60_000);
    expect(LIMIT_SETTLE_MS).toBe(10_000);
    expect(SILENCE_BUFFER_BYTES).toBe(134_217_728);
    expect(SILENCE_BUFFER_BYTES).toBe(128 * 1024 * 1024);
    expect(SLOWEST_UPLOAD_BYTES_PER_SECOND).toBe(125_000);
  });

  it.each([
    [{ kind: 'local', uploadLimitMbit: null }, 900_000],
    [{ kind: 'storagebox', uploadLimitMbit: 20 }, 900_000],
    [{ kind: 'storagebox', uploadLimitMbit: 2 }, 900_000],
    [{ kind: 'sftp', uploadLimitMbit: 1 }, 1_073_742],
    [{ kind: 'sftp', uploadLimitMbit: null }, 1_073_742],
  ] as const)('silenceMs(%j) is %d', (target, ms) => { expect(LIMITS.silenceMs(target)).toBe(ms); });

  it.each([
    [0, { kind: 'local', uploadLimitMbit: null }, 7_200_000],
    [5_120, { kind: 'local', uploadLimitMbit: null }, 7_414_749],
    [51_200, { kind: 'local', uploadLimitMbit: null }, 9_347_484],
    [5_120, { kind: 'storagebox', uploadLimitMbit: null }, 9_347_484],
    [5_120, { kind: 'storagebox', uploadLimitMbit: 20 }, 11_494_968],
    [5_120, { kind: 'storagebox', uploadLimitMbit: 10_000 }, 9_347_484],
  ] as const)('pruneMs(%d, %j) is %d', (mib, target, ms) => { expect(LIMITS.pruneMs(mib, target)).toBe(ms); });

  it.each([[1, 122], [8, 976], [20, 2441], [10_000, 1_220_703]])('uploadLimitKib(%d) is %d', (mbit, kib) => {
    expect(uploadLimitKib(mbit)).toBe(kib);
  });

  it.each([[1, 125_000], [20, 2_500_000], [10_000, 1_250_000_000]])('uploadBytesPerSecond(%d) is %d', (mbit, bytes) => {
    expect(uploadBytesPerSecond(mbit)).toBe(bytes);
  });
});

describe('TimeLimitError', () => {
  it('carries the limit, its name, and no path', () => {
    const error = new TimeLimitError(1000);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('TimeLimitError');
    expect(error.limitMs).toBe(1000);
    expect(error.message).not.toMatch(/[\\/]/);
  });
});

describe('limitSignal', () => {
  it('aborts with a TimeLimitError once the time is up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const signal = limitSignal(1000);
    await vi.advanceTimersByTimeAsync(999); expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1); expect(signal.reason).toBeInstanceOf(TimeLimitError); expect(limitStruck(signal)).toBe(1000);
  });

  it('takes the reason of a signal that aborts first', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const controller = new AbortController();
    const signal = limitSignal(1000, controller.signal);
    await vi.advanceTimersByTimeAsync(500);
    controller.abort('stop');
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe('stop');
    expect(limitStruck(signal)).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(signal.reason).toBe('stop');
    expect(limitStruck(signal)).toBeNull();

    const earlier = new AbortController();
    earlier.abort('cancel');
    const already = limitSignal(1000, earlier.signal);
    expect(already.aborted).toBe(true);
    expect(already.reason).toBe('cancel');
    expect(limitStruck(already)).toBeNull();
  });

  it('skips signals that are undefined', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const controller = new AbortController();
    const signal = limitSignal(1000, undefined, controller.signal, undefined);
    controller.abort('stop');
    expect(signal.reason).toBe('stop');
    const alone = limitSignal(1000, undefined);
    await vi.advanceTimersByTimeAsync(1000);
    expect(limitStruck(alone)).toBe(1000);
  });

  it('keeps the first reason when the limit and a signal abort at the same moment', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Timers due at the same moment run in the order they were set: the limit's first, then the caller's.
    const late = new AbortController();
    const limitFirst = limitSignal(1000, late.signal);
    setTimeout(() => late.abort('stop'), 1000);
    // Here the caller's timer is set first.
    const early = new AbortController();
    setTimeout(() => early.abort('stop'), 1000);
    const callerFirst = limitSignal(1000, early.signal);
    await vi.advanceTimersByTimeAsync(1000);
    expect(limitFirst.reason).toBeInstanceOf(TimeLimitError);
    expect(limitStruck(limitFirst)).toBe(1000);
    expect(callerFirst.reason).toBe('stop');
    expect(limitStruck(callerFirst)).toBeNull();
  });

  it('adds no listener to the signals it is given', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, 'addEventListener');
    for (let i = 0; i < 20; i++) limitSignal(1000, controller.signal);
    expect(added).not.toHaveBeenCalled();
  });
});

describe('limitStruck', () => {
  it('is null for no signal, a signal not aborted, and another reason', () => {
    expect(limitStruck(undefined)).toBeNull();
    expect(limitStruck(new AbortController().signal)).toBeNull();
    const controller = new AbortController();
    controller.abort(new Error('other'));
    expect(limitStruck(controller.signal)).toBeNull();
  });

  it('reads the limit from a signal aborted with a TimeLimitError', () => {
    const controller = new AbortController();
    controller.abort(new TimeLimitError(250));
    expect(limitStruck(controller.signal)).toBe(250);
  });
});

describe('limits of a sign-in at Microsoft', () => {
  it('has the limits of a sign-in at Microsoft', () => {
    expect(SIGN_IN_MS).toBe(900_000);
    expect(SIGN_IN_START_MS).toBe(15_000);
    expect(SIGN_IN_EXCHANGE_MS).toBe(60_000);
    expect(SIGNED_IN_KEEP_MS).toBe(900_000);
    expect(ONEDRIVE_DRIVE_MS).toBe(60_000);
  });
});

describe('limits of a sign-in at Google', () => {
  it('has the limits of a sign-in at Google', () => {
    expect(GDRIVE_SIGN_IN_MS).toBe(900_000);
    expect(GDRIVE_POLL_MIN_MS).toBe(5_000);
    expect(GDRIVE_SLOW_DOWN_MS).toBe(5_000);
    expect(GDRIVE_REQUEST_MS).toBe(15_000);
  });
});

describe('limits of the Docker layer (Design 9)', () => {
  it('has the values of the table', () => {
    expect([
      DOCKER_REQUEST_MS, DOCKER_LIST_WAIT_MS, DOCKER_LIST_CACHE_MS, DOCKER_STOP_GRACE_MS, DOCKER_START_MS, HEALTH_WAIT_MS,
      START_SETTLE_MS, START_RETRY_MS, RECHECK_BEFORE_STOP_MS, RECOVERY_START_MS, RECOVERY_RETRY_MS, CONTAINER_META_MAX_BYTES,
      STOP_WAIT_DEFAULT_S, STOP_WAIT_MIN_S, STOP_WAIT_MAX_S,
    ]).toEqual([30_000, 3_000, 5_000, 60_000, 60_000, 120_000, 10_000, 30_000, 600_000, 180_000, 60_000, 1_048_576, 60, 5, 600]);
    expect(HEALTH_POLL_MS).toBe(2_000);
  });

  it('gathers them in DOCKER_LIMITS', () => {
    expect(DOCKER_LIMITS).toEqual({
      requestMs: 30_000, listWaitMs: 3_000, listCacheMs: 5_000, stopGraceMs: 60_000, startMs: 60_000, healthWaitMs: 120_000,
      healthPollMs: 2_000, startSettleMs: 10_000, startRetryMs: 30_000, recheckBeforeStopMs: 600_000, recoveryStartMs: 180_000,
      recoveryRetryMs: 60_000, suggestionsCacheMs: 600_000, wholeSizeMs: 60_000, setAsideSizeMs: 60_000,
    });
  });

  it('has the values of parts c and d', () => {
    expect([SUGGESTIONS_CACHE_MS, SUGGESTIONS_PARALLEL, WHOLE_SIZE_MS, SET_ASIDE_SIZE_MS, SET_ASIDE_SUFFIX_MAX, WHOLE_SPACE_FACTOR, NEEDS_MAX])
      .toEqual([600_000, 4, 60_000, 60_000, 99, 1.1, 50]);
  });

  it('asks Docker at most four times at the start, ten seconds apart, within the bound of the start (M4)', () => {
    expect([WHOLE_UNDO_DOCKER_TRIES, WHOLE_UNDO_DOCKER_PAUSE_MS]).toEqual([4, 10_000]);
    expect((WHOLE_UNDO_DOCKER_TRIES - 1) * WHOLE_UNDO_DOCKER_PAUSE_MS).toBeLessThan(WHOLE_SIZE_MS);
  });

  it('gives LIMITS and uniformLimits the same values', () => {
    expect(LIMITS.docker).toBe(DOCKER_LIMITS);
    expect(uniformLimits(5).docker).toBe(DOCKER_LIMITS);
    expect(testLimits({}).docker).toBe(DOCKER_LIMITS);
  });
});

describe('VM limits', () => {
  it('VM_LIMITS match the design table', () => {
    expect(VM_LIMITS).toEqual({
      virshCallMs: 30_000, virshStartMs: 120_000, virshDestroyMs: 60_000, virshTransferMs: 120_000,
      listWaitMs: 3_000, listCacheMs: 5_000, descriptionCacheMs: 60_000,
      shutdownPollMs: 2_000, shutdownResendMs: 60_000, giveUpWatchPollMs: 10_000,
      startRetryMs: 30_000, recoveryStartMs: 180_000, recoveryRetryMs: 60_000, shutdownWaitScale: 1,
    });
    expect(LIMITS.vm).toBe(VM_LIMITS);
    expect(testLimits({}).vm).toBe(VM_LIMITS);
    expect([SHUTDOWN_WAIT_DEFAULT_S, SHUTDOWN_WAIT_MIN_S, SHUTDOWN_WAIT_MAX_S]).toEqual([300, 60, 3_600]);
    expect(VM_START_RETRY_MS).toBe(30_000);
    expect(VM_DESCRIPTION_MAX_BYTES).toBe(1_048_576);
    expect(VM_DESCRIPTION_MAX_DEPTH).toBe(64);
    expect(VM_NVRAM_MAX_BYTES).toBe(16 * 1_048_576);
    expect(VM_TPM_MAX_BYTES).toBe(1_048_576);
    expect(VM_SNAPSHOTDB_MAX_BYTES).toBe(8 * 1_048_576);
    expect(VM_META_MAX_BYTES).toBe(32 * 1_048_576);
    expect([QCOW2_HEADER_READ_BYTES, QCOW2_CHAIN_MAX]).toEqual([65_536, 64]);
    expect([VM_READ_DATA_BPS, VM_READ_HOLE_BPS]).toEqual([100_000_000, 500_000_000]);
    expect([VM_RESTORE_SPACE_FACTOR, VM_RESTORE_SPACE_SPARE]).toEqual([1.1, 1_073_741_824]);
    expect([VM_ESTIMATE_STEP_S, VM_ESTIMATE_DEFAULT_MBIT]).toEqual([300, 10]);
  });

  it('uniformLimits sets every vm time and scale 1', () => {
    const { vm } = uniformLimits(7);
    const { shutdownWaitScale, ...times } = vm;
    expect(shutdownWaitScale).toBe(1);
    expect(Object.keys(times)).toHaveLength(13);
    for (const value of Object.values(times)) expect(value).toBe(7);
  });
});

describe('copy limits (Teil 5)', () => {
  const KINDS: readonly TargetKind[] = ['local', 'usb', 'nas', 'storagebox', 'sftp', 's3', 'onedrive', 'gdrive'];

  it('copy limits match the design table', () => {
    expect(COPY_STATS_MS).toBe(MEASURE_USED_MS);
    expect(COPY_SIZE_CACHE_MS).toBe(600_000);
    expect(COPY_SIZE_WAIT_MS).toBe(3_000);
    expect(COPY_ESTIMATE_FACTOR).toBe(1.2);
    expect(MANUAL_RHYTHM_MS).toBe(86_400_000);
  });

  it("LIMITS.of('copyStats', kind) is measureUsed of the kind", () => {
    for (const kind of KINDS) expect(LIMITS.of('copyStats', kind)).toBe(LIMITS.of('measureUsed', kind));
  });

  it('uniformLimits gives copyStats its value', () => {
    const limits = uniformLimits(50);
    for (const kind of KINDS) expect(limits.of('copyStats', kind)).toBe(50);
  });
});

describe('limits of Notfall und Pflege (Etappe 7)', () => {
  const KINDS: readonly TargetKind[] = ['local', 'usb', 'nas', 'storagebox', 'sftp', 's3', 'onedrive', 'gdrive'];

  it('appSettings is 2 minutes in the house and 10 over the internet', () => {
    expect(APP_SETTINGS_MS).toEqual({
      local: 120_000, usb: 120_000, nas: 120_000, storagebox: 600_000, sftp: 600_000, onedrive: 600_000, gdrive: 600_000, s3: 600_000,
    });
    for (const kind of KINDS) expect(LIMITS.of('appSettings', kind), kind).toBe(APP_SETTINGS_MS[kind]);
    expect(uniformLimits(50).of('appSettings', 'gdrive')).toBe(50);
  });

  it('has the constants of the plan', () => {
    expect({
      CHECK_EVERY_MS, CHECK_OVERDUE_MS, CHECK_PART_BASE_MS, CHECK_PART_MAX_MS, CHECK_RATE_BYTES_PER_SECOND, CHECK_PERCENTS,
      APP_SETTINGS_KEEP, APP_SETTINGS_FAILING_AFTER, PRUNE_FAILING_AFTER, CONNECT_IDLE_MS, CONNECT_DOCUMENT_MAX_BYTES,
    }).toEqual({
      CHECK_EVERY_MS: 2_548_800_000, CHECK_OVERDUE_MS: 3_888_000_000, CHECK_PART_BASE_MS: 3_600_000, CHECK_PART_MAX_MS: 86_400_000,
      CHECK_RATE_BYTES_PER_SECOND: 2_097_152, CHECK_PERCENTS: [1, 2, 5, 10, 20], APP_SETTINGS_KEEP: 30, APP_SETTINGS_FAILING_AFTER: 3,
      PRUNE_FAILING_AFTER: 3, CONNECT_IDLE_MS: 900_000, CONNECT_DOCUMENT_MAX_BYTES: 20_971_520,
    });
    // 30 days less 12 hours, 45 days, one and 24 hours, 2 MiB/s, 15 minutes, 20 MB.
    expect(CHECK_EVERY_MS).toBe(30 * 86_400_000 - 12 * 3_600_000);
    expect(CHECK_OVERDUE_MS).toBe(45 * 86_400_000);
    expect([CHECK_PART_BASE_MS, CHECK_PART_MAX_MS]).toEqual([3_600_000, 24 * 3_600_000]);
    expect(CHECK_RATE_BYTES_PER_SECOND).toBe(2 * 1024 * 1024);
    expect(CONNECT_IDLE_MS).toBe(15 * 60_000);
    expect(CONNECT_DOCUMENT_MAX_BYTES).toBe(20 * 1024 * 1024);
  });

  it('checkPartMs is one hour plus a hundredth of the used bytes at half the limit or 2 MiB/s, at most 24 hours', () => {
    // Nothing known or nothing used: the hour alone.
    expect(LIMITS.checkPartMs({ kind: 'local', uploadLimitMbit: null, usedBytes: null })).toBe(3_600_000);
    expect(LIMITS.checkPartMs({ kind: 'storagebox', uploadLimitMbit: 20, usedBytes: 0 })).toBe(3_600_000);
    // In the house at 2 MiB/s: 1 TiB used, a hundredth is 10 995 116 277.76 bytes, 5 242.88 s.
    expect(LIMITS.checkPartMs({ kind: 'local', uploadLimitMbit: null, usedBytes: 1_099_511_627_776 })).toBe(3_600_000 + 5_242_880);
    // A limit in the house does not count (a NAS or a USB disk is not throttled by the limit of uploads).
    expect(LIMITS.checkPartMs({ kind: 'nas', uploadLimitMbit: 1, usedBytes: 1_099_511_627_776 })).toBe(3_600_000 + 5_242_880);
    // Over the internet without a limit: 2 MiB/s as well.
    expect(LIMITS.checkPartMs({ kind: 'onedrive', uploadLimitMbit: null, usedBytes: 1_099_511_627_776 })).toBe(3_600_000 + 5_242_880);
    // Over the internet with 20 Mbit/s: half of 2 500 000 B/s; 100 GB used, a part of 1 GB in 800 s.
    expect(LIMITS.checkPartMs({ kind: 'storagebox', uploadLimitMbit: 20, usedBytes: 100_000_000_000 })).toBe(3_600_000 + 800_000);
    // Rounded up to whole milliseconds: 1 byte at 2 MiB/s.
    expect(LIMITS.checkPartMs({ kind: 'usb', uploadLimitMbit: null, usedBytes: 100 })).toBe(3_600_001);
    // At most 24 hours: 10 TB at 1 Mbit/s would take far longer.
    expect(LIMITS.checkPartMs({ kind: 'sftp', uploadLimitMbit: 1, usedBytes: 10_000_000_000_000 })).toBe(86_400_000);
    const { checkPartMs } = LIMITS;
    expect(checkPartMs({ kind: 's3', uploadLimitMbit: null, usedBytes: null })).toBe(3_600_000);
  });

  it('uniformLimits gives its value for checkPartMs', () => {
    expect(uniformLimits(50).checkPartMs({ kind: 'sftp', uploadLimitMbit: 1, usedBytes: 10_000_000_000_000 })).toBe(50);
    expect(testLimits({}).checkPartMs).toBe(LIMITS.checkPartMs);
  });
});

describe('notification limits (Etappe 6)', () => {
  it('has the limits of the Telegram channel: the times of Home Assistant, and room for the short text', () => {
    expect({
      TELEGRAM_CONNECT_MS, TELEGRAM_TOTAL_MS, TELEGRAM_MAX_BODY_BYTES, TELEGRAM_MESSAGE_MAX, TELEGRAM_MAX_CHATS, TELEGRAM_CHAT_LABEL_MAX,
    }).toEqual({
      TELEGRAM_CONNECT_MS: 10_000, TELEGRAM_TOTAL_MS: 15_000, TELEGRAM_MAX_BODY_BYTES: 1_048_576, TELEGRAM_MESSAGE_MAX: 4000,
      TELEGRAM_MAX_CHATS: 20, TELEGRAM_CHAT_LABEL_MAX: 80,
    });
    expect(TELEGRAM_CONNECT_MS).toBe(HA_CONNECT_MS);
    expect(TELEGRAM_TOTAL_MS).toBe(HA_TOTAL_MS);
    // Telegram takes 4096 characters in one message; the short text of a message has at most HA_MESSAGE_MAX.
    expect(TELEGRAM_MESSAGE_MAX).toBeLessThanOrEqual(4096);
    expect(TELEGRAM_MESSAGE_MAX).toBeGreaterThan(HA_MESSAGE_MAX);
  });

  it('has the limits of the notifications and of the daily check', () => {
    expect({
      NOTIFY_EVAL_EVERY_MS, NOTIFY_CONFIRM_MS, NOTIFY_RUN_DEBOUNCE_MS, NOTIFY_BUNDLE_MAX_MS, NOTIFY_RETRY_OFFSETS_MS,
      NOTIFY_GIVE_UP_MS, NOTIFY_FAILING_WARN_MS, NOTIFY_TICK_MS, START_EVAL_DELAY_MS, SMTP_CONNECT_MS, SMTP_REPLY_MS,
      SMTP_TOTAL_MS, HA_CONNECT_MS, HA_TOTAL_MS, HA_MAX_BODY_BYTES, HA_MESSAGE_MAX, MESSAGE_MAX_NAMES, TARGET_DAILY_CHECK_MS,
      TARGET_RECHECK_MS, ALMOST_FULL_BELOW, ALMOST_FULL_CLEAR, SPACE_FRESH_MS, WEEKLY_DAY, WEEKLY_HOUR, WEEKLY_CATCH_UP_MS,
    }).toEqual({
      NOTIFY_EVAL_EVERY_MS: 600_000, NOTIFY_CONFIRM_MS: 600_000, NOTIFY_RUN_DEBOUNCE_MS: 5_000, NOTIFY_BUNDLE_MAX_MS: 1_800_000,
      NOTIFY_RETRY_OFFSETS_MS: [60_000, 180_000, 420_000, 900_000, 1_800_000],
      NOTIFY_GIVE_UP_MS: 1_800_000, NOTIFY_FAILING_WARN_MS: 86_400_000, NOTIFY_TICK_MS: 30_000, START_EVAL_DELAY_MS: 120_000,
      SMTP_CONNECT_MS: 15_000, SMTP_REPLY_MS: 30_000, SMTP_TOTAL_MS: 60_000, HA_CONNECT_MS: 10_000, HA_TOTAL_MS: 15_000,
      HA_MAX_BODY_BYTES: 1_048_576, HA_MESSAGE_MAX: 1000, MESSAGE_MAX_NAMES: 10, TARGET_DAILY_CHECK_MS: 90_000_000,
      TARGET_RECHECK_MS: 1_800_000, ALMOST_FULL_BELOW: 0.10, ALMOST_FULL_CLEAR: 0.11, SPACE_FRESH_MS: 691_200_000,
      WEEKLY_DAY: 1, WEEKLY_HOUR: 8, WEEKLY_CATCH_UP_MS: 86_400_000,
    });
    // 25 hours, 30 minutes, 8 days; the last offset is the give-up.
    expect(TARGET_DAILY_CHECK_MS).toBe(25 * 3_600_000);
    expect(SPACE_FRESH_MS).toBe(8 * 86_400_000);
    expect(NOTIFY_RETRY_OFFSETS_MS.at(-1)).toBe(NOTIFY_GIVE_UP_MS);
    // The texts of the messages load nothing of the server but types, so they keep their own copy of the number of names.
    expect(NAMES_SHOWN).toBe(MESSAGE_MAX_NAMES);
  });
});
