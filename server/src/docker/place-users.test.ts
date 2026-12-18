import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { containersAtPlaces } from './place-users.ts';
import type { ContainerRunState, DockerMount } from './types.ts';

const root = path.resolve('/mnt');
const at = (...parts: string[]): string => path.join(root, ...parts);
const place = at('user', 'appdata', 'nextcloud');

function one(name: string, source: string, state: ContainerRunState = 'running', type = 'bind'): { name: string; state: ContainerRunState; mounts: DockerMount[] } {
  return { name, state, mounts: [{ type, source, destination: '/data', rw: true }] };
}

/** Nextcloud played back; MariaDB in its group. */
const users = (listing: Parameters<typeof containersAtPlaces>[0], live = true): string[] =>
  containersAtPlaces(listing, [place], root, { name: 'nextcloud', live, group: new Set(['nextcloud', 'mariadb']) });

describe('containersAtPlaces', () => {
  it('the container itself never counts, live or not', () => {
    expect(users([one('nextcloud', place)], true)).toEqual([]);
    expect(users([one('nextcloud', place)], false)).toEqual([]);
  });

  it('outside the group: a bind source equal to the place or inside it counts in any state, off too', () => {
    const states: ContainerRunState[] = ['running', 'restarting', 'paused', 'exited', 'created', 'dead'];
    const listing = states.map((state) => one(`c-${state}`, path.join(place, 'data'), state));
    expect(users(listing, true)).toEqual(states.map((state) => `c-${state}`));
    expect(users(listing, false)).toEqual(states.map((state) => `c-${state}`));
    expect(users([one('a', place, 'exited'), one('b', at('user', 'appdata', 'nextcloud2'))])).toEqual(['a']);
  });

  it('a member of the group with the container live: never (the whole group is stopped)', () => {
    for (const state of ['running', 'restarting', 'paused', 'exited'] as const) {
      expect(users([one('mariadb', place, state)], true), state).toEqual([]);
    }
  });

  it('a member of the group with the container not live: counts when it runs, restarts or is paused', () => {
    expect(users([one('mariadb', place, 'running')], false)).toEqual(['mariadb']);
    expect(users([one('mariadb', place, 'restarting')], false)).toEqual(['mariadb']);
    expect(users([one('mariadb', place, 'paused')], false)).toEqual(['mariadb']);
  });

  it('a member of the group that is off, with the container not live: at rest, does not count', () => {
    for (const state of ['exited', 'created', 'dead'] as const) {
      expect(users([one('mariadb', place, state)], false), state).toEqual([]);
    }
  });

  it('another way to the same share: cache, user0, a disk, a pool', () => {
    expect(users([
      one('cache', at('cache', 'appdata', 'nextcloud', 'data')),
      one('user0', at('user0', 'appdata', 'nextcloud'), 'exited'),
      one('disk', at('disk1', 'appdata', 'nextcloud', 'x')),
      one('pool', at('fast', 'appdata', 'nextcloud')),
    ])).toEqual(['cache', 'user0', 'disk', 'pool']);
    expect(users([one('mariadb', at('cache', 'appdata', 'nextcloud', 'db'))], false)).toEqual(['mariadb']);
  });

  it('a source that only holds the place does not count, on any way', () => {
    expect(users([one('files', root), one('user', at('user')), one('appdata', at('cache', 'appdata')), one('share', at('disk1', 'appdata'), 'exited')])).toEqual([]);
  });

  it('disks, remotes and addons are no ways; outside the data root only text counts; other mount kinds do not count', () => {
    expect(users([
      one('disks', at('disks', 'appdata', 'nextcloud')), one('remotes', at('remotes', 'appdata', 'nextcloud')),
      one('addons', at('addons', 'appdata', 'nextcloud')), one('outside', path.resolve('/srv/appdata/nextcloud')),
      one('vol', place, 'running', 'volume'),
    ])).toEqual([]);
    expect(containersAtPlaces([one('a', at('cache', 'x'))], [at('disks', 'x')], root, { name: 'n', live: true, group: new Set() })).toEqual([]);
  });

  it('several places: any of them', () => {
    const db = at('user', 'appdata', 'mariadb');
    expect(containersAtPlaces(
      [one('a', path.join(db, 'x')), one('b', at('cache', 'appdata', 'other'))], [place, db], root,
      { name: 'nextcloud', live: true, group: new Set(['nextcloud']) },
    )).toEqual(['a']);
  });
});
