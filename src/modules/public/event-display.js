import { Router } from 'express';
import { prisma } from '../../models/index.js';
import { hasRole, requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const eventDisplayRouter = Router();
const fields = ['enabled', 'showParticipants', 'showCompetitions', 'showScores', 'showActivities'];
const defaults = { enabled: false, showParticipants: true, showCompetitions: true, showScores: true, showActivities: true };

eventDisplayRouter.get('/events/:eventId/display', requireAuth, async (req, res, next) => {
  try {
    if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', req.params.eventId)) throw new AppError('Insufficient permission', 403);
    const event = await prisma.event.findUnique({ where: { id: req.params.eventId }, select: { id: true } });
    if (!event) throw new AppError('Event not found', 404);
    res.json(await prisma.eventDisplaySettings.findUnique({ where: { eventId: event.id } }) ?? { eventId: event.id, ...defaults });
  } catch (error) { next(error); }
});

eventDisplayRouter.patch('/events/:eventId/display', requireAuth, async (req, res, next) => {
  try {
    if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', req.params.eventId)) throw new AppError('Insufficient permission', 403);
    const event = await prisma.event.findUnique({ where: { id: req.params.eventId }, select: { id: true } });
    if (!event) throw new AppError('Event not found', 404);
    const data = Object.fromEntries(Object.entries(req.body).filter(([key]) => fields.includes(key)));
    if (!Object.keys(data).length || Object.values(data).some((v) => typeof v !== 'boolean')) throw new AppError('Provide one or more boolean display settings', 422);
    const settings = await prisma.$transaction(async (tx) => {
      const updated = await tx.eventDisplaySettings.upsert({ where: { eventId: event.id }, create: { eventId: event.id, ...data }, update: data });
      await tx.auditLog.create({ data: { actorUserId: req.user.id, entityType: 'Event', entityId: event.id, action: 'EVENT_DISPLAY_UPDATED', afterJson: data } });
      return updated;
    });
    res.json(settings);
  } catch (error) { next(error); }
});

eventDisplayRouter.get('/public/events/:slug/event-day', async (req, res, next) => {
  try {
    const event = await prisma.event.findFirst({ where: { slug: req.params.slug, status: { in: ['PUBLISHED', 'LIVE', 'COMPLETED'] }, displaySettings: { enabled: true } }, select: { id: true, name: true, slug: true, status: true, startAt: true, endAt: true, venueName: true, venueCity: true, displaySettings: true } });
    if (!event) throw new AppError('Event display not found', 404);
    const settings = event.displaySettings;
    const [competitions, entries, activities, audience] = await Promise.all([
      settings.showCompetitions ? prisma.competition.findMany({ where: { eventId: event.id, status: { not: 'CANCELLED' } }, select: { id: true, name: true, slug: true, status: true, type: true, categories: { select: { id: true, name: true, code: true }, orderBy: { sortOrder: 'asc' } } }, orderBy: { name: 'asc' } }) : [],
      settings.showParticipants || settings.showScores ? prisma.registrationCompetition.findMany({ where: { status: 'CONFIRMED', competition: { status: { not: 'CANCELLED' } }, eventRegistration: { eventId: event.id, status: 'CONFIRMED' } }, select: { id: true, competitionId: true, category: { select: { id: true, name: true, code: true } }, competition: { select: { id: true, name: true, slug: true, status: true } }, eventRegistration: { select: { participant: { select: { id: true, displayName: true, user: { select: { name: true, avatarUrl: true } } } }, eventOrganization: { select: { organization: { select: { id: true, name: true, logoUrl: true } } } } } }, ...(settings.showScores ? { result: { select: { score: true, rank: true, points: true, status: true, updatedAt: true, disputes: { where: { status: 'OPEN' }, select: { id: true } } } } } : {}) } }) : [],
      settings.showActivities ? prisma.media.findMany({ where: { eventId: event.id, visibility: 'PUBLIC', moderationStatus: 'APPROVED' }, select: { id: true, url: true, type: true, title: true, caption: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 30 }) : [],
      settings.showScores ? prisma.vote.groupBy({ by: ['participantId', 'competitionId', 'voteType'], where: { eventId: event.id }, _count: { _all: true }, _avg: { voteValue: true }, _sum: { voteValue: true } }) : [],
    ]);
    const audienceMap = new Map(audience.map((row) => [`${row.participantId}:${row.competitionId}:${row.voteType}`, row]));
    const rows = entries.map((entry) => {
      const r = entry.result;
      const visible = r && r.status !== 'VOID' && r.updatedAt <= new Date(Date.now() - 600000) && !r.disputes.length;
      const participant = entry.eventRegistration.participant;
      const live = audienceMap.get(`${participant.id}:${entry.competitionId}:LIVE_SCORE`);
      const support = audienceMap.get(`${participant.id}:${entry.competitionId}:PRE_EVENT_SUPPORT`);
      return { entryId: entry.id, competition: entry.competition, category: entry.category, participant, organization: entry.eventRegistration.eventOrganization?.organization ?? null, ...(settings.showScores ? { judgeResult: visible ? { score: r.score, rank: r.rank, points: r.points, status: r.status, updatedAt: r.updatedAt } : null, liveAudienceScore: { average: live?._avg.voteValue ?? null, total: live?._sum.voteValue ?? 0, count: live?._count._all ?? 0 }, supportCount: support?._count._all ?? 0 } : {}) };
    });
    const { displaySettings, ...publicEvent } = event;
    res.json({ event: publicEvent, settings, generatedAt: new Date(), ...(settings.showCompetitions ? { competitions } : {}), ...(settings.showParticipants || settings.showScores ? { entries: rows } : {}), ...(settings.showActivities ? { activities } : {}) });
  } catch (error) { next(error); }
});
