import { Router } from 'express';
import { AuditLog, EventRegistration, RegistrationCompetition, Result } from '../../models/index.js';
import { hasRole, requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const resultsRouter = Router();
async function registrationCompetitionForEvent(id) { return RegistrationCompetition.findById(id).populate({ path: 'eventRegistrationId', select: 'eventId' }); }
async function requireEventAdmin(req, registrationCompetitionId) {
  const entry = await registrationCompetitionForEvent(registrationCompetitionId);
  if (!entry) throw new AppError('Competition entry not found', 404);
  const eventId = entry.eventRegistrationId.eventId;
  if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId) && !hasRole(req, 'OWNER')) throw new AppError('Insufficient permission', 403);
  return { entry, eventId };
}
function hasExactEventAdmin(req, eventId) {
  return req.roles.some((assignment) => assignment.roleId.code === 'EVENT_ADMIN' && assignment.scopeType === 'EVENT' && String(assignment.scopeId) === String(eventId));
}
resultsRouter.post('/', requireAuth, async (req, res, next) => {
  try {
    const { entry } = await requireEventAdmin(req, req.body.registrationCompetitionId);
    const result = await Result.create({ registrationCompetitionId: entry.id, score: req.body.score, rank: req.body.rank, points: req.body.points, performance: req.body.performance, status: req.body.status ?? 'LIVE', updatedBy: req.user.id });
    res.status(201).json(result);
  } catch (error) { next(error); }
});
resultsRouter.post('/:resultId/verify', requireAuth, async (req, res, next) => {
  try {
    const result = await Result.findById(req.params.resultId);
    if (!result) throw new AppError('Result not found', 404);
    const { eventId } = await requireEventAdmin(req, result.registrationCompetitionId);
    if (!hasExactEventAdmin(req, eventId)) throw new AppError('Only the assigned event admin may verify a result', 403);
    result.status = 'VERIFIED'; result.verifiedBy = req.user.id; result.verifiedAt = new Date(); result.updatedBy = req.user.id;
    await result.save(); res.json(result);
  } catch (error) { next(error); }
});
resultsRouter.patch('/:resultId/verified-edit', requireAuth, async (req, res, next) => {
  try {
    if (!req.body.reason) throw new AppError('A legitimate edit reason is required', 422);
    const result = await Result.findById(req.params.resultId);
    if (!result) throw new AppError('Result not found', 404);
    const { eventId } = await requireEventAdmin(req, result.registrationCompetitionId);
    if (!hasExactEventAdmin(req, eventId)) throw new AppError('Only the assigned event admin may edit a verified result', 403);
    if (result.status !== 'VERIFIED') throw new AppError('Only verified results use this edit workflow', 422);
    const beforeJson = result.toObject();
    for (const key of ['score', 'rank', 'points', 'performance']) if (key in req.body) result[key] = req.body[key];
    result.updatedBy = req.user.id; await result.save();
    await AuditLog.create({ actorUserId: req.user.id, entityType: 'Result', entityId: result.id, action: 'VERIFIED_RESULT_EDIT', reason: req.body.reason, beforeJson, afterJson: result.toObject() });
    res.json(result);
  } catch (error) { next(error); }
});
