import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import type { PublicService } from './service.ts';
import type { FastifyPluginAsync } from 'fastify';

export const publicRoutes: FastifyPluginAsync<{ publicationsDir: string; service: PublicService }> = async (app, options) => {
  mkdirSync(options.publicationsDir, { recursive: true });

  await app.register(fastifyStatic, {
    root: fileURLToPath(new URL('../../../dist/assets/', import.meta.url)),
    prefix: '/assets/',
    index: false,
  });
  await app.register(async (publications) => {
    publications.addHook('onRequest', async (_request, reply) => {
      reply.header('Content-Security-Policy',
        "sandbox; default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'");
    });
    await publications.register(fastifyStatic, {
      root: options.publicationsDir,
      decorateReply: false,
    });
  }, { prefix: '/publications' });

  await app.register(async (pages) => {
    pages.addHook('onRequest', async (_request, reply) => {
      reply.header('Content-Security-Policy',
        "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'");
    });
    for (const fragment of [false, true]) {
      const render = async (slug: string | undefined, reply: import('fastify').FastifyReply) => {
        const model = options.service.page(slug);
        reply.header('Cache-Control', 'no-store');
        if (fragment || (slug !== undefined && !model.event)) reply.header('X-Robots-Tag', 'noindex');
        if (slug !== undefined && !model.event) reply.code(404);
        return reply.viewAsync(fragment ? 'public/content.ejs' : 'public/index.ejs', model);
      };
      pages.get(fragment ? '/state' : '/', async (_request, reply) => render(undefined, reply));
      pages.get<{ Params: { slug: string } }>(fragment ? '/events/:slug/state' : '/events/:slug', async (request, reply) => render(request.params.slug, reply));
    }
  });
};
