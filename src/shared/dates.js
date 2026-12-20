import { AppError } from './errors.js';

/**
 * Normalizes a date input (ISO string, datetime-local string, date string, timestamp, or Date)
 * into a JavaScript Date instance suitable for Prisma DateTime fields.
 */
export function parseDateInput(value, fieldName, { required = false } = {}) {
  if (value === undefined) {
    if (required) throw new AppError(`${fieldName} is required`, 422);
    return undefined;
  }

  if (value === null || (typeof value === 'string' && value.trim() === '')) {
    if (required) throw new AppError(`${fieldName} is required`, 422);
    return null;
  }

  let parsed;
  if (value instanceof Date) {
    parsed = value;
  } else if (typeof value === 'string') {
    parsed = new Date(value.trim());
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    parsed = new Date(value);
  } else {
    throw new AppError(`${fieldName} must be a valid date`, 422);
  }

  if (Number.isNaN(parsed.valueOf())) {
    throw new AppError(`${fieldName} must be a valid date`, 422);
  }

  return parsed;
}

/**
 * Parses listed date fields in-place on a mutable payload object.
 */
export function normalizeDateFields(data, optionalFields = [], requiredFields = []) {
  for (const field of requiredFields) {
    data[field] = parseDateInput(data[field], field, { required: true });
  }
  for (const field of optionalFields) {
    if (field in data) {
      data[field] = parseDateInput(data[field], field);
    }
  }
  return data;
}

/**
 * Validates chronological ordering for event dates.
 */
export function validateEventDates({ startAt, endAt, registrationStart, registrationEnd }) {
  if (startAt && endAt && endAt <= startAt) {
    throw new AppError('endAt must be after startAt', 422);
  }
  if (registrationStart && registrationEnd && registrationEnd <= registrationStart) {
    throw new AppError('registrationEnd must be after registrationStart', 422);
  }
}

/**
 * Validates chronological ordering for competition voting windows.
 */
export function validateCompetitionDates({ preVoteOpenAt, preVoteCloseAt, liveVoteOpenAt, liveVoteCloseAt }) {
  if (preVoteOpenAt && preVoteCloseAt && preVoteCloseAt <= preVoteOpenAt) {
    throw new AppError('preVoteCloseAt must be after preVoteOpenAt', 422);
  }
  if (liveVoteOpenAt && liveVoteCloseAt && liveVoteCloseAt <= liveVoteOpenAt) {
    throw new AppError('liveVoteCloseAt must be after liveVoteOpenAt', 422);
  }
}

export function validateLiveVoteRange(min, max) {
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max > 5 || min > max) {
    throw new AppError('Live vote range must use whole numbers from 0 to 5 with minimum no greater than maximum', 422);
  }
}
