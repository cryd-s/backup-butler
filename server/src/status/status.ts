import { collectFacts, type StatusDeps } from './facts.ts';
import { statusOf } from './reasons.ts';
import type { StatusSource } from './view.ts';

export type { StatusDeps } from './facts.ts';

/**
 * The state of the server alone (Design 2.1): what the notifications ask for, without the sizes of copies. Reads what
 * the overview reads (collectFacts) and judges it as the overview does (statusOf), so both say the same.
 */
export function createStatus(deps: StatusDeps): StatusSource {
  return {
    async get(now: Date) {
      return statusOf(await collectFacts(deps, now), now);
    },
  };
}
