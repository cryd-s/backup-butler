import type { OverviewItem, SubfolderView } from '@api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { getSubfolders, updateItem } from '../api.ts';
import { t } from '../strings.ts';
import { ExcludeFoldersDialog } from './ExcludeFoldersDialog.tsx';
import { absoluteOf, relativeTo } from './excludePaths.ts';
import { reloadIfOutdated, reloadOverview, showItem, useFailureText } from './overviewParts.tsx';
import '../styles/docker.css';
import '../styles/overview.css';

/**
 * „Ordner auslassen …“ of an opened folder entry, and the folders left out deeper than its subfolders. The first level
 * is kept as names (`excluded`, what the ticks of the subfolders above change too), deeper ones as paths behind the
 * folder with `/` (`excludedPaths`). The dialog starts with both chosen; „Übernehmen“ sends both lists at once. Mounted
 * only while the entry is open, with the same query as the subfolders above it.
 */
export function FolderLeaveOut(props: { item: OverviewItem }) {
  const { item } = props;
  const texts = t.excludeFolders;
  const client = useQueryClient();
  const failureText = useFailureText();
  const query = useQuery({ queryKey: ['subfolders', item.id], queryFn: () => getSubfolders(item.id) });
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const deeper = item.excludedPaths ?? [];
  const root = item.path;
  if (root === null) return null;

  /** The subfolders listed that are not backed up, as the dialog's absolute paths. */
  const firstLevel = (query.data ?? []).filter((sub) => !sub.selected).map((sub) => absoluteOf(root, sub.name));

  /** Puts the answer in the subfolders and the overview. */
  function took(changed: OverviewItem, excluded: string[] | undefined): void {
    if (excluded !== undefined) {
      client.setQueryData<SubfolderView[]>(['subfolders', item.id], (old) =>
        old?.map((sub) => ({ ...sub, selected: !excluded.includes(sub.name) })),
      );
    }
    showItem(client, changed);
    reloadOverview(client);
  }

  async function save(chosen: string[]): Promise<void> {
    const excluded: string[] = [];
    const excludedPaths: string[] = [];
    for (const path of chosen) {
      const relative = relativeTo(root!, path);
      if (relative === null) continue;
      (relative.includes('/') ? excludedPaths : excluded).push(relative);
    }
    try {
      took(await updateItem(item.id, { excluded, excludedPaths }), excluded);
    } catch (caught) {
      reloadIfOutdated(client, caught);
      throw caught;
    }
  }

  async function putBack(relative: string): Promise<void> {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      took(await updateItem(item.id, { excludedPaths: deeper.filter((one) => one !== relative) }), undefined);
    } catch (caught) {
      setError(failureText(caught));
      reloadIfOutdated(client, caught);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="ov-more-actions">
        <button
          type="button"
          className="sb-btn sb-btn-quiet"
          // The subfolders ticked off above are the start of the choice: wait until they are known.
          disabled={query.data === undefined || busy}
          onClick={() => setOpen(true)}
        >
          {texts.open}
        </button>
      </div>
      {deeper.length > 0 && (
        <>
          <p className="ov-muted dk-left-out">{texts.leftOutDeeper}</p>
          <ul className="ov-chosen-list">
            {deeper.map((relative) => (
              <li key={relative}>
                <div className="ov-chosen">
                  <span className="ov-chosen-path">{relative}</span>
                  <span className="ov-chosen-actions">
                    <button
                      type="button"
                      className="ov-change"
                      aria-label={texts.backUpAgain(relative)}
                      disabled={busy}
                      onClick={() => void putBack(relative)}
                    >
                      {texts.backUpAgainShort}
                    </button>
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {error !== null && (
        <p className="ov-error ov-error-below" role="alert">
          {error}
        </p>
      )}
      {open && (
        <ExcludeFoldersDialog
          itemId={item.id}
          root={root}
          initial={[...firstLevel, ...deeper.map((relative) => absoluteOf(root, relative))]}
          onSave={save}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
