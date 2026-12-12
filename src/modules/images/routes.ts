import type { FastifyPluginAsync } from 'fastify';
import type { ImageService, ImageSlot } from './service.ts';
import type { EventService } from '../events/service.ts';
import { LifecycleError } from '../events/service.ts';
import { decodeImage, normalizeImage, maximumImageBytes } from './processing.ts';

export const imageAdminRoutes: FastifyPluginAsync<{ service: ImageService }> = async (app, { service }) => {
  app.get<{ Params: { id: string } }>('/images/:id', async (request, reply) => {
    const id = Number(request.params.id);
    const image = Number.isSafeInteger(id) && id > 0 ? service.get(id) : null;
    if (!image) return reply.code(404).send();
    return reply.type(image.mimeType).send(image.data);
  });
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof LifecycleError)) throw error;
    return reply.code(400).send({ error: error.message });
  });
  app.post<{ Params: { slot: string; id: string }; Body: { expected: number | null; image: unknown } }>('/images/:slot/:id', {
    bodyLimit: Math.ceil(maximumImageBytes * 4 / 3) + 4096,
  }, async (request, reply) => {
    const { slot } = request.params;
    const id = Number(request.params.id);
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) throw new LifecycleError('Некорректная загрузка изображения');
    const { expected, image } = request.body;
    if (!['event', 'stage', 'final'].includes(slot) || !Number.isSafeInteger(id) || id < 1 ||
      !(expected === null || Number.isSafeInteger(expected) && expected > 0)) throw new LifecycleError('Некорректная ссылка изображения');
    const normalized = image === null ? null : await normalizeImage(decodeImage(image), (image as { mimeType: string }).mimeType);
    const imageId = service.replace(slot as ImageSlot, id, expected, normalized);
    return reply.send({ imageId });
  });
};
export const imagePublicRoutes: FastifyPluginAsync<{ service: ImageService; events: EventService }> = async (app, { service, events }) => {
  app.get<{ Params: { id: string } }>('/images/:id', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-cache');
    events.reconcile();
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1 || !service.publicImage(id)) return reply.code(404).header('Cache-Control', 'no-store').send();
    const image = service.get(id);
    if (!image) return reply.code(404).send();
    const etag = '"image-' + id + '"';
    reply.header('ETag', etag);
    if (request.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.type(image.mimeType).send(image.data);
  });
};
