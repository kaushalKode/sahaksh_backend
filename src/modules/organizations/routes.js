import { Router } from 'express';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import {
  AuditLog, Category, Competition, Event, EventOrganization, EventRegistration, Order, Organization,
  OrganizationMember, Participant, RegistrationCompetition, Role, Ticket, User, UserRole, prisma,
} from '../../models/index.js';
import { hasRole, requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';
import { resolveCompetitionEntryPrices } from '../../shared/pricing.js';
import {
  generateInviteCode,
  normalizeUsername,
  parseAge,
  parseAvatarUrl,
  parseBio,
  parseWeight,
  publicUserFields,
} from '../../shared/users.js';
import { resolveCategoryForWeight } from '../../shared/categories.js';
import { notifyOnboarding } from '../../services/notifications.js';

export const organizationUsersRouter = Router({ mergeParams: true });
const canManageOrganization = (req, organizationId) =>
  hasRole(req, 'OWNER') || hasRole(req, 'ORG_ADMIN', 'ORGANIZATION', organizationId);

const canViewDirectorySummary = (req) => hasRole(req, 'OWNER') || hasRole(req, 'EVENT_ADMIN');

async function buildDirectorySummary(req) {
  const isOwner = hasRole(req, 'OWNER');
  let organizationWhere = {};

  // Event admins may only see organizations participating in one of their events.
  if (!isOwner) {
    const eventIds = req.roles
      .filter(({ role, scopeType, scopeId }) => role?.code === 'EVENT_ADMIN' && scopeType === 'EVENT' && scopeId)
      .map(({ scopeId }) => scopeId);
    if (!eventIds.length) return [];
    const eventOrganizations = await EventOrganization.findMany({
      where: { eventId: { in: eventIds } },
      select: { organizationId: true },
    });
    const organizationIds = [...new Set(eventOrganizations.map(({ organizationId }) => organizationId))];
    if (!organizationIds.length) return [];
    organizationWhere = { id: { in: organizationIds } };
  }

  const organizations = await Organization.findMany({ where: organizationWhere, orderBy: { name: 'asc' } });
  if (!organizations.length) return [];
  const organizationIds = organizations.map(({ id }) => id);

  const [members, ownerAssignments] = await Promise.all([
    OrganizationMember.findMany({
      where: {
        organizationId: { in: organizationIds },
        status: 'ACTIVE',
        user: { status: 'ACTIVE' },
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            username: true,
            email: true,
            phone: true,
            roles: { include: { role: true } },
          },
        },
      },
    }),
    UserRole.findMany({
      where: {
        scopeType: 'ORGANIZATION',
        scopeId: { in: organizationIds },
        role: { code: 'ORG_ADMIN' },
        user: { status: 'ACTIVE' },
      },
      include: {
        user: { select: { id: true, name: true, username: true, email: true, phone: true } },
      },
      orderBy: { createdAt: 'asc' },
    }),
  ]);

  const counts = new Map(organizationIds.map((id) => [id, { participants: new Set(), visitors: new Set() }]));
  for (const member of members) {
    const bucket = counts.get(member.organizationId);
    if (!bucket || !member.user) continue;
    const roleCodes = new Set(member.user.roles?.map(({ role }) => role?.code) ?? []);
    if (roleCodes.has('PARTICIPANT')) bucket.participants.add(member.user.id);
    if (roleCodes.has('VISITOR')) bucket.visitors.add(member.user.id);
  }

  const owners = new Map();
  for (const assignment of ownerAssignments) {
    if (!owners.has(assignment.scopeId) && assignment.user) owners.set(assignment.scopeId, assignment.user);
  }

  return organizations.map((organization) => {
    const count = counts.get(organization.id);
    const owner = owners.get(organization.id);
    return {
      organizationId: organization.id,
      name: organization.name,
      owner: owner ? {
        id: owner.id,
        name: owner.name,
        username: owner.username ?? null,
        email: owner.email ?? null,
        phone: owner.phone ?? null,
      } : null,
      participantCount: count?.participants.size ?? 0,
      visitorCount: count?.visitors.size ?? 0,
      status: organization.status,
    };
  });
}

const csvCell = (value) => {
  const str = value === undefined || value === null ? '' : String(value);
  return `"${str.replaceAll('"', '""')}"`;
};

async function buildOrganizationRoster(organizationId) {
  const [members, eventOrgs, registrations, orgOrders] = await Promise.all([
    OrganizationMember.findMany({
      where: { organizationId },
      include: {
        user: {
          include: {
            roles: { include: { role: true } },
            participant: true,
          },
        },
      },
      orderBy: { joinedAt: 'desc' },
    }),
    EventOrganization.findMany({
      where: { organizationId },
      include: { event: { select: { id: true, name: true, slug: true, startAt: true } } },
    }),
    EventRegistration.findMany({
      where: { eventOrganization: { organizationId } },
      include: {
        event: { select: { id: true, name: true, slug: true, startAt: true } },
        participant: { include: { user: true } },
        competitions: {
          include: {
            competition: { select: { id: true, name: true, type: true } },
            category: { select: { id: true, name: true, code: true, minWeight: true, maxWeight: true } },
            orderItems: {
              include: { order: { select: { id: true, orderNo: true, status: true, total: true, currency: true } } },
            },
          },
        },
        ticket: { select: { id: true, ticketNo: true, status: true, ticketType: true } },
      },
      orderBy: { registeredAt: 'desc' },
    }),
    Order.findMany({
      where: {
        items: { some: { type: 'TICKET' } },
      },
      include: {
        event: { select: { id: true, name: true, slug: true, startAt: true } },
        items: {
          where: { type: 'TICKET' },
          include: { ticket: { select: { id: true, ticketNo: true, status: true, userId: true } } },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  const eoIds = new Set(eventOrgs.map((eo) => eo.id));
  const relevantTicketOrders = orgOrders.filter((order) => {
    const metaOrgId = order.metadata?.organizationId;
    const metaEoId = order.metadata?.eventOrganizationId;
    return metaOrgId === organizationId || (metaEoId && eoIds.has(metaEoId));
  });

  const ticketOrdersByUser = new Map();
  for (const order of relevantTicketOrders) {
    const holderId = order.metadata?.ticketHolderUserId ?? order.userId;
    if (!ticketOrdersByUser.has(holderId)) ticketOrdersByUser.set(holderId, []);
    ticketOrdersByUser.get(holderId).push(order);
  }

  const participants = registrations.map((reg) => {
    const u = reg.participant?.user;
    const orders = reg.competitions.flatMap((c) => c.orderItems.map((oi) => oi.order)).filter(Boolean);
    const latestOrder = orders[0] ?? null;
    return {
      id: reg.id,
      type: 'PARTICIPANT',
      registrationNo: reg.registrationNo,
      registrationStatus: reg.status,
      registeredAt: reg.registeredAt,
      userId: u?.id ?? reg.participant?.userId,
      participantId: reg.participantId,
      name: u?.name ?? reg.participant?.displayName ?? 'Participant',
      username: u?.username ?? null,
      age: u?.age ?? null,
      weight: u?.weight ?? reg.participant?.weight ?? null,
      email: u?.email ?? null,
      phone: u?.phone ?? null,
      event: reg.event ?? null,
      competitions: reg.competitions.map((c) => ({
        id: c.id,
        competitionId: c.competitionId,
        name: c.competition?.name ?? '',
        type: c.competition?.type ?? '',
        categoryId: c.categoryId ?? null,
        category: c.category?.name ?? null,
        categoryDetails: c.category ?? null,
        registeredWeight: c.registeredWeight ?? null,
        weighInWeight: c.weighInWeight ?? null,
        weighInStatus: c.weighInStatus ?? 'PENDING',
        status: c.status,
        entryFee: c.entryFee,
        currency: c.currency,
      })),
      paymentStatus: latestOrder?.status ?? (reg.status === 'CONFIRMED' ? 'PAID' : 'PENDING'),
      orderNo: latestOrder?.orderNo ?? null,
      ticketNo: reg.ticket?.ticketNo ?? null,
      ticketStatus: reg.ticket?.status ?? null,
    };
  });

  const visitors = members
    .filter((m) => m.user?.roles?.some((r) => r.role?.code === 'VISITOR'))
    .map((m) => {
      const u = m.user;
      const userOrders = ticketOrdersByUser.get(u.id) ?? [];
      const latestOrder = userOrders[0] ?? null;
      const tickets = userOrders.flatMap((o) => o.items.map((i) => i.ticket).filter(Boolean));
      return {
        id: m.id,
        type: 'VISITOR',
        membershipStatus: m.status,
        joinedAt: m.joinedAt,
        userId: u.id,
        name: u.name,
        username: u.username ?? null,
        age: u.age ?? null,
        weight: u.weight ?? null,
        email: u.email ?? null,
        phone: u.phone ?? null,
        event: latestOrder?.event ?? null,
        paymentStatus: latestOrder?.status ?? 'NONE',
        orderNo: latestOrder?.orderNo ?? null,
        tickets: tickets.map((t) => ({ id: t.id, ticketNo: t.ticketNo, status: t.status })),
        ticketNo: tickets.map((t) => t.ticketNo).join(', ') || null,
        ticketStatus: tickets[0]?.status ?? null,
      };
    });

  return { participants, visitors };
}

organizationUsersRouter.post('/:organizationId/users', requireAuth, async (req, res, next) => {
  try {
    const { organizationId } = req.params;
    if (!canManageOrganization(req, organizationId)) throw new AppError('Insufficient permission', 403);
    const organization = await Organization.findUnique({ where: { id: organizationId } });
    if (!organization || organization.status !== 'ACTIVE') throw new AppError('Active organization not found', 404);
    const { name, email, phone, username, password, age, weight, avatarUrl, bio, facebookUrl, instagramUrl, whatsappNumber, role } = req.body;
    if (!name || !password || password.length < 8 || (!email && !phone))
      throw new AppError('Name, contact, and an 8-character password are required', 422);
    if (!['PARTICIPANT', 'VISITOR'].includes(role))
      throw new AppError('Organization users must be PARTICIPANT or VISITOR accounts', 422);

    const cleanUsername = normalizeUsername(username);
    if (cleanUsername && await User.findUnique({ where: { username: cleanUsername }, select: { id: true } })) {
      throw new AppError('Username is already taken', 409);
    }
    const cleanAge = parseAge(age);
    const cleanWeight = parseWeight(weight);
    const cleanAvatar = parseAvatarUrl(avatarUrl);
    const cleanBio = parseBio(bio);

    const accountRole = await Role.findUnique({ where: { code: role } });
    if (!accountRole) throw new AppError('System roles have not been seeded', 503);
    const user = await User.create({
      data: {
        name: String(name).trim(),
        username: cleanUsername ?? undefined,
        email: email ? String(email).toLowerCase() : undefined,
        phone,
        age: cleanAge,
        weight: cleanWeight,
        avatarUrl: cleanAvatar,
      bio: cleanBio,
      facebookUrl: facebookUrl ? String(facebookUrl).trim() : null,
      instagramUrl: instagramUrl ? String(instagramUrl).trim() : null,
      whatsappNumber: whatsappNumber ? String(whatsappNumber).trim() : null,
        passwordHash: await bcrypt.hash(password, 12),
        status: 'ACTIVE',
      },
    });
    await UserRole.create({ data: { userId: user.id, roleId: accountRole.id, scopeType: 'GLOBAL' } });
    const membership = await OrganizationMember.create({ data: { organizationId, userId: user.id, status: 'ACTIVE' } });
    const participant = role === 'PARTICIPANT'
      ? await Participant.create({
          data: { userId: user.id, displayName: user.name, weight: cleanWeight ?? undefined },
        })
      : null;
    await AuditLog.create({
      data: {
        actorUserId: req.user.id,
        entityType: 'User',
        entityId: user.id,
        action: 'ORGANIZATION_USER_CREATED',
        afterJson: { userId: user.id, organizationId, role, participantId: participant?.id ?? null },
      },
    });
    void notifyOnboarding(user, role).catch((error) => console.error('[notifications] onboarding failed:', error));
    res.status(201).json({ user: publicUserFields(user), membership, participant });
  } catch (error) { next(error); }
});

organizationUsersRouter.post('/:organizationId/event-registrations', requireAuth, async (req, res, next) => {
  try {
    const { organizationId } = req.params;
    const { eventId, participantId, competitionEntries, weight } = req.body;
    if (!canManageOrganization(req, organizationId)) throw new AppError('Insufficient permission', 403);
    if (!eventId || !participantId || !Array.isArray(competitionEntries) || !competitionEntries.length)
      throw new AppError('eventId, participantId, and at least one competition entry are required', 422);
    if (competitionEntries.some((e) => !e || !e.competitionId))
      throw new AppError('Each competition entry requires a competitionId', 422);

    const [event, participant, eventOrganization] = await Promise.all([
      Event.findUnique({ where: { id: eventId } }),
      Participant.findUnique({ where: { id: participantId }, include: { user: { select: { id: true, weight: true } } } }),
      EventOrganization.findFirst({ where: { eventId, organizationId, status: 'APPROVED' } }),
    ]);
    if (!event) throw new AppError('Event not found', 404);
    if (!participant) throw new AppError('Participant not found', 404);
    if (!eventOrganization) throw new AppError('Organization is not approved for this event', 422);

    const memberExists = await OrganizationMember.findFirst({ where: { organizationId, userId: participant.userId, status: 'ACTIVE' } });
    if (!memberExists) throw new AppError('Participant does not belong to this organization', 403);

    const explicitWeight = weight !== undefined ? parseWeight(weight, { required: true }) : undefined;
    const effectiveWeight = explicitWeight ?? participant.weight ?? participant.user?.weight ?? null;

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

    const resolvedCategories = [];
    for (const entry of competitionEntries) {
      const cat = await resolveCategoryForWeight({
        competitionId: entry.competitionId,
        competitionName: competitionById.get(entry.competitionId)?.name,
        requestedCategoryId: entry.categoryId ?? null,
        weight: effectiveWeight,
      });
      resolvedCategories.push(cat);
    }
    const resolvedPrices = await resolveCompetitionEntryPrices({
      eventId,
      entries: competitionEntries.map((entry, index) => ({ ...entry, categoryId: resolvedCategories[index]?.id ?? null })),
    });

    // Use a Prisma transaction (MySQL InnoDB supports it natively)
    const result = await prisma.$transaction(async (tx) => {
      const existingReg = await tx.eventRegistration.findFirst({ where: { eventId, participantId } });
      if (existingReg) throw new AppError('Participant is already registered for this event', 409);

      if (explicitWeight !== undefined) {
        await tx.participant.update({ where: { id: participant.id }, data: { weight: explicitWeight } });
        await tx.user.update({ where: { id: participant.userId }, data: { weight: explicitWeight } });
      }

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
        const resolvedCat = resolvedCategories[i];
        const categoryId = resolvedCat?.id ?? null;
        const pricing = resolvedPrices[i];
        const entry = await tx.registrationCompetition.create({
          data: {
            eventRegistrationId: registration.id,
            competitionId: requested.competitionId,
            categoryId,
            entryFee: pricing.amount,
            currency: pricing.currency,
            registeredWeight: effectiveWeight,
            weighInStatus: 'PENDING',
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
    res.json(await Competition.findMany({
      where: { eventId, status: { not: 'CANCELLED' } },
      include: { categories: { orderBy: [{ sortOrder: 'asc' }, { minWeight: 'asc' }] } },
      orderBy: { name: 'asc' },
    }));
  } catch (error) { next(error); }
});

organizationUsersRouter.get('/:organizationId/invite', requireAuth, async (req, res, next) => {
  try {
    const { organizationId } = req.params;
    if (!canManageOrganization(req, organizationId)) throw new AppError('Insufficient permission', 403);
    let org = await Organization.findUnique({ where: { id: organizationId } });
    if (!org) throw new AppError('Organization not found', 404);
    if (!org.inviteCode) {
      org = await Organization.update({
        where: { id: org.id },
        data: { inviteCode: generateInviteCode(org.slug) },
      });
    }
    res.json({
      organizationId: org.id,
      name: org.name,
      slug: org.slug,
      inviteCode: org.inviteCode,
      invitePath: `/join/${org.inviteCode}`,
    });
  } catch (error) { next(error); }
});

organizationUsersRouter.post('/:organizationId/invite/regenerate', requireAuth, async (req, res, next) => {
  try {
    const { organizationId } = req.params;
    if (!canManageOrganization(req, organizationId)) throw new AppError('Insufficient permission', 403);
    const existing = await Organization.findUnique({ where: { id: organizationId } });
    if (!existing) throw new AppError('Organization not found', 404);
    const org = await Organization.update({
      where: { id: existing.id },
      data: { inviteCode: generateInviteCode(existing.slug) },
    });
    res.json({
      organizationId: org.id,
      name: org.name,
      slug: org.slug,
      inviteCode: org.inviteCode,
      invitePath: `/join/${org.inviteCode}`,
    });
  } catch (error) { next(error); }
});

organizationUsersRouter.get('/:organizationId/roster', requireAuth, async (req, res, next) => {
  try {
    const { organizationId } = req.params;
    if (!canManageOrganization(req, organizationId)) throw new AppError('Insufficient permission', 403);
    const org = await Organization.findUnique({ where: { id: organizationId } });
    if (!org) throw new AppError('Organization not found', 404);
    const roster = await buildOrganizationRoster(organizationId);
    res.json({ organization: { id: org.id, name: org.name, slug: org.slug }, ...roster });
  } catch (error) { next(error); }
});

organizationUsersRouter.get('/directory-summary', requireAuth, async (req, res, next) => {
  try {
    if (!canViewDirectorySummary(req)) throw new AppError('Insufficient permission', 403);
    res.json(await buildDirectorySummary(req));
  } catch (error) { next(error); }
});

organizationUsersRouter.get('/:organizationId/roster/export', requireAuth, async (req, res, next) => {
  try {
    const { organizationId } = req.params;
    if (!canManageOrganization(req, organizationId)) throw new AppError('Insufficient permission', 403);
    const org = await Organization.findUnique({ where: { id: organizationId } });
    if (!org) throw new AppError('Organization not found', 404);
    const { participants, visitors } = await buildOrganizationRoster(organizationId);

    const headers = [
      'Role',
      'Name',
      'Username',
      'Age',
      'Weight (kg)',
      'Email',
      'Phone',
      'Event',
      'Competitions',
      'Registration / Membership Status',
      'Payment Status',
      'Order No',
      'Ticket No',
      'Ticket Status',
      'Registered / Joined At',
    ];
    const rows = [
      ...participants.map((p) => [
        'Participant',
        p.name,
        p.username ?? '',
        p.age ?? '',
        p.weight ?? '',
        p.email ?? '',
        p.phone ?? '',
        p.event?.name ?? '',
        p.competitions.map((c) => c.name).filter(Boolean).join('; '),
        p.registrationStatus,
        p.paymentStatus,
        p.orderNo ?? '',
        p.ticketNo ?? '',
        p.ticketStatus ?? '',
        p.registeredAt ? new Date(p.registeredAt).toISOString() : '',
      ]),
      ...visitors.map((v) => [
        'Visitor',
        v.name,
        v.username ?? '',
        v.age ?? '',
        v.weight ?? '',
        v.email ?? '',
        v.phone ?? '',
        v.event?.name ?? '',
        'Visitor Pass',
        v.membershipStatus,
        v.paymentStatus,
        v.orderNo ?? '',
        v.ticketNo ?? '',
        v.ticketStatus ?? '',
        v.joinedAt ? new Date(v.joinedAt).toISOString() : '',
      ]),
    ];

    const csv = `\uFEFF${[headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n')}`;
    const safeSlug = org.slug.replace(/[^a-z0-9-_]/gi, '-');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeSlug}-roster.csv"`);
    res.status(200).send(csv);
  } catch (error) { next(error); }
});
