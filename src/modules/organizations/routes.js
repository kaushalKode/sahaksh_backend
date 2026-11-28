import { Router } from 'express';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { AuditLog, Category, Competition, Event, EventOrganization, EventRegistration, Organization, OrganizationMember, Participant, RegistrationCompetition, Role, User, UserRole } from '../../models/index.js';
import { hasRole, requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';
import { resolveEventPrice } from '../../shared/pricing.js';

export const organizationUsersRouter = Router({ mergeParams: true });
const canManageOrganization = (req, organizationId) => hasRole(req, 'OWNER') || hasRole(req, 'ORG_ADMIN', 'ORGANIZATION', organizationId);

organizationUsersRouter.post('/:organizationId/users', requireAuth, async (req, res, next) => {
  try {
    const organizationId = req.params.organizationId;
    if (!canManageOrganization(req, organizationId)) throw new AppError('Insufficient permission', 403);
    const organization = await Organization.findById(organizationId);
    if (!organization || organization.status !== 'ACTIVE') throw new AppError('Active organization not found', 404);
    const { name, email, phone, password, role } = req.body;
    if (!name || !password || password.length < 8 || (!email && !phone)) throw new AppError('Name, contact, and an 8-character password are required', 422);
    if (!['PARTICIPANT', 'VISITOR'].includes(role)) throw new AppError('Organization users must be PARTICIPANT or VISITOR accounts', 422);
    const accountRole = await Role.findOne({ code: role });
    if (!accountRole) throw new AppError('System roles have not been seeded', 503);
    const user = await User.create({ name, email, phone, passwordHash: await bcrypt.hash(password, 12), status: 'ACTIVE' });
    await UserRole.create({ userId: user.id, roleId: accountRole.id, scopeType: 'GLOBAL' });
    const membership = await OrganizationMember.create({ organizationId, userId: user.id, status: 'ACTIVE' });
    const participant = role === 'PARTICIPANT' ? await Participant.create({ userId: user.id, displayName: name }) : null;
    await AuditLog.create({ actorUserId: req.user.id, entityType: 'User', entityId: user.id, action: 'ORGANIZATION_USER_CREATED', afterJson: { userId: user.id, organizationId, role, participantId: participant?.id } });
    res.status(201).json({ user: { id: user.id, name: user.name, email: user.email, phone: user.phone }, membership, participant });
  } catch (error) { next(error); }
});

organizationUsersRouter.post('/:organizationId/event-registrations', requireAuth, async (req, res, next) => {
  const session = await mongoose.startSession();
  try {
    const organizationId = req.params.organizationId;
    const { eventId, participantId, competitionEntries } = req.body;
    if (!canManageOrganization(req, organizationId)) throw new AppError('Insufficient permission', 403);
    if (!eventId || !participantId || !Array.isArray(competitionEntries) || !competitionEntries.length) throw new AppError('eventId, participantId, and at least one competition entry are required', 422);
    if (competitionEntries.some((entry) => !entry || !entry.competitionId)) throw new AppError('Each competition entry requires a competitionId', 422);

    const [event, participant, eventOrganization] = await Promise.all([
      Event.findById(eventId),
      Participant.findById(participantId),
      EventOrganization.findOne({ eventId, organizationId, status: 'APPROVED' }),
    ]);
    if (!event) throw new AppError('Event not found', 404);
    if (!participant) throw new AppError('Participant not found', 404);
    if (!eventOrganization) throw new AppError('Organization is not approved for this event', 422);
    if (!(await OrganizationMember.exists({ organizationId, userId: participant.userId, status: 'ACTIVE' }))) throw new AppError('Participant does not belong to this organization', 403);
    const now = new Date();
    if (!event.registrationStart || !event.registrationEnd || now < event.registrationStart || now > event.registrationEnd || now >= event.startAt) {
      throw new AppError('Participant registration is closed', 422, {
        registrationStart: event.registrationStart,
        registrationEnd: event.registrationEnd,
        eventStart: event.startAt,
      });
    }

    const uniqueCompetitionIds = new Set(competitionEntries.map((entry) => String(entry.competitionId)));
    if (uniqueCompetitionIds.size !== competitionEntries.length) throw new AppError('Each competition can be selected only once', 422);
    const competitionIds = [...uniqueCompetitionIds];
    const competitions = await Competition.find({ _id: { $in: competitionIds }, eventId, status: { $ne: 'CANCELLED' } });
    if (competitions.length !== competitionIds.length) throw new AppError('One or more competitions are unavailable for this event', 422);
    const competitionById = new Map(competitions.map((competition) => [String(competition.id), competition]));
    for (const entry of competitionEntries) {
      const competition = competitionById.get(String(entry.competitionId));
      if (entry.categoryId && !(await Category.exists({ _id: entry.categoryId, competitionId: competition.id }))) throw new AppError('Category does not belong to its competition', 422);
    }

    let registration;
    let entries = [];
    let auditLog;
    const createRegistration = async (transactionSession = null) => {
      const existingRegistration = EventRegistration.exists({ eventId, participantId });
      if (transactionSession) existingRegistration.session(transactionSession);
      if (await existingRegistration) throw new AppError('Participant is already registered for this event', 409);

      const registrationData = { eventId, participantId, eventOrganizationId: eventOrganization.id, registrationNo: `REG-${Date.now()}-${new mongoose.Types.ObjectId().toString().slice(-6).toUpperCase()}`, registeredBy: req.user.id, status: 'PENDING' };
      registration = transactionSession
        ? (await EventRegistration.create([registrationData], { session: transactionSession }))[0]
        : await EventRegistration.create(registrationData);
      entries = [];
      for (let index = 0; index < competitionEntries.length; index += 1) {
        const requested = competitionEntries[index];
        const chargeType = index === 0 ? 'EVENT_REGISTRATION' : 'COMPETITION_ENTRY';
        const pricing = await resolveEventPrice({ eventId, competitionId: requested.competitionId, categoryId: requested.categoryId, chargeType });
        const entryData = { eventRegistrationId: registration.id, competitionId: requested.competitionId, categoryId: requested.categoryId, entryFee: pricing.amount, currency: pricing.currency, status: 'PENDING' };
        const entry = transactionSession
          ? (await RegistrationCompetition.create([entryData], { session: transactionSession }))[0]
          : await RegistrationCompetition.create(entryData);
        entries.push(entry);
      }
      const auditData = { actorUserId: req.user.id, entityType: 'EventRegistration', entityId: registration.id, action: 'ORGANIZATION_PARTICIPANT_REGISTERED', afterJson: { registration: registration.toObject(), entries: entries.map((entry) => entry.toObject()) } };
      auditLog = transactionSession
        ? (await AuditLog.create([auditData], { session: transactionSession }))[0]
        : await AuditLog.create(auditData);
    };
    const rollbackFallback = async () => {
      if (auditLog) await AuditLog.deleteOne({ _id: auditLog.id });
      if (entries.length) await RegistrationCompetition.deleteMany({ _id: { $in: entries.map((entry) => entry.id) } });
      if (registration) await EventRegistration.deleteOne({ _id: registration.id });
    };
    try {
      await session.withTransaction(() => createRegistration(session));
    } catch (transactionError) {
      if (!/Transaction numbers are only allowed on a replica set member or mongos/i.test(transactionError.message)) throw transactionError;
      // Local standalone MongoDB has no transactions. Keep writes all-or-nothing with compensating cleanup.
      registration = undefined;
      entries = [];
      auditLog = undefined;
      try {
        await createRegistration();
      } catch (fallbackError) {
        await rollbackFallback();
        throw fallbackError;
      }
    }
    res.status(201).json({ registration, competitionEntries: entries });
  } catch (error) { next(error); } finally { await session.endSession(); }
});

organizationUsersRouter.get('/:organizationId/events/:eventId/competitions', requireAuth, async (req, res, next) => {
  try {
    const { organizationId, eventId } = req.params;
    if (!canManageOrganization(req, organizationId)) throw new AppError('Insufficient permission', 403);
    if (!(await EventOrganization.exists({ eventId, organizationId, status: 'APPROVED' }))) throw new AppError('Organization is not approved for this event', 422);
    res.json(await Competition.find({ eventId, status: { $ne: 'CANCELLED' } }).sort({ name: 1 }));
  } catch (error) { next(error); }
});
