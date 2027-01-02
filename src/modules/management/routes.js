import { Router } from 'express';
import bcrypt from 'bcryptjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AuditLog, Competition, DiscountCoupon, Event, EventOrganization, Organization, OrganizationMember,
  Participant, Role, Sponsor, User, UserRole, prisma,
} from '../../models/index.js';
import { allowRoles, hasRole, requireAuth } from '../../shared/auth.js';
import { normalizeDateFields, parseDateInput, validateCompetitionDates, validateEventDates, validateLiveVoteRange } from '../../shared/dates.js';
import { AppError } from '../../shared/errors.js';
import {
  generateInviteCode, normalizeUsername, parseAge, parseAvatarUrl, parseBio, parseWeight,
  publicUserFields,
} from '../../shared/users.js';

export const managementRouter = Router();
const eventAdmin = (req, eventId) => hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId);
const pick = (body, fields) => Object.fromEntries(Object.entries(body).filter(([key]) => fields.includes(key)));
const sponsorFields = ['name', 'logoUrl', 'contact', 'url', 'contactPerson', 'instagramUrl', 'youtubeUrl', 'facebookUrl', 'sortOrder', 'isActive'];
const userProfileFields = ['name', 'email', 'phone', 'username', 'age', 'weight', 'avatarUrl', 'bio', 'status'];
const uploadDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../uploads');

managementRouter.get('/coupons', requireAuth, allowRoles('OWNER'), async (_req, res, next) => {
  try {
    res.json(await DiscountCoupon.findMany({ include: { organization: { select: { id: true, name: true, slug: true, inviteCode: true } } }, orderBy: { createdAt: 'desc' } }));
  } catch (error) { next(error); }
});

managementRouter.post('/coupons', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const code = String(req.body.code ?? '').trim().toUpperCase();
    const type = String(req.body.type ?? '').toUpperCase();
    const value = Number(req.body.value);
    const startsAt = parseDateInput(req.body.startsAt, 'startsAt', { required: true });
    const endsAt = parseDateInput(req.body.endsAt, 'endsAt', { required: true });
    const organizationId = req.body.organizationId ? String(req.body.organizationId) : null;
    if (!/^[A-Z0-9_-]{3,40}$/.test(code)) throw new AppError('code must be 3–40 letters, numbers, underscores, or hyphens', 422);
    if (!['PERCENT', 'FLAT'].includes(type)) throw new AppError('type must be PERCENT or FLAT', 422);
    if (!Number.isFinite(value) || value <= 0 || (type === 'PERCENT' && value > 100)) {
      throw new AppError(type === 'PERCENT' ? 'Percentage value must be greater than 0 and at most 100' : 'Flat amount must be greater than 0', 422);
    }
    if (endsAt <= startsAt) throw new AppError('endsAt must be after startsAt', 422);
    if (organizationId) {
      const organization = await Organization.findUnique({ where: { id: organizationId } });
      if (!organization || organization.type !== 'GYM') throw new AppError('organizationId must identify an existing gym', 422);
      if (await DiscountCoupon.findUnique({ where: { organizationId }, select: { id: true } })) {
        throw new AppError('This gym already has a referral discount; update its existing coupon', 409);
      }
    }
    const coupon = await DiscountCoupon.create({
      data: { code, type, value, startsAt, endsAt, organizationId, isActive: true, createdBy: req.user.id },
    });
    res.status(201).json(coupon);
  } catch (error) { next(error); }
});

managementRouter.patch('/coupons/:couponId', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const existing = await DiscountCoupon.findUnique({ where: { id: req.params.couponId } });
    if (!existing) throw new AppError('Coupon not found', 404);
    const data = {};
    if ('isActive' in req.body) {
      if (typeof req.body.isActive !== 'boolean') throw new AppError('isActive must be a boolean', 422);
      data.isActive = req.body.isActive;
    }
    if ('code' in req.body) {
      data.code = String(req.body.code ?? '').trim().toUpperCase();
      if (!/^[A-Z0-9_-]{3,40}$/.test(data.code)) throw new AppError('code must be 3–40 letters, numbers, underscores, or hyphens', 422);
    }
    if ('type' in req.body) {
      data.type = String(req.body.type ?? '').toUpperCase();
      if (!['PERCENT', 'FLAT'].includes(data.type)) throw new AppError('type must be PERCENT or FLAT', 422);
    }
    if ('value' in req.body) data.value = Number(req.body.value);
    const type = data.type ?? existing.type;
    const value = data.value ?? Number(existing.value);
    if ('type' in req.body || 'value' in req.body) {
      if (!Number.isFinite(value) || value <= 0 || (type === 'PERCENT' && value > 100)) {
        throw new AppError(type === 'PERCENT' ? 'Percentage value must be greater than 0 and at most 100' : 'Flat amount must be greater than 0', 422);
      }
    }
    if ('startsAt' in req.body) data.startsAt = parseDateInput(req.body.startsAt, 'startsAt', { required: true });
    if ('endsAt' in req.body) data.endsAt = parseDateInput(req.body.endsAt, 'endsAt', { required: true });
    const startsAt = data.startsAt ?? existing.startsAt;
    const endsAt = data.endsAt ?? existing.endsAt;
    if (endsAt <= startsAt) throw new AppError('endsAt must be after startsAt', 422);
    if (!Object.keys(data).length) throw new AppError('Provide at least one coupon field to update', 422);
    res.json(await DiscountCoupon.update({ where: { id: existing.id }, data }));
  } catch (error) { next(error); }
});

const ownerUserSelect = {
  id: true,
  name: true,
  username: true,
  email: true,
  phone: true,
  age: true,
  weight: true,
  avatarUrl: true,
  bio: true,
  facebookUrl: true,
  instagramUrl: true,
  whatsappNumber: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  roles: {
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      scopeType: true,
      scopeId: true,
      createdAt: true,
      role: { select: { code: true, name: true } },
    },
  },
  participant: {
    select: { id: true, displayName: true, createdAt: true, updatedAt: true },
  },
  organizationMembers: {
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      organizationId: true,
      status: true,
      joinedAt: true,
      organization: { select: { id: true, name: true, slug: true } },
    },
  },
};

const localUploadName = (value) => {
  const raw = String(value ?? '');
  return raw.startsWith('/uploads/') ? path.basename(raw) : null;
};

function ownerUserView(user) {
  return {
    ...publicUserFields(user),
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    roles: user.roles.map((assignment) => ({
      id: assignment.id,
      code: assignment.role.code,
      name: assignment.role.name,
      scopeType: assignment.scopeType,
      scopeId: assignment.scopeId,
      createdAt: assignment.createdAt,
    })),
    participant: user.participant,
    organizationMemberships: user.organizationMembers,
  };
}

function normalizeUserUpdate(body, existing) {
  const data = pick(body, userProfileFields);
  if (data.name !== undefined) {
    data.name = String(data.name).trim();
    if (!data.name) throw new AppError('Name cannot be empty', 422);
  }
  if (data.email !== undefined) data.email = data.email === null || String(data.email).trim() === '' ? null : String(data.email).trim().toLowerCase();
  if (data.phone !== undefined) data.phone = data.phone === null || String(data.phone).trim() === '' ? null : String(data.phone).trim();
  const nextEmail = Object.prototype.hasOwnProperty.call(data, 'email') ? data.email : existing.email;
  const nextPhone = Object.prototype.hasOwnProperty.call(data, 'phone') ? data.phone : existing.phone;
  if (nextEmail === null && nextPhone === null) {
    throw new AppError('At least one contact (email or phone) is required', 422);
  }
  if (data.username !== undefined) data.username = normalizeUsername(data.username);
  if (data.age !== undefined) data.age = parseAge(data.age);
  if (data.weight !== undefined) data.weight = parseWeight(data.weight);
  if (data.avatarUrl !== undefined) data.avatarUrl = parseAvatarUrl(data.avatarUrl);
  if (data.bio !== undefined) data.bio = parseBio(data.bio);
  if (data.status !== undefined && !['ACTIVE', 'SUSPENDED', 'PENDING'].includes(String(data.status).toUpperCase())) {
    throw new AppError('Invalid user status', 422);
  }
  if (data.status !== undefined) data.status = String(data.status).toUpperCase();
  if (!Object.keys(data).length) throw new AppError('At least one editable user field is required', 422);
  return data;
}

function validateRoleScope(roleCode, scopeType, scopeId) {
  const expected = { OWNER: 'GLOBAL', PARTICIPANT: 'GLOBAL', VISITOR: 'GLOBAL', EVENT_ADMIN: 'EVENT', ORG_ADMIN: 'ORGANIZATION' }[roleCode];
  if (!expected || scopeType !== expected || (scopeType !== 'GLOBAL' && !scopeId)) throw new AppError('Role and scope do not match', 422);
}

managementRouter.get('/users', requireAuth, allowRoles('OWNER'), async (_req, res, next) => {
  try {
    const users = await User.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: ownerUserSelect,
    });
    // Return every database row as-is. There is deliberately no grouping or
    // deduplication so the Owner can inspect data-quality issues.
    res.json({ total: users.length, users: users.map(ownerUserView) });
  } catch (error) { next(error); }
});

managementRouter.post('/users', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const { name, password, email, phone, username, roleCode = 'VISITOR', scopeType = 'GLOBAL', scopeId = null } = req.body;
    if (!name || !password || String(password).length < 8 || (!email && !phone)) throw new AppError('Name, contact, and an 8-character password are required', 422);
    validateRoleScope(roleCode, scopeType, scopeId);
    const role = await Role.findUnique({ where: { code: roleCode } });
    if (!role) throw new AppError('Role not found', 404);
    if (roleCode === 'EVENT_ADMIN' && !(await Event.findUnique({ where: { id: scopeId }, select: { id: true } }))) throw new AppError('Event not found', 404);
    const passwordHash = await bcrypt.hash(String(password), 12);
    const { user, assignment } = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({ data: { name: String(name).trim(), email: email ? String(email).toLowerCase().trim() : null, phone: phone ? String(phone).trim() : null, username: normalizeUsername(username), passwordHash, status: 'ACTIVE' } });
      const assigned = await tx.userRole.create({ data: { userId: created.id, roleId: role.id, scopeType, scopeId } });
      if (roleCode === 'PARTICIPANT') await tx.participant.create({ data: { userId: created.id, displayName: created.name } });
      if (roleCode === 'ORG_ADMIN') await tx.organizationMember.create({ data: { organizationId: scopeId, userId: created.id, status: 'ACTIVE' } });
      return { user: created, assignment: assigned };
    });
    res.status(201).json({ user: publicUserFields(user), assignment });
  } catch (error) { next(error); }
});

managementRouter.patch('/users/:userId', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const existing = await User.findUnique({ where: { id: req.params.userId } });
    if (!existing) throw new AppError('User not found', 404);
    const data = normalizeUserUpdate(req.body, existing);
    const updated = await User.update({ where: { id: existing.id }, data, select: ownerUserSelect });
    res.json(ownerUserView(updated));
  } catch (error) { next(error); }
});

managementRouter.delete('/users/:userId', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    if (req.params.userId === req.user.id) throw new AppError('The Owner account cannot be deleted from this endpoint', 422);
    const target = await User.findUnique({
      where: { id: req.params.userId },
      select: {
        id: true,
        email: true,
        phone: true,
        avatarUrl: true,
        roles: { select: { role: { select: { code: true } } } },
        participant: { select: { id: true } },
      },
    });
    if (!target) throw new AppError('User not found', 404);

    const roleCodes = new Set(target.roles.map(({ role }) => role.code));
    if (![...roleCodes].some((code) => ['PARTICIPANT', 'VISITOR', 'ORG_ADMIN'].includes(code))) {
      throw new AppError('Only participant, visitor, or gym-admin users can be deleted from this endpoint', 422);
    }
    if (roleCodes.has('OWNER') || roleCodes.has('EVENT_ADMIN')) {
      throw new AppError('Owner and event-admin accounts cannot be deleted from this endpoint', 422);
    }

    const deletedFiles = await prisma.$transaction(async (tx) => {
      const registrationCount = await tx.eventRegistration.count({ where: { registeredBy: target.id } });
      if (roleCodes.has('ORG_ADMIN') && registrationCount > 0) {
        throw new AppError('Gym admin cannot be deleted while participant/visitor registrations are attributed to them', 409, { registrationCount });
      }

      const [createdEventCount, createdTaskCount, configuredPricingCount] = await Promise.all([
        tx.event.count({ where: { createdBy: target.id } }),
        tx.task.count({ where: { createdBy: target.id } }),
        tx.eventPricing.count({ where: { configuredBy: target.id } }),
      ]);
      if (createdEventCount || createdTaskCount || configuredPricingCount) {
        throw new AppError('User owns required event, task, or pricing records and cannot be deleted', 409, {
          createdEventCount,
          createdTaskCount,
          configuredPricingCount,
        });
      }

      const [targetOrders, targetRegistrations, uploadedMedia] = await Promise.all([
        tx.order.findMany({ where: { userId: target.id }, select: { id: true } }),
        tx.eventRegistration.findMany({
          where: {
            OR: [
              { registeredBy: target.id },
              ...(target.participant ? [{ participantId: target.participant.id }] : []),
            ],
          },
          select: { id: true },
        }),
        tx.media.findMany({ where: { uploadedBy: target.id }, select: { storageKey: true } }),
      ]);
      const targetOrderIds = targetOrders.map(({ id }) => id);
      const targetRegistrationIds = targetRegistrations.map(({ id }) => id);

      const targetEntries = targetRegistrationIds.length
        ? await tx.registrationCompetition.findMany({
          where: { eventRegistrationId: { in: targetRegistrationIds } },
          select: { id: true },
        })
        : [];
      const targetEntryIds = targetEntries.map(({ id }) => id);
      const orderItemFilters = [{ orderId: { in: targetOrderIds } }];
      if (target.participant) orderItemFilters.push({ participantId: target.participant.id });
      if (targetEntryIds.length) orderItemFilters.push({ registrationCompetitionId: { in: targetEntryIds } });
      const targetOrderItems = await tx.orderItem.findMany({
        where: { OR: orderItemFilters },
        select: { id: true },
      });
      const targetOrderItemIds = targetOrderItems.map(({ id }) => id);

      const ticketFilters = [{ userId: target.id }];
      if (targetRegistrationIds.length) ticketFilters.push({ eventRegistrationId: { in: targetRegistrationIds } });
      if (targetOrderItemIds.length) ticketFilters.push({ orderItemId: { in: targetOrderItemIds } });
      const tickets = await tx.ticket.findMany({
        where: { OR: ticketFilters },
        select: { id: true, userId: true },
      });
      const ticketIdsToDelete = tickets.filter((ticket) => ticket.userId === target.id).map(({ id }) => id);
      const ticketIdsToDetach = tickets.filter((ticket) => ticket.userId !== target.id).map(({ id }) => id);

      const refundFilters = [{ userId: target.id }, { initiatedBy: target.id }];
      if (target.participant) refundFilters.push({ participantId: target.participant.id });
      if (targetOrderItemIds.length) refundFilters.push({ orderItemId: { in: targetOrderItemIds } });
      const targetRefunds = await tx.refund.findMany({ where: { OR: refundFilters }, select: { id: true } });
      const targetRefundIds = targetRefunds.map(({ id }) => id);

      const commissionFilters = targetOrderIds.length
        ? [{ orderId: { in: targetOrderIds } }]
        : [];
      if (target.participant) commissionFilters.push({ participantId: target.participant.id });
      const targetCommissions = commissionFilters.length
        ? await tx.commission.findMany({ where: { OR: commissionFilters }, select: { id: true } })
        : [];
      const targetCommissionIds = targetCommissions.map(({ id }) => id);

      const targetResults = targetEntryIds.length
        ? await tx.result.findMany({ where: { registrationCompetitionId: { in: targetEntryIds } }, select: { id: true } })
        : [];
      const targetResultIds = targetResults.map(({ id }) => id);

      const [mediaIds, targetMediaComments] = await Promise.all([
        uploadedMedia.length
          ? tx.media.findMany({ where: { uploadedBy: target.id }, select: { id: true } })
          : [],
        tx.mediaComment.findMany({ where: { authorUserId: target.id }, select: { id: true } }),
      ]);
      const uploadedMediaIds = mediaIds.map(({ id }) => id);
      const targetMediaCommentIds = targetMediaComments.map(({ id }) => id);

      // Remove or detach every optional reference before deleting the user.
      await tx.result.updateMany({
        where: { OR: [{ verifiedBy: target.id }, { updatedBy: target.id }] },
        data: { verifiedBy: null, updatedBy: null },
      });
      await tx.registrationCompetition.updateMany({ where: { weighedInBy: target.id }, data: { weighedInBy: null } });
      await tx.refund.updateMany({ where: { approvedBy: target.id }, data: { approvedBy: null } });
      await tx.task.updateMany({ where: { assignedTo: target.id }, data: { assignedTo: null } });

      if (targetRefundIds.length) await tx.refund.deleteMany({ where: { id: { in: targetRefundIds } } });
      if (targetResultIds.length) {
        await tx.resultDispute.deleteMany({ where: { resultId: { in: targetResultIds } } });
        await tx.resultAttempt.deleteMany({ where: { resultId: { in: targetResultIds } } });
        await tx.result.deleteMany({ where: { id: { in: targetResultIds } } });
      }

      if (ticketIdsToDelete.length) {
        await tx.checkin.deleteMany({ where: { ticketId: { in: ticketIdsToDelete } } });
        await tx.ticket.deleteMany({ where: { id: { in: ticketIdsToDelete } } });
      }
      if (ticketIdsToDetach.length) {
        await tx.ticket.updateMany({
          where: { id: { in: ticketIdsToDetach } },
          data: { orderItemId: null, eventRegistrationId: null },
        });
      }
      await tx.checkin.updateMany({ where: { checkedInBy: target.id }, data: { checkedInBy: null } });

      if (target.participant) {
        await tx.vote.deleteMany({ where: { participantId: target.participant.id } });
        await tx.comment.deleteMany({ where: { participantId: target.participant.id } });
      }
      await tx.vote.deleteMany({ where: { voterUserId: target.id } });
      await tx.comment.deleteMany({ where: { authorUserId: target.id } });
      await tx.mediaLike.deleteMany({ where: { userId: target.id } });
      if (targetMediaCommentIds.length) await tx.mediaComment.deleteMany({ where: { id: { in: targetMediaCommentIds } } });
      if (uploadedMediaIds.length) {
        await tx.mediaLike.deleteMany({ where: { mediaId: { in: uploadedMediaIds } } });
        await tx.mediaComment.deleteMany({ where: { mediaId: { in: uploadedMediaIds } } });
        await tx.media.deleteMany({ where: { id: { in: uploadedMediaIds } } });
      }

      if (targetCommissionIds.length) await tx.commission.deleteMany({ where: { id: { in: targetCommissionIds } } });
      if (targetOrderItemIds.length) await tx.orderItem.deleteMany({ where: { id: { in: targetOrderItemIds } } });
      if (targetOrderIds.length) {
        await tx.payment.deleteMany({ where: { orderId: { in: targetOrderIds } } });
        await tx.commission.deleteMany({ where: { orderId: { in: targetOrderIds } } });
        await tx.orderItem.deleteMany({ where: { orderId: { in: targetOrderIds } } });
        await tx.order.deleteMany({ where: { id: { in: targetOrderIds } } });
      }

      if (targetEntryIds.length) await tx.registrationCompetition.deleteMany({ where: { id: { in: targetEntryIds } } });
      if (targetRegistrationIds.length) await tx.eventRegistration.deleteMany({ where: { id: { in: targetRegistrationIds } } });
      if (target.participant) await tx.participant.delete({ where: { id: target.participant.id } });

      await tx.auditLog.deleteMany({ where: { actorUserId: target.id } });
      await tx.organizationMember.deleteMany({ where: { userId: target.id } });
      await tx.userRole.deleteMany({ where: { userId: target.id } });
      if (target.email) await tx.emailVerification.deleteMany({ where: { email: target.email.toLowerCase() } });
      if (target.phone) await tx.whatsAppOtp.deleteMany({ where: { phone: target.phone } });
      await tx.user.delete({ where: { id: target.id } });

      return [localUploadName(target.avatarUrl), ...uploadedMedia.map(({ storageKey }) => storageKey ? path.basename(storageKey) : null)].filter(Boolean);
    });

    await Promise.all(deletedFiles.map((file) => fs.promises.unlink(path.join(uploadDir, path.basename(file))).catch(() => {})));
    res.status(204).send();
  } catch (error) { next(error); }
});

managementRouter.post('/users/:userId/roles', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const { roleCode, scopeType = 'GLOBAL', scopeId = null } = req.body;
    validateRoleScope(roleCode, scopeType, scopeId);
    const [user, role] = await Promise.all([User.findUnique({ where: { id: req.params.userId } }), Role.findUnique({ where: { code: roleCode } })]);
    if (!user || !role) throw new AppError('User or role not found', 404);
    const assignment = await UserRole.upsert({ where: { userId_roleId_scopeType_scopeId: { userId: user.id, roleId: role.id, scopeType, scopeId } }, create: { userId: user.id, roleId: role.id, scopeType, scopeId }, update: {} });
    if (roleCode === 'ORG_ADMIN') await OrganizationMember.upsert({ where: { organizationId_userId: { organizationId: scopeId, userId: user.id } }, create: { organizationId: scopeId, userId: user.id, status: 'ACTIVE' }, update: { status: 'ACTIVE' } });
    res.status(201).json(assignment);
  } catch (error) { next(error); }
});

managementRouter.get('/sponsors', requireAuth, allowRoles('OWNER'), async (_req, res, next) => {
  try { res.json(await Sponsor.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] })); } catch (error) { next(error); }
});

managementRouter.post('/sponsors', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const data = pick(req.body, sponsorFields);
    if (!data.name || !String(data.name).trim()) throw new AppError('Sponsor name is required', 422);
    res.status(201).json(await Sponsor.create({ data: { ...data, name: String(data.name).trim() } }));
  } catch (error) { next(error); }
});

managementRouter.patch('/sponsors/:sponsorId', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const data = pick(req.body, sponsorFields);
    if (data.name !== undefined && !String(data.name).trim()) throw new AppError('Sponsor name cannot be empty', 422);
    res.json(await Sponsor.update({ where: { id: req.params.sponsorId }, data }));
  } catch (error) { next(error); }
});

managementRouter.delete('/sponsors/:sponsorId', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try { await Sponsor.delete({ where: { id: req.params.sponsorId } }); res.status(204).send(); } catch (error) { next(error); }
});

managementRouter.post('/organizations', requireAuth, async (req, res, next) => {
  try {
    const { eventId, orgAdminUserId } = req.body;
    if (!eventId || !orgAdminUserId) throw new AppError('eventId and orgAdminUserId are required', 422);
    if (!hasRole(req, 'OWNER') && !eventAdmin(req, eventId)) throw new AppError('Owner or assigned event admin permission is required', 403);
    if (!hasRole(req, 'OWNER') && orgAdminUserId === req.user.id) throw new AppError('Event admins must designate a separate organization admin user', 422);

    const [event, orgAdmin, orgAdminRole] = await Promise.all([
      Event.findUnique({ where: { id: eventId } }),
      User.findUnique({ where: { id: orgAdminUserId } }),
      Role.findUnique({ where: { code: 'ORG_ADMIN' } }),
    ]);
    if (!event) throw new AppError('Event not found', 404);
    if (!orgAdmin || orgAdmin.status !== 'ACTIVE') throw new AppError('Active organization admin user not found', 404);
    if (!orgAdminRole) throw new AppError('System roles have not been seeded', 503);

    const orgData = pick(req.body, ['name', 'slug', 'type', 'contactEmail', 'contactPhone', 'facebookUrl', 'instagramUrl', 'whatsappNumber', 'googleMapsUrl', 'address', 'status']);
    orgData.inviteCode = generateInviteCode(orgData.slug);
    const organization = await Organization.create({ data: orgData });
    let eventOrganization, orgAdminAssignment, membership;
    try {
      eventOrganization = await EventOrganization.create({ data: { eventId: event.id, organizationId: organization.id, status: 'PENDING' } });
      orgAdminAssignment = await UserRole.create({ data: { userId: orgAdmin.id, roleId: orgAdminRole.id, scopeType: 'ORGANIZATION', scopeId: organization.id } });
      membership = await OrganizationMember.create({ data: { organizationId: organization.id, userId: orgAdmin.id, status: 'ACTIVE' } });
      await AuditLog.create({ data: { actorUserId: req.user.id, entityType: 'Organization', entityId: organization.id, action: 'ORGANIZATION_CREATED', afterJson: { organization, eventOrganization, orgAdminAssignment, membership } } });
      res.status(201).json({ organization, eventOrganization, orgAdminAssignment, membership });
    } catch (error) {
      if (membership) await OrganizationMember.delete({ where: { id: membership.id } }).catch(() => {});
      if (orgAdminAssignment) await UserRole.delete({ where: { id: orgAdminAssignment.id } }).catch(() => {});
      if (eventOrganization) await EventOrganization.delete({ where: { id: eventOrganization.id } }).catch(() => {});
      await Organization.delete({ where: { id: organization.id } }).catch(() => {});
      throw error;
    }
  } catch (error) { next(error); }
});

managementRouter.post('/events', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const { venue, ...rest } = req.body;
    const data = pick(rest, [
      'name', 'slug', 'type', 'description', 'status',
      'startAt', 'endAt', 'registrationStart', 'registrationEnd',
      'venueName', 'venueAddress', 'venueCity',
    ]);
    if (venue) {
      if (venue.name !== undefined) data.venueName = venue.name;
      if (venue.address !== undefined) data.venueAddress = venue.address;
      if (venue.city !== undefined) data.venueCity = venue.city;
    }
    normalizeDateFields(data, ['registrationStart', 'registrationEnd'], ['startAt', 'endAt']);
    validateEventDates(data);
    res.status(201).json(await Event.create({
      data: {
        ...data,
        createdBy: req.user.id,
      },
    }));
  } catch (error) { next(error); }
});

managementRouter.patch('/events/:eventId', requireAuth, async (req, res, next) => {
  try {
    if (!eventAdmin(req, req.params.eventId) && !hasRole(req, 'OWNER')) throw new AppError('Insufficient permission', 403);
    const existing = await Event.findUnique({ where: { id: req.params.eventId } });
    if (!existing) throw new AppError('Event not found', 404);
    const allowed = [
      'name', 'slug', 'type', 'description', 'status',
      'startAt', 'endAt', 'registrationStart', 'registrationEnd',
      'venueName', 'venueAddress', 'venueCity',
    ];
    const data = pick(req.body, allowed);
    if (req.body.venue) {
      if (req.body.venue.name !== undefined) data.venueName = req.body.venue.name;
      if (req.body.venue.address !== undefined) data.venueAddress = req.body.venue.address;
      if (req.body.venue.city !== undefined) data.venueCity = req.body.venue.city;
    }
    if ('startAt' in data) data.startAt = parseDateInput(data.startAt, 'startAt', { required: true });
    if ('endAt' in data) data.endAt = parseDateInput(data.endAt, 'endAt', { required: true });
    normalizeDateFields(data, ['registrationStart', 'registrationEnd']);
    validateEventDates({
      startAt: data.startAt ?? existing.startAt,
      endAt: data.endAt ?? existing.endAt,
      registrationStart: 'registrationStart' in data ? data.registrationStart : existing.registrationStart,
      registrationEnd: 'registrationEnd' in data ? data.registrationEnd : existing.registrationEnd,
    });
    const event = await Event.update({ where: { id: req.params.eventId }, data });
    res.json(event);
  } catch (error) { next(error); }
});

managementRouter.post('/events/:eventId/organizations', requireAuth, async (req, res, next) => {
  try {
    if (!eventAdmin(req, req.params.eventId) && !hasRole(req, 'OWNER')) throw new AppError('Insufficient permission', 403);
    const organization = await Organization.findUnique({ where: { id: req.body.organizationId } });
    if (!organization) throw new AppError('Organization not found', 404);
    res.status(201).json(await EventOrganization.create({
      data: { eventId: req.params.eventId, organizationId: organization.id, status: req.body.status ?? 'PENDING' },
    }));
  } catch (error) { next(error); }
});

managementRouter.patch('/events/:eventId/organizations/:eventOrganizationId/commission-config', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const allowed = ['commissionParticipantAmount', 'commissionVisitorAmount', 'status'];
    const data = pick(req.body, allowed);
    if (!Object.keys(data).length) throw new AppError('Commission configuration is required', 422);
    const eventOrganization = await EventOrganization.update({
      where: { id: req.params.eventOrganizationId },
      data,
    });
    if (!eventOrganization) throw new AppError('Event organization not found', 404);
    await AuditLog.create({ data: { actorUserId: req.user.id, entityType: 'EventOrganization', entityId: eventOrganization.id, action: 'COMMISSION_CONFIGURATION_UPDATED', afterJson: eventOrganization } });
    res.json(eventOrganization);
  } catch (error) { next(error); }
});

managementRouter.post('/events/:eventId/competitions', requireAuth, async (req, res, next) => {
  try {
    if (!eventAdmin(req, req.params.eventId) && !hasRole(req, 'OWNER')) throw new AppError('Insufficient permission', 403);
    const data = pick(req.body, [
      'name', 'slug', 'type', 'rules', 'votingEnabled',
      'preVoteOpenAt', 'preVoteCloseAt', 'liveVoteOpenAt', 'liveVoteCloseAt',
      'liveVoteMin', 'liveVoteMax', 'status',
    ]);
    validateLiveVoteRange(data.liveVoteMin ?? 0, data.liveVoteMax ?? 5);
    normalizeDateFields(data, ['preVoteOpenAt', 'preVoteCloseAt', 'liveVoteOpenAt', 'liveVoteCloseAt']);
    validateCompetitionDates(data);
    res.status(201).json(await Competition.create({ data: { ...data, eventId: req.params.eventId } }));
  } catch (error) { next(error); }
});

managementRouter.post('/events/:eventId/admins', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const event = await Event.findUnique({ where: { id: req.params.eventId } });
    if (!event) throw new AppError('Event not found', 404);
    const user = await User.findUnique({ where: { id: req.body.userId } });
    if (!user || user.status !== 'ACTIVE') throw new AppError('Active user not found', 404);
    const role = await Role.findUnique({ where: { code: 'EVENT_ADMIN' } });
    if (!role) throw new AppError('System roles have not been seeded', 503);
    const assignment = await UserRole.upsert({
      where: { userId_roleId_scopeType_scopeId: { userId: user.id, roleId: role.id, scopeType: 'EVENT', scopeId: event.id } },
      create: { userId: user.id, roleId: role.id, scopeType: 'EVENT', scopeId: event.id },
      update: {},
    });
    await AuditLog.create({ data: { actorUserId: req.user.id, entityType: 'UserRole', entityId: assignment.id, action: 'EVENT_ADMIN_ASSIGNED', afterJson: assignment } });
    res.status(201).json(assignment);
  } catch (error) { next(error); }
});

const EVENT_DUTIES = ['CHECK_IN', 'PHOTO_VERIFICATION', 'JUDGE', 'ORGANIZATION_REGISTRATION', 'PARTICIPANT_CREATION', 'VISITOR_CREATION', 'EVENT_OPERATIONS'];

managementRouter.get('/events/:eventId/admins', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const assignments = await UserRole.findMany({ where: { scopeType: 'EVENT', scopeId: req.params.eventId, role: { code: 'EVENT_ADMIN' } }, include: { user: { select: { id: true, name: true, email: true, phone: true, status: true } } } });
    const duties = await prisma.eventAdminDuty.findMany({ where: { eventId: req.params.eventId } });
    res.json(assignments.map((a) => ({ user: a.user, assignmentId: a.id, duties: duties.filter((d) => d.userId === a.userId).map((d) => d.duty) })));
  } catch (error) { next(error); }
});

managementRouter.put('/events/:eventId/admins/:userId/duties', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const { eventId, userId } = req.params;
    if (!Array.isArray(req.body.duties) || req.body.duties.some((d) => !EVENT_DUTIES.includes(d))) throw new AppError('duties must be an array of supported duty codes', 422);
    const duties = [...new Set(req.body.duties)];
    const assignment = await UserRole.findFirst({ where: { userId, scopeType: 'EVENT', scopeId: eventId, role: { code: 'EVENT_ADMIN' }, user: { status: 'ACTIVE' } } });
    if (!assignment) throw new AppError('Active event admin assignment not found', 404);
    await prisma.$transaction(async (tx) => {
      await tx.eventAdminDuty.deleteMany({ where: { eventId, userId } });
      if (duties.length) await tx.eventAdminDuty.createMany({ data: duties.map((duty) => ({ eventId, userId, duty })) });
      await tx.auditLog.create({ data: { actorUserId: req.user.id, entityType: 'UserRole', entityId: assignment.id, action: 'EVENT_ADMIN_DUTIES_UPDATED', afterJson: { eventId, userId, duties } } });
    });
    res.json({ eventId, userId, duties });
  } catch (error) { next(error); }
});

managementRouter.delete('/events/:eventId/admins/:userId', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const { eventId, userId } = req.params;
    const assignment = await UserRole.findFirst({ where: { userId, scopeType: 'EVENT', scopeId: eventId, role: { code: 'EVENT_ADMIN' } } });
    if (!assignment) throw new AppError('Event admin assignment not found', 404);
    await prisma.$transaction(async (tx) => {
      await tx.eventAdminDuty.deleteMany({ where: { eventId, userId } });
      await tx.userRole.delete({ where: { id: assignment.id } });
      await tx.auditLog.create({ data: { actorUserId: req.user.id, entityType: 'UserRole', entityId: assignment.id, action: 'EVENT_ADMIN_REVOKED', afterJson: { eventId, userId } } });
    });
    res.status(204).send();
  } catch (error) { next(error); }
});

managementRouter.post('/events/:eventId/attendees', requireAuth, async (req, res, next) => {
  try {
    if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', req.params.eventId)) throw new AppError('Insufficient permission', 403);
    throw new AppError('Participant and visitor accounts must use event registration checkout so payment and QR tickets are handled together.', 409);
  } catch (error) { next(error); }
});
