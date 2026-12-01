import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { AppError } from './errors.js';
import { User, UserRole } from '../models/index.js';

export function signToken(user) {
  return jwt.sign(
    { sub: user.id, tv: user.tokenVersion ?? 0 },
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
    const user = await User.findUnique({ where: { id: payload.sub } });
    if (!user || user.status !== 'ACTIVE') throw new AppError('Account is not active', 401);
    if ((payload.tv ?? 0) !== user.tokenVersion) throw new AppError('Access token has been revoked', 401);
    req.user = user;
    req.roles = await UserRole.findMany({ where: { userId: user.id }, include: { role: true } });
    next();
  } catch (error) {
    next(error.name === 'JsonWebTokenError' ? new AppError('Invalid access token', 401) : error);
  }
}

export function hasRole(req, code, scopeType, scopeId) {
  return req.roles.some(
    ({ role, scopeType: type, scopeId: id }) =>
      role.code === 'OWNER' ||
      (role.code === code && (!scopeType || (type === scopeType && String(id) === String(scopeId)))),
  );
}

export function allowRoles(...codes) {
  return (req, _res, next) =>
    codes.some((code) => hasRole(req, code)) ? next() : next(new AppError('Insufficient permission', 403));
}
