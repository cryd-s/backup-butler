import fs from 'node:fs';

/**
 * The entries of a folder, each with its kind (folder, file, link). The one way the server asks for kinds.
 *
 * Why not `fsp.readdir(dir, { withFileTypes: true })` or `opendir`: where the file system does not name the kind of an
 * entry (Unraid's user shares under /mnt/user do not), Node looks every entry up by itself, and in those two forms it
 * does so with lstatSync, one entry after another on the main thread. The whole server then stands still for as long
 * as the folder takes, and no time limit can end it. The callback form of readdir, used here, looks the entries up
 * off the main thread and side by side. Where the kinds are named, all three forms are one call and the same.
 *
 * Rejects with the error of the system (ENOENT, EACCES, …), as readdir does.
 */
export function readDirents(dir: string): Promise<fs.Dirent[]> {
  return new Promise((resolve, reject) => {
    fs.readdir(dir, { withFileTypes: true }, (err, entries) => {
      if (err) reject(err);
      else resolve(entries);
    });
  });
}
