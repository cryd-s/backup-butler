import type { Lang } from '../api-types.ts';
import { notifyTexts, type NotifyTexts } from './texts.ts';
import { notifyTextsEn } from './texts.en.ts';

/** The texts of the language of a message (Etappe 14); German unless English is asked for. */
export const notifyTextsFor = (lang: Lang): NotifyTexts => (lang === 'en' ? notifyTextsEn : notifyTexts);

/** The language a finished message was built in, told by the line of the state in its body; null where none is there. */
export function languageOfBody(body: string): Lang | null {
  const marker = (texts: NotifyTexts) => `\n\n${texts.section.standPrefix}`;
  const found = (['de', 'en'] as const)
    .map((lang) => ({ lang, at: body.indexOf(marker(notifyTextsFor(lang))) }))
    .filter((one) => one.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  return found === undefined ? null : found.lang;
}
