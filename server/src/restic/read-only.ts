import type { spawn } from 'node:child_process';
import {
  ResticClient, type ConfigReadOptions, type DirListing, type DumpCall, type RepoAccess, type RestoreOutcome, type RestoreProgress, type SnapshotInfo,
  type TreeEntry,
} from './client.ts';

// The only door through which the program reaches restic: a facade that offers reading calls and nothing else.
// Every call of the client behind it carries --no-lock; there is no backup, forget, prune, unlock, init, key or check,
// and a restore only with --overwrite=never. For a target over rclone it also holds the options to the program's own:
// rclone serves the target append-only, so that even a restic that wanted to delete cannot.

/** The methods of the facade; a test pins that the class has exactly these (Spec 3.5, rule 24). */
export const READ_ONLY_METHODS = ['version', 'repositoryId', 'listStates', 'listDir', 'walkTree', 'walkState', 'restore', 'dump', 'dumpZip', 'dumpTar'] as const;

/** The only rclone options of a target over rclone in the program. */
export function readOnlyRcloneOptions(): string[] {
  return ['rclone.program=rclone', 'rclone.args=serve restic --stdio --append-only', 'rclone.connections=2'];
}

/**
 * A target over rclone (location `rclone:` or any option `rclone.…`) must carry exactly the options of the program,
 * else TypeError. The message names no path and no option value.
 */
function checkRcloneOptions(repo: RepoAccess): void {
  const options = repo.options ?? [];
  const overRclone = repo.location.startsWith('rclone:') || options.some((option) => option.startsWith('rclone.'));
  if (!overRclone) return;
  const own = readOnlyRcloneOptions();
  if (options.length !== own.length || options.some((option, i) => option !== own[i])) {
    throw new TypeError('restic: a target over rclone needs the options of the program, and nothing else');
  }
}

export class ReadOnlyRestic {
  readonly #client: ResticClient;

  constructor(opts: { binary: string; cacheDir: string; log?: (line: string) => void; spawnProcess?: typeof spawn }) {
    this.#client = new ResticClient(opts);
  }

  version(): Promise<string> {
    return this.#client.version();
  }

  /** As ResticClient.repositoryId; `opts` (endAtRetry) goes on unchanged. */
  async repositoryId(repo: RepoAccess, signal?: AbortSignal, opts?: ConfigReadOptions): Promise<string> {
    checkRcloneOptions(repo);
    return this.#client.repositoryId(repo, signal, opts);
  }

  async listStates(repo: RepoAccess, tags: string[], signal?: AbortSignal): Promise<SnapshotInfo[]> {
    checkRcloneOptions(repo);
    return this.#client.listStates(repo, tags, signal);
  }

  async listDir(repo: RepoAccess, id: string, treePath: string, max: number, signal?: AbortSignal): Promise<DirListing> {
    checkRcloneOptions(repo);
    return this.#client.listDir(repo, id, treePath, max, signal);
  }

  async walkTree(
    repo: RepoAccess, id: string, treeRoot: string, onEntry: (entry: TreeEntry) => boolean, signal?: AbortSignal,
  ): Promise<{ stopped: boolean }> {
    checkRcloneOptions(repo);
    return this.#client.walkTree(repo, id, treeRoot, onEntry, signal);
  }

  /** As ResticClient.walkState: every node of a whole state, `ls --recursive` without a path and without a lock. */
  async walkState(repo: RepoAccess, id: string, onNode: (node: TreeEntry) => boolean, signal?: AbortSignal): Promise<{ stopped: boolean }> {
    checkRcloneOptions(repo);
    return this.#client.walkState(repo, id, onNode, signal);
  }

  /** As ResticClient.restore; any `overwrite` but 'never' is a TypeError before anything starts. */
  async restore(
    repo: RepoAccess, id: string, treeRoot: string, includes: string[], target: string, overwrite: 'never' | 'if-changed',
    opts: {
      onProgress?(p: RestoreProgress): void; silenceMs: number; verifyMs(bytes: number, files: number): number; excludes?: string[];
    },
    signal?: AbortSignal,
  ): Promise<RestoreOutcome> {
    checkRcloneOptions(repo);
    const mode: unknown = overwrite;
    if (mode !== 'never') throw new TypeError('restic: the program restores with --overwrite=never only');
    return this.#client.restore(repo, id, treeRoot, includes, target, 'never', opts, signal);
  }

  dump(repo: RepoAccess, id: string, treePath: string, silenceMs: number, signal?: AbortSignal): DumpCall {
    checkRcloneOptions(repo);
    return this.#client.dump(repo, id, treePath, silenceMs, signal);
  }

  dumpZip(repo: RepoAccess, id: string, treeRoot: string, relative: string, silenceMs: number, signal?: AbortSignal): DumpCall {
    checkRcloneOptions(repo);
    return this.#client.dumpZip(repo, id, treeRoot, relative, silenceMs, signal);
  }

  dumpTar(repo: RepoAccess, id: string, treeRoot: string, relative: string, silenceMs: number, signal?: AbortSignal): DumpCall {
    checkRcloneOptions(repo);
    return this.#client.dumpTar(repo, id, treeRoot, relative, silenceMs, signal);
  }
}
