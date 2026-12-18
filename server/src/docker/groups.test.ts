import { describe, expect, it } from 'vitest';
import { STOP_WAIT_DEFAULT_S } from '../limits.ts';
import type { ContainerSettings } from '../store/containers.ts';
import type { Item } from '../store/items.ts';
import { componentOf, findCircle, membersOf, planGroups, startOrder, stopOrder, type NeedsSource } from './groups.ts';

/** „A braucht B" as pairs [A, B]; the rank is the place in `order` (rowid), unknown ids last. */
function sourceOf(pairs: readonly [string, string][]): NeedsSource {
  return {
    needs: (id) => pairs.filter(([a]) => a === id).map(([, b]) => b),
    neededBy: (id) => pairs.filter(([, b]) => b === id).map(([a]) => a),
  };
}

function rankOf(order: readonly string[]): (id: string) => number {
  return (id) => {
    const at = order.indexOf(id);
    return at === -1 ? Number.MAX_SAFE_INTEGER : at + 1;
  };
}

const design = sourceOf([['nextcloud', 'mariadb'], ['paperless', 'mariadb']]);
const designRank = rankOf(['nextcloud', 'paperless', 'mariadb']);

describe('order', () => {
  it('design example: Nextcloud and Paperless need MariaDB → stop Nextcloud, Paperless, MariaDB; start MariaDB first', () => {
    const ids = ['mariadb', 'paperless', 'nextcloud'];
    expect(stopOrder(ids, design, designRank)).toEqual(['nextcloud', 'paperless', 'mariadb']);
    expect(startOrder(ids, design, designRank)).toEqual(['mariadb', 'paperless', 'nextcloud']);
    // even when MariaDB is the oldest: it stops after all that need it
    expect(stopOrder(ids, design, rankOf(['mariadb', 'nextcloud', 'paperless']))).toEqual(['nextcloud', 'paperless', 'mariadb']);
  });

  it('chain of three: A needs B needs C', () => {
    const source = sourceOf([['a', 'b'], ['b', 'c']]);
    const rank = rankOf(['c', 'b', 'a']);
    expect(stopOrder(['c', 'a', 'b'], source, rank)).toEqual(['a', 'b', 'c']);
    expect(startOrder(['c', 'a', 'b'], source, rank)).toEqual(['c', 'b', 'a']);
  });

  it('ties by rowid', () => {
    const source = sourceOf([['x', 'db'], ['y', 'db']]);
    expect(stopOrder(['db', 'x', 'y'], source, rankOf(['y', 'x', 'db']))).toEqual(['y', 'x', 'db']);
    expect(stopOrder(['db', 'x', 'y'], source, rankOf(['x', 'y', 'db']))).toEqual(['x', 'y', 'db']);
    // three without needs: by rank alone; equal ranks by id
    expect(stopOrder(['c', 'a', 'b'], sourceOf([]), rankOf(['b', 'c', 'a']))).toEqual(['b', 'c', 'a']);
    expect(stopOrder(['c', 'a', 'b'], sourceOf([]), () => 1)).toEqual(['a', 'b', 'c']);
  });

  it('counts only the needs between the given ids, each id once', () => {
    const source = sourceOf([['a', 'b'], ['b', 'outside'], ['a', 'b']]);
    expect(stopOrder(['b', 'a', 'a'], source, rankOf(['b', 'a']))).toEqual(['a', 'b']);
  });

  it('a circle in the data ends with the rest by rowid and one log line', () => {
    // web needs a, a needs b, b needs a (a circle); a and b by rowid after web
    const source = sourceOf([['web', 'a'], ['a', 'b'], ['b', 'a']]);
    const lines: string[] = [];
    const order = stopOrder(['b', 'a', 'web'], source, rankOf(['b', 'a', 'web']), (line) => lines.push(line));
    expect(order).toEqual(['web', 'b', 'a']);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Kreis');
    // without a circle no line
    stopOrder(['nextcloud', 'mariadb'], design, designRank, (line) => lines.push(line));
    expect(lines).toHaveLength(1);
  });

  it('startOrder is exactly stopOrder reversed', () => {
    const cases: [NeedsSource, string[], string[]][] = [
      [design, ['mariadb', 'paperless', 'nextcloud'], ['nextcloud', 'paperless', 'mariadb']],
      [sourceOf([['a', 'b'], ['b', 'c'], ['d', 'c'], ['a', 'd']]), ['a', 'b', 'c', 'd'], ['d', 'c', 'b', 'a']],
      [sourceOf([['a', 'b'], ['b', 'a'], ['c', 'a']]), ['a', 'b', 'c'], ['a', 'b', 'c']],
      [sourceOf([]), ['x', 'y'], ['y', 'x']],
    ];
    for (const [source, ids, order] of cases) {
      const rank = rankOf(order);
      expect(startOrder(ids, source, rank)).toEqual([...stopOrder(ids, source, rank)].reverse());
    }
  });
});

describe('groups', () => {
  it('finds everything connected in either direction', () => {
    expect(componentOf(['nextcloud'], design)).toEqual(['nextcloud', 'mariadb', 'paperless']);
    expect(componentOf(['mariadb', 'mariadb'], design)).toEqual(['mariadb', 'nextcloud', 'paperless']);
    expect(componentOf(['plex'], design)).toEqual(['plex']);
  });

  it('design example as a plan: one group, only Nextcloud worked', () => {
    const groups = planGroups(['nextcloud'], design, designRank);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.ids).toEqual(['nextcloud', 'paperless', 'mariadb']);
    expect([...groups[0]!.worked]).toEqual(['nextcloud']);
  });

  it('two groups in one run, ordered by their oldest member', () => {
    // mariadb is the oldest entry and not worked; its group still comes before plex
    const source = sourceOf([['nextcloud', 'mariadb']]);
    const rank = rankOf(['mariadb', 'plex', 'nextcloud']);
    const groups = planGroups(['plex', 'nextcloud'], source, rank);
    expect(groups.map((group) => group.ids)).toEqual([['nextcloud', 'mariadb'], ['plex']]);
    expect(groups.map((group) => [...group.worked])).toEqual([['nextcloud'], ['plex']]);
  });

  it('a group reached only through a member that is not worked', () => {
    const groups = planGroups(['paperless'], design, designRank);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.ids).toEqual(['nextcloud', 'paperless', 'mariadb']);
    expect(groups[0]!.worked.has('paperless')).toBe(true);
    expect(groups[0]!.worked.has('nextcloud')).toBe(false);
    expect(groups[0]!.worked.has('mariadb')).toBe(false);
  });

  it('puts two worked members of one group into one group', () => {
    const groups = planGroups(['nextcloud', 'paperless', 'nextcloud'], design, designRank);
    expect(groups).toHaveLength(1);
    expect([...groups[0]!.worked].sort()).toEqual(['nextcloud', 'paperless']);
  });

  it('a container without needs is its own group', () => {
    const groups = planGroups(['b', 'a'], sourceOf([]), rankOf(['a', 'b']));
    expect(groups.map((group) => group.ids)).toEqual([['a'], ['b']]);
  });
});

describe('findCircle', () => {
  it('findCircle: direct, over three, none', () => {
    // direct: Nextcloud braucht MariaDB; „MariaDB braucht Nextcloud" schlösse den Kreis
    const direct = sourceOf([['nextcloud', 'mariadb']]);
    expect(findCircle(direct.needs, 'mariadb', 'nextcloud')).toEqual(['nextcloud', 'mariadb']);
    // over three: a braucht b, b braucht c; „c braucht a"
    const three = sourceOf([['a', 'b'], ['b', 'c']]);
    expect(findCircle(three.needs, 'c', 'a')).toEqual(['a', 'b', 'c']);
    // none
    expect(findCircle(three.needs, 'a', 'c')).toBeNull();
    expect(findCircle(design.needs, 'paperless', 'nextcloud')).toBeNull();
    expect(findCircle(design.needs, 'nextcloud', 'mariadb')).toBeNull();
  });

  it('names a container that would need itself', () => {
    expect(findCircle(design.needs, 'mariadb', 'mariadb')).toEqual(['mariadb']);
  });

  it('ends on a circle in the data that does not pass `from`', () => {
    const looped = sourceOf([['a', 'b'], ['b', 'a']]);
    expect(findCircle(looped.needs, 'x', 'a')).toBeNull();
  });
});

describe('membersOf', () => {
  it('membersOf drops a member without row and takes the default wait', () => {
    const items = new Map<string, Item>([
      ['id-cloud', { id: 'id-cloud', ref: 'nextcloud' } as Item],
      ['id-maria', { id: 'id-maria', ref: 'mariadb' } as Item],
    ]);
    const settings = new Map<string, ContainerSettings>([
      ['id-cloud', { itemId: 'id-cloud', stopWaitSeconds: 30, pathChoices: {}, lastContainerId: null, startFailedAt: null }],
    ]);
    const members = membersOf({ ids: ['id-cloud', 'id-gone', 'id-maria'], worked: new Set(['id-cloud']) }, {
      items: { get: (id) => items.get(id) ?? null },
      containers: { settings: (id) => settings.get(id) ?? null },
    });
    expect(members).toEqual([
      { itemId: 'id-cloud', name: 'nextcloud', stopWaitSeconds: 30, worked: true, needsStop: true },
      { itemId: 'id-maria', name: 'mariadb', stopWaitSeconds: STOP_WAIT_DEFAULT_S, worked: false, needsStop: true },
    ]);
  });
});
