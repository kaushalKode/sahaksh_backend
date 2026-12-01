import { Router } from 'express';
import { Event, Media } from '../../models/index.js';
import { hasRole, requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const mediaRouter = Router();
const canManageEvent = (req, eventId) =>
  hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId) || hasRole(req, 'OWNER');
const mediaFields = (body) =>
  Object.fromEntries(
    Object.entries({
      type: body.type,
      url: body.url,
      storageKey: body.storageKey,
      title: body.title,
      visibility: body.visibility,
      metadata: body.metadata,
    }).filter(([, v]) => v !== undefined),
  );

async function createMedia(req, res, next, eventId) {
  try {
    if (!canManageEvent(req, eventId)) throw new AppError('Insufficient permission', 403);
    res.status(201).json(await Media.create({ data: { ...mediaFields(req.body), eventId, uploadedBy: req.user.id } }));
  } catch (error) { next(error); }
}

mediaRouter.post('/media', requireAuth, (req, res, next) => createMedia(req, res, next, req.body.eventId));
mediaRouter.post('/events/:eventId/media', requireAuth, (req, res, next) => createMedia(req, res, next, req.params.eventId));

mediaRouter.get('/events/:eventId/media', async (req, res, next) => {
  try {
    const event = await Event.findFirst({
      where: { id: req.params.eventId, status: { in: ['PUBLISHED', 'LIVE', 'COMPLETED'] } },
    });
    if (!event) throw new AppError('Event not found', 404);
    res.json(await Media.findMany({
      where: { eventId: event.id, visibility: 'PUBLIC' },
      orderBy: { createdAt: 'desc' },
    }));
  } catch (error) { next(error); }
});

mediaRouter.patch('/media/:mediaId', requireAuth, async (req, res, next) => {
  try {
    const media = await Media.findUnique({ where: { id: req.params.mediaId } });
    if (!media) throw new AppError('Media not found', 404);
    if (!canManageEvent(req, media.eventId)) throw new AppError('Insufficient permission', 403);
    res.json(await Media.update({ where: { id: media.id }, data: mediaFields(req.body) }));
  } catch (error) { next(error); }
});

mediaRouter.delete('/media/:mediaId', requireAuth, async (req, res, next) => {
  try {
    const media = await Media.findUnique({ where: { id: req.params.mediaId } });
    if (!media) throw new AppError('Media not found', 404);
    if (!canManageEvent(req, media.eventId)) throw new AppError('Insufficient permission', 403);
    await Media.delete({ where: { id: media.id } });
    res.status(204).send();
  } catch (error) { next(error); }
});
