import type { Overview } from '../api-types.ts';

/**
 * What the overview route reads. The demo has no fixed examples any more: its folders are the sample shares, its
 * containers and VMs those of the stand-ins of Docker and libvirt, all through the real overview.
 */
export interface OverviewProvider {
  getOverview(now: Date): Promise<Overview>;
}
