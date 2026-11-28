import { Router } from 'express';
import { Event, RegistrationCompetition, Result, Vote } from '../../models/index.js';
import { AppError } from '../../shared/errors.js';

export const publicRouter = Router();
publicRouter.get('/events/:slug', async (req, res, next) => {
  try { const event = await Event.findOne({ slug: req.params.slug, status: { $in: ['PUBLISHED', 'LIVE', 'COMPLETED'] } }); if (!event) throw new AppError('Event not found', 404); res.json(event); } catch (error) { next(error); }
});
publicRouter.get('/events/:slug/leaderboard', async (req, res, next) => {
  try {
    const event = await Event.findOne({ slug: req.params.slug, status: { $in: ['PUBLISHED', 'LIVE', 'COMPLETED'] } }); if (!event) throw new AppError('Event not found', 404);
    const entries = await RegistrationCompetition.find().populate({ path: 'eventRegistrationId', match: { eventId: event.id }, populate: { path: 'participantId', select: 'displayName' } }).populate('competitionId', 'name slug');
    const entryIds = entries.filter((entry) => entry.eventRegistrationId).map((entry) => entry.id);
    const results = await Result.find({ registrationCompetitionId: { $in: entryIds }, status: { $ne: 'VOID' } });
    const supports = await Vote.aggregate([{ $match: { eventId: event._id, voteType: 'PRE_EVENT_SUPPORT' } }, { $group: { _id: '$participantId', count: { $sum: 1 } } }]);
    const liveScores = await Vote.aggregate([{ $match: { eventId: event._id, voteType: 'LIVE_SCORE' } }, { $group: { _id: '$competitionId', average: { $avg: '$voteValue' }, count: { $sum: 1 } } }]);
    res.json({ results, entries, preEventSupports: supports, liveAudienceScores: liveScores });
  } catch (error) { next(error); }
});
