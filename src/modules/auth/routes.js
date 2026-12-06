import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { OrganizationMember, Participant, User, Role, UserRole } from '../../models/index.js';
import { AppError } from '../../shared/errors.js';
import { requireAuth, signToken } from '../../shared/auth.js';
import {
  normalizeUsername,
  parseAge,
  parseAvatarUrl,
  parseBio,
  parseWeight,
  publicUserFields,
} from '../../shared/users.js';

export const authRouter = Router();

authRouter.post('/register', async (req, res, next) => {
  try {
    const {
      email,
      phone,
      username,
      password,
      name,
      age,
      weight,
      avatarUrl,
      bio,
      role = 'VISITOR',
    } = req.body;
    if (!password || password.length < 8 || !name || (!email && !phone))
      throw new AppError('Name, contact and an 8-character password are required', 422);
    if (!['PARTICIPANT', 'VISITOR'].includes(role))
      throw new AppError('Only participant or visitor self-registration is allowed', 422);

    const cleanUsername = normalizeUsername(username);
    const cleanAge = parseAge(age);
    const cleanWeight = parseWeight(weight);
    const cleanAvatar = parseAvatarUrl(avatarUrl);
    const cleanBio = parseBio(bio);

    const user = await User.create({
      data: {
        email: email ? String(email).toLowerCase() : undefined,
        phone,
        username: cleanUsername ?? undefined,
        name: String(name).trim(),
        age: cleanAge,
        weight: cleanWeight,
        avatarUrl: cleanAvatar,
        bio: cleanBio,
        passwordHash: await bcrypt.hash(password, 12),
      },
    });
    const roleDoc = await Role.findUnique({ where: { code: role } });
    if (!roleDoc) throw new AppError('System roles have not been seeded', 503);
    await UserRole.create({ data: { userId: user.id, roleId: roleDoc.id, scopeType: 'GLOBAL' } });
    if (role === 'PARTICIPANT') {
      await Participant.create({
        data: { userId: user.id, displayName: user.name, weight: cleanWeight ?? undefined },
      });
    }
    res.status(201).json({ user: publicUserFields(user), token: signToken(user) });
  } catch (error) { next(error); }
});

authRouter.post('/login', async (req, res, next) => {
  try {
    const { email, phone, username, identifier, password } = req.body;
    let where;
    if (email) {
      where = { email: String(email).toLowerCase() };
    } else if (username) {
      where = { username: String(username).trim().toLowerCase() };
    } else if (phone) {
      where = { phone: String(phone).trim() };
    } else if (identifier) {
      const raw = String(identifier).trim();
      where = raw.includes('@')
        ? { email: raw.toLowerCase() }
        : { OR: [{ username: raw.toLowerCase() }, { phone: raw }] };
    } else {
      throw new AppError('Email, phone, or username is required', 422);
    }

    const user = await User.findFirst({ where });
    if (!user || !(await bcrypt.compare(password ?? '', user.passwordHash)))
      throw new AppError('Invalid credentials', 401);
    if (user.status !== 'ACTIVE') throw new AppError('Account is not active', 403);
    res.json({ user: publicUserFields(user), token: signToken(user) });
  } catch (error) { next(error); }
});

authRouter.get('/me', requireAuth, async (req, res, next) => {
  try {
    const [participant, memberships] = await Promise.all([
      Participant.findUnique({ where: { userId: req.user.id } }),
      OrganizationMember.findMany({
        where: { userId: req.user.id, status: 'ACTIVE' },
        include: { organization: true },
      }),
    ]);
    res.json({
      user: publicUserFields(req.user),
      roles: req.roles.map((r) => ({ code: r.role.code, scopeType: r.scopeType, scopeId: r.scopeId })),
      organizations: memberships.map((m) => m.organization),
      assignedEventIds: req.roles.filter((r) => r.scopeType === 'EVENT').map((r) => r.scopeId),
      participant,
    });
  } catch (error) { next(error); }
});

authRouter.post('/logout', requireAuth, async (req, res, next) => {
  try {
    await User.update({ where: { id: req.user.id }, data: { tokenVersion: { increment: 1 } } });
    res.status(204).send();
  } catch (error) { next(error); }
});
