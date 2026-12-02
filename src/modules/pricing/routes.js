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
    const { competitionId, categoryId, chargeType, amount, currency, effectiveFrom, effectiveTo } = req.body;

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
      competitionId: competitionId ?? null,
      categoryId: categoryId ?? null,
      status: 'ACTIVE',
    };

    // Expire existing active pricings in the same scope if effectiveAt is now or in the past
    if (effectiveAt <= new Date()) {
      await EventPricing.updateMany({
        where: { ...scope, effectiveFrom: { lte: new Date() } },
        data: { status: 'INACTIVE', effectiveTo: new Date() },
      });
    }

    res.status(201).json(await EventPricing.create({
      data: {
        ...scope,
        amount,
        currency: currency ?? 'INR',
        effectiveFrom: effectiveAt,
        effectiveTo: effectiveEnd,
        configuredBy: req.user.id,
      },
    }));
  } catch (error) { next(error); }
});
