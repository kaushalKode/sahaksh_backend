import { Router } from 'express';
import { AuditLog, RegistrationCompetition, Result, prisma } from '../../models/index.js';
import { hasRole, hasAssignedEventAdminRole, requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const resultsRouter = Router();

async function requireEventAdmin(req, registrationCompetitionId) {
  const entry = await RegistrationCompetition.findUnique({
    where: { id: registrationCompetitionId },
    include: { competition: { select: { status: true } }, eventRegistration: { select: { eventId: true, status: true } } },
  });
  if (!entry) throw new AppError('Competition entry not found', 404);
  const eventId = entry.eventRegistration.eventId;
  if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId) && !hasRole(req, 'OWNER'))
    throw new AppError('Insufficient permission', 403);
  return { entry, eventId };
}

function hasExactEventAdmin(req, eventId) {
  return hasAssignedEventAdminRole(req, eventId) && hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId);
}

function validateResultInput(body) {
  if (body.score != null && (typeof body.score !== 'number' || !Number.isFinite(body.score))) throw new AppError('score must be a finite number', 422);
  if (body.rank != null && (!Number.isInteger(body.rank) || body.rank < 1)) throw new AppError('rank must be a positive integer', 422);
  if (body.points != null && (typeof body.points !== 'number' || !Number.isFinite(body.points) || body.points < 0)) throw new AppError('points must be a non-negative number', 422);
}

resultsRouter.post('/', requireAuth, async (req, res, next) => {
  try {
    const { entry } = await requireEventAdmin(req, req.body.registrationCompetitionId);
    if (entry.status !== 'CONFIRMED' || entry.eventRegistration.status !== 'CONFIRMED') throw new AppError('Result requires a confirmed entry', 422);
    if (entry.competition.status !== 'LIVE') throw new AppError('Competition must be live to enter a judge score', 422);
    validateResultInput(req.body);
    if (req.body.status && req.body.status !== 'LIVE') throw new AppError('New results must have LIVE status', 422);
    const result = await Result.create({
      data: {
        registrationCompetitionId: entry.id,
        score: req.body.score ?? null,
        rank: req.body.rank ?? null,
        points: req.body.points ?? 0,
        performance: req.body.performance ?? null,
        status: 'LIVE',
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
      data: { status: 'VERIFIED', verifiedBy: req.user.id, verifiedAt: new Date(), updatedBy: req.user.id, updatedAt: result.updatedAt },
    });
    res.json(updated);
  } catch (error) { next(error); }
});

resultsRouter.patch('/:resultId', requireAuth, async (req, res, next) => {
  try {
    validateResultInput(req.body);
    const result = await Result.findUnique({ where: { id: req.params.resultId } });
    if (!result) throw new AppError('Result not found', 404);
    await requireEventAdmin(req, result.registrationCompetitionId);
    if (result.status !== 'LIVE') throw new AppError('Only live results can be edited here', 422);
    const data = {};
    for (const key of ['score', 'rank', 'points', 'performance']) if (key in req.body) data[key] = req.body[key];
    if (!Object.keys(data).length) throw new AppError('At least one result field is required', 422);
    data.updatedBy = req.user.id;
    res.json(await Result.update({ where: { id: result.id }, data }));
  } catch (error) { next(error); }
});

resultsRouter.patch('/:resultId/verified-edit', requireAuth, async (req, res, next) => {
  try {
    if (!req.body.reason) throw new AppError('A legitimate edit reason is required', 422);
    validateResultInput(req.body);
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

resultsRouter.post('/:resultId/disputes', requireAuth, async (req, res, next) => {
  try {
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    if (!reason || reason.length > 2000) throw new AppError('A dispute reason of 1-2000 characters is required', 422);
    const dispute = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM results WHERE id = ${req.params.resultId} FOR UPDATE`;
      const result = await tx.result.findUnique({ where: { id: req.params.resultId }, include: { registrationCompetition: { include: { competition: true, eventRegistration: { include: { participant: true } } } } } });
      if (!result) throw new AppError('Result not found', 404);
      if (result.registrationCompetition.eventRegistration.participant.userId !== req.user.id) throw new AppError('Only the participant may dispute this result', 403);
      if (result.status === 'VOID' || result.registrationCompetition.competition.status !== 'LIVE' || Date.now() >= result.updatedAt.getTime() + 600000) throw new AppError('The dispute window is closed', 422);
      const existing = await tx.resultDispute.findFirst({ where: { resultId: result.id, status: 'OPEN' } });
      if (existing) throw new AppError('An open dispute already exists', 409);
      return tx.resultDispute.create({ data: { resultId: result.id, participantUserId: req.user.id, reason } });
    });
    res.status(201).json(dispute);
  } catch (error) { next(error); }
});

resultsRouter.get('/:resultId/disputes', requireAuth, async (req, res, next) => {
  try {
    const result = await prisma.result.findUnique({ where: { id: req.params.resultId }, include: { registrationCompetition: { include: { eventRegistration: { include: { participant: true } } } } } });
    if (!result) throw new AppError('Result not found', 404);
    const registration = result.registrationCompetition.eventRegistration;
    if (registration.participant.userId !== req.user.id && !hasExactEventAdmin(req, registration.eventId)) throw new AppError('Insufficient permission', 403);
    res.json(await prisma.resultDispute.findMany({ where: { resultId: result.id }, orderBy: { createdAt: 'desc' } }));
  } catch (error) { next(error); }
});

resultsRouter.post('/:resultId/disputes/:disputeId/resolve', requireAuth, async (req, res, next) => {
  try {
    const resolution = typeof req.body.resolution === 'string' ? req.body.resolution.trim() : '';
    if (!resolution || resolution.length > 2000) throw new AppError('A resolution of 1-2000 characters is required', 422);
    const result = await Result.findUnique({ where: { id: req.params.resultId } });
    if (!result) throw new AppError('Result not found', 404);
    const { eventId } = await requireEventAdmin(req, result.registrationCompetitionId);
    if (!hasExactEventAdmin(req, eventId)) throw new AppError('Only the assigned event admin may resolve a dispute', 403);
    const updated = await prisma.resultDispute.updateMany({ where: { id: req.params.disputeId, resultId: result.id, status: 'OPEN' }, data: { status: 'RESOLVED', resolvedBy: req.user.id, resolution, resolvedAt: new Date() } });
    if (!updated.count) throw new AppError('Open dispute not found', 404);
    res.json({ resolved: true });
  } catch (error) { next(error); }
});
