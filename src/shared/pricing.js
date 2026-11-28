import { EventPricing } from '../models/index.js';
import { AppError } from './errors.js';

export async function resolveEventPrice({ eventId, competitionId = null, categoryId = null, chargeType }) {
  const now = new Date();
  const activeAt = { status: 'ACTIVE', effectiveFrom: { $lte: now }, $or: [{ effectiveTo: null }, { effectiveTo: { $gt: now } }] };
  const scopes = categoryId
    ? [{ competitionId, categoryId }, { competitionId, categoryId: null }, { competitionId: null, categoryId: null }]
    : [{ competitionId, categoryId: null }, { competitionId: null, categoryId: null }];
  for (const scope of scopes) {
    const pricing = await EventPricing.findOne({ eventId, chargeType, ...scope, ...activeAt }).sort({ effectiveFrom: -1, createdAt: -1 });
    if (pricing) return pricing;
  }
  throw new AppError(`No active ${chargeType.toLowerCase().replaceAll('_', ' ')} pricing is configured`, 422);
}

export function resolveCompetitionEntryPrice({ eventId, competitionId, categoryId }) {
  return resolveEventPrice({ eventId, competitionId, categoryId, chargeType: 'COMPETITION_ENTRY' });
}
