import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../strings.ts';
import '../styles/dialog.css';

// Built without the native <dialog>: jsdom 31 has no showModal(), so its
// behaviour could not be tested. A dialog lies in a portal on the body,
// above the page and above any dialog opened before it.
//
// React passes events up through a portal along the React tree, not the
// page. A submit stops at the dialog, so it never reaches a form around the
// place the dialog was opened from. Click and keydown still go on up to the
// opener's React ancestors: a dialog must not be rendered inside a clickable
// row that opens it.

/** An open dialog, as this module keeps it. */
interface Layer {
  /** The dimmed area the dialog lies in; a direct child of <body>. */
  element: HTMLElement;
  panel: HTMLElement;
  /**
   * Where focus goes when it closes, the first that is still there: its
   * opener, then the openers of dialogs below it that closed while it lay on top.
   */
  returnTo: Element[];
}

/** The open dialogs, the topmost last. Only the topmost answers Esc, Tab and a click beside it. */
const layers: Layer[] = [];

/** The elements this module made inert. An element that was inert before stays as it was. */
const madeInert = new Set<Element>();

/**
 * Everything on the body except the topmost dialog is inert: the page and
 * any dialog below. With no dialog open, nothing this module made inert stays so.
 */
function updateInert(): void {
  const top = layers.at(-1)?.element;
  const wanted = new Set<Element>();
  if (top !== undefined) {
    for (const child of document.body.children) {
      if (child !== top && (madeInert.has(child) || !child.hasAttribute('inert'))) wanted.add(child);
    }
  }
  for (const element of madeInert) {
    if (wanted.has(element)) continue;
    element.removeAttribute('inert');
    madeInert.delete(element);
  }
  for (const element of wanted) {
    if (madeInert.has(element)) continue;
    element.setAttribute('inert', '');
    madeInert.add(element);
  }
}

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[contenteditable="true"]',
  '[tabindex]',
].join(', ');

/** What Tab can reach in the dialog, in page order. */
function focusablesIn(panel: HTMLElement): HTMLElement[] {
  return [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) => element.tabIndex >= 0 && element.closest('[hidden]') === null,
  );
}

function canTakeFocus(element: Element): element is HTMLElement {
  return (
    element instanceof HTMLElement &&
    element.isConnected &&
    element !== document.body &&
    element.closest('[inert]') === null
  );
}

/** Focus for a place that does not take it by itself; the tabindex it needs goes again with the focus. */
function focusLandingPlace(element: HTMLElement): void {
  if (!element.hasAttribute('tabindex')) {
    element.setAttribute('tabindex', '-1');
    element.addEventListener('blur', () => element.removeAttribute('tabindex'), { once: true });
  }
  element.focus();
}

/**
 * After the topmost dialog closed: back to the first of `returnTo` that is
 * still there. Is none, focus goes to the dialog that now lies on top, or to
 * the page's <main>, or to its first heading, so it does not fall to <body>.
 */
function returnFocus(returnTo: Element[]): void {
  const target = returnTo.find(canTakeFocus);
  const below = layers.at(-1);
  if (target !== undefined) {
    target.focus();
  } else if (below !== undefined) {
    below.panel.focus();
  } else {
    const landing = document.querySelector('main') ?? document.querySelector('h1, h2, h3, h4, h5, h6');
    if (landing instanceof HTMLElement && landing.closest('[inert]') === null) focusLandingPlace(landing);
  }
}

let pageStyle: { overflow: string; paddingRight: string } | null = null;

/** The page behind stays where it is. The scrollbar's room is kept, so nothing shifts sideways. */
function lockPage(): void {
  const root = document.documentElement;
  pageStyle = { overflow: root.style.overflow, paddingRight: root.style.paddingRight };
  // Without a layout (jsdom) both widths say nothing.
  const scrollbar = root.clientWidth > 0 ? window.innerWidth - root.clientWidth : 0;
  root.style.overflow = 'hidden';
  if (scrollbar > 0) root.style.paddingRight = `${scrollbar}px`;
}

function unlockPage(): void {
  if (pageStyle === null) return;
  const root = document.documentElement;
  root.style.overflow = pageStyle.overflow;
  root.style.paddingRight = pageStyle.paddingRight;
  pageStyle = null;
}

/**
 * A modal dialog. While open, focus stays in it and the page behind is
 * inert; Esc, the close button and a click beside it call `onClose`, and the
 * owner closes it by setting `open` to false. Focus then goes back to where
 * it was when it opened. Its content gets the first focus, unless an element
 * in it took focus itself; a dialog with nothing to focus takes it itself.
 */
export function Dialog(props: {
  title: string;
  open: boolean;
  onClose(): void;
  children: ReactNode;
  footer?: ReactNode;
}): React.JSX.Element | null {
  const titleId = useId();
  const layerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  /** This dialog's entry in `layers` while it is open. */
  const entryRef = useRef<Layer | null>(null);
  /** Whether the press that leads to a click began beside the dialog, not in it. */
  const pressedBeside = useRef(false);
  const close = useEffectEvent(() => props.onClose());

  // Noted while rendering the opening, before anything in the dialog (autoFocus) can take focus.
  const [opening, setOpening] = useState(() => ({
    open: props.open,
    opener: props.open ? document.activeElement : null,
  }));
  if (opening.open !== props.open) {
    setOpening({ open: props.open, opener: props.open ? document.activeElement : null });
  }

  useEffect(() => {
    const element = layerRef.current;
    const panel = panelRef.current;
    if (!opening.open || element === null || panel === null) return;
    const layer: Layer = { element, panel, returnTo: opening.opener === null ? [] : [opening.opener] };
    entryRef.current = layer;
    layers.push(layer);
    if (layers.length === 1) lockPage();
    updateInert();
    if (!panel.contains(document.activeElement)) {
      (focusablesIn(panel).find((item) => item !== closeRef.current) ?? panel).focus();
    }

    function keepTabInside(event: KeyboardEvent, panel: HTMLElement): void {
      const items = focusablesIn(panel);
      const first = items[0];
      const last = items.at(-1);
      if (first === undefined || last === undefined) return;
      const active = document.activeElement;
      const outside = active === panel || !(active instanceof Node) || !panel.contains(active);
      if (event.shiftKey ? outside || active === first : outside || active === last) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }

    function onKeyDown(event: KeyboardEvent): void {
      if (layers.at(-1) !== layer || panel === null) return;
      if (event.key === 'Tab') keepTabInside(event, panel);
      else if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
        event.preventDefault();
        close();
      }
    }

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      entryRef.current = null;
      const place = layers.indexOf(layer);
      if (place === -1) return;
      const wasTop = place === layers.length - 1;
      layers.splice(place, 1);
      // Closing below the top moves no focus; the dialog above takes over where it goes back to.
      if (!wasTop) layers[place]?.returnTo.push(...layer.returnTo);
      if (layers.length === 0) unlockPage();
      updateInert();
      if (wasTop) returnFocus(layer.returnTo);
    };
  }, [opening]);

  if (!props.open) return null;

  const isTop = () => entryRef.current !== null && layers.at(-1) === entryRef.current;

  return createPortal(
    <div
      ref={layerRef}
      className="dlg-beside"
      onPointerDown={(event) => {
        pressedBeside.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        // A click in an upper dialog reaches this one too: React passes it up through the portal.
        if (event.target === event.currentTarget && pressedBeside.current && isTop()) props.onClose();
        pressedBeside.current = false;
      }}
      // Forms in the dialog get their submit first; it goes no further.
      onSubmit={(event) => event.stopPropagation()}
    >
      <div ref={panelRef} className="dlg" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <div className="dlg-head">
          <h2 id={titleId} className="dlg-title">
            {props.title}
          </h2>
          <button ref={closeRef} type="button" className="dlg-close" aria-label={t.common.close} onClick={() => props.onClose()}>
            <svg
              viewBox="0 0 12 12"
              width="12"
              height="12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
            </svg>
          </button>
        </div>
        <div className="dlg-body">{props.children}</div>
        {props.footer !== undefined && <div className="dlg-foot">{props.footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
