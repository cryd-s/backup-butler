// Pure, without a process: where a folder that a state names in `paths` lies in the tree of that state.

const DRIVE = /^([A-Za-z]):[\\/]?(.*)$/s;

/**
 * paths[0] of a state as a path in its tree: '/mnt/user/Dokumente' stays; a Windows path 'C:\a\b' is '/C/a/b' in the
 * tree (Probe 14, only for tests and the demo on Windows). A backslash in any other path belongs to a name and stays.
 */
export function treePathOf(statePath: string): string {
  const drive = DRIVE.exec(statePath);
  if (drive === null) return statePath;
  const rest = drive[2]!.replaceAll('\\', '/').replace(/\/+$/, '');
  return rest === '' ? `/${drive[1]}` : `/${drive[1]}/${rest}`;
}
