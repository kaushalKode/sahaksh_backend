import crypto from 'node:crypto';
import { AppError } from './errors.js';

/**
 * Normalizes and validates a unique username (3-30 chars: a-z, 0-9, _, ., -).
 */
export function normalizeUsername(value) {
  if (value === undefined) return undefined;
  if (value === null || String(value).trim() === '') return null;
  const normalized = String(value).trim().toLowerCase();
  if (!/^[a-z0-9_.-]{3,30}$/.test(normalized)) {
    throw new AppError(
      'Username must be 3-30 characters using lowercase letters, numbers, dots, underscores, or hyphens',
      422,
    );
  }
  return normalized;
}

/**
 * Validates age (integer 5-120).
 */
export function parseAge(value, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new AppError('Age is required', 422);
    return value === '' || value === null ? null : undefined;
  }
  const num = Number(value);
  if (!Number.isInteger(num) || num < 5 || num > 120) {
    throw new AppError('Age must be a whole number between 5 and 120', 422);
  }
  return num;
}

/**
 * Validates body weight in kilograms (20-400 kg).
 */
export function parseWeight(value, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new AppError('Weight is required', 422);
    return value === '' || value === null ? null : undefined;
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 20 || num > 400) {
    throw new AppError('Weight must be between 20 and 400 kg', 422);
  }
  return Math.round(num * 10) / 10;
}

/**
 * Validates a profile avatar URL or image data URI.
 */
export function parseAvatarUrl(value) {
  if (value === undefined) return undefined;
  if (value === null || String(value).trim() === '') return null;
  const trimmed = String(value).trim();
  if (trimmed.length > 2048) {
    throw new AppError('Avatar URL is too long (max 2048 characters)', 422);
  }
  if (!/^https?:\/\/.+/i.test(trimmed) && !trimmed.startsWith('data:image/')) {
    throw new AppError('Avatar must be a valid http(s) URL or image data URI', 422);
  }
  return trimmed;
}

/**
 * Validates a user bio (up to 1000 chars).
 */
export function parseBio(value) {
  if (value === undefined) return undefined;
  if (value === null || String(value).trim() === '') return null;
  const trimmed = String(value).trim();
  if (trimmed.length > 1000) {
    throw new AppError('Bio must be 1000 characters or fewer', 422);
  }
  return trimmed;
}

/**
 * Generates an organization invite code for shareable links and QR codes.
 */
export function generateInviteCode(slug = '') {
  const prefix = String(slug)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6) || 'ORG';
  return `${prefix}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

/**
 * Projects safe public/session user fields without passwordHash or tokenVersion.
 */
export function publicUserFields(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    username: user.username ?? null,
    email: user.email ?? null,
    phone: user.phone ?? null,
    age: user.age ?? null,
    weight: user.weight ?? null,
    avatarUrl: user.avatarUrl ?? null,
    bio: user.bio ?? null,
    facebookUrl: user.facebookUrl ?? null,
    instagramUrl: user.instagramUrl ?? null,
    whatsappNumber: user.whatsappNumber ?? null,
    referralCode: user.referralCode ?? null,
    registrationSource: user.registrationSource ?? 'SELF',
    fitnessIndustryRole: user.fitnessIndustryRole ?? null,
    status: user.status,
  };
}
