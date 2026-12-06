import { Router } from 'express';
import { AuditLog, Competition, Event, EventOrganization, Organization, OrganizationMember, Role, User, UserRole } from '../../models/index.js';
import { allowRoles, hasRole, requireAuth } from '../../shared/auth.js';
import { normalizeDateFields, parseDateInput, validateCompetitionDates, validateEventDates } from '../../shared/dates.js';
import { AppError } from '../../shared/errors.js';
import { generateInviteCode } from '../../shared/users.js';

export const managementRouter = Router();
const eventAdmin = (req, eventId) => hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId);
const pick = (body, fields) => Object.fromEntries(Object.entries(body).filter(([key]) => fields.includes(key)));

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

    const orgData = pick(req.body, ['name', 'slug', 'type', 'contactEmail', 'contactPhone', 'status']);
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
