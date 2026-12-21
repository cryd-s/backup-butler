import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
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

/** One line of a note: plain words, or words with one small button under them (the owner can answer the note). */
export type HintLine = string | { text: string; action: { label: string; onClick(): void } };

/** How long the pointer may be away from both the sign and the words of a note with a button before they close. */
const GRACE_MS = 150;

const textOf = (line: HintLine): string => (typeof line === 'string' ? line : line.text);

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
 * They are drawn at the end of the page, fixed to the window: the list clips what stands in it; when the page scrolls
 * they follow their sign, and go once it is out of sight. A screen reader reads the words as the name of the sign, so
 * nothing depends on the pointer.
 *
 * A note with a button (a line with an `action`) is a bubble one can enter: the pointer may move from the sign into it
 * (a short grace), a click keeps it open until a click outside or `Escape`, and the keyboard goes by `Tab` from the sign
 * to the buttons (the bubble stands at the end of the page, so the focus is moved by hand); `Tab` from the last button
 * or `Escape` closes it and returns the focus to the sign. A bubble without a button behaves as before.
 * A press inside the bubble keeps it even where the press moves no focus there (Safari gives a button none): the sign
 * then loses the focus to nothing, and the click on the button must still find the bubble.
 */
export function Hint(props: { kind: 'info' | 'warn'; texts: readonly HintLine[] }): JSX.Element {
  const sign = useRef<HTMLButtonElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const live = props.texts.some((line) => typeof line !== 'string');
  /** The grace timer of a bubble with buttons. */
  const grace = useRef<number | null>(null);
  /** The next focus of the sign is a return from the bubble: it does not open the words again. */
  const quiet = useRef(false);
  const [place, setPlace] = useState<Place | null>(null);
  /** Shown by a click or tap: the pointer leaving does not hide the words then. */
  const pinned = useRef(false);
  /** The last press went into the bubble: the focus the sign loses by it does not close the words. */
  const pressedInside = useRef(false);

  function show(): void {
    if (sign.current !== null) setPlace(placeOf(sign.current.getBoundingClientRect()));
  }

  function stopGrace(): void {
    if (grace.current !== null) window.clearTimeout(grace.current);
    grace.current = null;
  }

  function hide(): void {
    stopGrace();
    pinned.current = false;
    pressedInside.current = false;
    setPlace(null);
  }

  /** Closes after the grace, unless the pointer is back on the sign or the words by then. */
  function hideSoon(): void {
    stopGrace();
    grace.current = window.setTimeout(hide, GRACE_MS);
  }

  /** The focus goes back to the sign without opening the words again. */
  function backToSign(): void {
    quiet.current = true;
    sign.current?.focus();
    quiet.current = false;
  }

  const buttons = (): HTMLButtonElement[] => Array.from(bubble.current?.querySelectorAll('button') ?? []);

  function onBubbleKey(event: ReactKeyboardEvent): void {
    if (event.key === 'Escape') {
      event.stopPropagation();
      hide();
      backToSign();
      return;
    }
    if (event.key !== 'Tab') return;
    const all = buttons();
    if (event.shiftKey && document.activeElement === all[0]) {
      event.preventDefault();
      sign.current?.focus();
    } else if (!event.shiftKey && document.activeElement === all[all.length - 1]) {
      event.preventDefault();
      hide();
      backToSign();
    }
  }

  const shown = place !== null;
  // The words are fixed to the window, so they are placed anew whenever the page moves under them or the window changes
  // (21.12.2026; before, any scroll took them away, also the one a focus or a click had just caused). They go when the
  // sign is out of sight: outside the window, or outside the frame of the list that scrolled it.
  useEffect(() => {
    if (!shown) return undefined;
    const moved = (event: Event): void => {
      const at = sign.current;
      if (at === null) return;
      const rect = at.getBoundingClientRect();
      const scrolled = event.target instanceof Element && event.target.contains(at) ? event.target.getBoundingClientRect() : null;
      const top = Math.max(0, scrolled?.top ?? 0);
      const bottom = Math.min(window.innerHeight, scrolled?.bottom ?? window.innerHeight);
      if (rect.bottom <= top || rect.top >= bottom) {
        pinned.current = false;
        setPlace(null);
      } else setPlace(placeOf(rect));
    };
    window.addEventListener('scroll', moved, true);
    window.addEventListener('resize', moved);
    return () => {
      window.removeEventListener('scroll', moved, true);
      window.removeEventListener('resize', moved);
    };
  }, [shown]);
  // A bubble with buttons: a press outside the sign and the bubble closes it; no timer outlives the sign.
  useEffect(() => {
    if (!shown || !live) return undefined;
    const outside = (event: Event): void => {
      const target = event.target as Node;
      // Told before the sign loses the focus by this press (a press comes before the blur it causes).
      pressedInside.current = bubble.current?.contains(target) === true;
      if (sign.current?.contains(target) || pressedInside.current) return;
      hide();
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, live]);
  useEffect(() => stopGrace, []);

  return (
    <>
      <button
        ref={sign}
        type="button"
        className={props.kind === 'warn' ? 'hint hint-warn' : 'hint'}
        data-hint={props.kind}
        onMouseEnter={() => {
          stopGrace();
          show();
        }}
        onMouseLeave={() => {
          if (pinned.current) return;
          if (live) hideSoon();
          else setPlace(null);
        }}
        onFocus={() => {
          stopGrace();
          // A press in the bubble counts only for the focus that press took from the sign.
          pressedInside.current = false;
          if (!quiet.current) show();
        }}
        onBlur={(event) => {
          // The focus going into the bubble keeps it, and so does a press there that moves no focus.
          const pressed = pressedInside.current;
          pressedInside.current = false;
          if (live && (bubble.current?.contains(event.relatedTarget as Node | null) || pressed)) return;
          hide();
        }}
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
          } else if (event.key === 'Tab' && !event.shiftKey && shown && live) {
            const first = buttons()[0];
            if (first !== undefined) {
              event.preventDefault();
              first.focus();
            }
          }
        }}
      >
        {props.kind === 'warn' ? <StateIcon kind="warning" className="hint-sign" /> : <InfoSign />}
        <span className="ov-visually-hidden">{`${t.bulk.hint[props.kind]}: `}</span>
        {props.texts.map((line) => (
          <span key={textOf(line)} className="ov-visually-hidden">
            {textOf(line)}
          </span>
        ))}
      </button>
      {place !== null &&
        createPortal(
          <div
            ref={bubble}
            className={`${props.kind === 'warn' ? 'hint-words hint-words-warn' : 'hint-words'}${live ? ' hint-words-live' : ''}`}
            style={place}
            aria-hidden={live ? undefined : 'true'}
            onMouseEnter={live ? stopGrace : undefined}
            onMouseLeave={live ? () => (pinned.current ? undefined : hideSoon()) : undefined}
            onKeyDown={live ? onBubbleKey : undefined}
            onBlur={
              live
                ? (event) => {
                    const next = event.relatedTarget as Node | null;
                    if (!bubble.current?.contains(next) && !sign.current?.contains(next)) hide();
                  }
                : undefined
            }
          >
            {props.texts.map((line) =>
              typeof line === 'string' ? (
                <p key={line}>{line}</p>
              ) : (
                <div key={line.text} className="hint-line">
                  <p aria-hidden="true">{line.text}</p>
                  <button
                    type="button"
                    className="sb-btn sb-btn-quiet hint-action"
                    onClick={() => {
                      line.action.onClick();
                      hide();
                      backToSign();
                    }}
                  >
                    {line.action.label}
                  </button>
                </div>
              ),
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
