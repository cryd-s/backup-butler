import type { JSX } from 'react';
import type { GoogleMark, GooglePicture as Picture } from '../strings.ts';

/** The picture's own measures, in units of its viewBox (T6.4). */
const WIDTH = 560;
const HEIGHT = 380;
/** The bar with the three dots and the address. */
const BAR = 40;
/** One mark below the other, each this high. */
const ROW = 56;
/** The first mark starts here: right under the bar. */
const FIRST = BAR + 2;
/** The left rail with its three grey bars. */
const RAIL = 72;
/** The centre of the numbered circle, and where the shape begins. */
const NUMBER_X = RAIL + 26;
const SHAPE_X = NUMBER_X + 24;
/** About how wide a letter of 15 units is: the shapes grow with their word. */
const LETTER = 7.6;

const wordWidth = (word: string) => Math.ceil(word.length * LETTER);

/** The numbered circle (22 across, amber) of a mark, as in the list of clicks. */
function number(n: number, cy: number): JSX.Element {
  return (
    <>
      <circle cx={NUMBER_X} cy={cy} r="11" fill="var(--accent)" />
      <text className="gp-num" x={NUMBER_X} y={cy + 5} textAnchor="middle" fontSize="14" fontWeight="700" fill="var(--on-accent)">
        {n}
      </text>
    </>
  );
}

/** The amber frame of 2 around a shape: what to click. */
function frame(x: number, y: number, width: number, height: number, radius: number): JSX.Element {
  return (
    <rect data-frame="" x={x - 4} y={y - 4} width={width + 8} height={height + 8} rx={radius + 4} fill="none" stroke="var(--accent)" strokeWidth="2" />
  );
}

/** One mark in a row of 56 from `top`: the shape of Google's control with its word, the frame and the number. */
function mark(item: GoogleMark, top: number): JSX.Element {
  const word = wordWidth(item.label);
  let shape: JSX.Element;
  let cy = top + 28;
  switch (item.shape) {
    case 'field': {
      // The word above, a field below it.
      const width = Math.max(240, word + 40);
      cy = top + 38;
      shape = (
        <>
          <text x={SHAPE_X} y={top + 16} fontSize="15" fill="var(--muted)">
            {item.label}
          </text>
          <rect x={SHAPE_X} y={top + 25} width={width} height="26" rx="6" fill="none" stroke="var(--field-line)" strokeWidth="1.5" />
          {frame(SHAPE_X, top + 25, width, 26, 6)}
        </>
      );
      break;
    }
    case 'button': {
      const width = word + 36;
      shape = (
        <>
          <rect x={SHAPE_X} y={top + 12} width={width} height="32" rx="16" fill="var(--line)" />
          <text x={SHAPE_X + width / 2} y={top + 33} textAnchor="middle" fontSize="15" fontWeight="700" fill="var(--text)">
            {item.label}
          </text>
          {frame(SHAPE_X, top + 12, width, 32, 16)}
        </>
      );
      break;
    }
    case 'choice':
    case 'check': {
      const width = word + 48;
      shape = (
        <>
          {item.shape === 'choice' ? (
            <circle cx={SHAPE_X + 19} cy={top + 28} r="7" fill="none" stroke="var(--text)" strokeWidth="2" />
          ) : (
            <rect x={SHAPE_X + 12} y={top + 21} width="14" height="14" rx="3" fill="none" stroke="var(--text)" strokeWidth="2" />
          )}
          <text x={SHAPE_X + 36} y={top + 33} fontSize="15" fill="var(--text)">
            {item.label}
          </text>
          {frame(SHAPE_X, top + 12, width, 32, 8)}
        </>
      );
      break;
    }
    default: {
      // 'text' (and a file inside a window, which the data never has): only the word.
      const width = word + 24;
      shape = (
        <>
          <text x={SHAPE_X + 12} y={top + 33} fontSize="15" fill="var(--text)">
            {item.label}
          </text>
          {frame(SHAPE_X, top + 12, width, 32, 8)}
        </>
      );
    }
  }
  return (
    <g key={item.n} data-mark={item.n} data-shape={item.shape} data-y={top}>
      {shape}
      {number(item.n, cy)}
    </g>
  );
}

/** The window of a page at Google: the bar with three dots and the address, a grey rail, the marks below each other. */
function pageWindow(address: string, marks: readonly GoogleMark[]): JSX.Element {
  return (
    <>
      <rect data-window="" x="1" y="1" width={WIDTH - 2} height={HEIGHT - 2} rx="16" fill="var(--panel-2)" stroke="var(--line)" strokeWidth="2" />
      {[22, 40, 58].map((cx) => (
        <circle key={cx} cx={cx} cy={BAR / 2} r="5" fill="var(--line)" />
      ))}
      <rect x="80" y="8" width={WIDTH - 96} height="24" rx="12" fill="var(--bg)" />
      <text className="gp-address" x="96" y="25" fontSize="15" fill="var(--muted)">
        {address}
      </text>
      <path d={`M2 ${BAR}H${WIDTH - 2}M${RAIL} ${BAR}V${HEIGHT - 2}`} fill="none" stroke="var(--line)" strokeWidth="1.5" />
      {[40, 30, 40].map((width, at) => (
        <rect key={at} x="16" y={BAR + 20 + at * 20} width={width} height="8" rx="4" fill="var(--line)" />
      ))}
      {marks.map((item, at) => mark(item, FIRST + at * ROW))}
    </>
  );
}

/** The last step: no page of Google, the file itself: a sheet with its corner (the symbol `file`, large) and its name. */
function sheet(marks: readonly GoogleMark[]): JSX.Element {
  const item = marks[0];
  const top = 70;
  return (
    <>
      <g data-sheet="" transform={`translate(${WIDTH / 2 - 60} ${top + 16}) scale(5)`} fill="none" stroke="var(--muted)" strokeWidth="0.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
        <path d="M14 3v5h5" />
      </g>
      {item !== undefined && (
        <g data-mark={item.n} data-shape={item.shape} data-y={top}>
          <text x={WIDTH / 2} y={top + 160} textAnchor="middle" fontSize="15" fill="var(--text)">
            {item.label}
          </text>
          {frame(WIDTH / 2 - 110, top, 220, 176, 12)}
          <circle cx={WIDTH / 2 - 140} cy={top + 88} r="11" fill="var(--accent)" />
          <text className="gp-num" x={WIDTH / 2 - 140} y={top + 93} textAnchor="middle" fontSize="14" fontWeight="700" fill="var(--on-accent)">
            {item.n}
          </text>
        </g>
      )}
    </>
  );
}

/**
 * The sketch of Google's page of a step (T6.4): neutral shapes in the app's own colours with Google's words, the marks
 * numbered as the list of clicks. Hidden from screen readers: the list of clicks says everything it shows.
 */
export function GooglePicture(props: { picture: Picture }): JSX.Element {
  const { address, marks } = props.picture;
  return (
    <svg className="gp" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} aria-hidden="true" focusable="false">
      {address === null ? sheet(marks) : pageWindow(address, marks)}
    </svg>
  );
}
