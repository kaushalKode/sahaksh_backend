import { Router } from 'express';
import { Event, RegistrationCompetition, Result, Vote, prisma } from '../../models/index.js';
import { AppError } from '../../shared/errors.js';

export const publicRouter = Router();

publicRouter.get('/events/:slug', async (req, res, next) => {
  try {
    const event = await Event.findFirst({
      where: { slug: req.params.slug, status: { in: ['PUBLISHED', 'LIVE', 'COMPLETED'] } },
    });
    if (!event) throw new AppError('Event not found', 404);
    // Reshape flat venue columns back into nested object for API compatibility
    res.json({
      ...event,
      venue: event.venueName || event.venueAddress || event.venueCity
        ? { name: event.venueName, address: event.venueAddress, city: event.venueCity }
        : null,
    });
  } catch (error) { next(error); }
});

publicRouter.get('/events/:slug/leaderboard', async (req, res, next) => {
  try {
    const event = await Event.findFirst({
      where: { slug: req.params.slug, status: { in: ['PUBLISHED', 'LIVE', 'COMPLETED'] } },
    });
    if (!event) throw new AppError('Event not found', 404);

    // Get all registrations for this event, with participant and competition info
    const entries = await RegistrationCompetition.findMany({
      include: {
        eventRegistration: {
          where: { eventId: event.id },
          include: { participant: { select: { id: true, displayName: true } } },
        },
        competition: { select: { id: true, name: true, slug: true } },
      },
    });
    // Filter only entries that belong to this event
    const filteredEntries = entries.filter((e) => e.eventRegistration !== null);
    const entryIds = filteredEntries.map((e) => e.id);

    const results = await Result.findMany({
      where: { registrationCompetitionId: { in: entryIds }, status: { not: 'VOID' } },
    });

    const [supports, liveScores] = await Promise.all([
      prisma.$queryRaw`
        SELECT participantId AS _id, COUNT(*) AS count
        FROM votes
        WHERE eventId = ${event.id} AND voteType = 'PRE_EVENT_SUPPORT'
        GROUP BY participantId`,
      prisma.$queryRaw`
        SELECT competitionId AS _id, AVG(voteValue) AS average, COUNT(*) AS count
        FROM votes
        WHERE eventId = ${event.id} AND voteType = 'LIVE_SCORE'
        GROUP BY competitionId`,
    ]);

    res.json({ results, entries: filteredEntries, preEventSupports: supports, liveAudienceScores: liveScores });
  } catch (error) { next(error); }
});
