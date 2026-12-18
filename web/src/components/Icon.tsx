import type { TargetKind } from '@api';
import type { JSX } from 'react';

export type IconName =
  | 'folders'
  | 'docker'
  | 'vms'
  | 'disk'
  | 'usb'
  | 'nas'
  | 'server'
  | 'cloud'
  | 'bucket'
  | 'targets'
  | 'schedule'
  | 'notify'
  | 'security'
  | 'account'
  | 'help'
  | 'chevron'
  | 'copy'
  | 'external'
  | 'back'
  | 'next'
  | 'check'
  | 'plus'
  | 'file';

/** The drawing of each symbol in a box of 24 × 24, as lines (T2.6). No state: those are StateIcon's. */
const DRAWINGS: Record<IconName, JSX.Element> = {
  // A folder with its tab.
  folders: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  // Three stacked boxes: two below, one on top (no whale, no logo).
  docker: (
    <>
      <rect x="3" y="13" width="8" height="7" rx="1" />
      <rect x="13" y="13" width="8" height="7" rx="1" />
      <rect x="8" y="4" width="8" height="7" rx="1" />
    </>
  ),
  // A screen on its foot.
  vms: (
    <>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </>
  ),
  // A disk: a box with a dot.
  disk: (
    <>
      <rect x="3" y="6" width="18" height="12" rx="2" />
      <circle cx="16.5" cy="12" r="1" />
      <path d="M7 12h5" />
    </>
  ),
  // A plug.
  usb: (
    <>
      <path d="M9 3v4M15 3v4" />
      <path d="M6 7h12v5a6 6 0 0 1-12 0z" />
      <path d="M12 18v3" />
    </>
  ),
  // A box with two lights.
  nas: (
    <>
      <rect x="5" y="3" width="14" height="18" rx="2" />
      <circle cx="9" cy="7.5" r="0.75" />
      <circle cx="12" cy="7.5" r="0.75" />
      <path d="M9 16h6" />
    </>
  ),
  // Two slots of a rack.
  server: (
    <>
      <rect x="3" y="4" width="18" height="7" rx="1.5" />
      <rect x="3" y="13" width="18" height="7" rx="1.5" />
      <path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6" />
    </>
  ),
  // A cloud, neutral: the word says whose.
  cloud: <path d="M7 18h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6 9.5 4.25 4.25 0 0 0 7 18z" />,
  // A bucket.
  bucket: (
    <>
      <ellipse cx="12" cy="6" rx="8" ry="2.5" />
      <path d="M4 6l2 13a2 2 0 0 0 2 1.7h8a2 2 0 0 0 2-1.7L20 6" />
    </>
  ),
  // Stacked discs.
  targets: (
    <>
      <ellipse cx="12" cy="6" rx="8" ry="3" />
      <path d="M4 6v6c0 1.66 3.58 3 8 3s8-1.34 8-3V6" />
      <path d="M4 12v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6" />
    </>
  ),
  // A clock.
  schedule: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  // A bell.
  notify: (
    <>
      <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z" />
      <path d="M10 20.5a2 2 0 0 0 4 0" />
    </>
  ),
  // A shield.
  security: <path d="M12 3l7 3v5.5c0 4.5-3 8-7 9.5-4-1.5-7-5-7-9.5V6z" />,
  // A person.
  account: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4.5 20.5a7.5 7.5 0 0 1 15 0" />
    </>
  ),
  // A question mark in a circle.
  help: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6" />
      <path d="M12 17h.01" />
    </>
  ),
  // An angle pointing down.
  chevron: <path d="M6 9l6 6 6-6" />,
  // Two sheets.
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
    </>
  ),
  // An arrow out of a box.
  external: (
    <>
      <path d="M14 4h6v6M20 4l-9 9" />
      <path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
    </>
  ),
  // An arrow to the left.
  back: <path d="M19 12H5M11 6l-6 6 6 6" />,
  // An arrow to the right.
  next: <path d="M5 12h14M13 6l6 6-6 6" />,
  // A tick.
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  // A plus.
  plus: <path d="M12 5v14M5 12h14" />,
  // A sheet with a folded corner.
  file: (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
    </>
  ),
};

/** Every name of a symbol, in the order of T2.6. */
export const ICON_NAMES = Object.keys(DRAWINGS) as IconName[];

const SIZE_CLASS = { s: 'ic ic-s', m: 'ic', l: 'ic ic-l' } as const;

/**
 * One symbol of the app (T2.6): an SVG by hand, lines in the colour of the text around it. Always hidden from screen
 * readers and always beside a word that says it. The size comes from the class: `ic` 20 px, `ic-s` 16 px, `ic-l` 24 px.
 */
export function Icon(props: { name: IconName; size?: 's' | 'm' | 'l'; className?: string }): JSX.Element {
  const base = SIZE_CLASS[props.size ?? 'm'];
  return (
    <svg
      className={props.className === undefined ? base : `${base} ${props.className}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-icon={props.name}
    >
      {DRAWINGS[props.name]}
    </svg>
  );
}

const TARGET_ICONS: Record<TargetKind, IconName> = {
  local: 'disk',
  usb: 'usb',
  nas: 'nas',
  storagebox: 'server',
  sftp: 'server',
  onedrive: 'cloud',
  gdrive: 'cloud',
  s3: 'bucket',
};

/** The symbol of a kind of target (T2.6, P5): the ring without a share, the map and the cards of the targets. */
export function iconOfTarget(kind: TargetKind): IconName {
  return TARGET_ICONS[kind];
}
