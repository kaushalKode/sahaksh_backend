import { Router } from 'express';
import { Competition, EventRegistration, RegistrationCompetition, Vote } from '../../models/index.js';
import { requireAuth, hasRole } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const votingRouter = Router({ mergeParams: true });

async function castVote(req, res, next, type) {
  try {
    if (!req.roles.some((a) => a.role.code === 'VISITOR'))
      throw new AppError('Only visitors may vote', 403);

    const competition = await Competition.findFirst({
      where: { id: req.params.competitionId, eventId: req.params.eventId },
    });
    if (!competition?.votingEnabled) throw new AppError('Voting is not enabled', 422);

    const now = new Date();
    const [open, close] =
      type === 'PRE_EVENT_SUPPORT'
        ? [competition.preVoteOpenAt, competition.preVoteCloseAt]
        : [competition.liveVoteOpenAt, competition.liveVoteCloseAt];
    if (!open || !close || now < open || now > close) throw new AppError('Voting window is closed', 422);

    const voteValue = type === 'PRE_EVENT_SUPPORT' ? 1 : Number(req.body.voteValue);

    if (type === 'PRE_EVENT_SUPPORT') {
      const registrations = await EventRegistration.findMany({
        where: { eventId: req.params.eventId, participantId: req.body.participantId },
        select: { id: true },
      });
      const registrationIds = registrations.map((r) => r.id);
      if (!registrationIds.length) throw new AppError('Participant is not entered in this competition', 422);
      const entryExists = await RegistrationCompetition.findFirst({
        where: { eventRegistrationId: { in: registrationIds }, competitionId: competition.id },
      });
      if (!entryExists) throw new AppError('Participant is not entered in this competition', 422);

      // Enforce unique pre-event support: one vote per voter+competition+participant
      const existing = await Vote.findFirst({
        where: {
          voterUserId: req.user.id,
          competitionId: competition.id,
          participantId: req.body.participantId,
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
        where: { voterUserId: req.user.id, competitionId: competition.id, voteType: 'LIVE_SCORE' },
      });
      if (existing) throw new AppError('You have already submitted a live score for this competition', 409);
    }

    const vote = await Vote.create({
      data: {
        voterUserId: req.user.id,
        eventId: req.params.eventId,
        competitionId: competition.id,
        participantId: type === 'PRE_EVENT_SUPPORT' ? req.body.participantId : null,
        voteType: type,
        voteValue,
      },
    });
    res.status(201).json(vote);
  } catch (error) { next(error); }
}

votingRouter.post('/:competitionId/support', requireAuth, (req, res, next) =>
  castVote(req, res, next, 'PRE_EVENT_SUPPORT'),
);
votingRouter.post('/:competitionId/live-vote', requireAuth, (req, res, next) =>
  castVote(req, res, next, 'LIVE_SCORE'),
);
