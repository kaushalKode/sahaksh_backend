import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { AppError } from './errors.js';
import { RegistrationIntent, User, UserRole, prisma } from '../models/index.js';

// Routes not explicitly mapped here do not confer event-admin privileges.
function eventDutyForRequest(req) {
  const path = String(req.originalUrl ?? req.url ?? '').split('?')[0].replace(/^\/api\/v1/, '');
  const method = req.method;
  if (/^\/events\/[^/]+\/display$/.test(path)) return 'ANY';
  if (method === 'GET' && (/^\/events\/[^/]+(?:\/competitions|\/tasks)?$/.test(path) || /^\/tasks\/[^/]+$/.test(path))) return 'ANY';
  if (/^\/events\/[^/]+\/(?:tickets|checkins(?:\/scan)?)$/.test(path) || /^\/tickets\/[^/]+\/(?:checkin|qr)$/.test(path)) return 'CHECK_IN';
  if (/^\/events\/[^/]+\/media\/manage$/.test(path) || /^\/media\/[^/]+\/moderation$/.test(path)) return 'PHOTO_VERIFICATION';
  if (/^\/results(?:\/.*)?$/.test(path) || (method === 'GET' && /^\/competitions\/[^/]+(?:\/(?:results|leaderboard|registrations|votes))?$/.test(path))) return 'JUDGE';
  if (method === 'PATCH' && (/^\/events\/[^/]+$/.test(path) || /^\/competitions\/[^/]+$/.test(path))) return 'EVENT_OPERATIONS';
  if (method === 'POST' && (path === '/organizations' || /^\/events\/[^/]+\/organizations$/.test(path))) return 'ORGANIZATION_REGISTRATION';
  if (method === 'POST' && /^\/events\/[^/]+\/attendees$/.test(path)) {
    if (req.body?.role === 'PARTICIPANT') return 'PARTICIPANT_CREATION';
    if (req.body?.role === 'VISITOR') return 'VISITOR_CREATION';
  }
  return null;
}

export function signToken(user) {
  return jwt.sign(
    { sub: user.id, tv: user.tokenVersion ?? 0 },
    env.jwtSecret,
    { expiresIn: env.jwtExpiresIn, algorithm: 'HS256', issuer: env.jwtIssuer, audience: env.jwtAudience },
  );
}

// This is deliberately not an account token. It only authorizes checkout for
// one pending registration intent and cannot be used to access user APIs.
export function signRegistrationToken(intent) {
  return jwt.sign(
    { sub: intent.id, kind: 'REGISTRATION' },
    env.jwtSecret,
    { expiresIn: env.jwtExpiresIn, algorithm: 'HS256', issuer: env.jwtIssuer, audience: env.jwtAudience },
  );
}

export async function requireAuth(req, _res, next) {
  try {
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (!token) throw new AppError('Authentication required', 401);
    const payload = jwt.verify(token, env.jwtSecret, {
      algorithms: ['HS256'],
      issuer: env.jwtIssuer,
      audience: env.jwtAudience,
    });
    if (payload.kind === 'REGISTRATION') {
      const intent = await RegistrationIntent.findUnique({ where: { id: payload.sub } });
      if (!intent || intent.status !== 'COMPLETED' || !intent.userId) {
        throw new AppError('Payment is required before accessing the account', 401);
      }
      payload.sub = intent.userId;
    }
    const user = await User.findUnique({ where: { id: payload.sub } });
    if (!user || user.status !== 'ACTIVE') throw new AppError('Account is not active', 401);
    if ((payload.tv ?? 0) !== user.tokenVersion) throw new AppError('Access token has been revoked', 401);
    req.user = user;
    req.roles = await UserRole.findMany({ where: { userId: user.id }, include: { role: true } });
    req.eventDuties = req.roles.some((r) => r.role.code === 'EVENT_ADMIN') && !req.roles.some((r) => r.role.code === 'OWNER')
      ? await prisma.eventAdminDuty.findMany({ where: { userId: user.id }, select: { eventId: true, duty: true } })
      : [];
    next();
  } catch (error) {
    next(error.name === 'JsonWebTokenError' ? new AppError('Invalid access token', 401) : error);
  }
}

export function hasRole(req, code, scopeType, scopeId) {
  const duty = code === 'EVENT_ADMIN' ? eventDutyForRequest(req) : null;
  return req.roles.some(({ role, scopeType: type, scopeId: id }) => {
    if (role.code === 'OWNER') return true;
    if (role.code !== code || (scopeType && (type !== scopeType || String(id) !== String(scopeId)))) return false;
    if (code !== 'EVENT_ADMIN') return true;
    if (type !== 'EVENT' || !duty) return false;
    return duty === 'ANY' || (req.eventDuties ?? []).some((d) => String(d.eventId) === String(id) && d.duty === duty);
  });
}

export function hasAssignedEventAdminRole(req, eventId) {
  return req.roles.some((a) => a.role.code === 'EVENT_ADMIN' && a.scopeType === 'EVENT' && String(a.scopeId) === String(eventId));
}

export function allowRoles(...codes) {
  return (req, _res, next) =>
    codes.some((code) => hasRole(req, code)) ? next() : next(new AppError('Insufficient permission', 403));
}
