import { useId } from 'react';
import type { JSX } from 'react';

export type StateKind = 'ok' | 'warning' | 'error' | 'run' | 'off' | 'info';

/** The cut-outs of each shape, drawn black on the white of the mask. */
const CUTS: Record<StateKind, JSX.Element | null> = {
  // A tick in a circle.
  ok: <path d="M4.6 8.3l2.3 2.3 4.6-4.8" fill="none" stroke="#000" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />,
  // An exclamation mark in a triangle.
  warning: (
    <>
      <path d="M8 5.4v4" fill="none" stroke="#000" strokeWidth="1.9" strokeLinecap="round" />
      <circle cx="8" cy="12.1" r="1.05" fill="#000" />
    </>
  ),
  // A cross in an octagon.
  error: <path d="M5.7 5.7l4.6 4.6M10.3 5.7l-4.6 4.6" fill="none" stroke="#000" strokeWidth="1.9" strokeLinecap="round" />,
  // A ring with half a disc inside: the inside of the ring cut out, the right half put back.
  run: (
    <>
      <circle cx="8" cy="8" r="6" fill="#000" />
      <path d="M8 3.6a4.4 4.4 0 0 1 0 8.8z" fill="#fff" />
    </>
  ),
  // An empty ring.
  off: <circle cx="8" cy="8" r="6" fill="#000" />,
  info: null,
};

/** The outline each shape is cut from. */
const SHAPES: Record<StateKind, (mask: string) => JSX.Element> = {
  ok: (mask) => <circle cx="8" cy="8" r="7.5" fill="currentColor" mask={mask} />,
  warning: (mask) => (
    <path d="M6.7 1.75a1.5 1.5 0 0 1 2.6 0l6.45 11.2a1.5 1.5 0 0 1-1.3 2.25H1.55a1.5 1.5 0 0 1-1.3-2.25z" fill="currentColor" mask={mask} />
  ),
  error: (mask) => <path d="M5.1 0.6h5.8l4.5 4.5v5.8l-4.5 4.5H5.1L0.6 10.9V5.1z" fill="currentColor" mask={mask} />,
  run: (mask) => <circle cx="8" cy="8" r="7.5" fill="currentColor" mask={mask} />,
  off: (mask) => <circle cx="8" cy="8" r="7.5" fill="currentColor" mask={mask} />,
  info: (mask) => <circle cx="8" cy="8" r="3.25" fill="currentColor" mask={mask} />,
};

/**
 * The shape of a state (design A6.1): ok a circle with a tick, warning a triangle with an exclamation mark, error an
 * octagon with a cross, run a half disc in a ring, off an empty ring, info a small dot. In the colour of its class,
 * as large as the text around it. Hidden from screen readers: the words beside it say the state.
 */
export function StateIcon(props: { kind: StateKind; className?: string }): JSX.Element {
  // React's ids hold characters that need escaping in url(#…); the mask's id keeps only letters, digits, _ and -.
  const maskId = `si-mask-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`;
  const className = props.className === undefined ? `si si-${props.kind}` : `si si-${props.kind} ${props.className}`;
  return (
    <svg
      className={className}
      viewBox="0 0 16 16"
      width="1em"
      height="1em"
      aria-hidden="true"
      focusable="false"
      data-kind={props.kind}
    >
      <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="16" height="16">
        <rect width="16" height="16" fill="#fff" />
        {CUTS[props.kind]}
      </mask>
      {SHAPES[props.kind](`url(#${maskId})`)}
    </svg>
  );
}
