import { Router } from 'express';
import { Comment, Competition, EventRegistration, RegistrationCompetition, Ticket, Vote } from '../../models/index.js';
import { requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const votingRouter = Router({ mergeParams: true });
export const myFeedbackRouter = Router();

async function castVote(req, res, next, type) {
  try {
    const [paidEntry, paidTicket] = await Promise.all([
      RegistrationCompetition.findFirst({ where: { status: 'CONFIRMED', eventRegistration: { status: 'CONFIRMED', participant: { userId: req.user.id } }, orderItems: { some: { status: 'ACTIVE', order: { status: { in: ['PAID', 'PARTIALLY_REFUNDED'] } } } } }, select: { id: true } }),
      Ticket.findFirst({ where: { userId: req.user.id, ticketType: 'VISITOR', status: { in: ['VALID', 'USED'] }, orderItem: { status: 'ACTIVE', order: { status: { in: ['PAID', 'PARTIALLY_REFUNDED'] } } } }, select: { id: true } }),
    ]);
    if (!paidEntry && !paidTicket) throw new AppError('A paid participant entry or visitor ticket is required to vote', 403);

    const competition = await Competition.findFirst({
      where: { id: req.params.competitionId, eventId: req.params.eventId },
    });
    if (!competition?.votingEnabled) throw new AppError('Voting is not enabled', 422);
    if (competition.status === 'CANCELLED') throw new AppError('Competition is cancelled', 422);

    const now = new Date();
    const [open, close] =
      type === 'PRE_EVENT_SUPPORT'
        ? [competition.preVoteOpenAt, competition.preVoteCloseAt]
        : [competition.liveVoteOpenAt, competition.liveVoteCloseAt];
    if (!open || !close || now < open || now > close) throw new AppError('Voting window is closed', 422);

    const participantId = req.body.participantId;
    if (!participantId) throw new AppError('participantId is required', 422);

    if (type === 'LIVE_SCORE' && (typeof req.body.voteValue !== 'number' || !Number.isFinite(req.body.voteValue))) {
      throw new AppError('A numeric live score is required', 422);
    }
    const voteValue = type === 'PRE_EVENT_SUPPORT' ? 1 : req.body.voteValue;

    const registrations = await EventRegistration.findMany({
      where: { eventId: req.params.eventId, participantId, status: 'CONFIRMED' },
      select: { id: true },
    });
    const registrationIds = registrations.map((r) => r.id);
    if (!registrationIds.length) throw new AppError('Participant is not entered in this competition', 422);
    const entryExists = await RegistrationCompetition.findFirst({
      where: { eventRegistrationId: { in: registrationIds }, competitionId: competition.id, status: 'CONFIRMED', orderItems: { some: { status: 'ACTIVE', order: { status: { in: ['PAID', 'PARTIALLY_REFUNDED'] } } } } },
    });
    if (!entryExists) throw new AppError('Participant is not entered in this competition', 422);

    if (type === 'PRE_EVENT_SUPPORT') {
      // Enforce unique pre-event support: one vote per voter+competition+participant
      const existing = await Vote.findFirst({
        where: {
          voterUserId: req.user.id,
          competitionId: competition.id,
          participantId,
          voteType: 'PRE_EVENT_SUPPORT',
        },
      });
      if (existing) throw new AppError('You have already supported this participant', 409);
    }

    if (type === 'LIVE_SCORE') {
      if (!Number.isFinite(voteValue) || voteValue < competition.liveVoteMin || voteValue > competition.liveVoteMax)
        throw new AppError(`Vote score must be ${competition.liveVoteMin}-${competition.liveVoteMax}`, 422);
      // Enforce unique live score: one vote per voter+competition
      const existing = await Vote.findFirst({
        where: { voterUserId: req.user.id, competitionId: competition.id, participantId:participantId, voteType: 'LIVE_SCORE' },
      });
      if (existing) throw new AppError('You have already submitted a live score for this participant in this competition', 409);
    }

    const vote = await Vote.create({
      data: {
        voterUserId: req.user.id,
        eventId: req.params.eventId,
        competitionId: competition.id,
        participantId,
        voteType: type,
        voteValue,
      },
    });
    res.status(201).json(vote);
  } catch (error) {
    if (error?.code === 'P2002') return next(new AppError('You have already voted for this participant in this competition', 409));
    next(error);
  }
}

votingRouter.post('/:competitionId/support', requireAuth, (req, res, next) =>
  castVote(req, res, next, 'PRE_EVENT_SUPPORT'),
);
votingRouter.post('/:competitionId/live-vote', requireAuth, (req, res, next) =>
  castVote(req, res, next, 'LIVE_SCORE'),
);

votingRouter.get('/:competitionId/comments', async (req, res, next) => {
  try {
    const competition = await Competition.findFirst({
      where: { id: req.params.competitionId, eventId: req.params.eventId },
    });
    if (!competition) throw new AppError('Competition not found', 404);
    const where = {
      eventId: req.params.eventId,
      competitionId: competition.id,
      ...(req.query.participantId ? { participantId: String(req.query.participantId) } : {}),
    };
    const comments = await Comment.findMany({
      where,
      include: {
        author: { select: { id: true, name: true, username: true, avatarUrl: true } },
        participant: {
          select: {
            id: true,
            displayName: true,
            user: { select: { id: true, name: true, username: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json(comments);
  } catch (error) { next(error); }
});

votingRouter.post('/:competitionId/comments', requireAuth, async (req, res, next) => {
  try {
    const { participantId, body } = req.body;
    const text = typeof body === 'string' ? body.trim() : '';
    if (!participantId || !text || text.length > 1000) {
      throw new AppError('participantId and a comment body (1-1000 characters) are required', 422);
    }
    const competition = await Competition.findFirst({
      where: { id: req.params.competitionId, eventId: req.params.eventId },
    });
    if (!competition) throw new AppError('Competition not found', 404);

    const registrations = await EventRegistration.findMany({
      where: { eventId: req.params.eventId, participantId },
      select: { id: true },
    });
    const registrationIds = registrations.map((r) => r.id);
    if (!registrationIds.length) {
      throw new AppError('Participant is not entered in this competition', 422);
    }
    const entryExists = await RegistrationCompetition.findFirst({
      where: { eventRegistrationId: { in: registrationIds }, competitionId: competition.id },
    });
    if (!entryExists) throw new AppError('Participant is not entered in this competition', 422);

    const comment = await Comment.create({
      data: {
        authorUserId: req.user.id,
        eventId: req.params.eventId,
        competitionId: competition.id,
        participantId,
        body: text,
      },
      include: {
        author: { select: { id: true, name: true, username: true, avatarUrl: true } },
        participant: {
          select: {
            id: true,
            displayName: true,
            user: { select: { id: true, name: true, username: true } },
          },
        },
      },
    });
    res.status(201).json(comment);
  } catch (error) { next(error); }
});

myFeedbackRouter.get('/votes/me', requireAuth, async (req, res, next) => {
  try {
    const votes = await Vote.findMany({
      where: { voterUserId: req.user.id },
      include: {
        event: { select: { id: true, name: true, slug: true, status: true, startAt: true } },
        competition: { select: { id: true, name: true, slug: true, type: true } },
        participant: {
          select: {
            id: true,
            displayName: true,
            user: { select: { id: true, name: true, username: true, avatarUrl: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json(votes);
  } catch (error) { next(error); }
});

myFeedbackRouter.get('/comments/me', requireAuth, async (req, res, next) => {
  try {
    const comments = await Comment.findMany({
      where: { authorUserId: req.user.id },
      include: {
        event: { select: { id: true, name: true, slug: true, status: true, startAt: true } },
        competition: { select: { id: true, name: true, slug: true, type: true } },
        participant: {
          select: {
            id: true,
            displayName: true,
            user: { select: { id: true, name: true, username: true, avatarUrl: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json(comments);
  } catch (error) { next(error); }
});
