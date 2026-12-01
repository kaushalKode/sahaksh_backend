import { Router } from 'express';
import { AuditLog, RegistrationCompetition, Result } from '../../models/index.js';
import { hasRole, requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const resultsRouter = Router();

async function requireEventAdmin(req, registrationCompetitionId) {
  const entry = await RegistrationCompetition.findUnique({
    where: { id: registrationCompetitionId },
    include: { eventRegistration: { select: { eventId: true } } },
  });
  if (!entry) throw new AppError('Competition entry not found', 404);
  const eventId = entry.eventRegistration.eventId;
  if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId) && !hasRole(req, 'OWNER'))
    throw new AppError('Insufficient permission', 403);
  return { entry, eventId };
}

function hasExactEventAdmin(req, eventId) {
  return req.roles.some(
    (a) => a.role.code === 'EVENT_ADMIN' && a.scopeType === 'EVENT' && String(a.scopeId) === String(eventId),
  );
}

resultsRouter.post('/', requireAuth, async (req, res, next) => {
  try {
    const { entry } = await requireEventAdmin(req, req.body.registrationCompetitionId);
    const result = await Result.create({
      data: {
        registrationCompetitionId: entry.id,
        score: req.body.score ?? null,
        rank: req.body.rank ?? null,
        points: req.body.points ?? 0,
        performance: req.body.performance ?? null,
        status: req.body.status ?? 'LIVE',
        updatedBy: req.user.id,
      },
    });
    res.status(201).json(result);
  } catch (error) { next(error); }
});

resultsRouter.post('/:resultId/verify', requireAuth, async (req, res, next) => {
  try {
    const result = await Result.findUnique({ where: { id: req.params.resultId } });
    if (!result) throw new AppError('Result not found', 404);
    const { eventId } = await requireEventAdmin(req, result.registrationCompetitionId);
    if (!hasExactEventAdmin(req, eventId))
      throw new AppError('Only the assigned event admin may verify a result', 403);
    const updated = await Result.update({
      where: { id: result.id },
      data: { status: 'VERIFIED', verifiedBy: req.user.id, verifiedAt: new Date(), updatedBy: req.user.id },
    });
    res.json(updated);
  } catch (error) { next(error); }
});

resultsRouter.patch('/:resultId/verified-edit', requireAuth, async (req, res, next) => {
  try {
    if (!req.body.reason) throw new AppError('A legitimate edit reason is required', 422);
    const result = await Result.findUnique({ where: { id: req.params.resultId } });
    if (!result) throw new AppError('Result not found', 404);
    const { eventId } = await requireEventAdmin(req, result.registrationCompetitionId);
    if (!hasExactEventAdmin(req, eventId))
      throw new AppError('Only the assigned event admin may edit a verified result', 403);
    if (result.status !== 'VERIFIED') throw new AppError('Only verified results use this edit workflow', 422);
    const beforeJson = { ...result };
    const data = {};
    for (const key of ['score', 'rank', 'points', 'performance']) {
      if (key in req.body) data[key] = req.body[key];
    }
    data.updatedBy = req.user.id;
    const updated = await Result.update({ where: { id: result.id }, data });
    await AuditLog.create({
      data: {
        actorUserId: req.user.id,
        entityType: 'Result',
        entityId: result.id,
        action: 'VERIFIED_RESULT_EDIT',
        reason: req.body.reason,
        beforeJson,
        afterJson: updated,
      },
    });
    res.json(updated);
  } catch (error) { next(error); }
});
