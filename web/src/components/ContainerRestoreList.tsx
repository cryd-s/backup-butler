import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { getOverview } from '../api.ts';
import { useLiveRun } from '../events.ts';
import { formatAgo } from '../format.ts';
import { getRestoreFolders } from '../restore/api.ts';
import { RestoreProgress } from '../restore/RestoreProgress.tsx';
import { ReadProblem } from '../restore/RestoreView.tsx';
import { t } from '../strings.ts';
import { ContainersRestoreDialog, type ChosenContainer } from './ContainersRestoreDialog.tsx';
import '../styles/restore.css';

/**
 * The tab „Docker“ of „Wiederherstellen“ (21.12.2026): every container the app has an entry for, one row each, to tick
 * several and restore them in one go („Ausgewählte zurückspielen …“ opens the window that asks „Docker mit appdata“ or
 * „Nur Docker“). A container with several targets says from which; one that was never backed up cannot be ticked.
 * Reading the list reads no target: the states of a container are read in the window, one container after another.
 * „Dateien …“ of a row leads to the files of that container, the link below to those of a removed one.
 * A restore that runs is followed above the list, as on the file view: the runs queued here come one after another,
 * and the box shows the one that runs, then its result until the next begins (the log keeps every one).
 */
export function ContainerRestoreList(props: {
  /** „Dateien …“ of a row: the page shows the states and files of that container. */
  onFiles(itemId: string): void;
  /** „Dateien eines entfernten Containers …“. */
  onFormer(): void;
}): React.JSX.Element {
  const texts = t.restorePage.containers;
  const id = useId();
  // The list the file view reads too (same key); the app answers it from its own entries, without a target.
  const folders = useQuery({ queryKey: ['restore', 'folders'], queryFn: getRestoreFolders, retry: false, refetchOnWindowFocus: false });
  // The overview the page holds already, only for „letztes Backup“; never read anew for that.
  const overview = useQuery({
    queryKey: ['overview'], queryFn: getOverview, refetchOnWindowFocus: false, refetchOnMount: false, refetchOnReconnect: false,
  });
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  /** The target chosen for a container with several; without a choice its first. */
  const [from, setFrom] = useState<Record<string, string>>({});
  const [opened, setOpened] = useState<ChosenContainer[] | null>(null);
  /** The window that is open queued at least one run: what was ticked is done with once it closes. */
  const queued = useRef(false);
  const allRef = useRef<HTMLInputElement>(null);
  const live = useLiveRun();
  /** The restore that runs, or the one that ran last while the list was shown. */
  const [followed, setFollowed] = useState<{ runId: string; itemName: string; targetName: string } | null>(null);
  const liveRestore = live?.restore === undefined ? null : { runId: live.id, itemName: live.restore.itemName, targetName: live.restore.targetName };
  useEffect(() => {
    if (liveRestore !== null) setFollowed(liveRestore);
    // Only a new run changes what is followed; the names belong to the run.
  }, [liveRestore?.runId]);

  const containers = (folders.data ?? []).filter((one) => one.container === true);
  /** With at least one target: only these have states to restore. */
  const tickable = containers.filter((one) => one.targets.length > 0);
  const chosen = tickable.filter((one) => ticked.has(one.itemId));
  const all = tickable.length > 0 && chosen.length === tickable.length;
  const mixed = chosen.length > 0 && !all;
  useEffect(() => {
    if (allRef.current !== null) allRef.current.indeterminate = mixed;
  }, [mixed]);

  const progress = followed === null ? null : <RestoreProgress key={followed.runId} {...followed} />;
  if (folders.data === undefined) {
    return (
      <div className="crl">
        {progress}
        {folders.isError
          ? <ReadProblem error={folders.error} target={null} onRetry={() => void folders.refetch()} />
          : <p className="rs-note" role="status">{t.common.loading}</p>}
      </div>
    );
  }

  const targetOf = (one: (typeof containers)[number]) => one.targets.find((target) => target.id === from[one.itemId]) ?? one.targets[0];
  const lastOf = (itemId: string): string | null =>
    overview.data?.areas.find((area) => area.kind === 'docker')?.items.find((one) => one.id === itemId)?.lastBackupAt ?? null;
  const now = new Date();

  function toggle(itemId: string): void {
    const next = new Set(ticked);
    if (!next.delete(itemId)) next.add(itemId);
    setTicked(next);
  }

  function open(): void {
    if (chosen.length === 0) return;
    queued.current = false;
    setOpened(chosen.map((one) => {
      const target = targetOf(one)!;
      return { itemId: one.itemId, name: one.name, targetId: target.id, targetName: target.name };
    }));
  }

  function close(): void {
    setOpened(null);
    if (queued.current) setTicked(new Set());
    queued.current = false;
  }

  return (
    <div className="crl">
      {progress}
      {containers.length === 0 ? (
        <p className="rs-note">{texts.none}</p>
      ) : (
        <>
          <p className="rs-note">{texts.lead}</p>
          <div className="rs-select-all">
            <label className="cb">
              <input
                ref={allRef}
                type="checkbox"
                className="cb-input"
                checked={all}
                disabled={tickable.length === 0}
                aria-checked={mixed ? 'mixed' : undefined}
                onChange={() => setTicked(all ? new Set() : new Set(tickable.map((one) => one.itemId)))}
              />
              <span className="cb-label">{texts.selectAll}</span>
            </label>
            {chosen.length > 0 && <span className="rs-size">{texts.selected(chosen.length)}</span>}
          </div>
          <ul className="crl-list">
            {containers.map((one) => {
              const target = targetOf(one);
              const last = lastOf(one.itemId);
              const hint = target === undefined ? texts.noBackup : last === null ? null : texts.lastBackup(formatAgo(last, now));
              const nameId = `${id}-name-${one.itemId}`;
              const hintId = `${id}-hint-${one.itemId}`;
              return (
                <li key={one.itemId} className="crl-row" aria-labelledby={nameId}>
                  <label className={target === undefined ? 'cb cb-off crl-pick' : 'cb crl-pick'}>
                    <input
                      type="checkbox"
                      className="cb-input"
                      checked={target !== undefined && ticked.has(one.itemId)}
                      disabled={target === undefined}
                      aria-labelledby={nameId}
                      aria-describedby={hint === null ? undefined : hintId}
                      onChange={() => toggle(one.itemId)}
                    />
                    <span className="cb-text">
                      <span className="cb-label crl-name" id={nameId}>
                        {one.name}
                      </span>
                      {hint !== null && (
                        <span className="cb-hint" id={hintId}>
                          {hint}
                        </span>
                      )}
                    </span>
                  </label>
                  {target !== undefined && (one.targets.length > 1 ? (
                    <select
                      className="rs-select crl-from"
                      aria-label={texts.fromLabel(one.name)}
                      value={target.id}
                      onChange={(event) => setFrom({ ...from, [one.itemId]: event.target.value })}
                    >
                      {one.targets.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="crl-target">{target.name}</span>
                  ))}
                  {target !== undefined && (
                    <button type="button" className="sb-btn sb-btn-quiet crl-files" aria-label={texts.filesOf(one.name)} onClick={() => props.onFiles(one.itemId)}>
                      {texts.files}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      <div className="crl-actions">
        {containers.length > 0 && (
          <button type="button" className="sb-btn sb-btn-main" aria-disabled={chosen.length === 0 ? true : undefined} onClick={open}>
            {texts.submit}
          </button>
        )}
        <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onFormer}>
          {texts.formerLink}
        </button>
      </div>
      {opened !== null && (
        <ContainersRestoreDialog
          containers={opened}
          onClose={close}
          onQueued={(runIds) => {
            if (runIds.length > 0) queued.current = true;
          }}
        />
      )}
    </div>
  );
}
