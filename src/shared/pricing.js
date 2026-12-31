import { EventPricing } from '../models/index.js';
import { AppError } from './errors.js';

export async function resolveEventPrice({ eventId, competitionId = null, categoryId = null, chargeType }) {
  const now = new Date();
  const activeAt = {
    status: 'ACTIVE',
    effectiveFrom: { lte: now },
    OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
  };

  const scopes = categoryId
    ? [
        { competitionId, categoryId },
        { competitionId, categoryId: null },
        { competitionId: null, categoryId: null },
      ]
    : [
        { competitionId, categoryId: null },
        { competitionId: null, categoryId: null },
      ];

  for (const scope of scopes) {
    const pricing = await EventPricing.findFirst({
      where: { eventId, chargeType, ...scope, ...activeAt },
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
    });
    if (pricing) return pricing;
  }
  throw new AppError(`No active ${chargeType.toLowerCase().replaceAll('_', ' ')} pricing is configured`, 422);
}

export function resolveCompetitionEntryPrice({ eventId, competitionId, categoryId }) {
  return resolveEventPrice({ eventId, competitionId, categoryId, chargeType: 'COMPETITION_ENTRY' });
}

/**
 * Resolves an exact competition bundle before falling back to the existing
 * first-entry/additional-entry pricing rules. Bundle totals are distributed
 * across entry snapshots so their sum remains the configured package total.
 */
export async function resolveCompetitionEntryPrices({ eventId, entries }) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const ids = entries.map((entry) => String(entry.competitionId));
  const now = new Date();
  if (ids.length > 0) {
    const packages = await EventPricing.findMany({
      where: {
        eventId,
        chargeType: 'COMPETITION_PACKAGE',
        status: 'ACTIVE',
        effectiveFrom: { lte: now },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
      },
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
    });
    const selected = [...ids].sort();
    const bundle = packages.find((pricing) => Array.isArray(pricing.competitionIds)
      && pricing.competitionIds.length === selected.length
      && [...pricing.competitionIds].map(String).sort().every((id, index) => id === selected[index]));
    if (bundle) {
      const cents = Math.round(Number(bundle.amount) * 100);
      const baseCents = Math.floor(cents / entries.length);
      let remainingCents = cents;
      return entries.map((entry, index) => {
        const amountCents = index === entries.length - 1 ? remainingCents : baseCents;
        remainingCents -= amountCents;
        return { id: bundle.id, amount: amountCents / 100, currency: bundle.currency, chargeType: bundle.chargeType };
      });
    }
  }
  return Promise.all(entries.map((entry, index) => resolveEventPrice({
    eventId,
    competitionId: entry.competitionId,
    categoryId: entry.categoryId ?? null,
    chargeType: index === 0 ? 'EVENT_REGISTRATION' : 'COMPETITION_ENTRY',
  })));
}
