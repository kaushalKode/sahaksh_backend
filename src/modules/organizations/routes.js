import { Router } from 'express';
import bcrypt from 'bcryptjs';
import {
  AuditLog, Category, Competition, Event, EventOrganization, EventRegistration, Organization,
  OrganizationMember, Participant, RegistrationCompetition, Role, User, UserRole, prisma,
} from '../../models/index.js';
import { hasRole, requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';
import { resolveEventPrice } from '../../shared/pricing.js';

export const organizationUsersRouter = Router({ mergeParams: true });
const canManageOrganization = (req, organizationId) =>
  hasRole(req, 'OWNER') || hasRole(req, 'ORG_ADMIN', 'ORGANIZATION', organizationId);

organizationUsersRouter.post('/:organizationId/users', requireAuth, async (req, res, next) => {
  try {
    const { organizationId } = req.params;
    if (!canManageOrganization(req, organizationId)) throw new AppError('Insufficient permission', 403);
    const organization = await Organization.findUnique({ where: { id: organizationId } });
    if (!organization || organization.status !== 'ACTIVE') throw new AppError('Active organization not found', 404);
    const { name, email, phone, password, role } = req.body;
    if (!name || !password || password.length < 8 || (!email && !phone))
      throw new AppError('Name, contact, and an 8-character password are required', 422);
    if (!['PARTICIPANT', 'VISITOR'].includes(role))
      throw new AppError('Organization users must be PARTICIPANT or VISITOR accounts', 422);
    const accountRole = await Role.findUnique({ where: { code: role } });
    if (!accountRole) throw new AppError('System roles have not been seeded', 503);
    const user = await User.create({ data: { name, email: email ? String(email).toLowerCase() : undefined, phone, passwordHash: await bcrypt.hash(password, 12), status: 'ACTIVE' } });
    await UserRole.create({ data: { userId: user.id, roleId: accountRole.id, scopeType: 'GLOBAL' } });
    const membership = await OrganizationMember.create({ data: { organizationId, userId: user.id, status: 'ACTIVE' } });
    const participant = role === 'PARTICIPANT' ? await Participant.create({ data: { userId: user.id, displayName: name } }) : null;
    await AuditLog.create({ data: { actorUserId: req.user.id, entityType: 'User', entityId: user.id, action: 'ORGANIZATION_USER_CREATED', afterJson: { userId: user.id, organizationId, role, participantId: participant?.id ?? null } } });
    res.status(201).json({ user: { id: user.id, name: user.name, email: user.email, phone: user.phone }, membership, participant });
  } catch (error) { next(error); }
});

organizationUsersRouter.post('/:organizationId/event-registrations', requireAuth, async (req, res, next) => {
  try {
    const { organizationId } = req.params;
    const { eventId, participantId, competitionEntries } = req.body;
    if (!canManageOrganization(req, organizationId)) throw new AppError('Insufficient permission', 403);
    if (!eventId || !participantId || !Array.isArray(competitionEntries) || !competitionEntries.length)
      throw new AppError('eventId, participantId, and at least one competition entry are required', 422);
    if (competitionEntries.some((e) => !e || !e.competitionId))
      throw new AppError('Each competition entry requires a competitionId', 422);

    const [event, participant, eventOrganization] = await Promise.all([
      Event.findUnique({ where: { id: eventId } }),
      Participant.findUnique({ where: { id: participantId } }),
      EventOrganization.findFirst({ where: { eventId, organizationId, status: 'APPROVED' } }),
    ]);
    if (!event) throw new AppError('Event not found', 404);
    if (!participant) throw new AppError('Participant not found', 404);
    if (!eventOrganization) throw new AppError('Organization is not approved for this event', 422);

    const memberExists = await OrganizationMember.findFirst({ where: { organizationId, userId: participant.userId, status: 'ACTIVE' } });
    if (!memberExists) throw new AppError('Participant does not belong to this organization', 403);

    const now = new Date();
    if (!event.registrationStart || !event.registrationEnd || now < event.registrationStart || now > event.registrationEnd || now >= event.startAt)
      throw new AppError('Participant registration is closed', 422, { registrationStart: event.registrationStart, registrationEnd: event.registrationEnd, eventStart: event.startAt });

    const uniqueCompetitionIds = new Set(competitionEntries.map((e) => e.competitionId));
    if (uniqueCompetitionIds.size !== competitionEntries.length)
      throw new AppError('Each competition can be selected only once', 422);
    const competitionIds = [...uniqueCompetitionIds];
    const competitions = await Competition.findMany({
      where: { id: { in: competitionIds }, eventId, status: { not: 'CANCELLED' } },
    });
    if (competitions.length !== competitionIds.length)
      throw new AppError('One or more competitions are unavailable for this event', 422);
    const competitionById = new Map(competitions.map((c) => [c.id, c]));
    for (const entry of competitionEntries) {
      if (entry.categoryId) {
        const catExists = await Category.findFirst({ where: { id: entry.categoryId, competitionId: entry.competitionId } });
        if (!catExists) throw new AppError('Category does not belong to its competition', 422);
      }
    }

    // Use a Prisma transaction (MySQL InnoDB supports it natively)
    const result = await prisma.$transaction(async (tx) => {
      const existingReg = await tx.eventRegistration.findFirst({ where: { eventId, participantId } });
      if (existingReg) throw new AppError('Participant is already registered for this event', 409);

      const registration = await tx.eventRegistration.create({
        data: {
          eventId,
          participantId,
          eventOrganizationId: eventOrganization.id,
          registrationNo: `REG-${Date.now()}-${crypto.randomUUID().slice(-6).toUpperCase()}`,
          registeredBy: req.user.id,
          status: 'PENDING',
        },
      });
      const entries = [];
      for (let i = 0; i < competitionEntries.length; i++) {
        const requested = competitionEntries[i];
        const chargeType = i === 0 ? 'EVENT_REGISTRATION' : 'COMPETITION_ENTRY';
        const pricing = await resolveEventPrice({ eventId, competitionId: requested.competitionId, categoryId: requested.categoryId ?? null, chargeType });
        const entry = await tx.registrationCompetition.create({
          data: {
            eventRegistrationId: registration.id,
            competitionId: requested.competitionId,
            categoryId: requested.categoryId ?? null,
            entryFee: pricing.amount,
            currency: pricing.currency,
            status: 'PENDING',
          },
        });
        entries.push(entry);
      }
      await tx.auditLog.create({
        data: {
          actorUserId: req.user.id,
          entityType: 'EventRegistration',
          entityId: registration.id,
          action: 'ORGANIZATION_PARTICIPANT_REGISTERED',
          afterJson: { registration, entries },
        },
      });
      return { registration, competitionEntries: entries };
    });

    res.status(201).json(result);
  } catch (error) { next(error); }
});

organizationUsersRouter.get('/:organizationId/events/:eventId/competitions', requireAuth, async (req, res, next) => {
  try {
    const { organizationId, eventId } = req.params;
    if (!canManageOrganization(req, organizationId)) throw new AppError('Insufficient permission', 403);
    const eoExists = await EventOrganization.findFirst({ where: { eventId, organizationId, status: 'APPROVED' } });
    if (!eoExists) throw new AppError('Organization is not approved for this event', 422);
    res.json(await Competition.findMany({ where: { eventId, status: { not: 'CANCELLED' } }, orderBy: { name: 'asc' } }));
  } catch (error) { next(error); }
});
