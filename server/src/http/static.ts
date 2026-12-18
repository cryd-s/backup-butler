import path from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isApiRequest, pathReadings } from './guards.ts';

const PAGE = 'index.html';
// File names under assets/ carry a hash of their content.
const ASSETS_CACHE = 'public, max-age=31536000, immutable';

/**
 * Serves the files of the built web UI from `webDir`. Dotfiles count as
 * missing. A path that would leave the folder is refused by the plugin
 * (403) or names a file that does not exist (404).
 */
export function registerWebUi(app: FastifyInstance, webDir: string): void {
  const root = path.resolve(webDir);
  const assets = path.join(root, 'assets') + path.sep;
  app.register(fastifyStatic, {
    root,
    dotfiles: 'ignore',
    // Set in setHeaders instead, from where the file lies.
    cacheControl: false,
    setHeaders(reply, file) {
      reply.header('cache-control', file.startsWith(assets) ? ASSETS_CACHE : 'no-cache');
    },
  });
}

/**
 * A GET or HEAD the page answers: every path outside /api/ (by the guards'
 * own test), except the ones under /assets/ and the ones that end in a file
 * extension.
 */
export function isPageRequest(request: FastifyRequest): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  if (isApiRequest(request)) return false;
  const resolved = pathReadings(request.url)[2];
  return !/^\/assets(?:\/|$)/i.test(resolved) && !/\.[^/]*$/.test(resolved);
}

/** Answers with index.html; the app's router shows the view for the address. */
export function sendPage(reply: FastifyReply): FastifyReply {
  return reply.sendFile(PAGE);
}
