import { Router } from 'express';
import { AuditLog, Competition, Event, EventOrganization, Organization, OrganizationMember, Role, User, UserRole } from '../../models/index.js';
import { allowRoles, hasRole, requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const managementRouter = Router();
const eventAdmin = (req, eventId) => hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId);
const pick = (body, fields) => Object.fromEntries(Object.entries(body).filter(([key]) => fields.includes(key)));

managementRouter.post('/organizations', requireAuth, async (req, res, next) => {
  try {
    const { eventId, orgAdminUserId } = req.body;
    if (!eventId || !orgAdminUserId) throw new AppError('eventId and orgAdminUserId are required', 422);
    if (!hasRole(req, 'OWNER') && !eventAdmin(req, eventId)) throw new AppError('Owner or assigned event admin permission is required', 403);
    if (!hasRole(req, 'OWNER') && String(orgAdminUserId) === String(req.user.id)) throw new AppError('Event admins must designate a separate organization admin user', 422);
    const [event, orgAdmin, orgAdminRole] = await Promise.all([Event.findById(eventId), User.findById(orgAdminUserId), Role.findOne({ code: 'ORG_ADMIN' })]);
    if (!event) throw new AppError('Event not found', 404);
    if (!orgAdmin || orgAdmin.status !== 'ACTIVE') throw new AppError('Active organization admin user not found', 404);
    if (!orgAdminRole) throw new AppError('System roles have not been seeded', 503);
    const organization = await Organization.create(pick(req.body, ['name', 'slug', 'type', 'contactEmail', 'contactPhone', 'status']));
    let eventOrganization;
    let orgAdminAssignment;
    let membership;
    try {
      eventOrganization = await EventOrganization.create({ eventId: event.id, organizationId: organization.id, status: 'PENDING' });
      orgAdminAssignment = await UserRole.create({ userId: orgAdmin.id, roleId: orgAdminRole.id, scopeType: 'ORGANIZATION', scopeId: organization.id });
      membership = await OrganizationMember.create({ organizationId: organization.id, userId: orgAdmin.id, status: 'ACTIVE' });
      await AuditLog.create({ actorUserId: req.user.id, entityType: 'Organization', entityId: organization.id, action: 'ORGANIZATION_CREATED', afterJson: { organization: organization.toObject(), eventOrganization: eventOrganization.toObject(), orgAdminAssignment: orgAdminAssignment.toObject(), membership: membership.toObject() } });
      res.status(201).json({ organization, eventOrganization, orgAdminAssignment, membership });
    } catch (error) {
      if (membership) await membership.deleteOne();
      if (orgAdminAssignment) await orgAdminAssignment.deleteOne();
      if (eventOrganization) await eventOrganization.deleteOne();
      await organization.deleteOne();
      throw error;
    }
  } catch (error) { next(error); }
});
managementRouter.post('/events', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try { res.status(201).json(await Event.create({ ...req.body, createdBy: req.user.id })); } catch (error) { next(error); }
});
managementRouter.patch('/events/:eventId', requireAuth, async (req, res, next) => {
  try {
    if (!eventAdmin(req, req.params.eventId) && !hasRole(req, 'OWNER')) throw new AppError('Insufficient permission', 403);
    const event = await Event.findByIdAndUpdate(req.params.eventId, pick(req.body, ['name', 'slug', 'type', 'description', 'status', 'startAt', 'endAt', 'venue', 'registrationStart', 'registrationEnd']), { new: true, runValidators: true });
    if (!event) throw new AppError('Event not found', 404);
    res.json(event);
  } catch (error) { next(error); }
});
managementRouter.post('/events/:eventId/organizations', requireAuth, async (req, res, next) => {
  try {
    if (!eventAdmin(req, req.params.eventId) && !hasRole(req, 'OWNER')) throw new AppError('Insufficient permission', 403);
    const organization = await Organization.findById(req.body.organizationId);
    if (!organization) throw new AppError('Organization not found', 404);
    res.status(201).json(await EventOrganization.create({ eventId: req.params.eventId, organizationId: organization.id, status: req.body.status ?? 'PENDING' }));
  } catch (error) { next(error); }
});
managementRouter.patch('/events/:eventId/organizations/:eventOrganizationId/commission-config', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const allowed = ['commissionParticipantAmount', 'commissionVisitorAmount', 'status'];
    const update = pick(req.body, allowed);
    if (!Object.keys(update).length) throw new AppError('Commission configuration is required', 422);
    const eventOrganization = await EventOrganization.findOneAndUpdate({ _id: req.params.eventOrganizationId, eventId: req.params.eventId }, update, { new: true, runValidators: true });
    if (!eventOrganization) throw new AppError('Event organization not found', 404);
    await AuditLog.create({ actorUserId: req.user.id, entityType: 'EventOrganization', entityId: eventOrganization.id, action: 'COMMISSION_CONFIGURATION_UPDATED', afterJson: eventOrganization.toObject() });
    res.json(eventOrganization);
  } catch (error) { next(error); }
});
managementRouter.post('/events/:eventId/competitions', requireAuth, async (req, res, next) => {
  try {
    if (!eventAdmin(req, req.params.eventId) && !hasRole(req, 'OWNER')) throw new AppError('Insufficient permission', 403);
    res.status(201).json(await Competition.create({ ...req.body, eventId: req.params.eventId }));
  } catch (error) { next(error); }
});
managementRouter.post('/events/:eventId/admins', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const event = await Event.findById(req.params.eventId);
    if (!event) throw new AppError('Event not found', 404);
    const user = await User.findById(req.body.userId);
    if (!user || user.status !== 'ACTIVE') throw new AppError('Active user not found', 404);
    const role = await Role.findOne({ code: 'EVENT_ADMIN' });
    if (!role) throw new AppError('System roles have not been seeded', 503);
    const assignment = await UserRole.findOneAndUpdate({ userId: user.id, roleId: role.id, scopeType: 'EVENT', scopeId: event.id }, { $setOnInsert: { userId: user.id, roleId: role.id, scopeType: 'EVENT', scopeId: event.id } }, { upsert: true, new: true });
    await AuditLog.create({ actorUserId: req.user.id, entityType: 'UserRole', entityId: assignment.id, action: 'EVENT_ADMIN_ASSIGNED', afterJson: assignment.toObject() });
    res.status(201).json(assignment);
  } catch (error) { next(error); }
});
