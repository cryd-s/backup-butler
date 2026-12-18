import type { AreaKind, TargetView } from '@api';
import { useEffect, useState } from 'react';
import type { CSSProperties, JSX } from 'react';
import { formatList, formatTimeOfDay } from '../format.ts';
import { t } from '../strings.ts';
import { Icon } from './Icon.tsx';
import type { IconName } from './Icon.tsx';
import { StateIcon } from './StateIcon.tsx';
import '../styles/timeline.css';

export interface TimelineProps {
  /** The answer of the query ['targets'] the settings already make (GET /api/targets); undefined while it loads. */
  targets: readonly TargetView[] | undefined;
  /** The query failed. */
  failed: boolean;
  /** Only for tests; otherwise the component takes Date.now() and renders anew every 60 s. */
  now?: Date;
}

const DAY = 86_400_000;
const BIN = 1_800_000;
const HOUR = 3_600_000;
const KINDS: readonly AreaKind[] = ['folders', 'docker', 'vms'];
const ICONS: Record<AreaKind, IconName> = { folders: 'folders', docker: 'docker', vms: 'vms' };
const pad = (n: number) => String(n).padStart(2, '0');
/** The size of a dot (width and height of .tl-dot in timeline.css) and the room of one in a stack. */
const DOT = 22;
const STEP = 26;

/** One planned pair of target and kind. */
export interface TimelinePair {
  kind: AreaKind;
  targetIndex: number;
  targetName: string;
  /** Milliseconds since the epoch, or null while the schedule has no time. */
  due: number | null;
}

export interface TimelineDot { kind: AreaKind; x: number; slot: number; targetName: string }
export interface TimelineLabel { text: string; x: number }
export interface TimelineItem { kind: AreaKind; soon: boolean; due: number; targets: string[] }

export interface TimelineData {
  /** Pairs an entry ticks (usedBy), in the order of the targets then the kinds. */
  ticked: TimelinePair[];
  unreadable: { targetName: string; kind: AreaKind }[];
  dots: TimelineDot[];
  /** Height of the dot layer in stacks. */
  stack: number;
  labels: TimelineLabel[];
  items: TimelineItem[];
  /** The earliest pair after the 24 hours. */
  later: { due: number; kind: AreaKind; targetName: string } | null;
}

export function timelineOf(targets: readonly TargetView[], now: Date): TimelineData {
  const start = now.getTime();
  const ticked: TimelinePair[] = [];
  const unreadable: TimelineData['unreadable'] = [];
  targets.forEach((target, targetIndex) => {
    for (const kind of KINDS) {
      const view = target.kinds[kind];
      if (view.usedBy.length === 0) continue;
      if (view.effectiveSchedule === null) {
        unreadable.push({ targetName: target.name, kind });
        ticked.push({ kind, targetIndex, targetName: target.name, due: null });
        continue;
      }
      ticked.push({ kind, targetIndex, targetName: target.name, due: view.nextDueAt === null ? null : new Date(view.nextDueAt).getTime() });
    }
  });

  const shown = ticked.filter((p) => p.due !== null && p.due <= start + DAY) as (TimelinePair & { due: number })[];
  const xOf = (due: number) => Math.min(100, Math.max(0, ((due - start) / DAY) * 100));
  const binOf = (due: number) => Math.max(0, Math.floor((due - start) / BIN));

  const bins = new Map<number, (TimelinePair & { due: number })[]>();
  for (const pair of shown) {
    const key = binOf(pair.due);
    bins.set(key, [...(bins.get(key) ?? []), pair]);
  }
  const dots: TimelineDot[] = [];
  let stack = 1;
  for (const pairs of bins.values()) {
    const x = xOf(Math.min(...pairs.map((p) => p.due)));
    const ordered = [...pairs].sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.targetIndex - b.targetIndex);
    stack = Math.max(stack, ordered.length);
    ordered.forEach((pair, slot) => dots.push({ kind: pair.kind, x, slot, targetName: pair.targetName }));
  }

  const labels: TimelineLabel[] = [{ text: t.timeline.now, x: 0 }];
  const first = new Date(start);
  first.setMinutes(0, 0, 0);
  for (let h = first.getTime() + HOUR; h < start + DAY; h += HOUR) {
    const at = new Date(h);
    if (at.getHours() % 3 !== 0) continue;
    const x = xOf(h);
    if (x < 4 || x > 96) continue;
    labels.push({ text: `${pad(at.getHours())}:00`, x });
  }

  const groups = new Map<string, TimelineItem>();
  for (const pair of shown) {
    const soon = pair.due <= start;
    const key = `${soon ? 'soon' : pair.due}|${pair.kind}`;
    const item = groups.get(key);
    if (item === undefined) groups.set(key, { kind: pair.kind, soon, due: pair.due, targets: [pair.targetName] });
    else item.targets.push(pair.targetName);
  }
  const items = [...groups.values()].sort((a, b) => (a.soon ? -1 : b.soon ? 1 : 0) || a.due - b.due || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));

  const beyond = ticked
    .filter((p): p is TimelinePair & { due: number } => p.due !== null && p.due > start + DAY)
    .sort((a, b) => a.due - b.due || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.targetIndex - b.targetIndex)[0];
  const later = beyond === undefined ? null : { due: beyond.due, kind: beyond.kind, targetName: beyond.targetName };

  return { ticked, unreadable, dots, stack, labels, items, later };
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function whenOf(item: TimelineItem, now: Date): string {
  if (item.soon) return t.timeline.soon;
  const due = new Date(item.due);
  const clock = formatTimeOfDay(due.toISOString());
  return sameDay(due, now) ? t.timeline.today(clock) : t.timeline.tomorrow(clock);
}

/** The timeline „Die nächsten 24 Stunden“ (T5.8): what is planned, from the data the settings already have. */
export function Timeline(props: TimelineProps): JSX.Element {
  const [clock, setClock] = useState(() => new Date());
  useEffect(() => {
    if (props.now !== undefined) return undefined;
    const timer = setInterval(() => setClock(new Date()), 60_000);
    return () => clearInterval(timer);
  }, [props.now]);
  const now = props.now ?? clock;

  let body: JSX.Element;
  if (props.failed) {
    body = <p className="tl-note">{t.timeline.error}</p>;
  } else if (props.targets === undefined) {
    body = <p className="tl-note">{t.common.loading}</p>;
  } else if (props.targets.length === 0) {
    body = <p className="tl-note">{t.timeline.noTarget}</p>;
  } else {
    const data = timelineOf(props.targets, now);
    const unreadable = data.unreadable.length > 0 && (
      <ul className="tl-unreadable">
        {data.unreadable.map((one) => (
          <li key={`${one.targetName}|${one.kind}`}>
            <StateIcon kind="warning" /> {t.timeline.unreadable(one.targetName, t.overview.areas[one.kind])}
          </li>
        ))}
      </ul>
    );
    if (data.ticked.length === 0) {
      body = <p className="tl-note">{t.timeline.nothingTicked}</p>;
    } else if (data.items.length === 0) {
      // „Alles läuft nur von Hand“ is not true while a schedule cannot be read: then only its warning stands (M2).
      body = (
        <>
          {data.later !== null ? (
            <p className="tl-note">
              {t.timeline.next(
                `${pad(new Date(data.later.due).getDate())}.${pad(new Date(data.later.due).getMonth() + 1)}.`,
                formatTimeOfDay(new Date(data.later.due).toISOString()),
                t.overview.areas[data.later.kind],
                data.later.targetName,
              )}
            </p>
          ) : (
            data.unreadable.length === 0 && <p className="tl-note">{t.timeline.none}</p>
          )}
          {unreadable}
        </>
      );
    } else {
      body = (
        <>
          <div className="tl" aria-hidden="true">
            {/* Dots of DOT px (timeline.css), stacked STEP px apart, centred on their time. */}
            <div className="tl-dots" style={{ height: `${STEP * data.stack}px` }}>
              {data.dots.map((dot) => (
                <span
                  key={`${dot.kind}|${dot.targetName}`}
                  className={`tl-dot tl-${dot.kind}`}
                  style={{ left: `calc(${dot.x}% - ${DOT / 2}px)`, bottom: `${STEP * dot.slot}px` } as CSSProperties}
                >
                  <Icon name={ICONS[dot.kind]} size="s" />
                </span>
              ))}
            </div>
            <div className="tl-line" />
            <div className="tl-labels">
              {data.labels.map((label) => (
                <span key={label.text} className={label.x === 0 ? 'tl-label tl-label-now' : 'tl-label'} style={{ left: `${label.x}%` }}>
                  {label.text}
                </span>
              ))}
            </div>
          </div>
          <ul className="tl-list">
            {data.items.map((item) => (
              <li key={`${item.soon ? 'soon' : item.due}|${item.kind}`} className={`tl-item tl-${item.kind}`}>
                <Icon name={ICONS[item.kind]} size="s" />
                <span className="tl-text">{t.timeline.item(whenOf(item, now), t.overview.areas[item.kind], formatList(item.targets))}</span>
              </li>
            ))}
          </ul>
          {unreadable}
        </>
      );
    }
  }

  return (
    <section className="tl-block">
      <h3 className="tl-title">{t.timeline.title}</h3>
      {body}
    </section>
  );
}
