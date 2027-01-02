import { DiscountCoupon, EventPricing } from '../models/index.js';
import { AppError } from './errors.js';

export const GST_RATE_PERCENT = 18;

export function calculateGstAmount(subtotal) {
  return Math.round(Number(subtotal) * GST_RATE_PERCENT) / 100;
}

export async function applyDiscountCoupon({ couponCode, organizationId = null, subtotal, currency = 'INR' }) {
  const baseAmount = Math.round(Number(subtotal) * 100) / 100;
  const now = new Date();
  const code = String(couponCode ?? '').trim().toUpperCase();
  let coupon = null;

  // Explicit codes take precedence. Unscoped coupons are available to everyone.
  if (code) {
    const requestedCoupon = await DiscountCoupon.findUnique({ where: { code } });
    if (!requestedCoupon) throw new AppError('Coupon code was not found', 422);
    if (requestedCoupon.organizationId && requestedCoupon.organizationId !== organizationId) {
      throw new AppError('This coupon is only available to registrations through its gym', 422);
    }
    if (!requestedCoupon.isActive) throw new AppError('This coupon is disabled', 422);
    if (now < requestedCoupon.startsAt || now >= requestedCoupon.endsAt) {
      throw new AppError('This coupon is outside its active period', 422);
    }
    coupon = requestedCoupon;
  } else if (organizationId) {
    // Apply the gym offer automatically only when no explicit code was entered.
    const gymCoupon = await DiscountCoupon.findUnique({ where: { organizationId } });
    if (gymCoupon?.isActive && now >= gymCoupon.startsAt && now < gymCoupon.endsAt) coupon = gymCoupon;
  }
  if (!coupon) return { subtotal: baseAmount, discount: 0, couponCode: null };
  if (currency !== 'INR') throw new AppError('Coupons are currently available for INR orders only', 422);

  const rawDiscount = coupon.type === 'PERCENT'
    ? baseAmount * Number(coupon.value) / 100
    : Number(coupon.value);
  const discount = Math.min(baseAmount, Math.round(rawDiscount * 100) / 100);
  return { subtotal: Math.round((baseAmount - discount) * 100) / 100, discount, couponCode: coupon.code };
}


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
    const selected = new Set(ids);
    const bundle = packages
      .filter((pricing) => Array.isArray(pricing.competitionIds)
        && pricing.competitionIds.length >= 2
        && pricing.competitionIds.every((id) => selected.has(String(id))))
      .sort((a, b) => b.competitionIds.length - a.competitionIds.length)[0];
    if (bundle) {
      const bundledIds = new Set(bundle.competitionIds.map(String));
      const bundledEntries = entries.filter((entry) => bundledIds.has(String(entry.competitionId)));
      const uncoveredEntries = entries.filter((entry) => !bundledIds.has(String(entry.competitionId)));
      const cents = Math.round(Number(bundle.amount) * 100);
      const baseCents = Math.floor(cents / bundledEntries.length);
      let remainingCents = cents;
      const resolvedByCompetition = new Map();
      bundledEntries.forEach((entry, index) => {
        const amountCents = index === bundledEntries.length - 1 ? remainingCents : baseCents;
        remainingCents -= amountCents;
        resolvedByCompetition.set(String(entry.competitionId), {
          id: bundle.id,
          amount: amountCents / 100,
          currency: bundle.currency,
          chargeType: bundle.chargeType,
        });
      });
      const uncoveredPrices = await Promise.all(uncoveredEntries.map((entry, index) => resolveEventPrice({
        eventId,
        competitionId: entry.competitionId,
        categoryId: entry.categoryId ?? null,
        chargeType: index === 0 ? 'EVENT_REGISTRATION' : 'COMPETITION_ENTRY',
      })));
      uncoveredEntries.forEach((entry, index) => {
        resolvedByCompetition.set(String(entry.competitionId), uncoveredPrices[index]);
      });
      return entries.map((entry) => resolvedByCompetition.get(String(entry.competitionId)));
    }
  }
  return Promise.all(entries.map((entry, index) => resolveEventPrice({
    eventId,
    competitionId: entry.competitionId,
    categoryId: entry.categoryId ?? null,
    chargeType: index === 0 ? 'EVENT_REGISTRATION' : 'COMPETITION_ENTRY',
  })));
}
