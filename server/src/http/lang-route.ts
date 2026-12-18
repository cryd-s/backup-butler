import type { FastifyInstance } from 'fastify';
import { pageLanguage } from '../language.ts';
import type { AppDeps } from './app.ts';

// GET /lang.js (Etappe 14, Design 4.1): the one small script the page loads before it starts, so it knows its language
// without a request that needs a session. One of exactly three fixed lines; nothing of the request ever reaches it.
const BODIES = {
  de: 'document.documentElement.lang="de";document.documentElement.dataset.ubLang="de";',
  en: 'document.documentElement.lang="en";document.documentElement.dataset.ubLang="en";',
  auto: 'document.documentElement.dataset.ubLang="auto";',
} as const;

export function registerLangRoute(app: FastifyInstance, deps: Pick<AppDeps, 'settings' | 'accounts'>): void {
  app.get('/lang.js', async (_request, reply) => {
    const language = pageLanguage(deps.settings, deps.accounts.get() !== null);
    // The app sends nosniff: a wrong type would block the script.
    return reply.type('text/javascript; charset=utf-8').header('cache-control', 'no-store').send(BODIES[language]);
  });
}
