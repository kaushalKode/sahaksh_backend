import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { OrganizationMember, Participant, User, Role, UserRole } from '../../models/index.js';
import { AppError } from '../../shared/errors.js';
import { requireAuth, signToken } from '../../shared/auth.js';

export const authRouter = Router();
authRouter.post('/register', async (req, res, next) => {
  try {
    const { email, phone, password, name, role = 'VISITOR' } = req.body;
    if (!password || password.length < 8 || !name || (!email && !phone)) throw new AppError('Name, contact and an 8-character password are required', 422);
    if (!['PARTICIPANT', 'VISITOR'].includes(role)) throw new AppError('Only participant or visitor self-registration is allowed', 422);
    const user = await User.create({ email, phone, name, passwordHash: await bcrypt.hash(password, 12) });
    const roleDoc = await Role.findOne({ code: role });
    if (!roleDoc) throw new AppError('System roles have not been seeded', 503);
    await UserRole.create({ userId: user.id, roleId: roleDoc.id, scopeType: 'GLOBAL' });
    if (role === 'PARTICIPANT') await Participant.create({ userId: user.id, displayName: user.name });
    res.status(201).json({ user: { id: user.id, name: user.name, email: user.email }, token: signToken(user) });
  } catch (error) { next(error); }
});
authRouter.post('/login', async (req, res, next) => {
  try {
    const { email, phone, password } = req.body;
    const user = await User.findOne(email ? { email: String(email).toLowerCase() } : { phone }).select('+passwordHash +tokenVersion');
    if (!user || !(await bcrypt.compare(password ?? '', user.passwordHash))) throw new AppError('Invalid credentials', 401);
    if (user.status !== 'ACTIVE') throw new AppError('Account is not active', 403);
    res.json({ user: { id: user.id, name: user.name, email: user.email }, token: signToken(user) });
  } catch (error) { next(error); }
});
authRouter.get('/me', requireAuth, async (req, res, next) => {
  try {
    const [participant, memberships] = await Promise.all([
      Participant.findOne({ userId: req.user.id }),
      OrganizationMember.find({ userId: req.user.id, status: 'ACTIVE' }).populate('organizationId'),
    ]);
    res.json({
      user: { id: req.user.id, name: req.user.name, email: req.user.email, phone: req.user.phone, status: req.user.status },
      roles: req.roles.map((role) => ({ code: role.roleId.code, scopeType: role.scopeType, scopeId: role.scopeId })),
      organizations: memberships.map((member) => member.organizationId),
      assignedEventIds: req.roles.filter((role) => role.scopeType === 'EVENT').map((role) => role.scopeId),
      participant,
    });
  } catch (error) { next(error); }
});
// JWT access tokens are stateless; logout means clients discard the token. Add a token deny-list only if immediate server-side revocation is required.
authRouter.post('/logout', requireAuth, async (req, res, next) => {
  try { await User.findByIdAndUpdate(req.user.id, { $inc: { tokenVersion: 1 } }); res.status(204).send(); } catch (error) { next(error); }
});
