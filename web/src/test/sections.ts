import type { AreaKind } from '@api';

const KINDS: readonly AreaKind[] = ['folders', 'docker', 'vms'];

/**
 * For tests of what stands inside the groups of the overview: this browser remembers all three open, as after a click
 * on each. On a first visit they are closed (stage 12); that default has its own tests in Section.test.tsx and
 * Overview.test.tsx, which clear the storage first.
 */
export function rememberSectionsOpen(): void {
  for (const kind of KINDS) localStorage.setItem(`ub.section.${kind}`, 'open');
}

/** A first visit: this browser remembers nothing for any group. */
export function forgetSections(): void {
  for (const kind of KINDS) localStorage.removeItem(`ub.section.${kind}`);
}
