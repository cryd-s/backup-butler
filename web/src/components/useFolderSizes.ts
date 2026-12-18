import type { FolderSizesResponse } from '@api';
import { useEffect, useRef, useState } from 'react';
import { ApiFailure, getFolderSizes } from '../api.ts';
import { parentKey, pathKey } from './excludePaths.ts';

/** How long to wait before asking again: while the state is read, and while the target is busy. */
export interface SizePoll {
  reading: number;
  busy: number;
}

export const DEFAULT_SIZE_POLL: SizePoll = { reading: 2000, busy: 10_000 };

/** The last part of a path. */
function lastPart(path: string): string {
  return path.split(/[\\/]/).filter((part) => part !== '').at(-1) ?? path;
}

/**
 * The sizes of the folders of the level a dialog shows, as the last state of an entry holds them. It asks for the level it
 * is told of (`setLevel`), asks again while the answer is `reading` or `busy`, stops when the level changes or the dialog
 * is gone, and keeps what a level answered ready for as long as the dialog is open. A failure of the question is
 * `unavailable` (`failed`); a 404 is „no backup yet“.
 */
export function useFolderSizes(itemId: string, root: string, poll: SizePoll) {
  const [level, setLevel] = useState(root);
  /** The newest answer for each level, by the key of its path. */
  const [answers, setAnswers] = useState<Readonly<Record<string, FolderSizesResponse>>>({});
  const known = useRef(answers);
  known.current = answers;
  const pollRef = useRef(poll);
  pollRef.current = poll;

  useEffect(() => {
    const key = pathKey(level);
    if (known.current[key]?.status === 'ready') return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function ask(): Promise<void> {
      let answer: FolderSizesResponse;
      try {
        answer = await getFolderSizes(itemId, level);
      } catch (caught) {
        answer = caught instanceof ApiFailure && caught.status === 404 ? { status: 'none' } : { status: 'unavailable', reason: 'failed' };
      }
      if (stopped) return;
      setAnswers((before) => ({ ...before, [key]: answer }));
      if (answer.status === 'reading') timer = setTimeout(() => void ask(), pollRef.current.reading);
      else if (answer.status === 'unavailable' && answer.reason === 'busy') timer = setTimeout(() => void ask(), pollRef.current.busy);
    }
    void ask();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [itemId, level]);

  /** The answer for the level shown, none before the first one came. */
  const current = answers[pathKey(level)];

  /** The size of the folder at `path` in the last state, when its level answered ready and lists it. */
  function sizeOf(path: string): number | undefined {
    const answer = answers[parentKey(path)];
    if (answer?.status !== 'ready') return undefined;
    const name = lastPart(path);
    return answer.entries.find((one) => one.name === name)?.bytes;
  }

  /** The answer of the level `path` lies in, when it is ready and lists any folder. */
  function levelOf(path: string): Extract<FolderSizesResponse, { status: 'ready' }> | undefined {
    const answer = answers[parentKey(path)];
    return answer?.status === 'ready' && answer.entries.length > 0 ? answer : undefined;
  }

  return { setLevel, current, sizeOf, levelOf };
}
