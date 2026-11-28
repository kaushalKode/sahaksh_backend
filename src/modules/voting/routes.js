import { Router } from 'express';
import { Competition, EventRegistration, RegistrationCompetition, Vote } from '../../models/index.js';
import { requireAuth, hasRole } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const votingRouter = Router({ mergeParams: true });
async function castVote(req, res, next, type) {
  try {
    if (!req.roles.some((assignment) => assignment.roleId.code === 'VISITOR')) throw new AppError('Only visitors may vote', 403);
    const competition = await Competition.findOne({ _id: req.params.competitionId, eventId: req.params.eventId });
    if (!competition?.votingEnabled) throw new AppError('Voting is not enabled', 422);
    const now = new Date();
    const [open, close] = type === 'PRE_EVENT_SUPPORT' ? [competition.preVoteOpenAt, competition.preVoteCloseAt] : [competition.liveVoteOpenAt, competition.liveVoteCloseAt];
    if (!open || !close || now < open || now > close) throw new AppError('Voting window is closed', 422);
    const voteValue = type === 'PRE_EVENT_SUPPORT' ? 1 : Number(req.body.voteValue);
    if (type === 'PRE_EVENT_SUPPORT') {
      const registrationIds = await EventRegistration.find({ eventId: req.params.eventId, participantId: req.body.participantId }).distinct('_id');
      if (!registrationIds.length || !(await RegistrationCompetition.exists({ eventRegistrationId: { $in: registrationIds }, competitionId: competition.id }))) throw new AppError('Participant is not entered in this competition', 422);
    }
    if (type === 'LIVE_SCORE' && (!Number.isFinite(voteValue) || voteValue < competition.liveVoteMin || voteValue > competition.liveVoteMax)) throw new AppError(`Vote score must be ${competition.liveVoteMin}-${competition.liveVoteMax}`, 422);
    const vote = await Vote.create({ voterUserId: req.user.id, eventId: req.params.eventId, competitionId: competition.id, participantId: type === 'PRE_EVENT_SUPPORT' ? req.body.participantId : undefined, voteType: type, voteValue });
    res.status(201).json(vote);
  } catch (error) { next(error); }
}
votingRouter.post('/:competitionId/support', requireAuth, (req, res, next) => castVote(req, res, next, 'PRE_EVENT_SUPPORT'));
votingRouter.post('/:competitionId/live-vote', requireAuth, (req, res, next) => castVote(req, res, next, 'LIVE_SCORE'));
