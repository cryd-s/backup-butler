import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { AreaKind } from '@api';
import { t } from '../strings.ts';
import { Icon } from './Icon.tsx';
import { StateIcon } from './StateIcon.tsx';

const storageKey = (id: AreaKind) => `ub.section.${id}`;

/** The name of the window event that opens a group (T4.4, T4.9): `detail` is its kind. */
export const OPEN_SECTION = 'ub:open-section';

/** The id of the outer element of a group; `/#bereich-docker` opens Docker when the page loads. */
export const sectionId = (id: AreaKind): string => `bereich-${id}`;

/** Asks the group of the kind to open (and to remember that), as a click on a node of the map does. */
export function openSection(kind: AreaKind): void {
  window.dispatchEvent(new CustomEvent<AreaKind>(OPEN_SECTION, { detail: kind }));
}

/**
 * What this browser remembers: open or closed. Without a memory (a first visit, or blocked storage) `first` decides,
 * and that is closed: his words of 13.12.2026, „standard gemäß bitte eingeklappt“ (stage 12).
 */
function readOpen(id: AreaKind, first: boolean): boolean {
  try {
    const stored = localStorage.getItem(storageKey(id));
    if (stored === 'open') return true;
    if (stored === 'closed') return false;
  } catch {
    // Storage blocked: as on a first visit.
  }
  return first;
}

function writeOpen(id: AreaKind, open: boolean): void {
  try {
    localStorage.setItem(storageKey(id), open ? 'open' : 'closed');
  } catch {
    // Storage blocked: the section still works, it just forgets on reload.
  }
}

/** Whether the address of the page asks for this group (`#bereich-<kind>`). */
function askedByHash(id: AreaKind): boolean {
  return typeof window !== 'undefined' && window.location.hash === `#${sectionId(id)}`;
}

/**
 * A collapsible group of the overview (Ordner, Docker, VMs; T4.9). Closed, it shows only its header line: the tile of the
 * kind, the name, the count with its shape and the angle, all in the toggle inside the `h2`. `aside` (the plan of the
 * targets) and `action` (the link that changes it) stand beside the toggle in that line, not in it: a button may not
 * hold another. `attention`: an entry of the area needs a look (the worst of them); the head then says „Bitte ansehen"
 * with the shape of that state. The children are rendered only while open. A window event `ub:open-section` with its
 * kind, and the address `#bereich-<kind>` when the page loads, open it. On a first visit it is closed (stage 12);
 * `startOpen` opens it then, for a group whose way forward is inside (the folders while none is chosen).
 */
export function Section(props: {
  id: AreaKind;
  title: string;
  summary: string;
  /** The shape beside the count: a tick when all is backed up, else the quiet ring. Without it the count stands alone. */
  summaryShape?: 'ok' | 'off';
  aside?: ReactNode;
  action?: ReactNode;
  attention?: 'error' | 'warning';
  /** Open on a first visit, while this browser remembers nothing for the group. What it remembers wins. */
  startOpen?: boolean;
  children: ReactNode;
}) {
  const { id } = props;
  const [open, setOpen] = useState(() => {
    if (!askedByHash(id)) return readOpen(id, props.startOpen === true);
    writeOpen(id, true);
    return true;
  });
  const bodyId = useId();
  const latest = useRef(open);
  latest.current = open;
  const sectionRef = useRef<HTMLElement>(null);
  const scrolled = useRef(false);

  // Asked for by the address: the group appears only once the overview has loaded, after the browser looked for it, so
  // it scrolls itself into view, once (M7 of review B1).
  useEffect(() => {
    if (scrolled.current || !askedByHash(id)) return;
    scrolled.current = true;
    sectionRef.current?.scrollIntoView?.({ block: 'start' });
  }, [id]);

  useEffect(() => {
    function onOpen(event: Event): void {
      if ((event as CustomEvent<AreaKind>).detail !== id) return;
      writeOpen(id, true);
      if (!latest.current) setOpen(true);
    }
    window.addEventListener(OPEN_SECTION, onOpen);
    return () => window.removeEventListener(OPEN_SECTION, onOpen);
  }, [id]);

  function toggle() {
    const next = !open;
    setOpen(next);
    writeOpen(id, next);
  }

  return (
    <section className={`ov-section ov-section-${id}`} id={sectionId(id)} ref={sectionRef}>
      <div className="ov-section-head">
        <h2 className="ov-section-heading">
          <button
            type="button"
            className="ov-section-toggle"
            aria-expanded={open}
            aria-controls={open ? bodyId : undefined}
            onClick={toggle}
          >
            <span className="ov-section-icon" aria-hidden="true">
              <Icon name={id} />
            </span>
            <span className="ov-section-title">{props.title}</span>
            {props.summary !== '' && (
              <span className="ov-summary">
                {props.summaryShape !== undefined && <StateIcon kind={props.summaryShape} />}
                {props.summary}
              </span>
            )}
            {props.attention !== undefined && (
              <span className={`sec-attention ov-when ov-when-${props.attention}`}>
                <StateIcon kind={props.attention} /> {t.overview.groups.attention}
              </span>
            )}
            <span className="ov-chevron" aria-hidden="true">
              <Icon name="chevron" />
            </span>
          </button>
        </h2>
        {(props.aside !== undefined || props.action !== undefined) && (
          <div className="ov-section-aside">
            {props.aside !== undefined && <span>{props.aside}</span>}
            {props.action}
          </div>
        )}
      </div>
      {open && (
        <div id={bodyId} className="ov-section-body">
          {props.children}
        </div>
      )}
    </section>
  );
}
