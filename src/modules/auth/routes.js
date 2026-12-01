import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { OrganizationMember, Participant, User, Role, UserRole } from '../../models/index.js';
import { AppError } from '../../shared/errors.js';
import { requireAuth, signToken } from '../../shared/auth.js';

export const authRouter = Router();

authRouter.post('/register', async (req, res, next) => {
  try {
    const { email, phone, password, name, role = 'VISITOR' } = req.body;
    if (!password || password.length < 8 || !name || (!email && !phone))
      throw new AppError('Name, contact and an 8-character password are required', 422);
    if (!['PARTICIPANT', 'VISITOR'].includes(role))
      throw new AppError('Only participant or visitor self-registration is allowed', 422);

    const user = await User.create({
      data: {
        email: email ? String(email).toLowerCase() : undefined,
        phone,
        name,
        passwordHash: await bcrypt.hash(password, 12),
      },
    });
    const roleDoc = await Role.findUnique({ where: { code: role } });
    if (!roleDoc) throw new AppError('System roles have not been seeded', 503);
    await UserRole.create({ data: { userId: user.id, roleId: roleDoc.id, scopeType: 'GLOBAL' } });
    if (role === 'PARTICIPANT') {
      await Participant.create({ data: { userId: user.id, displayName: user.name } });
    }
    res.status(201).json({ user: { id: user.id, name: user.name, email: user.email }, token: signToken(user) });
  } catch (error) { next(error); }
});

authRouter.post('/login', async (req, res, next) => {
  try {
    const { email, phone, password } = req.body;
    const user = await User.findFirst({
      where: email ? { email: String(email).toLowerCase() } : { phone },
    });
    if (!user || !(await bcrypt.compare(password ?? '', user.passwordHash)))
      throw new AppError('Invalid credentials', 401);
    if (user.status !== 'ACTIVE') throw new AppError('Account is not active', 403);
    res.json({ user: { id: user.id, name: user.name, email: user.email }, token: signToken(user) });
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
      user: { id: req.user.id, name: req.user.name, email: req.user.email, phone: req.user.phone, status: req.user.status },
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
