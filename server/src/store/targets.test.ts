import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scheduleOf } from '../schedule/next.ts';
import { AreaStore } from './areas.ts';
import { openDatabase } from './db.ts';
import { ItemStore } from './items.ts';
import { PairStore } from './pairs.ts';
import { VmStore } from './vms.ts';
import { SettingsStore } from './settings.ts';
import { compareRunOrder } from '../targets/kinds.ts';
import { MIGRATIONS } from './migrations.ts';
import { SCHEMA_VERSION } from './db.ts';
import { AlreadyAddedError, NameTakenError, TargetStore } from './targets.ts';
import { TargetKindStore } from './target-kinds.ts';

describe('TargetStore', () => {
  let dir: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  const t0 = new Date('2026-12-01T10:00:00.000Z');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'targets-'));
    db = openDatabase(dir);
    targets = new TargetStore(db, () => t0);
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const first = { name: 'Lokale Platte', kind: 'local' as const, location: '/mnt/a', repoId: 'r1' };

  it('reads signin and checkedAt and stores a sign-in', () => {
    const od = targets.add({
      name: 'OneDrive', kind: 'onedrive', repoId: 'r-od', signin: 'ok',
      settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' },
    });
    expect(od.signin).toBe('ok');
    expect(od.checkedAt).toBeNull();
    expect(od.settings).toEqual({ path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' });
    targets.setSpace(od.id, { freeBytes: 1, totalBytes: 2 }, '2026-12-02T10:00:00.000Z');
    expect(targets.get(od.id)!.checkedAt).toBe('2026-12-02T10:00:00.000Z');
    targets.setSignin(od.id, 'expired');
    expect(targets.get(od.id)!.signin).toBe('expired');
    expect(targets.add(first).signin).toBeNull();
    expect(() => db.prepare('update targets set signin = ? where id = ?').run('gone', od.id)).toThrow();
  });

  it('stores a Google Drive target with its folder only', () => {
    const gd = targets.add({
      name: 'Google Drive', kind: 'gdrive', repoId: 'r-gd', signin: 'ok', settings: { path: 'Unraid-Backup' },
    });
    expect(gd.location).toBe(`gdrive:${gd.id}`);
    expect(gd.settings).toEqual({ path: 'Unraid-Backup' });
    expect(gd.signin).toBe('ok');
    expect(targets.get(gd.id)).toMatchObject({ kind: 'gdrive', settings: { path: 'Unraid-Backup' }, signin: 'ok' });
  });

  it('keeps the schema at version 15', () => {
    expect(SCHEMA_VERSION).toBe(15);
    expect(MIGRATIONS.length).toBe(15);
  });

  describe('saving the settings, taking over, clean-up and checks (schema 11, Design 2.5, 2.7, 4.2, 5)', () => {
    const later = '2026-12-02T03:00:00.000Z';
    const fields = (id: string) => {
      const t = targets.get(id)!;
      return {
        appSettingsSavedAt: t.appSettingsSavedAt, appSettingsFailures: t.appSettingsFailures,
        appSettingsFailedSince: t.appSettingsFailedSince, emergencyKeyPending: t.emergencyKeyPending, takenOverAt: t.takenOverAt,
        takenOverBy: t.takenOverBy, takenFrom: t.takenFrom, takenFromAt: t.takenFromAt, takeBackPending: t.takeBackPending,
        otherWriterAt: t.otherWriterAt, otherWriterAck: t.otherWriterAck, pruneFailures: t.pruneFailures,
        pruneFailedSince: t.pruneFailedSince,
      };
    };
    const EMPTY = {
      appSettingsSavedAt: null, appSettingsFailures: 0, appSettingsFailedSince: null, emergencyKeyPending: false, takenOverAt: null,
      takenOverBy: null, takenFrom: null, takenFromAt: null, takeBackPending: false, otherWriterAt: null, otherWriterAck: null,
      pruneFailures: 0, pruneFailedSince: null,
    };

    it('get reads the columns of schema 11', () => {
      const t = targets.add(first);
      expect(fields(t.id)).toEqual(EMPTY);
      db.prepare(`update targets set app_settings_saved_at = 'a', app_settings_failures = 2, app_settings_failed_since = 'b',
                  emergency_key_pending = 1, taken_over_at = 'c', taken_over_by = 'd', taken_from = 'e', taken_from_at = 'f',
                  take_back_pending = 1, other_writer_at = 'g', other_writer_ack = 'h', prune_failures = 4,
                  prune_failed_since = 'i' where id = ?`).run(t.id);
      const full = {
        appSettingsSavedAt: 'a', appSettingsFailures: 2, appSettingsFailedSince: 'b', emergencyKeyPending: true, takenOverAt: 'c',
        takenOverBy: 'd', takenFrom: 'e', takenFromAt: 'f', takeBackPending: true, otherWriterAt: 'g', otherWriterAck: 'h',
        pruneFailures: 4, pruneFailedSince: 'i',
      };
      expect(fields(t.id)).toEqual(full);
      expect(targets.list()[0]).toMatchObject(full);
    });

    it('add makes the row in target_checks, remove deletes it', () => {
      const t = targets.add(first);
      const other = targets.add({ ...first, name: 'Zweite', location: '/mnt/b', repoId: 'r2' });
      expect(targets.check(t.id)).toEqual({
        targetId: t.id, percent: 5, nextGroup: 0, createdAt: t.createdAt, roundStartedAt: null, partsDone: 0,
        lastCompleteAt: null, result: null, resultAt: null, damage: null,
      });
      expect(targets.check(other.id)).toMatchObject({ targetId: other.id, createdAt: other.createdAt });
      expect(targets.check('gibt-es-nicht')).toBeNull();
      targets.remove(t.id);
      expect(targets.check(t.id)).toBeNull();
      expect(db.prepare('select target_id from target_checks').all()).toEqual([{ target_id: other.id }]);
      // A target refused by the database leaves no row behind.
      expect(() => targets.add({ name: 'Box', kind: 'sftp', location: '/mnt/x', repoId: 'r10', settings: box })).toThrow();
      expect(db.prepare('select count(*) as n from target_checks').get()).toEqual({ n: 1 });
    });

    it('appSettingsSaved and appSettingsFailed count and keep failed_since of the first', () => {
      const t = targets.add(first);
      targets.appSettingsFailed(t.id, '2026-12-02T03:00:00.000Z');
      targets.appSettingsFailed(t.id, '2026-12-03T03:00:00.000Z');
      expect(fields(t.id)).toMatchObject({ appSettingsSavedAt: null, appSettingsFailures: 2, appSettingsFailedSince: '2026-12-02T03:00:00.000Z' });
      targets.appSettingsSaved(t.id, '2026-12-04T03:00:00.000Z');
      expect(fields(t.id)).toMatchObject({ appSettingsSavedAt: '2026-12-04T03:00:00.000Z', appSettingsFailures: 0, appSettingsFailedSince: null });
      targets.appSettingsFailed(t.id, '2026-12-05T03:00:00.000Z');
      expect(fields(t.id)).toMatchObject({ appSettingsSavedAt: '2026-12-04T03:00:00.000Z', appSettingsFailures: 1, appSettingsFailedSince: '2026-12-05T03:00:00.000Z' });
      targets.setEmergencyKeyPending(t.id, true);
      expect(targets.get(t.id)!.emergencyKeyPending).toBe(true);
      targets.setEmergencyKeyPending(t.id, false);
      expect(targets.get(t.id)!.emergencyKeyPending).toBe(false);
      // An unknown target: nothing, no error.
      expect(() => {
        targets.appSettingsSaved('gibt-es-nicht', later);
        targets.appSettingsFailed('gibt-es-nicht', later);
        targets.setEmergencyKeyPending('gibt-es-nicht', true);
      }).not.toThrow();
    });

    it('takeBack only with taken_over_at: taken_from, pending, the others empty', () => {
      const t = targets.add(first);
      expect(targets.takeBack(t.id)).toBe(false);
      expect(fields(t.id)).toEqual(EMPTY);
      targets.setTakenFrom(t.id, 'inst-alt', '2026-12-01T12:00:00.000Z');
      targets.otherWriter(t.id, '2026-12-01T20:00:00.000Z');
      targets.ackOtherWriter(t.id);
      targets.takenOver(t.id, '2026-12-02T03:00:00.000Z', 'inst-neu');
      expect(fields(t.id)).toMatchObject({
        takenOverAt: '2026-12-02T03:00:00.000Z', takenOverBy: 'inst-neu', takenFrom: 'inst-alt', takenFromAt: '2026-12-01T12:00:00.000Z',
        otherWriterAt: '2026-12-01T20:00:00.000Z', otherWriterAck: '2026-12-01T20:00:00.000Z', takeBackPending: false,
      });
      expect(targets.takeBack(t.id)).toBe(true);
      expect(fields(t.id)).toEqual({
        ...EMPTY, takenFrom: 'inst-neu', takenFromAt: '2026-12-01T12:00:00.000Z', takeBackPending: true,
      });
      // Taken back already: nothing more to take back.
      expect(targets.takeBack(t.id)).toBe(false);
      expect(targets.takeBack('gibt-es-nicht')).toBe(false);
    });

    it('takenBack clears pending and sets taken_from_at', () => {
      const t = targets.add(first);
      targets.takenOver(t.id, '2026-12-02T03:00:00.000Z', 'inst-neu');
      targets.takeBack(t.id);
      targets.takenBack(t.id, '2026-12-03T03:00:00.000Z');
      expect(fields(t.id)).toEqual({ ...EMPTY, takenFrom: 'inst-neu', takenFromAt: '2026-12-03T03:00:00.000Z' });
      targets.setTakenFrom(t.id, null, null);
      expect(fields(t.id)).toEqual(EMPTY);
      expect(() => targets.takenBack('gibt-es-nicht', later)).not.toThrow();
    });

    it('otherWriter keeps the newest, ackOtherWriter only when unconfirmed', () => {
      const t = targets.add(first);
      expect(targets.ackOtherWriter(t.id)).toBe(false);
      targets.otherWriter(t.id, '2026-12-02T03:00:00.000Z');
      targets.otherWriter(t.id, '2026-12-01T03:00:00.000Z');
      expect(fields(t.id)).toMatchObject({ otherWriterAt: '2026-12-02T03:00:00.000Z', otherWriterAck: null });
      expect(targets.ackOtherWriter(t.id)).toBe(true);
      expect(fields(t.id)).toMatchObject({ otherWriterAt: '2026-12-02T03:00:00.000Z', otherWriterAck: '2026-12-02T03:00:00.000Z' });
      expect(targets.ackOtherWriter(t.id)).toBe(false);
      // The same state again changes nothing; a newer one is unconfirmed again.
      targets.otherWriter(t.id, '2026-12-02T03:00:00.000Z');
      expect(targets.ackOtherWriter(t.id)).toBe(false);
      targets.otherWriter(t.id, '2026-12-04T03:00:00.000Z');
      expect(fields(t.id)).toMatchObject({ otherWriterAt: '2026-12-04T03:00:00.000Z', otherWriterAck: '2026-12-02T03:00:00.000Z' });
      expect(targets.ackOtherWriter(t.id)).toBe(true);
      expect(fields(t.id).otherWriterAck).toBe('2026-12-04T03:00:00.000Z');
      expect(targets.ackOtherWriter('gibt-es-nicht')).toBe(false);
      expect(() => targets.otherWriter('gibt-es-nicht', later)).not.toThrow();
    });

    it('pruneFailed counts and keeps the first time, pruneSucceeded clears', () => {
      const t = targets.add(first);
      targets.pruneFailed(t.id, '2026-12-02T03:00:00.000Z');
      targets.pruneFailed(t.id, '2026-12-03T03:00:00.000Z');
      targets.pruneFailed(t.id, '2026-12-04T03:00:00.000Z');
      expect(fields(t.id)).toMatchObject({ pruneFailures: 3, pruneFailedSince: '2026-12-02T03:00:00.000Z' });
      targets.pruneSucceeded(t.id);
      expect(fields(t.id)).toMatchObject({ pruneFailures: 0, pruneFailedSince: null });
      expect(() => { targets.pruneFailed('gibt-es-nicht', later); targets.pruneSucceeded('gibt-es-nicht'); }).not.toThrow();
    });

    it('setCheckPercent changes the percent of a target that is there', () => {
      const t = targets.add(first);
      expect(targets.setCheckPercent(t.id, 20)).toBe(true);
      expect(targets.check(t.id)!.percent).toBe(20);
      expect(targets.setCheckPercent('gibt-es-nicht', 1)).toBe(false);
      expect(() => targets.setCheckPercent(t.id, 3 as 1)).toThrow();
      expect(targets.check(t.id)!.percent).toBe(20);
    });

    it('checkCompleted turns next_group by percent modulo 100 and closes the round', () => {
      const t = targets.add(first);
      targets.setCheckPercent(t.id, 20);
      db.prepare('update target_checks set next_group = 90, damage = ? where target_id = ?')
        .run(JSON.stringify({ errors: 1, brokenPacks: 1, repairIndex: false }), t.id);
      targets.beginCheckRound(t.id, '2026-12-02T03:00:00.000Z');
      for (let k = 0; k < 20; k++) targets.checkPartDone(t.id);
      expect(targets.check(t.id)).toMatchObject({ roundStartedAt: '2026-12-02T03:00:00.000Z', partsDone: 20 });
      targets.checkCompleted(t.id, '2026-12-02T05:00:00.000Z');
      expect(targets.check(t.id)).toEqual({
        targetId: t.id, percent: 20, nextGroup: 10, createdAt: t.createdAt, roundStartedAt: null, partsDone: 0,
        lastCompleteAt: '2026-12-02T03:00:00.000Z', result: 'ok', resultAt: '2026-12-02T05:00:00.000Z', damage: null,
      });
      // The next round goes on from group 10.
      targets.beginCheckRound(t.id, '2026-12-20T03:00:00.000Z');
      targets.checkCompleted(t.id, '2026-12-20T04:00:00.000Z');
      expect(targets.check(t.id)).toMatchObject({ nextGroup: 30, lastCompleteAt: '2026-12-20T03:00:00.000Z' });
      expect(() => { targets.checkPartDone('gibt-es-nicht'); targets.checkCompleted('gibt-es-nicht', later); }).not.toThrow();
    });

    it('checkDamaged closes the round and keeps next_group', () => {
      const t = targets.add(first);
      db.prepare('update target_checks set next_group = 42 where target_id = ?').run(t.id);
      targets.beginCheckRound(t.id, '2026-12-02T03:00:00.000Z');
      targets.checkPartDone(t.id);
      targets.checkDamaged(t.id, '2026-12-02T04:00:00.000Z', { errors: 3, brokenPacks: 2, repairIndex: true });
      expect(targets.check(t.id)).toEqual({
        targetId: t.id, percent: 5, nextGroup: 42, createdAt: t.createdAt, roundStartedAt: null, partsDone: 0,
        lastCompleteAt: null, result: 'damaged', resultAt: '2026-12-02T04:00:00.000Z',
        damage: { errors: 3, brokenPacks: 2, repairIndex: true },
      });
      // Only numbers and a truth value are stored, never text of restic.
      expect(db.prepare('select damage from target_checks where target_id = ?').get(t.id))
        .toEqual({ damage: '{"errors":3,"brokenPacks":2,"repairIndex":true}' });
      expect(() => targets.checkDamaged('gibt-es-nicht', later, { errors: 1, brokenPacks: 0, repairIndex: false })).not.toThrow();
    });

    it('beginCheckRound does not restart an open round', () => {
      const t = targets.add(first);
      targets.beginCheckRound(t.id, '2026-12-02T03:00:00.000Z');
      targets.checkPartDone(t.id);
      targets.checkPartDone(t.id);
      targets.beginCheckRound(t.id, '2026-12-03T03:00:00.000Z');
      expect(targets.check(t.id)).toMatchObject({ roundStartedAt: '2026-12-02T03:00:00.000Z', partsDone: 2 });
      expect(() => targets.beginCheckRound('gibt-es-nicht', later)).not.toThrow();
    });

    it('check gives damage null for unreadable text', () => {
      const t = targets.add(first);
      for (const text of ['x{', '"text"', '{"errors":"viele","brokenPacks":1,"repairIndex":true}', '{"errors":1}', 'null', '[]']) {
        db.prepare('update target_checks set damage = ? where target_id = ?').run(text, t.id);
        expect(targets.check(t.id)!.damage, text).toBeNull();
      }
    });
  });

  describe('reachability and space (schema 10, Design 5.2, 5.3, N4)', () => {
    const remote = { host: 'box.invalid', port: 23, user: 'u1', path: 'backup', auth: 'key' as const };
    const reach = (id: string) => {
      const { lastCheckAt, unreachableSince, unreachableChecks, reachProblem } = targets.get(id)!;
      return { lastCheckAt, unreachableSince, unreachableChecks, reachProblem };
    };
    const space = (id: string) => {
      const { freeBytes, totalBytes, checkedAt } = targets.get(id)!;
      return { freeBytes, totalBytes, checkedAt };
    };

    it('get reads free, total and the new columns', () => {
      const t = targets.add({ name: 'Box', kind: 'storagebox', repoId: 'r-box', settings: remote });
      expect(space(t.id)).toEqual({ freeBytes: null, totalBytes: null, checkedAt: null });
      expect(reach(t.id)).toEqual({ lastCheckAt: null, unreachableSince: null, unreachableChecks: 0, reachProblem: null });
      db.prepare(`update targets set free_bytes = 5, total_bytes = 10, checked_at = 'c', last_check_at = 'l',
                  unreachable_since = 's', unreachable_checks = 3, reach_problem = 'auth' where id = ?`).run(t.id);
      expect(space(t.id)).toEqual({ freeBytes: 5, totalBytes: 10, checkedAt: 'c' });
      expect(reach(t.id)).toEqual({ lastCheckAt: 'l', unreachableSince: 's', unreachableChecks: 3, reachProblem: 'auth' });
      expect(targets.list()[0]).toMatchObject({ freeBytes: 5, totalBytes: 10, lastCheckAt: 'l', reachProblem: 'auth' });
    });

    it('recordCheck reachable clears the problem and writes the space only when both are known', () => {
      const t = targets.add({ name: 'Box', kind: 'storagebox', repoId: 'r-box', settings: remote });
      targets.recordCheck(t.id, { kind: 'unreachable' }, '2026-12-02T10:00:00.000Z');
      targets.recordCheck(t.id, { kind: 'reachable', freeBytes: 5, totalBytes: null }, '2026-12-02T11:00:00.000Z');
      expect(reach(t.id)).toEqual({
        lastCheckAt: '2026-12-02T11:00:00.000Z', unreachableSince: null, unreachableChecks: 0, reachProblem: null,
      });
      expect(space(t.id)).toEqual({ freeBytes: null, totalBytes: null, checkedAt: null });
      targets.recordCheck(t.id, { kind: 'reachable', freeBytes: null, totalBytes: 10 }, '2026-12-02T11:30:00.000Z');
      expect(space(t.id)).toEqual({ freeBytes: null, totalBytes: null, checkedAt: null });
      targets.recordCheck(t.id, { kind: 'reachable', freeBytes: 5, totalBytes: 10 }, '2026-12-02T12:00:00.000Z');
      expect(space(t.id)).toEqual({ freeBytes: 5, totalBytes: 10, checkedAt: '2026-12-02T12:00:00.000Z' });
      expect(reach(t.id).lastCheckAt).toBe('2026-12-02T12:00:00.000Z');
      // Unknown space later keeps the space read before.
      targets.recordCheck(t.id, { kind: 'reachable', freeBytes: null, totalBytes: null }, '2026-12-02T13:00:00.000Z');
      expect(space(t.id)).toEqual({ freeBytes: 5, totalBytes: 10, checkedAt: '2026-12-02T12:00:00.000Z' });
    });

    it('recordCheck refused sets the problem at once', () => {
      const t = targets.add({ name: 'Box', kind: 'storagebox', repoId: 'r-box', settings: remote });
      targets.recordCheck(t.id, { kind: 'unreachable' }, '2026-12-02T10:00:00.000Z');
      for (const problem of ['auth', 's3', 'host_key'] as const) {
        targets.recordCheck(t.id, { kind: 'refused', problem }, '2026-12-02T11:00:00.000Z');
        expect(reach(t.id)).toEqual({
          lastCheckAt: '2026-12-02T11:00:00.000Z', unreachableSince: null, unreachableChecks: 0, reachProblem: problem,
        });
      }
      // A NAS or PC that refuses the login is refused as well (Design 5.2a).
      const nas = targets.add({
        name: 'NAS', kind: 'nas', repoId: 'r-nas', settings: { host: 'nas.invalid', port: 445, share: 's', user: 'u', path: '' },
      });
      targets.recordCheck(nas.id, { kind: 'refused', problem: 'auth' }, '2026-12-02T11:00:00.000Z');
      expect(reach(nas.id).reachProblem).toBe('auth');
    });

    it('recordCheck unreachable counts and keeps the first time', () => {
      const t = targets.add({ name: 'Box', kind: 'storagebox', repoId: 'r-box', settings: remote });
      targets.recordCheck(t.id, { kind: 'unreachable' }, '2026-12-02T10:00:00.000Z');
      expect(reach(t.id)).toEqual({
        lastCheckAt: '2026-12-02T10:00:00.000Z', unreachableSince: '2026-12-02T10:00:00.000Z', unreachableChecks: 1,
        reachProblem: 'unreachable',
      });
      targets.recordCheck(t.id, { kind: 'unreachable' }, '2026-12-02T10:30:00.000Z');
      expect(reach(t.id)).toEqual({
        lastCheckAt: '2026-12-02T10:30:00.000Z', unreachableSince: '2026-12-02T10:00:00.000Z', unreachableChecks: 2,
        reachProblem: 'unreachable',
      });
      // After a refusal the count starts anew.
      targets.recordCheck(t.id, { kind: 'refused', problem: 'auth' }, '2026-12-02T11:00:00.000Z');
      targets.recordCheck(t.id, { kind: 'unreachable' }, '2026-12-02T12:00:00.000Z');
      expect(reach(t.id)).toEqual({
        lastCheckAt: '2026-12-02T12:00:00.000Z', unreachableSince: '2026-12-02T12:00:00.000Z', unreachableChecks: 1,
        reachProblem: 'unreachable',
      });
      // An unknown target: nothing, no error.
      expect(() => targets.recordCheck('gibt-es-nicht', { kind: 'unreachable' }, '2026-12-02T12:00:00.000Z')).not.toThrow();
    });

    it('recordCheck unreachable at a usb disk or a nas only notes the time', () => {
      const usb = targets.add({ name: 'USB', kind: 'usb', location: '/mnt/disks/usb/backup', repoId: 'r-usb' });
      const nas = targets.add({
        name: 'NAS', kind: 'nas', repoId: 'r-nas', settings: { host: 'nas.invalid', port: 445, share: 's', user: 'u', path: '' },
      });
      for (const t of [usb, nas]) {
        targets.recordCheck(t.id, { kind: 'unreachable' }, '2026-12-02T10:00:00.000Z');
        targets.recordCheck(t.id, { kind: 'unreachable' }, '2026-12-02T11:00:00.000Z');
        expect(reach(t.id)).toEqual({
          lastCheckAt: '2026-12-02T11:00:00.000Z', unreachableSince: null, unreachableChecks: 0, reachProblem: null,
        });
      }
    });

    it('recordCheck own_reason only notes the time', () => {
      const t = targets.add({ name: 'Box', kind: 'storagebox', repoId: 'r-box', settings: remote });
      targets.recordCheck(t.id, { kind: 'unreachable' }, '2026-12-02T10:00:00.000Z');
      targets.recordCheck(t.id, { kind: 'own_reason' }, '2026-12-02T11:00:00.000Z');
      expect(reach(t.id)).toEqual({
        lastCheckAt: '2026-12-02T11:00:00.000Z', unreachableSince: '2026-12-02T10:00:00.000Z', unreachableChecks: 1,
        reachProblem: 'unreachable',
      });
      expect(space(t.id)).toEqual({ freeBytes: null, totalBytes: null, checkedAt: null });
    });
  });

  describe('chunker polynomial (schema 9)', () => {
    it('chunkerPolynomial is null until set', () => {
      const t = targets.add(first);
      expect(targets.chunkerPolynomial(t.id)).toBeNull();
      expect(targets.chunkerPolynomial('gibt-es-nicht')).toBeNull();
    });

    it('setChunkerPolynomial stores lower hex and refuses anything else', () => {
      const t = targets.add(first);
      targets.setChunkerPolynomial(t.id, '2438eaeab5161b');
      expect(targets.chunkerPolynomial(t.id)).toBe('2438eaeab5161b');
      for (const bad of ['', 'XYZ', '2438EAEA', 'a'.repeat(65)]) {
        expect(() => targets.setChunkerPolynomial(t.id, bad)).toThrow(TypeError);
      }
      expect(targets.chunkerPolynomial(t.id)).toBe('2438eaeab5161b');
      const other = targets.add({ ...first, name: 'Zweite', location: '/mnt/b', repoId: 'r2' });
      expect(() => targets.setChunkerPolynomial(other.id, '')).toThrow(TypeError);
      expect(targets.chunkerPolynomial(other.id)).toBeNull();
    });

    it('setChunkerPolynomial of an unknown target does nothing', () => {
      const t = targets.add(first);
      expect(() => targets.setChunkerPolynomial('gibt-es-nicht', 'abc123')).not.toThrow();
      expect(targets.chunkerPolynomial('gibt-es-nicht')).toBeNull();
      expect(targets.chunkerPolynomial(t.id)).toBeNull();
      expect(db.prepare('select count(*) as n from targets where chunker_polynomial is not null').get()).toEqual({ n: 0 });
    });

    it('an existing target keeps every field when its polynomial is set', () => {
      const t = targets.add(first);
      const before = targets.get(t.id);
      targets.setChunkerPolynomial(t.id, '2438eaeab5161b');
      expect(targets.get(t.id)).toEqual(before);
    });
  });

  describe('missedAt of a USB-Platte (schema 6)', () => {
    const disk = { name: 'USB-Platte', kind: 'usb' as const, location: '/mnt/disks/usb/backup', repoId: 'r-usb' };

    it('starts empty', () => {
      expect(targets.add(disk).missedAt).toBeNull();
    });

    it('keeps the first time it was missed: a time is written only while the column is empty', () => {
      const t = targets.add(disk);
      targets.setMissedAt(t.id, '2026-12-01T02:00:00.000Z');
      targets.setMissedAt(t.id, '2026-12-02T02:00:00.000Z');
      expect(targets.get(t.id)!.missedAt).toBe('2026-12-01T02:00:00.000Z');
    });

    it('is emptied by null, and a later miss starts afresh', () => {
      const t = targets.add(disk);
      targets.setMissedAt(t.id, '2026-12-01T02:00:00.000Z');
      targets.setMissedAt(t.id, null);
      expect(targets.get(t.id)!.missedAt).toBeNull();
      targets.setMissedAt(t.id, '2026-12-05T02:00:00.000Z');
      expect(targets.get(t.id)!.missedAt).toBe('2026-12-05T02:00:00.000Z');
    });

    it('changes no other target', () => {
      const t = targets.add(disk);
      const other = targets.add(first);
      targets.setMissedAt(t.id, '2026-12-01T02:00:00.000Z');
      expect(targets.get(other.id)!.missedAt).toBeNull();
    });

    // Etappe 9 (Design 4 „USB-Platte", E9-6, R5): the kinds whose run by schedule missed the disk.
    const T1 = '2026-12-01T02:00:00.000Z';
    const T2 = '2026-12-02T03:00:00.000Z';
    const stored = (id: string) => db.prepare('select missed_at, missed_areas from targets where id = ?').get(id);

    it('setMissedAt: a first miss stores its areas; a second adds; all three are null', () => {
      const id = targets.add(disk).id;
      expect(targets.missedAreas(id)).toBeNull();
      targets.setMissedAt(id, T1, ['vms']); expect(targets.missedAreas(id)).toEqual(['vms']);
      targets.setMissedAt(id, T2, ['folders']); expect(targets.missedAreas(id)).toEqual(['folders', 'vms']);
      expect(targets.get(id)!.missedAt).toBe(T1);
      expect(stored(id)).toEqual({ missed_at: T1, missed_areas: '["folders","vms"]' });
      targets.setMissedAt(id, T2, ['vms', 'docker']);
      expect(stored(id)).toEqual({ missed_at: T1, missed_areas: null });
      expect(targets.missedAreas(id)).toBeNull();
      // A first miss of all three stores no list; one of some kinds stores them in the order folders, docker, vms, each once.
      const other = targets.add({ ...disk, name: 'USB-Zwei', location: '/mnt/disks/zwei/backup', repoId: 'r-usb-2' }).id;
      targets.setMissedAt(other, T1, ['vms', 'docker', 'folders']);
      expect(stored(other)).toEqual({ missed_at: T1, missed_areas: null });
      targets.setMissedAt(other, null, ['folders', 'docker', 'vms']);
      targets.setMissedAt(other, T2, ['vms', 'folders', 'vms']);
      expect(stored(other)).toEqual({ missed_at: T2, missed_areas: '["folders","vms"]' });
      // An unknown target: nothing, no error.
      targets.setMissedAt('gibt-es-nicht', T1, ['vms']);
      expect(targets.missedAreas('gibt-es-nicht')).toBeNull();
    });

    it('setMissedAt null takes only its areas out; missed_at goes when none is left (R5)', () => {
      const id = targets.add(disk).id;
      targets.setMissedAt(id, T1, ['folders', 'vms']); targets.setMissedAt(id, null, ['folders']);
      expect(targets.missedAreas(id)).toEqual(['vms']); expect(targets.get(id)!.missedAt).toBe(T1);
      // A kind that was not missed changes nothing.
      targets.setMissedAt(id, null, ['docker']);
      expect(targets.missedAreas(id)).toEqual(['vms']); expect(targets.get(id)!.missedAt).toBe(T1);
      targets.setMissedAt(id, null, ['vms']); expect(targets.get(id)!.missedAt).toBeNull(); expect(targets.missedAreas(id)).toBeNull();
      expect(stored(id)).toEqual({ missed_at: null, missed_areas: null });
      // Nothing missed: null changes nothing.
      targets.setMissedAt(id, null, ['folders']);
      expect(stored(id)).toEqual({ missed_at: null, missed_areas: null });
    });

    it('a disk missed before the update (missed_areas null) counts all three; null minus folders leaves docker and vms', () => {
      const id = targets.add(disk).id;
      // As schema 13 leaves a disk missed before the update.
      db.prepare('update targets set missed_at = ?, missed_areas = null where id = ?').run(T1, id);
      expect(targets.missedAreas(id)).toBeNull();
      targets.setMissedAt(id, null, ['folders']);
      expect(targets.missedAreas(id)).toEqual(['docker', 'vms']);
      expect(targets.get(id)!.missedAt).toBe(T1);
      // A further miss of a kind already missed keeps the list and the first time.
      targets.setMissedAt(id, T2, ['vms']);
      expect(stored(id)).toEqual({ missed_at: T1, missed_areas: '["docker","vms"]' });
      targets.setMissedAt(id, null, ['docker', 'vms']);
      expect(stored(id)).toEqual({ missed_at: null, missed_areas: null });
    });

    it('damaged JSON in missed_areas reads as null', () => {
      const id = targets.add(disk).id;
      for (const text of ['x{', '"vms"', '{}', '[]', '["kaputt"]', '[1]', 'null']) {
        db.prepare('update targets set missed_at = ?, missed_areas = ? where id = ?').run(T1, text, id);
        expect(targets.missedAreas(id), text).toBeNull();
      }
      // Read as all three: taking one out leaves the other two.
      db.prepare('update targets set missed_areas = ? where id = ?').run('x{', id);
      targets.setMissedAt(id, null, ['vms']);
      expect(targets.missedAreas(id)).toEqual(['folders', 'docker']);
      // A list with a kind twice or out of order is read in the order folders, docker, vms, each once.
      db.prepare('update targets set missed_areas = ? where id = ?').run('["vms","folders","vms"]', id);
      expect(targets.missedAreas(id)).toEqual(['folders', 'vms']);
    });
  });

  it('remove deletes the rows of target_kinds in the same savepoint', () => {
    const t = targets.add(first);
    const other = targets.add({ ...first, name: 'Zweite', location: '/mnt/b', repoId: 'r2' });
    const kinds = new TargetKindStore(db);
    kinds.set(t.id, 'docker', { schedule: { kind: 'daily', time: '04:00' } }, '2026-12-02T03:00:00.000Z');
    kinds.set(t.id, 'vms', { retention: { daily: 1, weekly: 1, monthly: 1 } });
    kinds.set(other.id, 'docker', { retention: { daily: 2, weekly: 2, monthly: 2 } });
    // A remove that fails half way leaves the rows of target_kinds too.
    db.exec(`create trigger stop_target_checks before delete on target_checks begin select raise(abort, 'test'); end`);
    expect(() => targets.remove(t.id)).toThrow();
    expect(kinds.list(t.id).map((row) => row.kind)).toEqual(['docker', 'vms']);
    expect(targets.get(t.id)).not.toBeNull();
    db.exec('drop trigger stop_target_checks');
    targets.remove(t.id);
    expect(kinds.list(t.id)).toEqual([]);
    expect(db.prepare('select target_id, kind from target_kinds').all()).toEqual([{ target_id: other.id, kind: 'docker' }]);
  });

  it('starts empty and knows no id', () => {
    expect(targets.list()).toEqual([]);
    expect(targets.get('nope')).toBeNull();
  });

  it('adds a target and reads it back', () => {
    const t = targets.add(first);
    expect(t).toEqual({
      id: expect.any(String), ...first, createdAt: '2026-12-01T10:00:00.000Z', usedBytes: null, lastPrunedAt: null, expectedStates: null,
      settings: {}, chunkerFrom: null, uploadLimitMbit: null, schedule: null, nextDueAt: null, lastScheduledAt: null,
      retention: { daily: 7, weekly: 4, monthly: 12 }, signin: null, checkedAt: null, missedAt: null,
      freeBytes: null, totalBytes: null, lastCheckAt: null, unreachableSince: null, unreachableChecks: 0, reachProblem: null,
      appSettingsSavedAt: null, appSettingsFailures: 0, appSettingsFailedSince: null, emergencyKeyPending: false, takenOverAt: null,
      takenOverBy: null, takenFrom: null, takenFromAt: null, takeBackPending: false, otherWriterAt: null, otherWriterAck: null,
      pruneFailures: 0, pruneFailedSince: null,
    });
    expect(targets.get(t.id)).toEqual(t);
    expect(targets.list()).toEqual([t]);
  });

  it('lists targets in the order they were added', () => {
    const a = targets.add(first);
    const b = targets.add({ name: 'B', kind: 'local', location: '/mnt/b', repoId: 'r2' });
    const c = targets.add({ name: 'A', kind: 'local', location: '/mnt/c', repoId: 'r3' });
    expect(targets.list().map((t) => t.id)).toEqual([a.id, b.id, c.id]);
  });

  describe('creation times', () => {
    const more = (n: number) => ({ name: `Platte ${n}`, kind: 'local' as const, location: `/mnt/p${n}`, repoId: `r${n}` });

    it('gives targets added in the same instant strictly rising times, in the order they were added', () => {
      // Ids that sort against the order of adding: with equal times the id would decide.
      const a = targets.add({ ...more(1), id: 'z-id' });
      const b = targets.add({ ...more(2), id: 'm-id' });
      const c = targets.add({ ...more(3), id: 'a-id' });
      expect(a.createdAt).toBe('2026-12-01T10:00:00.000Z');
      expect(b.createdAt).toBe('2026-12-01T10:00:00.001Z');
      expect(c.createdAt).toBe('2026-12-01T10:00:00.002Z');
      expect(targets.list().map((t) => t.id)).toEqual(['z-id', 'm-id', 'a-id']);
      expect([c, a, b].sort(compareRunOrder).map((t) => t.id)).toEqual(['z-id', 'm-id', 'a-id']);
    });

    it('keeps a later target later when the clock jumps back', () => {
      let now = new Date('2026-12-01T10:00:00.000Z');
      const jumping = new TargetStore(db, () => now);
      const a = jumping.add(more(1));
      now = new Date('2026-12-01T09:00:00.000Z');
      const b = jumping.add(more(2));
      expect(b.createdAt).toBe('2026-12-01T10:00:00.001Z');
      expect(b.createdAt > a.createdAt).toBe(true);
    });

    it('stores the time of the clock as it is while the clock advances', () => {
      let now = new Date('2026-12-01T10:00:00.000Z');
      const advancing = new TargetStore(db, () => now);
      const a = advancing.add(more(1));
      now = new Date('2026-12-01T10:00:00.001Z');
      const b = advancing.add(more(2));
      now = new Date('2026-12-01T12:30:00.500Z');
      const c = advancing.add(more(3));
      expect([a.createdAt, b.createdAt, c.createdAt]).toEqual(['2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.001Z', '2026-12-01T12:30:00.500Z']);
    });
  });

  it('refuses a second target with the same name, place or id', () => {
    targets.add(first);
    expect(() => targets.add({ name: 'lokale platte', kind: 'local', location: '/mnt/b', repoId: 'r2' })).toThrow(NameTakenError);
    expect(() => targets.add({ name: 'Zwei', kind: 'local', location: '/mnt/a', repoId: 'r2' })).toThrow(AlreadyAddedError);
    expect(() => targets.add({ name: 'Drei', kind: 'local', location: '/mnt/c', repoId: 'r1' })).toThrow(AlreadyAddedError);
    expect(targets.list()).toHaveLength(1);
  });

  it('compares names without regard to case, umlauts included', () => {
    targets.add({ name: 'Äpfel', kind: 'local', location: '/mnt/a', repoId: 'r1' });
    expect(() => targets.add({ name: 'äpfel', kind: 'local', location: '/mnt/b', repoId: 'r2' })).toThrow(NameTakenError);
  });

  it.each([
    ['Stra\u00dfe', 'STRASSE'],
    ['u\u0308ber', '\u00dcBER'],
    ['Gro\u1e9e', 'gross'],
    ['Ziel', 'ziel'],
  ])('treats %j and %j as one name', (first, second) => {
    targets.add({ name: first, kind: 'local', location: '/mnt/a', repoId: 'r1' });
    expect(() => targets.add({ name: second, kind: 'local', location: '/mnt/b', repoId: 'r2' })).toThrow(NameTakenError);
  });

  it('compares places exactly, case counts', () => {
    targets.add(first);
    expect(() => targets.add({ name: 'Zwei', kind: 'local', location: '/mnt/A', repoId: 'r2' })).not.toThrow();
  });

  it('does not turn other database errors into a named error', () => {
    // kind outside the check constraint: the store has no conflict, the database refuses
    const bad = { ...first, kind: 'cloud' as unknown as 'local' };
    let error: unknown;
    try { targets.add(bad); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AlreadyAddedError);
    expect(error).not.toBeInstanceOf(NameTakenError);
  });

  it('sets the used bytes', () => {
    const t = targets.add(first);
    targets.setUsedBytes(t.id, 12345);
    expect(targets.get(t.id)!.usedBytes).toBe(12345);
  });

  it('remembers when the target was last cleaned up', () => {
    const t = targets.add(first);
    expect(t.lastPrunedAt).toBeNull();
    targets.setLastPrunedAt(t.id, '2026-12-01T02:05:00.000Z');
    expect(targets.get(t.id)!.lastPrunedAt).toBe('2026-12-01T02:05:00.000Z');
    expect(targets.list().map((x) => x.lastPrunedAt)).toEqual(['2026-12-01T02:05:00.000Z']);
  });

  it('remembers how many states the target should hold', () => {
    const t = targets.add(first);
    const other = targets.add({ name: 'B', kind: 'local', location: '/mnt/b', repoId: 'r2' });
    targets.setExpectedStates(t.id, 10);
    expect(targets.get(t.id)!.expectedStates).toBe(10);
    targets.addExpectedStates(t.id, 2);
    targets.addExpectedStates(t.id, -3);
    expect(targets.get(t.id)!.expectedStates).toBe(9);
    targets.setExpectedStates(t.id, 0);
    expect(targets.get(t.id)!.expectedStates).toBe(0);
    expect(targets.get(other.id)!.expectedStates).toBeNull();
  });

  it('adds nothing to a number it does not know, and never stores less than 0', () => {
    const t = targets.add(first);
    targets.addExpectedStates(t.id, 1);
    targets.addExpectedStates(t.id, -1);
    expect(targets.get(t.id)!.expectedStates).toBeNull();
    targets.setExpectedStates(t.id, 2);
    targets.addExpectedStates(t.id, -5);
    expect(targets.get(t.id)!.expectedStates).toBe(0);
  });

  it('removes a target and frees its name, place and id', () => {
    const t = targets.add(first);
    targets.remove(t.id);
    expect(targets.get(t.id)).toBeNull();
    expect(() => targets.add(first)).not.toThrow();
  });

  const box = { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' } as const;

  it('makes the location of a remote target from its id', () => {
    const t = targets.add({ name: 'Box', kind: 'storagebox', repoId: 'r9', settings: box, uploadLimitMbit: 10 });
    expect(t).toMatchObject({ kind: 'storagebox', location: `storagebox:${t.id}`, settings: box, uploadLimitMbit: 10, chunkerFrom: null });
    expect(targets.get(t.id)).toEqual(t);
    // A path given for a remote target: the database refuses it.
    expect(() => targets.add({ name: 'Box 2', kind: 'sftp', location: '/mnt/x', repoId: 'r10', settings: box })).toThrow('CHECK constraint failed');
    expect(targets.list()).toHaveLength(1);
  });

  it('takes a given id', () => {
    const t = targets.add({ id: 'gegeben', name: 'Box', kind: 'storagebox', repoId: 'r9', settings: box, chunkerFrom: 'other' });
    expect(t).toMatchObject({ id: 'gegeben', location: 'storagebox:gegeben', chunkerFrom: 'other' });
    expect(targets.add({ id: 'lokal', ...first }).id).toBe('lokal');
  });

  it('refuses a local target without a path', () => {
    expect(() => targets.add({ name: 'Platte', kind: 'local', repoId: 'r1' })).toThrow(TypeError);
    expect(() => targets.add({ name: 'Stick', kind: 'usb', repoId: 'r2' })).toThrow(TypeError);
    expect(targets.list()).toEqual([]);
  });

  it('new targets keep 7/4/12 and follow the overall schedule', () => {
    const t = targets.add(first);
    expect(t).toMatchObject({ retention: { daily: 7, weekly: 4, monthly: 12 }, schedule: null, nextDueAt: null, lastScheduledAt: null });
    targets.setRetention(t.id, { daily: 14, weekly: 8, monthly: 0 });
    targets.setSchedule(t.id, { kind: 'daily', time: '04:30' }, '2026-12-02T03:30:00.000Z');
    expect(targets.get(t.id)).toMatchObject({
      retention: { daily: 14, weekly: 8, monthly: 0 }, schedule: { kind: 'daily', time: '04:30' }, nextDueAt: '2026-12-02T03:30:00.000Z',
    });
    targets.setSchedule(t.id, null, null);
    expect(targets.get(t.id)).toMatchObject({ schedule: null, nextDueAt: null });
  });

  it('stores the upload limit, the settings and the free space', () => {
    const t = targets.add({ name: 'Box', kind: 'storagebox', repoId: 'r9', settings: box });
    targets.setUploadLimit(t.id, 50);
    expect(targets.get(t.id)!.uploadLimitMbit).toBe(50);
    targets.setUploadLimit(t.id, null);
    expect(targets.get(t.id)!.uploadLimitMbit).toBeNull();
    expect(() => targets.setUploadLimit(t.id, 10_001)).toThrow('CHECK constraint failed');
    targets.setSettings(t.id, { ...box, auth: 'password' });
    expect(targets.get(t.id)!.settings).toEqual({ ...box, auth: 'password' });
    targets.setSpace(t.id, { freeBytes: 5, totalBytes: 10 }, '2026-12-01T10:00:00.000Z');
    expect(db.prepare('select free_bytes, total_bytes, checked_at from targets where id = ?').get(t.id))
      .toEqual({ free_bytes: 5, total_bytes: 10, checked_at: '2026-12-01T10:00:00.000Z' });
  });

  it('remove takes the pairs and the default lists along', () => {
    const t = targets.add(first);
    const other = targets.add({ name: 'B', kind: 'local', location: '/mnt/b', repoId: 'r2' });
    const areas = new AreaStore(db);
    areas.setDefaultTargets('folders', [other.id, t.id]);
    const item = new ItemStore(db).addFolder('/mnt/user/Dokumente', [], [t.id, other.id]);
    const pairs = new PairStore(db);
    pairs.ensure(item.id, t.id);
    pairs.ensure(item.id, other.id);
    targets.remove(t.id);
    expect(targets.get(t.id)).toBeNull();
    expect(pairs.get(item.id, t.id)).toBeNull();
    expect(pairs.get(item.id, other.id)).not.toBeNull();
    expect(db.prepare("select target_ids from areas where kind = 'folders'").get()).toEqual({ target_ids: JSON.stringify([other.id]) });
    expect(areas.defaultTargets('folders')).toEqual([other.id]);
  });

  it('returns an unreadable schedule as text', () => {
    const t = targets.add(first);
    db.prepare("update targets set schedule = 'x{' where id = ?").run(t.id);
    expect(targets.get(t.id)!.schedule).toBe('x{');
    expect(scheduleOf(targets.get(t.id)!.schedule)).toBeNull();
  });

  it('setDue changes only what it names', () => {
    const t = targets.add(first);
    targets.setDue(t.id, { nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:00.000Z' });
    targets.setDue(t.id, { nextDueAt: '2026-12-03T02:00:00.000Z' });
    expect(targets.get(t.id)).toMatchObject({ nextDueAt: '2026-12-03T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:00.000Z' });
    targets.setDue(t.id, { lastScheduledAt: null });
    expect(targets.get(t.id)).toMatchObject({ nextDueAt: '2026-12-03T02:00:00.000Z', lastScheduledAt: null });
    targets.setDue(t.id, {});
    expect(targets.get(t.id)).toMatchObject({ nextDueAt: '2026-12-03T02:00:00.000Z', lastScheduledAt: null });
  });

  it('knows whether a folder ticks a target, also among several', () => {
    const a = targets.add(first);
    const b = targets.add({ ...first, name: 'Zweite', location: '/mnt/b', repoId: 'r2' });
    const items = new ItemStore(db);
    expect([targets.isTicked(a.id), targets.isTicked(b.id)]).toEqual([false, false]);
    const item = items.addFolder('/mnt/user/Fotos', [], [a.id, b.id]);
    expect([targets.isTicked(a.id), targets.isTicked(b.id)]).toEqual([true, true]);
    items.update(item.id, { targetIds: [b.id] });
    expect([targets.isTicked(a.id), targets.isTicked(b.id)]).toEqual([false, true]);
    // An id that merely contains another is not that target.
    expect(targets.isTicked(b.id + '0')).toBe(false);
  });

  it('targets: a target ticked only by a VM is in use', () => {
    const a = targets.add(first);
    const items = new ItemStore(db);
    const entry = new VmStore(db, items, new AreaStore(db), new SettingsStore(db)).ensureItem('0a1b2c3d-0000-4000-8000-000000000001', 'windows');
    expect(targets.isTicked(a.id)).toBe(false);
    items.update(entry.id, { targetIds: [a.id] });
    expect(targets.isTicked(a.id)).toBe(true);
  });

  it('setDefaultSchedule saves the schedule and moves the due time of the targets that follow it only', () => {
    const follows = targets.add(first);
    const own = targets.add({ ...first, name: 'Eigener', location: '/mnt/b', repoId: 'r2' });
    targets.setSchedule(own.id, { kind: 'weekdays', weekdays: [7], time: '04:00' }, '2026-12-06T03:00:00.000Z');
    targets.setDue(follows.id, { nextDueAt: '2026-12-02T02:00:00.000Z' });
    targets.setDefaultSchedule({ kind: 'daily', time: '03:00' }, '2026-12-03T02:00:00.000Z');
    expect({ ...(db.prepare('select value from settings where key = ?').get('default_schedule') as object) })
      .toEqual({ value: JSON.stringify({ kind: 'daily', time: '03:00' }) });
    expect(targets.get(follows.id)!.nextDueAt).toBe('2026-12-03T02:00:00.000Z');
    expect(targets.get(own.id)!.nextDueAt).toBe('2026-12-06T03:00:00.000Z');
    targets.setDefaultSchedule({ kind: 'manual' }, null);
    expect(targets.get(follows.id)!.nextDueAt).toBeNull();
    expect(targets.get(own.id)!.nextDueAt).toBe('2026-12-06T03:00:00.000Z');
  });
});
