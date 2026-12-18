import type { JSX, ReactNode, Ref } from 'react';
import { Icon, type IconName } from './Icon.tsx';
import { StateIcon } from './StateIcon.tsx';

export interface FoldProps {
  /** The id of the details: the anchor that opens it (`#ziele`, `#ziel-<id>`). */
  id: string;
  /** The symbol in the tile of a band; a card has no tile. */
  icon?: IconName;
  title: string;
  level: 2 | 3;
  /** The one line under the title: what is inside, in a few words. */
  line: ReactNode;
  /** A state of the level stands before the line; the line says it in words. */
  attention: 'error' | 'warning' | null;
  open: boolean;
  /** Asked with the new state when the person opens or closes it (or the browser's search opens it). */
  onToggle(open: boolean): void;
  /** `band`: a section of a page (a card with a tile); `card`: a block inside a band. */
  variant: 'band' | 'card';
  /** A band: right before the angle. A card: left, where a band has its tile (the ring of a target). */
  aside?: ReactNode;
  /** Class, ref and tabIndex of the heading, for a focus after an action (P4). */
  heading?: { className?: string; ref?: Ref<HTMLHeadingElement>; tabIndex?: -1 };
  children: ReactNode;
}

/**
 * A block that opens and closes (T3.1): a real `<details>` with its `<summary>`, steered from outside. `open` comes
 * from the caller; a click on the summary does not open it by itself but asks `onToggle` with the new state, and the
 * caller sets `open`. The content always stays in the DOM, so the browser's search finds it; when that search opens
 * the details, `onToggle` hears of it too. Setting `open` from outside asks nothing back, so there is no loop.
 */
export function Fold(props: FoldProps): JSX.Element {
  const Heading = props.level === 2 ? 'h2' : 'h3';
  const band = props.variant === 'band';
  const headingClass = props.heading?.className === undefined ? 'fold-title' : `fold-title ${props.heading.className}`;
  return (
    <details
      id={props.id}
      className={band ? 'fold fold-band card' : 'fold fold-card tile'}
      open={props.open}
      onToggle={(event) => {
        // Opened or closed by the browser itself (its search): tell the caller. Its own `open` asks nothing back.
        const now = event.currentTarget.open;
        if (now !== props.open) props.onToggle(now);
      }}
    >
      <summary
        onClick={(event) => {
          event.preventDefault();
          props.onToggle(!props.open);
        }}
      >
        {band && props.icon !== undefined && (
          <span className="fold-icon tile">
            <Icon name={props.icon} size="l" />
          </span>
        )}
        {!band && props.aside !== undefined && <span className="fold-aside">{props.aside}</span>}
        <span className="fold-text">
          <Heading className={headingClass} ref={props.heading?.ref} tabIndex={props.heading?.tabIndex}>
            {props.title}
          </Heading>
          <span className="fold-line">
            {props.attention !== null && <StateIcon kind={props.attention} />}
            <span>{props.line}</span>
          </span>
        </span>
        {band && props.aside !== undefined && <span className="fold-aside">{props.aside}</span>}
        <span className="fold-chevron">
          <Icon name="chevron" />
        </span>
      </summary>
      <div className="fold-body">{props.children}</div>
    </details>
  );
}
