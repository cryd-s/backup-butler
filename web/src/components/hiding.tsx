import type { AreaKind, OverviewItem } from '@api';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { patchContainer, patchVm } from '../api.ts';
import { t } from '../strings.ts';
import { reloadOverview, useFailureText } from './overviewParts.tsx';
import '../styles/setup-backup.css';
import '../styles/docker.css';

// Ausgeschaltete Container und VMs ausblenden: a hidden entry is remembered by the server (by the name of the container,
// the UUID of the VM), stays out of the list and of the count, and has a group of its own that can be unfolded.

/** The two areas that can hide entries. */
export type HideKind = Extract<AreaKind, 'docker' | 'vms'>;

/** Whether the server says the owner hid the entry. */
export const isHidden = (item: OverviewItem): boolean => item.container?.hidden === true || item.vm?.hidden === true;

/** What the server knows the entry by: the name of a container, the UUID of a VM. */
export const hideKeyOf = (kind: HideKind, item: OverviewItem): string => (kind === 'docker' ? item.name : (item.vm?.uuid ?? ''));

/**
 * An entry „Ausgeschaltete ausblenden“ hides: shown now, switched off, still there (not „Nicht mehr vorhanden“), and, for
 * a VM, one Unraid keeps. „diese App“ has no switch and is never on: it can be hidden too.
 */
export function canHide(kind: HideKind, item: OverviewItem): boolean {
  if (isHidden(item) || item.enabled) return false;
  if (kind === 'docker') return item.container !== undefined && item.container.state !== 'gone';
  return item.vm !== undefined && item.vm.state !== 'gone' && item.vm.persistent;
}

/** How far a series of changes got: a failure ends it, and what was done before it stays done. */
export interface HideOutcome {
  done: number;
  failure: unknown | null;
}

/**
 * Hides (or shows again) the entries one after another through the route of each entry (no route changes several at
 * once); stops at the first failure.
 */
export async function setHidden(kind: HideKind, keys: readonly string[], hidden: boolean): Promise<HideOutcome> {
  let done = 0;
  for (const key of keys) {
    try {
      if (kind === 'docker') await patchContainer(key, { hidden });
      else await patchVm(key, { hidden });
      done += 1;
    } catch (failure) {
      return { done, failure };
    }
  }
  return { done, failure: null };
}

/** What the bar of „Mehrere auswählen“ is given to hide with. */
export interface HidingOps {
  /** How many switched-off entries are shown, so „Ausgeschaltete ausblenden“ has something to do. */
  offCount: number;
  hideAll(): Promise<HideOutcome>;
  /** The entries picked that are switched off, by key. */
  hide(keys: string[]): Promise<HideOutcome>;
}

/** What an area does to hide: the operations for the bar, over the entries it shows now. */
export function hidingOps(kind: HideKind, shown: readonly OverviewItem[]): HidingOps {
  const keys = shown.filter((item) => canHide(kind, item)).map((item) => hideKeyOf(kind, item));
  return { offCount: keys.length, hideAll: () => setHidden(kind, keys, true), hide: (picked) => setHidden(kind, picked, true) };
}

/** „Einblenden“: puts entries back in the list; the failure of the last try stands in `error`. */
export function useShowAgain(kind: HideKind, reload?: () => void): { show(keys: string[]): Promise<void>; error: string | null } {
  const client = useQueryClient();
  const failureText = useFailureText();
  const [error, setError] = useState<string | null>(null);
  return {
    error,
    async show(keys) {
      setError(null);
      const outcome = await setHidden(kind, keys, false);
      if (reload === undefined) reloadOverview(client);
      else reload();
      if (outcome.failure !== null) setError(failureText(outcome.failure));
    },
  };
}

/** „Einblenden“ behind the name of a hidden entry. */
export function ShowAgainButton(props: { name: string; onClick(): void }) {
  return (
    <button type="button" className="sb-btn-text hd-show" aria-label={t.hiding.showOneLabel(props.name)} onClick={props.onClick}>
      {t.hiding.showOne}
    </button>
  );
}

/**
 * Under the list: „N ausgeblendet“ with „anzeigen“; unfolded, the group „Ausgeblendet“ (its rows are `children`) with
 * „Alle einblenden“, and the line says „verbergen“. Whether it is unfolded is the area's to hold; nothing is stored.
 */
export function HiddenEntries(props: {
  count: number;
  unfolded: boolean;
  onToggle(): void;
  onShowAll(): void;
  error: string | null;
  children: ReactNode;
}) {
  if (props.count === 0) return null;
  const texts = t.hiding;
  return (
    <>
      {props.unfolded && (
        <div className="hd-group">
          <div className="hd-head">
            <h3 className="dk-group">{texts.heading}</h3>
            <button type="button" className="sb-btn-text hd-all" onClick={props.onShowAll}>
              {texts.showAll}
            </button>
          </div>
          {props.children}
          {props.error !== null && (
            <p className="ov-error hd-error" role="alert">
              {props.error}
            </p>
          )}
        </div>
      )}
      <p className="hd-line">
        <span>{texts.line(props.count)}</span>
        <button type="button" className="sb-btn-text hd-toggle" aria-expanded={props.unfolded} onClick={props.onToggle}>
          {props.unfolded ? texts.fold : texts.unfold}
        </button>
      </p>
    </>
  );
}
