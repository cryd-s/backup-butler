import { describe, expect, it } from 'vitest';
import { treePathOf } from './tree-path.ts';

describe('treePathOf', () => {
  it('turns paths of a state into paths of the tree', () => {
    expect(treePathOf('/mnt/user/Dokumente')).toBe('/mnt/user/Dokumente');
    expect(treePathOf('C:\\a\\b')).toBe('/C/a/b');
  });

  it('takes a drive with forward slashes and the drive alone, and leaves a backslash in a Linux name', () => {
    expect(treePathOf('d:/a/b')).toBe('/d/a/b');
    expect(treePathOf('C:\\')).toBe('/C');
    expect(treePathOf('/mnt/user/back\\slash')).toBe('/mnt/user/back\\slash');
  });
});
