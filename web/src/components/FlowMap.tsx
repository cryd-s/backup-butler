import type { AreaKind, LiveRun, Overview, OverviewArea, OverviewPair, OverviewTargetSpace, StatusReason } from '@api';
import type { JSX, MouseEvent } from 'react';
import { Link } from 'react-router';
import { formatList } from '../format.ts';
import { t } from '../strings.ts';
import { Icon } from './Icon.tsx';
import { areaCount, pairKind } from './overviewParts.tsx';
import { SpaceBar, SpaceRing, spaceOf } from './SpaceRing.tsx';
import { openSection, sectionId } from './Section.tsx';
import { StateIcon } from './StateIcon.tsx';
import type { StateKind } from './StateIcon.tsx';

/** The three kinds, top to bottom on the left of the map. */
const KINDS: readonly AreaKind[] = ['folders', 'docker', 'vms'];

/** The rows of the map (T4.4): never measured, always these numbers. */
export interface FlowGeometry {
  /** The height of the map in px. */
  T: number;
  /** The least room of one target on the right. */
  S: number;
  /** The height of a row of the right column (T / targets): the component puts it on the rows, the lines end in its middle. */
  row: number;
  /** The height of a row of the left column (T / 3). */
  kindRow: number;
  /** The targets stand compact (more than three). */
  compact: boolean;
  /** The middle of the kind `i` (0 folders, 1 docker, 2 vms) on the left. */
  yL(i: number): number;
  /** The middle of the target `j` on the right. */
  yR(j: number): number;
}

/**
 * The room of one target (the Unraid look of stage 12): its node and a gap of about 8 px to the next. A node holds three
 * lines of one line each (name with the word of its kind in 15 px × 1.3; the sentence of its space and its state in
 * 13 px × 1.3), with padding and frame (overview.css `.ov-node`): 68 px at most. A multiple of 3, so the three rows of
 * the kinds are whole px too.
 */
const ROOM = 75;

/** The least height of the map: three kinds of at most 56 px with 8 px between them. */
const LEAST = 192;

/**
 * The geometry of the map for `n` targets: `S` 75, `T` at least 192. Both columns are cut into equal rows of fixed px
 * (`row`, `kindRow`), which the component puts on them, so a line ends in the middle of its node by construction, and a
 * node never makes its row grow. `compact` (more than three) only names the class of the right column.
 */
export function flowGeometry(n: number): FlowGeometry {
  const count = Math.max(1, n);
  const compact = count > 3;
  const S = ROOM;
  const T = Math.max(LEAST, count * S);
  const row = T / count;
  const kindRow = T / 3;
  return { T, S, row, kindRow, compact, yL: (i) => kindRow * (i + 0.5), yR: (j) => row * (j + 0.5) };
}

/** A number of the path, at most one decimal. */
const num = (value: number): string => String(Math.round(value * 10) / 10);

/** The curve from the kind at `yL` to the target at `yR` (400 wide, the SVG stretches it). */
export const curveOf = (yL: number, yR: number): string => `M0 ${num(yL)} C200 ${num(yL)} 200 ${num(yR)} 400 ${num(yR)}`;

/** The state of a link „kind → target": a problem (error or warning) or quiet; null when there is no link. */
export type LinkState = 'error' | 'warning' | 'quiet';

/**
 * Whether a switched-on entry of the area has a pair in the target, and the worst shape over those pairs: `error` and
 * `warning` are problems, everything else (ok, run, off) is quiet. null: no link.
 */
export function linkState(area: OverviewArea | undefined, targetId: string): LinkState | null {
  if (area === undefined) return null;
  let found = false;
  let worst: LinkState = 'quiet';
  for (const item of area.items) {
    if (!item.enabled) continue;
    for (const pair of item.pairs) {
      if (pair.targetId !== targetId) continue;
      found = true;
      const kind = pairKind(pair);
      if (kind === 'error') worst = 'error';
      else if (kind === 'warning' && worst !== 'error') worst = 'warning';
    }
  }
  return found ? worst : null;
}

/**
 * The stroke of a line by its state (T4.4, thinner in the Unraid look of stage 12): quiet solid 1.5, running as before
 * dashed 12 12 at 3 (it flows in CSS, with a halo under it), a problem dotted 1 6 at 3 with round ends (thinner dots
 * could not be seen). As attributes, so the pattern stands without the style sheet too.
 */
const STROKES: Record<LinkState | 'running', { strokeWidth: number; strokeDasharray?: string; strokeLinecap?: 'round' }> = {
  quiet: { strokeWidth: 1.5 },
  running: { strokeWidth: 3, strokeDasharray: '12 12' },
  error: { strokeWidth: 3, strokeDasharray: '1 6', strokeLinecap: 'round' },
  warning: { strokeWidth: 3, strokeDasharray: '1 6', strokeLinecap: 'round' },
};

/** The kind and target a run backs up to now: not during a restore, a clean-up or a check. */
export function runningLink(live: LiveRun | null): { area: AreaKind; targetId: string } | null {
  if (live === null || live.area === undefined || live.targetId === undefined) return null;
  if (live.restore !== undefined || live.cleanUpTarget !== undefined || live.checkTarget !== undefined) return null;
  return { area: live.area, targetId: live.targetId };
}

/** The level of a reason of the server about the target, if it names one and is a problem. */
function reasonLevel(reason: StatusReason, targetId: string): 'error' | 'warning' | null {
  if (!('targetId' in reason) || reason.targetId !== targetId) return null;
  return reason.level === 'error' ? 'error' : reason.level === 'warning' ? 'warning' : null;
}

/** What the map knows of one target: its links, its state in words and as a shape, its space. */
interface TargetLook {
  target: OverviewTargetSpace;
  state: string;
  shape: StateKind;
  space: string;
  name: string;
}

/** What the map knows of one kind: its area, the links into the targets, its numbers and its name. */
interface KindLook {
  kind: AreaKind;
  area: OverviewArea | undefined;
  on: number;
  links: { targetIndex: number; state: LinkState }[];
  line: string;
  name: string;
}

function kindLook(kind: AreaKind, area: OverviewArea | undefined, targets: readonly OverviewTargetSpace[]): KindLook {
  const word = t.flow.area[kind];
  const on = area?.items.filter((item) => item.enabled).length ?? 0;
  const links = targets.flatMap((target, targetIndex) => {
    const state = linkState(area, target.id);
    return state === null ? [] : [{ targetIndex, state }];
  });
  if (on === 0) return { kind, area, on, links: [], line: t.flow.nothingOn[kind], name: t.flow.nothingOnName(word) };
  if (links.length === 0) return { kind, area, on, links, line: t.flow.noTicks(word), name: t.flow.noTicks(word) };
  const names = links.map((link) => targets[link.targetIndex]!.name);
  return { kind, area, on, links, line: areaCount(area!).text, name: t.flow.goesTo(word, formatList(names)) };
}

/** The pairs of the switched-on entries of every kind that go into the target. */
const pairsInto = (kinds: readonly KindLook[], targetId: string): OverviewPair[] =>
  kinds.flatMap((kind) => (kind.area?.items ?? []).filter((item) => item.enabled).flatMap((item) => item.pairs.filter((pair) => pair.targetId === targetId)));

/** Every pair into the target waits for its first backup or is in its first upload: no backup reached it yet. */
function waitsForFirst(kinds: readonly KindLook[], targetId: string): boolean {
  const pairs = pairsInto(kinds, targetId);
  return pairs.length > 0 && pairs.every((pair) => pair.state === 'waiting' || pair.state === 'first_upload' || pair.state === 'first_upload_paused');
}

function targetLook(target: OverviewTargetSpace, kinds: readonly KindLook[], overview: Overview, live: LiveRun | null, index: number): TargetLook {
  const into = kinds.flatMap((kind) => kind.links.filter((link) => link.targetIndex === index).map((link) => ({ kind: kind.kind, state: link.state })));
  const levels = overview.status.reasons.map((reason) => reasonLevel(reason, target.id));
  const kindsWith = (state: LinkState): string | null => {
    const words = into.filter((link) => link.state === state).map((link) => t.flow.area[link.kind]);
    return words.length === 0 ? null : formatList(words);
  };
  let state: string;
  let shape: StateKind;
  if (into.some((link) => link.state === 'error') || levels.includes('error')) {
    state = t.flow.state.error(kindsWith('error'));
    shape = 'error';
  } else if (into.some((link) => link.state === 'warning') || levels.includes('warning')) {
    state = t.flow.state.warning(kindsWith('warning'));
    shape = 'warning';
  } else if (live?.cleanUpTarget?.id === target.id) {
    state = t.settings.targets.pruning;
    shape = 'run';
  } else if (live?.checkTarget?.id === target.id) {
    state = t.flow.checking;
    shape = 'run';
  } else if (into.length === 0) {
    state = t.settings.targets.usedByNone;
    shape = 'off';
  } else if (waitsForFirst(kinds, target.id)) {
    // Nothing reached it yet (M1 of review B1): not „in Ordnung"; the hollow ring, or run while a first upload is under way.
    state = t.overview.waitingFirst;
    shape = pairsInto(kinds, target.id).some((pair) => pairKind(pair) === 'run') ? 'run' : 'off';
  } else {
    state = t.flow.state.ok;
    shape = 'ok';
  }
  const space = spaceOf(target).text;
  return { target, state, shape, space, name: t.flow.targetName(target.name, t.flow.kind[target.kind], state, space) };
}

/** Opens the group of the kind, scrolls to it and puts the focus on its toggle (a click on a node of the map). */
function goToGroup(event: MouseEvent<HTMLAnchorElement>, kind: AreaKind): void {
  event.preventDefault();
  openSection(kind);
  const section = document.getElementById(sectionId(kind));
  if (section === null) return;
  section.scrollIntoView?.({ block: 'start' });
  section.querySelector<HTMLButtonElement>('.ov-section-toggle')?.focus({ preventScroll: true });
}

/** The link of a kind, in the map and in the list: its name hidden, what is seen hidden from screen readers. */
function KindLink(props: { look: KindLook; className: string; children: JSX.Element | JSX.Element[] }) {
  const { look } = props;
  return (
    <a href={`#${sectionId(look.kind)}`} className={props.className} onClick={(event) => goToGroup(event, look.kind)}>
      <span className="ov-visually-hidden">{look.name}</span>
      {props.children}
    </a>
  );
}

/** The link of a target to its card in the settings. */
function TargetLink(props: { look: TargetLook; className: string; children: JSX.Element | JSX.Element[] }) {
  return (
    <Link to={`/einstellungen#ziel-${props.look.target.id}`} className={props.className}>
      <span className="ov-visually-hidden">{props.look.name}</span>
      {props.children}
    </Link>
  );
}

/** The sign of attention of a kind on the left of the map (T4.10, M5 of review B1): the worst of its lines, null when all are quiet. */
function worstOf(look: KindLook): 'error' | 'warning' | null {
  if (look.links.some((link) => link.state === 'error')) return 'error';
  return look.links.some((link) => link.state === 'warning') ? 'warning' : null;
}

/** The tile of a kind: its symbol on 16 % of its colour. */
const KindTile = (props: { kind: AreaKind }) => (
  <span className={`ov-kind-tile ov-kind-${props.kind}`}>
    <Icon name={props.kind} />
  </span>
);

/**
 * The map „Was wohin geht" (T4.4, T4.5): on the left the three kinds, on the right the targets, between them a line for
 * every kind that goes into a target, in the colour of the kind. Only from the overview: no request, no live check. Under
 * 700 px the same as two lists of links; both stand in the DOM and CSS shows one.
 */
export function FlowMap(props: { overview: Overview; live: LiveRun | null }) {
  const { overview, live } = props;
  const targets = overview.targets;
  const kinds = KINDS.map((kind) => kindLook(kind, overview.areas.find((area) => area.kind === kind), targets));
  const looks = targets.map((target, index) => targetLook(target, kinds, overview, live, index));
  const geometry = flowGeometry(targets.length);
  const { T } = geometry;

  // The run's link, drawn for the time of the run even when no pair of the kind ticks the target yet.
  const running = runningLink(live);
  const runningIndex = running === null ? -1 : targets.findIndex((target) => target.id === running.targetId);
  const runningKind = running === null ? -1 : KINDS.indexOf(running.area);
  const percent = live?.percent == null ? null : Math.round(live.percent * 100);
  const sign = runningIndex >= 0 && live?.itemName != null ? t.flow.running(live.itemName, percent) : null;

  const lines: { key: string; kind: AreaKind; d: string; state: LinkState | 'running' }[] = [];
  kinds.forEach((kind, i) => {
    for (const link of kind.links) {
      const isRunning = i === runningKind && link.targetIndex === runningIndex;
      lines.push({ key: `${kind.kind}-${link.targetIndex}`, kind: kind.kind, d: curveOf(geometry.yL(i), geometry.yR(link.targetIndex)), state: isRunning ? 'running' : link.state });
    }
  });
  if (runningIndex >= 0 && runningKind >= 0 && !lines.some((line) => line.state === 'running')) {
    const kind = KINDS[runningKind]!;
    lines.push({ key: `${kind}-${runningIndex}`, kind, d: curveOf(geometry.yL(runningKind), geometry.yR(runningIndex)), state: 'running' });
  }

  const leftNodes = (
    <div className="ov-flow-kinds" style={{ height: `${T}px`, gridTemplateRows: `repeat(3, ${geometry.kindRow}px)` }}>
      {kinds.map((look) => {
        const worst = worstOf(look);
        return (
          <KindLink key={look.kind} look={look} className={look.on === 0 ? 'ov-node ov-node-kind ov-node-off' : 'ov-node ov-node-kind'}>
            <span className="ov-node-top" aria-hidden="true">
              <KindTile kind={look.kind} />
              <span className={`ov-node-name ov-kind-${look.kind}`}>{t.flow.area[look.kind]}</span>
              {worst !== null && <StateIcon kind={worst} className="ov-node-sign" />}
              <span className="ov-node-count">{look.on}</span>
            </span>
            <span className="ov-node-line" aria-hidden="true">
              {look.line}
            </span>
          </KindLink>
        );
      })}
    </div>
  );

  let right: JSX.Element;
  if (targets.length === 0) {
    right = (
      <div className="ov-flow-none tile">
        <p className="ov-flow-none-text">{t.flow.noTarget}</p>
        <Link className="sb-btn sb-btn-main" to="/einstellungen#ziele" state={{ addTarget: true }}>
          <Icon name="plus" />
          {t.flow.addTarget}
        </Link>
      </div>
    );
  } else {
    const middle = T / 2;
    const signTop = runningIndex >= 0 && runningKind >= 0 ? (geometry.yL(runningKind) + geometry.yR(runningIndex)) / 2 : middle;
    right = (
      <>
        <div className="ov-flow-lines" style={{ height: `${T}px` }} aria-hidden="true">
          <svg className="ov-flow-svg" viewBox={`0 0 400 ${T}`} preserveAspectRatio="none" focusable="false">
            {lines.map((line) => (
              <g key={line.key} className={`ov-link ov-kind-${line.kind} ov-link-${line.state}`}>
                {line.state === 'running' && <path className="ov-link-halo" d={line.d} strokeWidth={10} />}
                <path className="ov-link-path" d={line.d} {...STROKES[line.state]} />
              </g>
            ))}
          </svg>
          {sign !== null && (
            <span className={`ov-flow-sign ov-kind-${KINDS[runningKind]!}`} style={{ top: `${num(signTop)}px` }}>
              {sign}
            </span>
          )}
        </div>
        <div
          className={geometry.compact ? 'ov-flow-targets ov-flow-compact' : 'ov-flow-targets'}
          style={{ height: `${T}px`, gridTemplateRows: `repeat(${targets.length}, ${geometry.row}px)` }}
        >
          {looks.map((look) => (
            <TargetLink key={look.target.id} look={look} className="ov-node ov-node-target">
              <SpaceRing facts={look.target} size={28} />
              <span className="ov-node-text" aria-hidden="true">
                <span className="ov-node-name">{look.target.name}</span>
                <span className="ov-node-quiet">{t.flow.kind[look.target.kind]}</span>
                <span className="ov-node-quiet">{look.space}</span>
                <span className={`ov-node-state ov-node-state-${look.shape}`}>
                  <StateIcon kind={look.shape} />
                  {look.state}
                </span>
              </span>
            </TargetLink>
          ))}
        </div>
      </>
    );
  }

  return (
    <>
      <div className="ov-flow" style={{ minHeight: `${T}px` }}>
        {leftNodes}
        {right}
      </div>
      <div className="ov-flow-list">
        <ul className="ov-flow-list-kinds" aria-label={t.flow.areasList}>
          {kinds.map((look) => {
            const problems = look.links.filter((link) => link.state !== 'quiet');
            const runsHere = sign !== null && running?.area === look.kind && live?.itemName != null;
            return (
              <li key={look.kind} className="ov-flow-item">
                <KindLink look={look} className={look.on === 0 ? 'ov-flow-link ov-node-off' : 'ov-flow-link'}>
                  <span className="ov-flow-link-text" aria-hidden="true">
                    <KindTile kind={look.kind} />
                    <span className={`ov-node-name ov-kind-${look.kind}`}>{t.flow.area[look.kind]}</span>
                    <span className="ov-node-quiet">
                      {look.links.length > 0 ? `→ ${formatList(look.links.map((link) => targets[link.targetIndex]!.name))}` : look.line}
                    </span>
                  </span>
                </KindLink>
                {problems.map((link) => (
                  <p key={link.targetIndex} className="ov-flow-problem">
                    <StateIcon kind={link.state === 'error' ? 'error' : 'warning'} />
                    {t.flow.linkProblem(targets[link.targetIndex]!.name, link.state === 'error' ? t.flow.state.error(null) : t.flow.state.warning(null))}
                  </p>
                ))}
                {runsHere && <p className="ov-flow-problem">{t.flow.runningLine(live!.itemName!, percent)}</p>}
              </li>
            );
          })}
        </ul>
        {looks.length > 0 && (
          <ul className="ov-flow-list-targets" aria-label={t.flow.targetsList}>
            {looks.map((look) => (
              <li key={look.target.id} className="ov-flow-item">
                <TargetLink look={look} className="ov-flow-link">
                  <span className="ov-flow-link-text" aria-hidden="true">
                    <span className="ov-node-name">{look.target.name}</span>
                    <span className="ov-node-quiet">
                      {t.flow.kind[look.target.kind]} · {look.state}
                    </span>
                  </span>
                </TargetLink>
                <SpaceBar facts={look.target} />
                <p className="ov-flow-space">{look.space}</p>
              </li>
            ))}
          </ul>
        )}
        {looks.length === 0 && (
          <div className="ov-flow-none tile">
            <p className="ov-flow-none-text">{t.flow.noTarget}</p>
            <Link className="sb-btn sb-btn-main" to="/einstellungen#ziele" state={{ addTarget: true }}>
              <Icon name="plus" />
              {t.flow.addTarget}
            </Link>
          </div>
        )}
      </div>
    </>
  );
}
