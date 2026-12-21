import { Fragment } from 'react';
import type { JSX, ReactNode } from 'react';
import { t } from '../strings.ts';
import { Hint, type HintLine } from './Hint.tsx';
import { StateIcon, type StateKind } from './StateIcon.tsx';
import { Switch } from './Switch.tsx';

export type ItemState = { icon: StateKind; say: ReactNode; sayClass: string };

/** One target of an entry in its row: the shape of its state, its name, and the state in short words (read out, tooltip). */
export type ItemTarget = { id: string; name: string; kind: StateKind; say: string };

/** The notes of an entry for the signs behind its name: what matters, and what explains. */
export type ItemHints = { warn: readonly HintLine[]; info: readonly HintLine[] };

export type ItemProps = {
  /** data-item-id; the ids of the entry are made from it. */
  id: string;
  name: string;
  /** The quiet line under the name (.it-detail). */
  detail?: ReactNode;
  /** Behind the name (.it-tags): „diese App", „Beispiel". */
  tags?: ReactNode;
  state: ItemState;
  meta: { last: string | null; size: string | null; sizeTitle?: string };
  /**
   * The targets of the entry under its state (.it-targets, Etappe 17): each with the shape of its state, seen without
   * opening. `label` names the line for screen readers („Ziele"); an empty list draws nothing.
   */
  targets?: { label: string; list: readonly ItemTarget[] };
  /** The strip under the head (.it-extra): a first upload's sentence and bar. */
  extra?: ReactNode;
  /** The opened part; without it there is no button, the name is text. */
  more?: ReactNode;
  open?: boolean;
  onToggle?: () => void;
  /** Under the head, e.g. a failed start. */
  alert?: ReactNode;
  /**
   * While many entries are picked (Etappe 9): the tick before the name, inside this entry's own list item. `'gap'` is an
   * entry that cannot be picked: it leaves the room of the tick empty, so the names stay in line. It takes the place of
   * the switch for as long as the selection is on.
   */
  pick?:
    | {
        name: string;
        checked: boolean;
        /** Only some of what the row stands for are picked (the row of a share, 21.12.2026): the tick shows mixed. */
        mixed?: boolean;
        onChange(next: boolean): void;
      }
    | 'gap';
  /**
   * The switch before the name (beta, 20.12.2026): whether the entry is backed up, changed without opening it. `'gap'`
   * is an entry without a switch („diese App“, a VM made only for a while): it keeps the room, so the names stay in line.
   */
  toggle?: { label: string; checked: boolean; disabled?: boolean; describedBy?: string; onChange(next: boolean): void } | 'gap';
  /**
   * The notes of the entry as signs behind its name (see `Hint`): what matters under the warning triangle, the rest
   * under the „i“. An empty list draws no sign.
   */
  hints?: ItemHints;
};

/** The id of the opened part: the entry's id with every character outside [A-Za-z0-9_-] as „-". */
const moreIdOf = (id: string): string => `it-${id.replace(/[^A-Za-z0-9_-]/g, '-')}-more`;

function Arrow() {
  return (
    <svg
      className="it-arrow"
      viewBox="0 0 12 12"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4 2l4 4-4 4" />
    </svg>
  );
}

/**
 * An entry that opens (design A6.15): the name (a button with an arrow when there is a part to open), the state as a
 * shape with words, and the meta: the last backup and the size.
 */
export function Item(props: ItemProps): JSX.Element {
  const moreId = moreIdOf(props.id);
  const hasMore = props.more !== undefined;
  const open = hasMore && props.open === true;
  const { last, size, sizeTitle } = props.meta;
  const pick = props.pick;
  const toggle = props.toggle;
  const hints = props.hints;
  const targets = props.targets;
  // What stands before the name: the tick while several are picked, else the switch; or the empty room of either.
  let lead: ReactNode = null;
  if (pick !== undefined) {
    lead =
      pick === 'gap' ? (
        <span className="it-lead" aria-hidden="true" />
      ) : (
        <span className="it-lead">
          <input
            type="checkbox"
            className="it-pick bulk-box"
            aria-label={t.bulk.pick(pick.name)}
            ref={(box) => {
              if (box !== null) box.indeterminate = pick.mixed === true;
            }}
            checked={pick.checked}
            onChange={(event) => pick.onChange(event.currentTarget.checked)}
          />
        </span>
      );
  } else if (toggle !== undefined) {
    lead =
      toggle === 'gap' ? (
        <span className="it-lead" aria-hidden="true" />
      ) : (
        <span className="it-lead">
          <Switch
            checked={toggle.checked}
            onChange={toggle.onChange}
            label={toggle.label}
            {...(toggle.disabled === undefined ? {} : { disabled: toggle.disabled })}
            {...(toggle.describedBy === undefined ? {} : { describedBy: toggle.describedBy })}
          />
        </span>
      );
  }
  const title = (
    <>
      {hasMore ? (
            <button
              type="button"
              className="it-open"
              aria-expanded={open}
              aria-controls={open ? moreId : undefined}
              onClick={() => props.onToggle?.()}
            >
              <Arrow />
              <span className="it-name">{props.name}</span>
            </button>
          ) : (
            <span className="it-name">{props.name}</span>
          )}
      {props.tags !== undefined && <span className="it-tags">{props.tags}</span>}
      {hints !== undefined && hints.warn.length + hints.info.length > 0 && (
        <span className="it-hints">
          {hints.warn.length > 0 && <Hint kind="warn" texts={hints.warn} />}
          {hints.info.length > 0 && <Hint kind="info" texts={hints.info} />}
        </span>
      )}
      {props.detail !== undefined && <p className="it-detail">{props.detail}</p>}
    </>
  );
  return (
    <li className={[...(open ? ['it', 'it-open-state'] : ['it']), ...(lead === null ? [] : ['it-led'])].join(' ')} data-item-id={props.id}>
      <div className="it-head">
        {lead === null ? (
          <div className="it-title">{title}</div>
        ) : (
          <div className="it-title it-title-lead">
            {lead}
            <div className="it-title-body">{title}</div>
          </div>
        )}
        <p className="it-say">
          <StateIcon kind={props.state.icon} />
          <span className={props.state.sayClass}>{props.state.say}</span>
        </p>
        {targets !== undefined && targets.list.length > 0 && (
          // One line of text, no list: the list of the entries keeps one item per entry. Read out as a sentence
          // („Ziele: A: in Ordnung, B: überfällig"); seen are the shapes and the names.
          <p className="it-targets">
            <span className="ov-visually-hidden">{`${targets.label}: `}</span>
            {targets.list.map((target, index) => (
              <Fragment key={target.id}>
                {index > 0 && <span className="ov-visually-hidden">, </span>}
                <span className="it-target" title={`${target.name}: ${target.say}`}>
                  <StateIcon kind={target.kind} />
                  <span className="it-target-name">{target.name}</span>
                  <span className="ov-visually-hidden">{`: ${target.say}`}</span>
                </span>
              </Fragment>
            ))}
          </p>
        )}
        <p className="it-meta">
          {last !== null && <span className="it-last">{`${t.overview.columns.lastBackup} ${last}`}</span>}
          {last !== null && size !== null && ' '}
          {size !== null && (
            <span className={size === t.overview.unknownSize ? 'it-size it-size-none' : 'it-size'} title={sizeTitle}>
              {size}
            </span>
          )}
        </p>
      </div>
      {props.alert}
      {props.extra !== undefined && <div className="it-extra">{props.extra}</div>}
      {open && (
        <div className="it-more" id={moreId}>
          {props.more}
        </div>
      )}
    </li>
  );
}

/** The list of entries (<ul class="it-list">); `label` names it for screen readers. */
export function ItemList(props: { label?: string; children: ReactNode }): JSX.Element {
  return (
    <ul className="it-list" aria-label={props.label}>
      {props.children}
    </ul>
  );
}
