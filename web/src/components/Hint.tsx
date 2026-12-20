import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../strings.ts';
import { StateIcon } from './StateIcon.tsx';
import '../styles/items.css';

/** Where the words stand: fixed to the window, below the sign, or above it when there is no room below. */
type Place = { left: number; top?: number; bottom?: number };

const WIDTH = 320;
const EDGE = 8;
const GAP = 6;
/** Room the words need below the sign before they go above it. */
const ROOM = 150;

function placeOf(sign: DOMRect): Place {
  const left = Math.max(EDGE, Math.min(sign.left - 10, window.innerWidth - WIDTH - EDGE));
  const below = window.innerHeight - sign.bottom >= ROOM || sign.top < ROOM;
  return below ? { left, top: sign.bottom + GAP } : { left, bottom: window.innerHeight - sign.top + GAP };
}

/** An „i“ in a ring: the sign of a note that explains and asks for nothing. */
function InfoSign(): JSX.Element {
  return (
    <svg className="hint-sign" viewBox="0 0 16 16" width="1em" height="1em" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6.75" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M8 7.3v4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      <circle cx="8" cy="4.9" r="1" fill="currentColor" />
    </svg>
  );
}

/**
 * The notes of an entry behind its name, as one small sign (beta, 20.12.2026: the lines under the names made the lists
 * long): an „i“ for what explains, the warning triangle for what matters. The words show beside the sign while the
 * pointer is over it, while it has the focus, and after a click or tap until the focus leaves; `Escape` hides them.
 * They are drawn at the end of the page, fixed to the window: the list clips what stands in it. A screen reader reads
 * the words as the name of the sign, so nothing depends on the pointer.
 */
export function Hint(props: { kind: 'info' | 'warn'; texts: readonly string[] }): JSX.Element {
  const sign = useRef<HTMLButtonElement>(null);
  const [place, setPlace] = useState<Place | null>(null);
  /** Shown by a click or tap: the pointer leaving does not hide the words then. */
  const pinned = useRef(false);

  function show(): void {
    if (sign.current !== null) setPlace(placeOf(sign.current.getBoundingClientRect()));
  }

  function hide(): void {
    pinned.current = false;
    setPlace(null);
  }

  const shown = place !== null;
  // The words are fixed to the window: once the page moves under them they no longer point at their sign.
  useEffect(() => {
    if (!shown) return undefined;
    const away = (): void => {
      pinned.current = false;
      setPlace(null);
    };
    window.addEventListener('scroll', away, true);
    window.addEventListener('resize', away);
    return () => {
      window.removeEventListener('scroll', away, true);
      window.removeEventListener('resize', away);
    };
  }, [shown]);

  return (
    <>
      <button
        ref={sign}
        type="button"
        className={props.kind === 'warn' ? 'hint hint-warn' : 'hint'}
        data-hint={props.kind}
        onMouseEnter={show}
        onMouseLeave={() => {
          if (!pinned.current) setPlace(null);
        }}
        onFocus={show}
        onBlur={hide}
        onClick={() => {
          if (pinned.current) hide();
          else {
            pinned.current = true;
            show();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && shown) {
            event.stopPropagation();
            hide();
          }
        }}
      >
        {props.kind === 'warn' ? <StateIcon kind="warning" className="hint-sign" /> : <InfoSign />}
        <span className="ov-visually-hidden">{`${t.bulk.hint[props.kind]}: `}</span>
        {props.texts.map((text) => (
          <span key={text} className="ov-visually-hidden">
            {text}
          </span>
        ))}
      </button>
      {place !== null &&
        createPortal(
          <div className={props.kind === 'warn' ? 'hint-words hint-words-warn' : 'hint-words'} style={place} aria-hidden="true">
            {props.texts.map((text) => (
              <p key={text}>{text}</p>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
