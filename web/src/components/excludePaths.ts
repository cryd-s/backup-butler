// Folders left out of a backup are stored as the server names them: absolute paths with its separator (`/` on Unraid, `\`
// on a development PC), or relative to a folder with `/` between the parts. These turn one into the other.

/** The parts of a path, split at `/` and `\`, without empty ones. */
function partsOf(path: string): string[] {
  return path.split(/[\\/]/).filter((part) => part !== '');
}

/** A path as a key: its parts joined with `/`, so both separators and a separator at the end give the same key. */
export function pathKey(path: string): string {
  return partsOf(path).join('/');
}

/** The key of the folder above `path`. */
export function parentKey(path: string): string {
  return partsOf(path).slice(0, -1).join('/');
}

/** Whether `inner` begins with all of `outer`'s parts and has more. */
function lies(outer: readonly string[], inner: readonly string[]): boolean {
  return inner.length > outer.length && outer.every((part, index) => part === inner[index]);
}

/** The part of `path` behind `root`, joined with `/`; null for the root itself and for a path that is not in it. */
export function relativeTo(root: string, path: string): string | null {
  const rootParts = partsOf(root);
  const parts = partsOf(path);
  return lies(rootParts, parts) ? parts.slice(rootParts.length).join('/') : null;
}

/** The path of `relative` (parts with `/`) in `root`, with the separator the root itself uses. */
export function absoluteOf(root: string, relative: string): string {
  const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  const base = root.replace(/[\\/]+$/, '');
  return [base, ...partsOf(relative)].join(separator);
}

/** The paths that lie in none of the others of the list, once each, in their order. */
export function outermost(paths: readonly string[]): string[] {
  const all = paths.map((path) => ({ path, parts: partsOf(path) }));
  return all
    .filter((one, index) => {
      if (all.some((other) => lies(other.parts, one.parts))) return false;
      // Of equal paths the first stays.
      return all.findIndex((other) => other.parts.join('/') === one.parts.join('/')) === index;
    })
    .map((one) => one.path);
}
