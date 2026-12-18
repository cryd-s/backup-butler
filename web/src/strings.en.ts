// The English texts of the page (Etappe 14), put together from the parts under strings.en/. Each part is a Pick of
// `Texts`, so the compiler names every group that is missing here and every sentence that is missing in a part.
import type { Texts } from './strings.de.ts';
import { basePart, dueDayEn, googleWayEn, sinceDayEn } from './strings.en/base.ts';
import { formatPart } from './strings.en/format.ts';
import { logPart } from './strings.en/log.ts';
import { overviewPart } from './strings.en/overview.ts';
import { programPart } from './strings.en/program.ts';
import { restorePart } from './strings.en/restore.ts';
import { settingsPart } from './strings.en/settings.ts';
import { setupPart } from './strings.en/setup.ts';

export const en: Texts = {
  ...basePart,
  ...setupPart,
  ...overviewPart,
  ...restorePart,
  ...programPart,
  ...logPart,
  ...settingsPart,
  ...formatPart,
};

export { dueDayEn, googleWayEn, sinceDayEn };
