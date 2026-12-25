import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ApiErrorBody, ApiErrorCode, PingTestResult, PingView } from '../api-types.ts';
import type { Heartbeat } from '../notify/heartbeat.ts';
import { pingAddressOf } from '../notify/ping.ts';
import type { AppDeps } from './app.ts';

// The routes of the sign of life (Etappe 21), behind the sign-in like every route under /api. The address is a secret:
// an answer names its host only, and an unexpected error is logged by its name only.

const NAMED_ERRORS = { config: { logErrorNameOnly: true } };
/** As for the notifications (Design 17): in the demo the app calls only here. */
const DEMO_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost']);

export type PingRouteDeps = Pick<Heartbeat, 'view' | 'save' | 'setEnabled' | 'remove' | 'test'>;

function refuse(reply: FastifyReply, code: ApiErrorCode, field: string) {
  return reply.code(400).send({ error: { code, field } } satisfies ApiErrorBody);
}
const notFound = (reply: FastifyReply) => reply.code(404).send({ error: { code: 'not_found' } } satisfies ApiErrorBody);

/** The value of the one key a body may have; undefined when the body is anything else. */
function only(body: unknown, key: string): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === key ? (body as Record<string, unknown>)[key] : undefined;
}

export function registerPingRoutes(app: FastifyInstance, deps: AppDeps & { ping: PingRouteDeps }): void {
  const { ping } = deps;
  let testing = false;

  /** The address of a body as it is stored, or the code of the refusal. */
  function addressOf(body: unknown): { address: string } | { code: ApiErrorCode } {
    const typed = only(body, 'address');
    if (typeof typed !== 'string') return { code: 'invalid_input' };
    const address = pingAddressOf(typed);
    if (address === null) return { code: 'ping_address_invalid' };
    if (deps.demo && !DEMO_HOSTS.has(new URL(address).hostname)) return { code: 'notify_demo_local_only' };
    return { address };
  }

  app.get('/api/ping', NAMED_ERRORS, async (): Promise<PingView> => ping.view());

  app.put('/api/ping', NAMED_ERRORS, async (request, reply) => {
    const input = addressOf(request.body);
    if ('code' in input) return refuse(reply, input.code, 'address');
    ping.save(input.address);
    return ping.view();
  });

  app.patch('/api/ping', NAMED_ERRORS, async (request, reply) => {
    const enabled = only(request.body, 'enabled');
    if (typeof enabled !== 'boolean') return refuse(reply, 'invalid_input', 'enabled');
    return ping.setEnabled(enabled) ? ping.view() : notFound(reply);
  });

  app.delete('/api/ping', NAMED_ERRORS, async (_request, reply) => (ping.remove() ? reply.code(204).send() : notFound(reply)));

  /** With an address: that one; without a body: the stored one. Writes nothing. */
  app.post('/api/ping/test', NAMED_ERRORS, async (request, reply) => {
    let address: string | undefined;
    if (request.body !== undefined && request.body !== null) {
      const input = addressOf(request.body);
      if ('code' in input) return refuse(reply, input.code, 'address');
      address = input.address;
    }
    if (testing) return reply.code(409).send({ error: { code: 'notify_test_running' } } satisfies ApiErrorBody);
    testing = true;
    try {
      const result: PingTestResult | null = await ping.test(address);
      return result ?? notFound(reply);
    } finally {
      testing = false;
    }
  });
}
