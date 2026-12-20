import { Router } from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  Event, EventRegistration, Media, MediaComment, MediaLike, Organization, OrganizationMember,
  Participant, Ticket, User,
} from '../../models/index.js';
import { hasRole, requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const mediaRouter = Router();
const uploadDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../uploads');
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: uploadDir,
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, /^image\/(jpeg|jpg|png|webp|gif)$/i.test(file.mimetype)),
});

const canManageEvent = (req, eventId) => hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId) || hasRole(req, 'OWNER');
const isRegisteredForEvent = async (userId, eventId) => {
  const [participant, ticket] = await Promise.all([
    Participant.findUnique({ where: { userId }, select: { id: true } }),
    Ticket.findFirst({ where: { userId, eventId, status: { not: 'CANCELLED' } }, select: { id: true } }),
  ]);
  if (!participant && !ticket) return false;
  if (participant && await EventRegistration.findFirst({ where: { eventId, participantId: participant.id, status: { not: 'CANCELLED' } }, select: { id: true } })) return true;
  return Boolean(ticket);
};
const parseTags = (value) => {
  if (value === undefined || value === null || value === '') return [];
  const tags = Array.isArray(value) ? value : String(value).split(',');
  return tags.map((tag) => String(tag).trim().toLowerCase()).filter(Boolean).slice(0, 20);
};
const publicMedia = (media, viewerId = null) => ({
  ...media,
  likeCount: media._count?.likes ?? media.likeCount ?? 0,
  commentCount: media._count?.comments ?? media.commentCount ?? 0,
  likedByMe: viewerId ? Boolean(media.likes?.some((like) => like.userId === viewerId)) : false,
  likes: undefined,
});
const mediaInclude = (viewerId) => ({
  uploader: { select: { id: true, name: true, username: true, avatarUrl: true } },
  _count: { select: { likes: true, comments: true } },
  ...(viewerId ? { likes: { where: { userId: viewerId }, select: { userId: true } } } : {}),
});

async function createUploadedMedia(req, res, next, eventId) {
  try {
    if (!req.file) throw new AppError('An image file is required', 422);
    const event = await Event.findUnique({ where: { id: eventId }, select: { id: true, status: true } });
    if (!event) throw new AppError('Event not found', 404);
    const manager = canManageEvent(req, eventId);
    const visibility = manager && req.body.visibility === 'PRIVATE' ? 'PRIVATE' : 'PUBLIC';
    const media = await Media.create({
      data: {
        eventId, uploadedBy: req.user.id, type: 'IMAGE',
        url: `/uploads/${path.basename(req.file.path)}`,
        storageKey: path.basename(req.file.path),
        title: req.body.title ? String(req.body.title).slice(0, 255) : undefined,
        caption: req.body.caption ? String(req.body.caption).slice(0, 1000) : undefined,
        tags: parseTags(req.body.tags), visibility,
        moderationStatus: 'PENDING',
      },
      include: mediaInclude(req.user.id),
    });
    res.status(201).json({ status: 'uploaded', media: publicMedia(media, req.user.id) });
  } catch (error) { next(error); }
}

mediaRouter.post('/events/:eventId/media/upload', requireAuth, upload.single('file'), (req, res, next) => createUploadedMedia(req, res, next, req.params.eventId));
mediaRouter.post('/media/upload', requireAuth, upload.single('file'), (req, res, next) => createUploadedMedia(req, res, next, req.body.eventId));

mediaRouter.post('/users/me/avatar', requireAuth, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw new AppError('An image file is required', 422);
    const user = await User.update({ where: { id: req.user.id }, data: { avatarUrl: `/uploads/${path.basename(req.file.path)}` } });
    res.status(201).json({ status: 'uploaded', avatarUrl: user.avatarUrl });
  } catch (error) { next(error); }
});

mediaRouter.post('/organizations/:organizationId/logo', requireAuth, upload.single('file'), async (req, res, next) => {
  try {
    if (!hasRole(req, 'OWNER') && !hasRole(req, 'ORG_ADMIN', 'ORGANIZATION', req.params.organizationId)) throw new AppError('Insufficient permission', 403);
    if (!req.file) throw new AppError('An image file is required', 422);
    const organization = await Organization.update({ where: { id: req.params.organizationId }, data: { logoUrl: `/uploads/${path.basename(req.file.path)}` } });
    res.status(201).json({ status: 'uploaded', organization });
  } catch (error) { next(error); }
});

mediaRouter.post('/organizations/:organizationId/media/upload', requireAuth, upload.single('file'), async (req, res, next) => {
  try {
    const organization = await Organization.findUnique({ where: { id: req.params.organizationId }, select: { id: true } });
    if (!organization) throw new AppError('Organization not found', 404);
    if (!hasRole(req, 'OWNER') && !hasRole(req, 'ORG_ADMIN', 'ORGANIZATION', organization.id)) throw new AppError('Insufficient permission', 403);
    if (!req.file) throw new AppError('An image file is required', 422);
    const media = await Media.create({ data: {
      organizationId: organization.id, uploadedBy: req.user.id, type: 'IMAGE',
      url: `/uploads/${path.basename(req.file.path)}`, storageKey: path.basename(req.file.path),
      title: req.body.title ? String(req.body.title).slice(0, 255) : undefined,
      caption: req.body.caption ? String(req.body.caption).slice(0, 1000) : undefined,
      tags: parseTags(req.body.tags), visibility: 'PUBLIC',
    }, include: mediaInclude(req.user.id) });
    res.status(201).json({ status: 'uploaded', media: publicMedia(media, req.user.id) });
  } catch (error) { next(error); }
});

mediaRouter.get('/users/me/media', requireAuth, async (req, res, next) => {
  try {
    const media = await Media.findMany({ where: { uploadedBy: req.user.id }, include: mediaInclude(req.user.id), orderBy: { createdAt: 'desc' } });
    res.json(media.map((item) => publicMedia(item, req.user.id)));
  } catch (error) { next(error); }
});

mediaRouter.get('/events/:eventId/media', async (req, res, next) => {
  try {
    const event = await Event.findFirst({ where: { id: req.params.eventId, status: { in: ['PUBLISHED', 'LIVE', 'COMPLETED'] } } });
    if (!event) throw new AppError('Event not found', 404);
    const media = await Media.findMany({ where: { eventId: event.id, visibility: 'PUBLIC', moderationStatus: 'APPROVED' }, include: mediaInclude(req.user?.id), orderBy: { createdAt: 'desc' } });
    res.json(media.map((item) => publicMedia(item, req.user?.id)));
  } catch (error) { next(error); }
});

mediaRouter.get('/events/:eventId/media/manage', requireAuth, async (req, res, next) => {
  try {
    if (!canManageEvent(req, req.params.eventId)) throw new AppError('Insufficient permission', 403);
    const media = await Media.findMany({ where: { eventId: req.params.eventId }, include: mediaInclude(req.user.id), orderBy: { createdAt: 'desc' } });
    res.json(media.map((item) => publicMedia(item, req.user.id)));
  } catch (error) { next(error); }
});

mediaRouter.patch('/media/:mediaId/moderation', requireAuth, async (req, res, next) => {
  try {
    const status = String(req.body.status ?? '').toUpperCase();
    if (!['APPROVED', 'REJECTED', 'PENDING'].includes(status)) throw new AppError('Invalid moderation status', 422);
    const media = await Media.findUnique({ where: { id: req.params.mediaId }, select: { id: true, eventId: true } });
    if (!media?.eventId) throw new AppError('Event media not found', 404);
    if (!canManageEvent(req, media.eventId)) throw new AppError('Insufficient permission', 403);
    const updated = await Media.update({
      where: { id: media.id },
      data: { moderationStatus: status, moderatedAt: status === 'PENDING' ? null : new Date(), moderationNote: req.body.note ? String(req.body.note).slice(0, 500) : null },
      include: mediaInclude(req.user.id),
    });
    res.json(publicMedia(updated, req.user.id));
  } catch (error) { next(error); }
});

mediaRouter.get('/organizations/:organizationId/media', async (req, res, next) => {
  try {
    const media = await Media.findMany({ where: { organizationId: req.params.organizationId, visibility: 'PUBLIC' }, include: mediaInclude(req.user?.id), orderBy: { createdAt: 'desc' } });
    res.json(media.map((item) => publicMedia(item, req.user?.id)));
  } catch (error) { next(error); }
});

mediaRouter.post('/media/:mediaId/like', requireAuth, async (req, res, next) => {
  try {
    const media = await Media.findUnique({ where: { id: req.params.mediaId }, select: { id: true, visibility: true } });
    if (!media || media.visibility !== 'PUBLIC') throw new AppError('Public media not found', 404);
    await MediaLike.upsert({ where: { mediaId_userId: { mediaId: media.id, userId: req.user.id } }, create: { mediaId: media.id, userId: req.user.id }, update: {} });
    res.json({ liked: true, likeCount: await MediaLike.count({ where: { mediaId: media.id } }) });
  } catch (error) { next(error); }
});

mediaRouter.delete('/media/:mediaId/like', requireAuth, async (req, res, next) => {
  try { await MediaLike.deleteMany({ where: { mediaId: req.params.mediaId, userId: req.user.id } }); res.json({ liked: false }); } catch (error) { next(error); }
});

mediaRouter.get('/media/:mediaId/comments', async (req, res, next) => {
  try { res.json(await MediaComment.findMany({ where: { mediaId: req.params.mediaId }, include: { author: { select: { id: true, name: true, username: true, avatarUrl: true } } }, orderBy: { createdAt: 'desc' } })); } catch (error) { next(error); }
});

mediaRouter.post('/media/:mediaId/comments', requireAuth, async (req, res, next) => {
  try {
    const body = String(req.body.body ?? '').trim();
    if (!body || body.length > 1000) throw new AppError('Comment must be 1-1000 characters', 422);
    const media = await Media.findUnique({ where: { id: req.params.mediaId }, select: { id: true, visibility: true } });
    if (!media || media.visibility !== 'PUBLIC') throw new AppError('Public media not found', 404);
    res.status(201).json(await MediaComment.create({ data: { mediaId: media.id, authorUserId: req.user.id, body }, include: { author: { select: { id: true, name: true, username: true, avatarUrl: true } } } }));
  } catch (error) { next(error); }
});
