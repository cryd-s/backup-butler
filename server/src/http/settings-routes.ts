import type { FastifyInstance } from 'fastify';
import type { ApiErrorBody, GeneralSettings, Schedule } from '../api-types.ts';
import { nextDue, sentScheduleOf } from '../schedule/next.ts';
import { defaultSchedule } from '../schedule/target-schedule.ts';
import { LANGUAGE_SETTING, isLang, languageOf } from '../language.ts';
import { CATCH_UP_SETTING } from '../schedule/scheduler.ts';
import type { AppDeps } from './app.ts';
import { fieldOf } from './auth-routes.ts';

// The session guard and the request header check already cover everything under /api/.
const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

export function registerSettingsRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get('/api/settings/general', NAMED_ERRORS, async (): Promise<GeneralSettings> => ({
    catchUpMissed: deps.settings.get(CATCH_UP_SETTING) !== '0',
    language: languageOf(deps.settings),
  }));

  app.put('/api/settings/general', NAMED_ERRORS, async (request, reply) => {
    // At least one of the two; each one sent must be valid, or nothing is stored.
    const value = fieldOf(request.body, 'catchUpMissed');
    const language = fieldOf(request.body, 'language');
    const invalid = (field: string) => reply.code(400).send({ error: { code: 'invalid_input', field } } satisfies ApiErrorBody);
    if (value === undefined && language === undefined) return invalid('catchUpMissed');
    if (value !== undefined && typeof value !== 'boolean') return invalid('catchUpMissed');
    if (language !== undefined && !isLang(language)) return invalid('language');
    if (value !== undefined) deps.settings.set(CATCH_UP_SETTING, value ? '1' : '0');
    if (language !== undefined) deps.settings.set(LANGUAGE_SETTING, language);
    return reply.code(204).send();
  });

  // The overall schedule; null when the stored one is damaged.
  app.get('/api/settings/schedule', NAMED_ERRORS, async (): Promise<{ schedule: Schedule | null }> => ({
    schedule: defaultSchedule(deps.settings),
  }));

  app.put('/api/settings/schedule', NAMED_ERRORS, async (request, reply) => {
    const now = new Date();
    const stored = defaultSchedule(deps.settings);
    const schedule = sentScheduleOf(fieldOf(request.body, 'schedule'), stored, now);
    if (schedule === null) return reply.code(400).send({ error: { code: 'invalid_input', field: 'schedule' } } satisfies ApiErrorBody);
    // The due time of the targets that follow it moves only with a real change: saving it again must not lose a due or a
    // catch-up time.
    if (JSON.stringify(schedule) !== JSON.stringify(stored)) {
      deps.targets.setDefaultSchedule(schedule, nextDue(schedule, now)?.toISOString() ?? null);
      deps.events.emit({ type: 'changed', what: 'overview' });
      deps.events.emit({ type: 'changed', what: 'targets' });
    }
    return reply.code(204).send();
  });
}
