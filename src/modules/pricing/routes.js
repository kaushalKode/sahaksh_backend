import { Router } from 'express';
import { Category, Competition, EventPricing } from '../../models/index.js';
import { hasRole, requireAuth } from '../../shared/auth.js';
import { parseDateInput } from '../../shared/dates.js';
import { AppError } from '../../shared/errors.js';

export const pricingRouter = Router({ mergeParams: true });
const canManageEvent = (req, eventId) =>
  hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId) || hasRole(req, 'OWNER');

pricingRouter.get('/', requireAuth, async (req, res, next) => {
  try {
    const now = new Date();
    const where = canManageEvent(req, req.params.eventId)
      ? { eventId: req.params.eventId }
      : {
          eventId: req.params.eventId,
          status: 'ACTIVE',
          effectiveFrom: { lte: now },
          OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
        };
    res.json(await EventPricing.findMany({
      where,
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
    }));
  } catch (error) { next(error); }
});

pricingRouter.post('/', requireAuth, async (req, res, next) => {
  try {
    const eventId = req.params.eventId;
    if (!hasRole(req, 'OWNER')) throw new AppError('Only the Owner can configure event pricing', 403);
    const { competitionId, competitionIds, categoryId, chargeType, amount, currency, effectiveFrom, effectiveTo } = req.body;

    if (!['EVENT_REGISTRATION', 'COMPETITION_ENTRY', 'COMPETITION_PACKAGE', 'TICKET', 'OTHER'].includes(chargeType)) {
      throw new AppError('Invalid chargeType', 422);
    }
    if (!Number.isFinite(Number(amount)) || Number(amount) < 0) throw new AppError('amount must be a non-negative number', 422);

    let cleanCompetitionIds = null;
    if (chargeType === 'COMPETITION_PACKAGE') {
      if (competitionId || categoryId || !Array.isArray(competitionIds) || competitionIds.length < 1) {
        throw new AppError('Competition package pricing requires competitionIds with at least one competition, and cannot use competitionId or categoryId', 422);
      }
      cleanCompetitionIds = [...new Set(competitionIds.map((id) => String(id)))];
      if (cleanCompetitionIds.length !== competitionIds.length) throw new AppError('Each competition may appear only once in a package', 422);
      const matches = await Competition.findMany({ where: { id: { in: cleanCompetitionIds }, eventId, status: { not: 'CANCELLED' } } });
      if (matches.length !== cleanCompetitionIds.length) throw new AppError('Every package competition must belong to this event and be available', 422);
    } else if (competitionIds !== undefined) {
      throw new AppError('competitionIds is only valid for COMPETITION_PACKAGE pricing', 422);
    }

    if (competitionId) {
      const competition = await Competition.findFirst({ where: { id: competitionId, eventId } });
      if (!competition) throw new AppError('Competition not found for event', 404);
    }
    if (categoryId) {
      const category = await Category.findFirst({ where: { id: categoryId, competitionId: competitionId ?? undefined } });
      if (!category) throw new AppError('Category not found for competition', 404);
    }

    const effectiveAt = parseDateInput(effectiveFrom, 'effectiveFrom') ?? new Date();
    const effectiveEnd = parseDateInput(effectiveTo, 'effectiveTo') ?? null;
    if (effectiveEnd && effectiveEnd <= effectiveAt) {
      throw new AppError('effectiveTo must be after effectiveFrom', 422);
    }

    const scope = {
      eventId,
      chargeType,
      competitionId: chargeType === 'COMPETITION_PACKAGE' ? null : (competitionId ?? null),
      categoryId: chargeType === 'COMPETITION_PACKAGE' ? null : (categoryId ?? null),
      status: 'ACTIVE',
    };

    // Expire existing active pricings in the same scope if effectiveAt is now or in the past
    if (effectiveAt <= new Date()) {
      if (chargeType === 'COMPETITION_PACKAGE') {
        const activePackages = await EventPricing.findMany({ where: { ...scope, effectiveFrom: { lte: new Date() } } });
        const targetIds = [...cleanCompetitionIds].sort();
        const sameBundle = activePackages.filter((price) => Array.isArray(price.competitionIds)
          && price.competitionIds.length === targetIds.length
          && [...price.competitionIds].map(String).sort().every((id, index) => id === targetIds[index]));
        for (const price of sameBundle) await EventPricing.update({ where: { id: price.id }, data: { status: 'INACTIVE', effectiveTo: new Date() } });
      } else {
        await EventPricing.updateMany({
          where: { ...scope, effectiveFrom: { lte: new Date() } },
          data: { status: 'INACTIVE', effectiveTo: new Date() },
        });
      }
    }

    res.status(201).json(await EventPricing.create({
      data: {
        ...scope,
        competitionIds: cleanCompetitionIds,
        amount,
        currency: currency ?? 'INR',
        effectiveFrom: effectiveAt,
        effectiveTo: effectiveEnd,
        configuredBy: req.user.id,
      },
    }));
  } catch (error) { next(error); }
});
