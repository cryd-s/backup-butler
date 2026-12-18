import type { TargetKind } from '@api';
import type { JSX } from 'react';
import { formatBytes } from '../format.ts';
import { t } from '../strings.ts';
import { Icon, iconOfTarget } from './Icon.tsx';

/** What the app knows of the space of a target. */
export interface SpaceFacts {
  kind: TargetKind;
  usedBytes: number | null;
  freeBytes: number | null;
  totalBytes: number | null;
}

/** The share that is full (0 to 1), the same in whole percent, and the sentence that says it. */
export interface Space {
  share: number | null;
  percent: number | null;
  text: string;
}

/**
 * What the ring and its sentence say (T3.2), in this order: a target that tells its total and free (not S3, whose
 * total means nothing) has a share; else what it holds, if known; else that the size is unknown. Never a guess.
 */
export function spaceOf(facts: SpaceFacts): Space {
  const { kind, usedBytes, freeBytes, totalBytes } = facts;
  if (kind !== 's3' && totalBytes !== null && totalBytes > 0 && freeBytes !== null) {
    const share = Math.min(1, Math.max(0, (totalBytes - freeBytes) / totalBytes));
    const percent = Math.round(share * 100);
    return { share, percent, text: t.space.full(percent, formatBytes(freeBytes), formatBytes(totalBytes)) };
  }
  if (usedBytes !== null) return { share: null, percent: null, text: t.space.used(formatBytes(usedBytes)) };
  return { share: null, percent: null, text: t.space.unknown };
}

const RINGS = { 64: { r: 26, stroke: 7 }, 48: { r: 19, stroke: 5 }, 28: { r: 12, stroke: 3 } } as const;

/**
 * The ring of a target (T3.2): the track, the arc of the share from the top clockwise, the percent in the middle. Without
 * a share only the track and the symbol of the kind of target. The small ring (48) has no room for „100 %“ in 15 px
 * inside its 33 px (the number lay on the arc), so it always carries the symbol and leaves the percent to the sentence.
 * The ring of the map (28, the Unraid look of stage 12) is only the gauge: no label at all, the sentence beside it says
 * the share. Only the picture: the caller puts the sentence `spaceOf(facts).text` beside it, and the ring says nothing
 * the sentence does not say.
 */
export function SpaceRing(props: { facts: SpaceFacts; size: 64 | 48 | 28 }): JSX.Element {
  const space = spaceOf(props.facts);
  const { r, stroke } = RINGS[props.size];
  const middle = props.size / 2;
  const round = 2 * Math.PI * r;
  return (
    <span className="ring" data-size={props.size} aria-hidden="true">
      <svg viewBox={`0 0 ${props.size} ${props.size}`} width={props.size} height={props.size} focusable="false">
        <circle className="ring-track" cx={middle} cy={middle} r={r} fill="none" strokeWidth={stroke} />
        {space.share !== null && space.share > 0 && (
          <circle
            className="ring-arc"
            cx={middle}
            cy={middle}
            r={r}
            fill="none"
            strokeWidth={stroke}
            strokeLinecap={space.share < 1 ? 'round' : 'butt'}
            strokeDasharray={`${(space.share * round).toFixed(2)} ${round.toFixed(2)}`}
            transform={`rotate(-90 ${middle} ${middle})`}
          />
        )}
      </svg>
      {props.size !== 28 && (
        <span className="ring-label">
          {space.percent !== null && props.size === 64
            ? t.space.percent(space.percent)
            : <Icon name={iconOfTarget(props.facts.kind)} size="s" />}
        </span>
      )}
    </span>
  );
}

/** The ring as a bar for the phone (T3.2): a pill 10 px high, filled by the share. Nothing without a share. */
export function SpaceBar(props: { facts: SpaceFacts }): JSX.Element | null {
  const space = spaceOf(props.facts);
  if (space.share === null) return null;
  return (
    <span className="space-bar" aria-hidden="true">
      <span className="space-bar-fill" style={{ width: `${(space.share * 100).toFixed(1)}%` }} />
    </span>
  );
}
