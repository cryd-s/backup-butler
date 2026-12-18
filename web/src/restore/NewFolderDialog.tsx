import type { RestoreFolder } from '@api';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ApiFailure } from '../api.ts';
import { Dialog } from '../components/Dialog.tsx';
import { FolderPicker, type FolderSource } from '../components/FolderPicker.tsx';
import { formatFolderStamp } from '../format.ts';
import { useSession } from '../session.tsx';
import { t } from '../strings.ts';
import { useRestoreHost } from './host.tsx';
import { getRestoreFolders, startRestore } from './api.ts';
import { type PickContext, targetFailureText } from './RestoreView.tsx';
import '../styles/setup-backup.css';
import '../styles/overview.css';
import '../styles/restore.css';

/**
 * The folder of the app the chosen folder lies in (or is), when that one is backed up: switched on and with a ticked
 * target. Only what getRestoreFolders says counts (F-m16). The deepest such folder, should several hold it.
 */
export function backedUpFolderOf(folders: RestoreFolder[], chosen: string): RestoreFolder | null {
  let found: RestoreFolder | null = null;
  for (const folder of folders) {
    if (!folder.enabled || !folder.targets.some((target) => target.ticked)) continue;
    const inside = chosen === folder.path || chosen.startsWith(folder.path.endsWith('/') ? folder.path : `${folder.path}/`);
    if (inside && (found === null || folder.path.length > found.path.length)) found = folder;
  }
  return found;
}

/**
 * „In einen anderen Ordner": the owner picks a folder; the app makes a new folder in it, named after the folder and the
 * state, and restores into that. When the chosen folder is backed up itself, it says that the copy goes into the next
 * backup. The dialog can always be closed; an answer after that changes nothing. Mounted only while open.
 */
export function NewFolderDialog(props: { ctx: PickContext; source?: FolderSource; onClose(): void }): React.JSX.Element {
  const { ctx } = props;
  const host = useRestoreHost();
  const texts = host.texts.newFolder;
  const { refresh } = useSession();
  const folders = useQuery({ queryKey: ['restore', 'folders'], queryFn: getRestoreFolders, retry: false, refetchOnWindowFocus: false });
  const [shown, setShown] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const takeRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const inside = shown === null ? null : backedUpFolderOf(folders.data ?? [], shown);
  const locked = shown === null || starting;

  async function submit(): Promise<void> {
    if (locked || shown === null) return;
    setStarting(true);
    setFailure(null);
    let runId: string;
    try {
      const body = { paths: ctx.paths, to: { kind: 'folder' as const, path: shown }, ...(ctx.root === undefined ? {} : { root: ctx.root }) };
      // A removed container: with its area (P46); everything else as before.
      ({ runId } = await (ctx.area === undefined
        ? startRestore(ctx.targetId, ctx.itemId, ctx.stateId, body)
        : startRestore(ctx.targetId, ctx.itemId, ctx.stateId, body, ctx.area)));
    } catch (caught) {
      if (!mounted.current) return;
      const known = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (known.code === 'not_logged_in') void refresh();
      setStarting(false);
      setFailure(known.code === 'invalid_input' && known.field === 'paths' ? host.texts.pathsTooMany : targetFailureText(known, ctx.targetName, 'dialog', host));
      return;
    }
    if (!mounted.current) return;
    ctx.started(runId);
    props.onClose();
  }

  return (
    <Dialog
      title={texts.title}
      open
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {t.common.cancel}
          </button>
          <button
            ref={takeRef}
            type="button"
            className="sb-btn sb-btn-main"
            aria-disabled={locked ? true : undefined}
            onClick={() => void submit()}
          >
            {texts.submit}
          </button>
        </>
      }
    >
      <p className="ov-dialog-text">{texts.text(texts.name(ctx.itemName, formatFolderStamp(ctx.stateTime)))}</p>
      <div className="rs-dialog-part">
        <FolderPicker
          root={host.folderRoot}
          value={shown}
          onChange={setShown}
          onShown={(path) => {
            setShown(path);
            setFailure(null);
          }}
          takeRef={takeRef}
          source={props.source}
        />
      </div>
      {inside !== null && <p className="rs-hint">{texts.insideBackedUp(inside.name)}</p>}
      {failure !== null && (
        <p className="rs-error" role="alert">
          {failure}
        </p>
      )}
    </Dialog>
  );
}
