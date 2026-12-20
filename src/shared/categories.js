import { Category } from '../models/index.js';
import { AppError } from './errors.js';

function parseBound(value, label) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 400) {
    throw new AppError(`${label} must be between 0 and 400 kg`, 422);
  }
  return Math.round(num * 10) / 10;
}

export function formatWeightBounds(category) {
  const min = category.minWeight;
  const max = category.maxWeight;
  if (min !== null && min !== undefined && max !== null && max !== undefined) return `${min}-${max} kg`;
  if (max !== null && max !== undefined) return `<= ${max} kg`;
  if (min !== null && min !== undefined) return `>= ${min} kg`;
  return 'Open';
}

export function parseCategoryWeightBounds({ minWeight, maxWeight }) {
  const min = parseBound(minWeight, 'minWeight');
  const max = parseBound(maxWeight, 'maxWeight');
  return { minWeight: min, maxWeight: max };
}

export function validateCategoryWeightOrder({ minWeight, maxWeight }) {
  if (
    minWeight !== null && minWeight !== undefined &&
    maxWeight !== null && maxWeight !== undefined &&
    maxWeight <= minWeight
  ) {
    throw new AppError('maxWeight must be greater than minWeight', 422);
  }
}

export async function assertNoWeightOverlap(competitionId, { minWeight, maxWeight }, excludeCategoryId = null) {
  const hasMin = minWeight !== null && minWeight !== undefined;
  const hasMax = maxWeight !== null && maxWeight !== undefined;
  if (!hasMin && !hasMax) return;

  const existing = await Category.findMany({
    where: {
      competitionId,
      ...(excludeCategoryId ? { id: { not: excludeCategoryId } } : {}),
    },
  });

  const aMin = hasMin ? minWeight : -Infinity;
  const aMax = hasMax ? maxWeight : Infinity;

  for (const cat of existing) {
    const catHasMin = cat.minWeight !== null && cat.minWeight !== undefined;
    const catHasMax = cat.maxWeight !== null && cat.maxWeight !== undefined;
    if (!catHasMin && !catHasMax) continue;

    const bMin = catHasMin ? cat.minWeight : -Infinity;
    const bMax = catHasMax ? cat.maxWeight : Infinity;

    if (aMin < bMax && bMin < aMax) {
      throw new AppError(
        `Weight range (${formatWeightBounds({ minWeight, maxWeight })}) overlaps with existing category "${cat.name}" (${formatWeightBounds(cat)})`,
        422,
      );
    }
  }
}

export function doesWeightMatchCategory(weight, category) {
  if (weight === null || weight === undefined) return false;
  const min = category.minWeight;
  const max = category.maxWeight;
  if ((min === null || min === undefined) && (max === null || max === undefined)) return true;
  if (min !== null && min !== undefined && weight < min) return false;
  if (max !== null && max !== undefined && weight > max) return false;
  return true;
}

export async function resolveCategoryForWeight({
  competitionId,
  competitionName,
  requestedCategoryId = null,
  weight = null,
  allowOutOfRange = false,
}) {
  const categories = await Category.findMany({
    where: { competitionId },
    orderBy: [{ sortOrder: 'asc' }, { minWeight: 'asc' }, { maxWeight: 'asc' }],
  });

  const weightedCategories = categories.filter(
    (c) => (c.minWeight !== null && c.minWeight !== undefined) || (c.maxWeight !== null && c.maxWeight !== undefined),
  );

  if (requestedCategoryId) {
    const chosen = categories.find((c) => c.id === requestedCategoryId);
    if (!chosen) throw new AppError('Category does not belong to its competition', 422);

    const isWeighted =
      (chosen.minWeight !== null && chosen.minWeight !== undefined) ||
      (chosen.maxWeight !== null && chosen.maxWeight !== undefined);
    if (isWeighted && !allowOutOfRange) {
      if (weight === null || weight === undefined) {
        throw new AppError('Participant weight is required for weighted category selection', 422);
      }
      if (!doesWeightMatchCategory(weight, chosen)) {
        throw new AppError(
          `Participant weight (${weight} kg) does not fall in category "${chosen.name}" (${formatWeightBounds(chosen)})`,
          422,
        );
      }
    }
    return chosen;
  }

  if (!weightedCategories.length) return null;

  if (weight === null || weight === undefined) {
    throw new AppError(
      `Participant weight is required to assign a weight category for ${competitionName || 'this competition'}`,
      422,
    );
  }

  const matched = weightedCategories.find((c) => doesWeightMatchCategory(weight, c));
  if (!matched) {
    throw new AppError(
      `No weight category matches ${weight} kg in ${competitionName || 'this competition'}`,
      422,
    );
  }
  return matched;
}
