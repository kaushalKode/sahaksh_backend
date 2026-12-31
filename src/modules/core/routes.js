import { Router } from 'express';
import bcrypt from 'bcryptjs';
import {
  Category, Comment, Commission, Competition, Event, EventOrganization, EventRegistration,
  Order, Organization, OrganizationMember, Participant, Payment, Refund,
  RegistrationCompetition, Result, SiteSettings, Ticket, User, Vote,
} from '../../models/index.js';
import { hasRole, requireAuth } from '../../shared/auth.js';
import { normalizeDateFields, validateCompetitionDates, validateLiveVoteRange } from '../../shared/dates.js';
import { AppError } from '../../shared/errors.js';
import {
  normalizeUsername,
  parseAge,
  parseAvatarUrl,
  parseBio,
  parseWeight,
  publicUserFields,
} from '../../shared/users.js';
import {
  assertNoWeightOverlap,
  parseCategoryWeightBounds,
  validateCategoryWeightOrder,
} from '../../shared/categories.js';

export const coreRouter = Router();
const isOwner = (req) => hasRole(req, 'OWNER');
const eventManager = (req, eventId) => isOwner(req) || hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId);
const orgManager = (req, organizationId) => isOwner(req) || hasRole(req, 'ORG_ADMIN', 'ORGANIZATION', organizationId);
const mustEventManager = (req, eventId) => { if (!eventManager(req, eventId)) throw new AppError('Insufficient permission', 403); };
const mustOrgManager = (req, organizationId) => { if (!orgManager(req, organizationId)) throw new AppError('Insufficient permission', 403); };
const pick = (body, fields) => Object.fromEntries(Object.entries(body).filter(([key]) => fields.includes(key)));

function parseSocialUrl(value, field) {
  if (value === undefined) return undefined;
  if (value === null || String(value).trim() === '') return null;
  const url = String(value).trim();
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('unsupported protocol');
  } catch {
    throw new AppError(`${field} must be a valid http(s) URL`, 422);
  }
  return url;
}

const siteSocialFields = ['facebookUrl', 'instagramUrl', 'youtubeUrl'];

coreRouter.get('/users/me/referrals', requireAuth, async (req, res, next) => {
  try {
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new AppError('limit must be a whole number between 1 and 100', 422);
    if (!Number.isInteger(offset) || offset < 0) throw new AppError('offset must be a non-negative whole number', 422);

    const where = { referredByUserId: req.user.id };
    const [total, referrals] = await Promise.all([
      User.count({ where }),
      User.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: offset,
        take: limit,
        select: {
          id: true,
          name: true,
          username: true,
          registrationSource: true,
          fitnessIndustryRole: true,
          createdAt: true,
          roles: { where: { scopeType: 'GLOBAL' }, select: { role: { select: { code: true } } } },
        },
      }),
    ]);

    res.json({
      referrals: referrals.map(({ roles, ...user }) => ({ ...user, roles: roles.map((assignment) => assignment.role.code) })),
      pagination: { limit, offset, total },
    });
  } catch (error) { next(error); }
});

async function mustParticipantAccess(req, participantId) {
  const participant = await Participant.findUnique({ where: { id: participantId } });
  if (!participant) throw new AppError('Participant not found', 404);
  if (!isOwner(req) && participant.userId !== req.user.id) throw new AppError('Insufficient permission', 403);
  return participant;
}

coreRouter.patch('/users/me', requireAuth, async (req, res, next) => {
  try {
    const data = {};
    if ('name' in req.body) {
      if (!req.body.name || !String(req.body.name).trim()) throw new AppError('Name cannot be empty', 422);
      data.name = String(req.body.name).trim();
    }
    if ('phone' in req.body) data.phone = req.body.phone ? String(req.body.phone).trim() : null;
    if ('username' in req.body) {
      const clean = normalizeUsername(req.body.username);
      data.username = clean;
    }
    if ('age' in req.body) data.age = parseAge(req.body.age);
    if ('weight' in req.body) data.weight = parseWeight(req.body.weight);
    if ('avatarUrl' in req.body) data.avatarUrl = parseAvatarUrl(req.body.avatarUrl);
    if ('bio' in req.body) data.bio = parseBio(req.body.bio);
    if ('facebookUrl' in req.body) data.facebookUrl = req.body.facebookUrl ? String(req.body.facebookUrl).trim() : null;
    if ('instagramUrl' in req.body) data.instagramUrl = req.body.instagramUrl ? String(req.body.instagramUrl).trim() : null;
    if ('whatsappNumber' in req.body) data.whatsappNumber = req.body.whatsappNumber ? String(req.body.whatsappNumber).trim() : null;

    const user = await User.update({ where: { id: req.user.id }, data });
    if (data.weight !== undefined || data.name !== undefined) {
      const participant = await Participant.findUnique({ where: { userId: req.user.id } });
      if (participant) {
        const participantData = {};
        if (data.weight !== undefined) participantData.weight = data.weight;
        if (data.name !== undefined && !participant.displayName) participantData.displayName = data.name;
        if (Object.keys(participantData).length) {
          await Participant.update({ where: { id: participant.id }, data: participantData });
        }
      }
    }
    res.json(publicUserFields(user));
  } catch (error) { next(error); }
});

coreRouter.get('/settings', requireAuth, async (req, res, next) => {
  try {
    if (!isOwner(req)) throw new AppError('Only the Owner can view site settings', 403);
    const settings = await SiteSettings.findUnique({ where: { id: 'global' } });
    res.json({
      facebookUrl: settings?.facebookUrl ?? null,
      instagramUrl: settings?.instagramUrl ?? null,
      youtubeUrl: settings?.youtubeUrl ?? null,
    });
  } catch (error) { next(error); }
});

coreRouter.patch('/settings', requireAuth, async (req, res, next) => {
  try {
    if (!isOwner(req)) throw new AppError('Only the Owner can update site settings', 403);
    const data = {};
    for (const field of siteSocialFields) {
      if (field in req.body) data[field] = parseSocialUrl(req.body[field], field);
    }
    if (!Object.keys(data).length) throw new AppError('At least one social media link is required', 422);
    const settings = await SiteSettings.upsert({
      where: { id: 'global' },
      create: { id: 'global', ...data },
      update: data,
    });
    res.json({
      facebookUrl: settings.facebookUrl ?? null,
      instagramUrl: settings.instagramUrl ?? null,
      youtubeUrl: settings.youtubeUrl ?? null,
    });
  } catch (error) { next(error); }
});

coreRouter.patch('/users/me/password', requireAuth, async (req, res, next) => {
  try {
    const currentPassword = String(req.body.currentPassword ?? '');
    const newPassword = String(req.body.newPassword ?? '');
    const confirmPassword = String(req.body.confirmPassword ?? '');
    if (!currentPassword || !newPassword) throw new AppError('Current and new passwords are required', 422);
    if (newPassword.length < 8) throw new AppError('New password must be at least 8 characters', 422);
    if (newPassword !== confirmPassword) throw new AppError('New password and confirmation do not match', 422);
    if (!(await bcrypt.compare(currentPassword, req.user.passwordHash))) throw new AppError('Current password is incorrect', 422);
    await User.update({ where: { id: req.user.id }, data: { passwordHash: await bcrypt.hash(newPassword, 12), tokenVersion: { increment: 1 } } });
    res.json({ status: 'password-updated' });
  } catch (error) { next(error); }
});

coreRouter.get('/users/me/events', requireAuth, async (req, res, next) => {
  try {
    const [tickets, participant] = await Promise.all([
      Ticket.findMany({
        where: { userId: req.user.id },
        include: {
          event: true,
          checkin: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      Participant.findUnique({ where: { userId: req.user.id } }),
    ]);

    const visiting = tickets
      .filter((t) => (t.ticketType ?? (t.eventRegistrationId ? 'PARTICIPANT' : 'VISITOR')) === 'VISITOR')
      .map((t) => ({
        ticketId: t.id,
        ticketNo: t.ticketNo,
        ticketStatus: t.status,
        visitState: t.checkin || t.status === 'USED' ? 'VISITED' : 'REGISTERED_TO_VISIT',
        checkedInAt: t.checkin?.checkedInAt ?? null,
        event: t.event,
      }));

    const participating = participant
      ? await EventRegistration.findMany({
          where: { participantId: participant.id },
          include: {
            event: true,
            eventOrganization: { include: { organization: { select: { id: true, name: true, slug: true } } } },
            competitions: { include: { competition: true, category: true } },
            ticket: { select: { id: true, ticketNo: true, status: true, ticketType: true } },
          },
          orderBy: { registeredAt: 'desc' },
        })
      : [];

    res.json({ visiting, participating });
  } catch (error) { next(error); }
});

// --- Organizations ---
coreRouter.get('/organizations', requireAuth, async (req, res, next) => {
  try {
    if (isOwner(req)) {
      res.json(await Organization.findMany());
    } else {
      const memberships = await OrganizationMember.findMany({ where: { userId: req.user.id, status: 'ACTIVE' }, select: { organizationId: true } });
      const orgIds = memberships.map((m) => m.organizationId);
      res.json(await Organization.findMany({ where: { id: { in: orgIds } } }));
    }
  } catch (error) { next(error); }
});

coreRouter.get('/organizations/:organizationId', requireAuth, async (req, res, next) => {
  try {
    mustOrgManager(req, req.params.organizationId);
    const organization = await Organization.findUnique({ where: { id: req.params.organizationId } });
    if (!organization) throw new AppError('Organization not found', 404);
    res.json(organization);
  } catch (error) { next(error); }
});

coreRouter.patch('/organizations/:organizationId', requireAuth, async (req, res, next) => {
  try {
    mustOrgManager(req, req.params.organizationId);
    const organization = await Organization.update({
      where: { id: req.params.organizationId },
      data: pick(req.body, ['name', 'slug', 'type', 'contactEmail', 'contactPhone', 'facebookUrl', 'instagramUrl', 'whatsappNumber', 'googleMapsUrl', 'address', 'status']),
    });
    if (!organization) throw new AppError('Organization not found', 404);
    res.json(organization);
  } catch (error) { next(error); }
});

coreRouter.post('/organizations/:organizationId/members', requireAuth, async (req, res, next) => {
  try {
    mustOrgManager(req, req.params.organizationId);
    const user = await User.findUnique({ where: { id: req.body.userId } });
    if (!user) throw new AppError('User not found', 404);
    res.status(201).json(await OrganizationMember.create({ data: { organizationId: req.params.organizationId, userId: user.id } }));
  } catch (error) { next(error); }
});

coreRouter.get('/organizations/:organizationId/members', requireAuth, async (req, res, next) => {
  try {
    mustOrgManager(req, req.params.organizationId);
    res.json(await OrganizationMember.findMany({
      where: { organizationId: req.params.organizationId },
      include: {
        user: {
          select: {
            id: true, name: true, username: true, email: true, phone: true,
            age: true, weight: true, avatarUrl: true, status: true,
            roles: { include: { role: { select: { code: true } } } },
          },
        },
      },
    }));
  } catch (error) { next(error); }
});

coreRouter.patch('/organizations/:organizationId/members/:memberId', requireAuth, async (req, res, next) => {
  try {
    mustOrgManager(req, req.params.organizationId);
    const member = await OrganizationMember.update({
      where: { id: req.params.memberId },
      data: { status: req.body.status },
    });
    if (!member) throw new AppError('Member not found', 404);
    res.json(member);
  } catch (error) { next(error); }
});

coreRouter.get('/organizations/:organizationId/events', requireAuth, async (req, res, next) => {
  try {
    mustOrgManager(req, req.params.organizationId);
    res.json(await EventOrganization.findMany({
      where: { organizationId: req.params.organizationId },
      include: { event: true },
    }));
  } catch (error) { next(error); }
});

coreRouter.get('/organizations/:organizationId/participants', requireAuth, async (req, res, next) => {
  try {
    mustOrgManager(req, req.params.organizationId);
    const eoIds = await EventOrganization.findMany({
      where: { organizationId: req.params.organizationId },
      select: { id: true },
    }).then((rows) => rows.map((r) => r.id));
    res.json(await EventRegistration.findMany({
      where: { eventOrganizationId: { in: eoIds } },
      include: {
        participant: {
          include: {
            user: {
              select: { id: true, name: true, username: true, email: true, phone: true, age: true, weight: true, avatarUrl: true },
            },
          },
        },
        event: { select: { id: true, name: true, slug: true, startAt: true, endAt: true } },
        competitions: { include: { competition: { select: { id: true, name: true, type: true } }, category: true } },
        ticket: { select: { id: true, ticketNo: true, status: true, ticketType: true } },
      },
    }));
  } catch (error) { next(error); }
});

coreRouter.get('/organizations/:organizationId/commissions', requireAuth, async (req, res, next) => {
  try {
    mustOrgManager(req, req.params.organizationId);
    const eoIds = await EventOrganization.findMany({
      where: { organizationId: req.params.organizationId },
      select: { id: true },
    }).then((rows) => rows.map((r) => r.id));
    res.json(await Commission.findMany({ where: { eventOrganizationId: { in: eoIds } } }));
  } catch (error) { next(error); }
});

coreRouter.get('/organizations/:organizationId/analytics', requireAuth, async (req, res, next) => {
  try {
    mustOrgManager(req, req.params.organizationId);
    const eoIds = await EventOrganization.findMany({
      where: { organizationId: req.params.organizationId },
      select: { id: true },
    }).then((rows) => rows.map((r) => r.id));
    const registrations = await EventRegistration.findMany({ where: { eventOrganizationId: { in: eoIds } } });
    const entryCount = await RegistrationCompetition.count({
      where: { eventRegistrationId: { in: registrations.map((r) => r.id) } },
    });
    const commissions = await Commission.findMany({ where: { eventOrganizationId: { in: eoIds } } });
    res.json({
      participants: registrations.length,
      competitionEntries: entryCount,
      commission: commissions.reduce((sum, c) => sum + c.commissionAmount, 0),
      settledCommission: commissions.filter((c) => c.status === 'SETTLED').reduce((sum, c) => sum + c.commissionAmount, 0),
    });
  } catch (error) { next(error); }
});

// --- Events ---
coreRouter.get('/events', requireAuth, async (req, res, next) => {
  try {
    if (isOwner(req)) {
      res.json(await Event.findMany());
    } else {
      const eventIds = req.roles.filter((r) => r.scopeType === 'EVENT').map((r) => r.scopeId);
      res.json(await Event.findMany({ where: { id: { in: eventIds } } }));
    }
  } catch (error) { next(error); }
});

coreRouter.get('/events/:eventId', requireAuth, async (req, res, next) => {
  try {
    mustEventManager(req, req.params.eventId);
    const event = await Event.findUnique({ where: { id: req.params.eventId } });
    if (!event) throw new AppError('Event not found', 404);
    res.json(event);
  } catch (error) { next(error); }
});

coreRouter.get('/events/:eventId/organizations', requireAuth, async (req, res, next) => {
  try {
    mustEventManager(req, req.params.eventId);
    res.json(await EventOrganization.findMany({ where: { eventId: req.params.eventId }, include: { organization: true } }));
  } catch (error) { next(error); }
});

coreRouter.get('/events/:eventId/competitions', requireAuth, async (req, res, next) => {
  try {
    mustEventManager(req, req.params.eventId);
    res.json(await Competition.findMany({
      where: { eventId: req.params.eventId },
      include: { categories: { orderBy: [{ sortOrder: 'asc' }, { minWeight: 'asc' }] } },
      orderBy: { name: 'asc' },
    }));
  } catch (error) { next(error); }
});

coreRouter.get('/events/:eventId/registrations', requireAuth, async (req, res, next) => {
  try {
    mustEventManager(req, req.params.eventId);
    res.json(await EventRegistration.findMany({
      where: { eventId: req.params.eventId },
      include: {
        participant: { include: { user: { select: { id: true, name: true, username: true, age: true, weight: true } } } },
        eventOrganization: { include: { organization: { select: { id: true, name: true, slug: true } } } },
        competitions: {
          include: {
            competition: { select: { id: true, name: true, slug: true, type: true } },
            category: true,
          },
        },
      },
    }));
  } catch (error) { next(error); }
});

coreRouter.get('/events/:eventId/weigh-ins', requireAuth, async (req, res, next) => {
  try {
    mustEventManager(req, req.params.eventId);
    const { weighInStatus, competitionId, categoryId } = req.query;
    const where = {
      status: { in: ['PENDING', 'CONFIRMED'] },
      eventRegistration: { eventId: req.params.eventId },
      ...(weighInStatus ? { weighInStatus: String(weighInStatus).toUpperCase() } : {}),
      ...(competitionId ? { competitionId: String(competitionId) } : {}),
      ...(categoryId ? { categoryId: String(categoryId) } : {}),
    };
    const entries = await RegistrationCompetition.findMany({
      where,
      include: {
        category: true,
        weighedByUser: { select: { id: true, name: true } },
        competition: {
          include: { categories: { orderBy: [{ sortOrder: 'asc' }, { minWeight: 'asc' }] } },
        },
        eventRegistration: {
          include: {
            eventOrganization: { include: { organization: { select: { id: true, name: true, slug: true } } } },
            participant: {
              include: {
                user: { select: { id: true, name: true, username: true, age: true, weight: true } },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    res.json(entries);
  } catch (error) { next(error); }
});

coreRouter.get('/events/:eventId/orders', requireAuth, async (req, res, next) => {
  try {
    mustEventManager(req, req.params.eventId);
    res.json(await Order.findMany({ where: { eventId: req.params.eventId } }));
  } catch (error) { next(error); }
});

coreRouter.get('/events/:eventId/payments', requireAuth, async (req, res, next) => {
  try {
    mustEventManager(req, req.params.eventId);
    const orderIds = await Order.findMany({ where: { eventId: req.params.eventId }, select: { id: true } })
      .then((rows) => rows.map((r) => r.id));
    res.json(await Payment.findMany({ where: { orderId: { in: orderIds } } }));
  } catch (error) { next(error); }
});

coreRouter.get('/events/:eventId/refunds', requireAuth, async (req, res, next) => {
  try {
    mustEventManager(req, req.params.eventId);
    res.json(await Refund.findMany({ where: { eventId: req.params.eventId } }));
  } catch (error) { next(error); }
});

coreRouter.get('/events/:eventId/commissions', requireAuth, async (req, res, next) => {
  try {
    mustEventManager(req, req.params.eventId);
    const eoIds = await EventOrganization.findMany({ where: { eventId: req.params.eventId }, select: { id: true } })
      .then((rows) => rows.map((r) => r.id));
    res.json(await Commission.findMany({ where: { eventOrganizationId: { in: eoIds } } }));
  } catch (error) { next(error); }
});

coreRouter.get('/events/:eventId/analytics', requireAuth, async (req, res, next) => {
  try {
    mustEventManager(req, req.params.eventId);
    const [orgCount, regCount, competitionCount, orders, refundAgg, supportCount, liveVoteCount] = await Promise.all([
      EventOrganization.count({ where: { eventId: req.params.eventId } }),
      EventRegistration.count({ where: { eventId: req.params.eventId } }),
      Competition.count({ where: { eventId: req.params.eventId } }),
      Order.findMany({ where: { eventId: req.params.eventId } }),
      Refund.aggregate({ _sum: { amount: true }, where: { eventId: req.params.eventId, status: 'COMPLETED' } }),
      Vote.count({ where: { eventId: req.params.eventId, voteType: 'PRE_EVENT_SUPPORT' } }),
      Vote.count({ where: { eventId: req.params.eventId, voteType: 'LIVE_SCORE' } }),
    ]);
    res.json({
      organizations: orgCount,
      registrations: regCount,
      competitions: competitionCount,
      paidOrders: orders.filter((o) => o.status === 'PAID').length,
      revenue: orders.filter((o) => o.status === 'PAID').reduce((sum, o) => sum + o.total, 0),
      refunds: refundAgg._sum.amount ?? 0,
      preEventSupports: supportCount,
      liveVotes: liveVoteCount,
    });
  } catch (error) { next(error); }
});

// --- Participants ---
coreRouter.post('/participants', requireAuth, async (req, res, next) => {
  try {
    const userId = isOwner(req) && req.body.userId ? req.body.userId : req.user.id;
    const exists = await Participant.findUnique({ where: { userId } });
    if (exists) throw new AppError('Participant profile already exists', 409);
    const data = pick(req.body, ['displayName', 'dateOfBirth', 'gender', 'emergencyName', 'emergencyPhone', 'profile']);
    normalizeDateFields(data, ['dateOfBirth']);
    res.status(201).json(await Participant.create({ data: { ...data, userId } }));
  } catch (error) { next(error); }
});

coreRouter.get('/participants/:participantId', requireAuth, async (req, res, next) => {
  try { res.json(await mustParticipantAccess(req, req.params.participantId)); } catch (error) { next(error); }
});

coreRouter.patch('/participants/:participantId', requireAuth, async (req, res, next) => {
  try {
    const participant = await mustParticipantAccess(req, req.params.participantId);
    const data = pick(req.body, ['displayName', 'dateOfBirth', 'gender', 'emergencyName', 'emergencyPhone', 'profile']);
    normalizeDateFields(data, ['dateOfBirth']);
    res.json(await Participant.update({
      where: { id: participant.id },
      data,
    }));
  } catch (error) { next(error); }
});

coreRouter.get('/participants/:participantId/events', requireAuth, async (req, res, next) => {
  try {
    const participant = await mustParticipantAccess(req, req.params.participantId);
    res.json(await EventRegistration.findMany({
      where: { participantId: participant.id },
      include: {
        event: true,
        eventOrganization: { include: { organization: { select: { id: true, name: true, slug: true, type: true } } } },
        competitions: { include: { competition: true, category: true } },
        ticket: { select: { id: true, ticketNo: true, status: true, ticketType: true } },
      },
      orderBy: { registeredAt: 'desc' },
    }));
  } catch (error) { next(error); }
});

coreRouter.get('/participants/:participantId/stats', requireAuth, async (req, res, next) => {
  try {
    const participant = await mustParticipantAccess(req, req.params.participantId);
    const [user, registrations, votesReceived, commentsReceived] = await Promise.all([
      User.findUnique({ where: { id: participant.userId } }),
      EventRegistration.findMany({
        where: { participantId: participant.id },
        include: { competitions: { select: { id: true, status: true } } },
      }),
      Vote.count({ where: { participantId: participant.id, voteType: 'PRE_EVENT_SUPPORT' } }),
      Comment.findMany({
        where: { participantId: participant.id },
        include: {
          author: { select: { id: true, name: true, username: true, avatarUrl: true } },
          event: { select: { id: true, name: true, slug: true } },
          competition: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
    ]);
    const entryIds = registrations.flatMap((r) => r.competitions.map((c) => c.id));
    const verifiedResultsCount = entryIds.length
      ? await Result.count({ where: { registrationCompetitionId: { in: entryIds }, status: 'VERIFIED' } })
      : 0;
    const totalComments = await Comment.count({ where: { participantId: participant.id } });

    res.json({
      participant: {
        ...participant,
        user: publicUserFields(user),
      },
      stats: {
        totalEvents: registrations.length,
        totalCompetitions: entryIds.length,
        totalVotesReceived: votesReceived,
        totalComments,
        verifiedResultsCount,
      },
      comments: commentsReceived,
    });
  } catch (error) { next(error); }
});

coreRouter.get('/participants/:participantId/competitions', requireAuth, async (req, res, next) => {
  try {
    const participant = await mustParticipantAccess(req, req.params.participantId);
    const registrations = await EventRegistration.findMany({ where: { participantId: participant.id }, select: { id: true } });
    res.json(await RegistrationCompetition.findMany({
      where: { eventRegistrationId: { in: registrations.map((r) => r.id) } },
      include: { competition: true, category: true },
    }));
  } catch (error) { next(error); }
});

coreRouter.get('/participants/:participantId/results', requireAuth, async (req, res, next) => {
  try {
    const participant = await mustParticipantAccess(req, req.params.participantId);
    const registrations = await EventRegistration.findMany({ where: { participantId: participant.id }, select: { id: true } });
    const entryIds = await RegistrationCompetition.findMany({
      where: { eventRegistrationId: { in: registrations.map((r) => r.id) } },
      select: { id: true },
    }).then((rows) => rows.map((r) => r.id));
    res.json(await Result.findMany({ where: { registrationCompetitionId: { in: entryIds } } }));
  } catch (error) { next(error); }
});

// --- Competitions ---
coreRouter.get('/competitions/:competitionId', requireAuth, async (req, res, next) => {
  try {
    const competition = await Competition.findUnique({
      where: { id: req.params.competitionId },
      include: { categories: { orderBy: [{ sortOrder: 'asc' }, { minWeight: 'asc' }] } },
    });
    if (!competition) throw new AppError('Competition not found', 404);
    mustEventManager(req, competition.eventId);
    res.json(competition);
  } catch (error) { next(error); }
});

coreRouter.patch('/competitions/:competitionId', requireAuth, async (req, res, next) => {
  try {
    const competition = await Competition.findUnique({ where: { id: req.params.competitionId } });
    if (!competition) throw new AppError('Competition not found', 404);
    mustEventManager(req, competition.eventId);
    const data = pick(req.body, ['name', 'slug', 'type', 'rules', 'votingEnabled', 'preVoteOpenAt', 'preVoteCloseAt', 'liveVoteOpenAt', 'liveVoteCloseAt', 'liveVoteMin', 'liveVoteMax', 'status']);
    validateLiveVoteRange(data.liveVoteMin ?? competition.liveVoteMin, data.liveVoteMax ?? competition.liveVoteMax);
    normalizeDateFields(data, ['preVoteOpenAt', 'preVoteCloseAt', 'liveVoteOpenAt', 'liveVoteCloseAt']);
    validateCompetitionDates({
      preVoteOpenAt: 'preVoteOpenAt' in data ? data.preVoteOpenAt : competition.preVoteOpenAt,
      preVoteCloseAt: 'preVoteCloseAt' in data ? data.preVoteCloseAt : competition.preVoteCloseAt,
      liveVoteOpenAt: 'liveVoteOpenAt' in data ? data.liveVoteOpenAt : competition.liveVoteOpenAt,
      liveVoteCloseAt: 'liveVoteCloseAt' in data ? data.liveVoteCloseAt : competition.liveVoteCloseAt,
    });
    res.json(await Competition.update({
      where: { id: competition.id },
      data,
    }));
  } catch (error) { next(error); }
});

coreRouter.delete('/competitions/:competitionId', requireAuth, async (req, res, next) => {
  try {
    const competition = await Competition.findUnique({ where: { id: req.params.competitionId } });
    if (!competition) throw new AppError('Competition not found', 404);
    mustEventManager(req, competition.eventId);
    await Competition.delete({ where: { id: competition.id } });
    res.status(204).send();
  } catch (error) { next(error); }
});

coreRouter.get('/competitions/:competitionId/registrations', requireAuth, async (req, res, next) => {
  try {
    const competition = await Competition.findUnique({ where: { id: req.params.competitionId } });
    if (!competition) throw new AppError('Competition not found', 404);
    mustEventManager(req, competition.eventId);
    const { categoryId, weighInStatus } = req.query;
    res.json(await RegistrationCompetition.findMany({
      where: {
        competitionId: competition.id,
        ...(categoryId ? { categoryId: String(categoryId) } : {}),
        ...(weighInStatus ? { weighInStatus: String(weighInStatus).toUpperCase() } : {}),
      },
      include: {
        eventRegistration: {
          include: {
            participant: { include: { user: { select: { id: true, name: true, username: true, age: true, weight: true } } } },
          },
        },
        category: true,
        weighedByUser: { select: { id: true, name: true } },
      },
    }));
  } catch (error) { next(error); }
});

coreRouter.get('/competitions/:competitionId/results', requireAuth, async (req, res, next) => {
  try {
    const competition = await Competition.findUnique({ where: { id: req.params.competitionId } });
    if (!competition) throw new AppError('Competition not found', 404);
    mustEventManager(req, competition.eventId);
    const entryIds = await RegistrationCompetition.findMany({ where: { competitionId: competition.id }, select: { id: true } })
      .then((rows) => rows.map((r) => r.id));
    res.json(await Result.findMany({ where: { registrationCompetitionId: { in: entryIds } } }));
  } catch (error) { next(error); }
});

coreRouter.get('/competitions/:competitionId/votes', requireAuth, async (req, res, next) => {
  try {
    const competition = await Competition.findUnique({ where: { id: req.params.competitionId } });
    if (!competition) throw new AppError('Competition not found', 404);
    mustEventManager(req, competition.eventId);
    const { prisma } = await import('../../models/index.js');
    const [supports, liveScores] = await Promise.all([
      prisma.$queryRaw`
        SELECT participantId AS _id, COUNT(*) AS supports
        FROM votes
        WHERE competitionId = ${competition.id} AND voteType = 'PRE_EVENT_SUPPORT'
        GROUP BY participantId`,
      prisma.$queryRaw`
        SELECT participantId AS _id, AVG(voteValue) AS average, SUM(voteValue) AS total, COUNT(*) AS votes
        FROM votes
        WHERE competitionId = ${competition.id} AND voteType = 'LIVE_SCORE'
        GROUP BY participantId`,
    ]);
    // MySQL/Prisma returns COUNT aggregates as BigInt. Convert all aggregate
    // values before handing them to Express, whose JSON serializer cannot
    // encode BigInt values.
    const safeSupports = supports.map((row) => ({
      ...row,
      supports: Number(row.supports ?? 0),
    }));
    const safeLiveScores = liveScores.map((row) => ({
      ...row,
      average: row.average == null ? null : Number(row.average),
      total: Number(row.total ?? 0),
      votes: Number(row.votes ?? 0),
    }));
    const count = safeLiveScores.reduce((sum, row) => sum + row.votes, 0);
    const total = safeLiveScores.reduce((sum, row) => sum + row.total, 0);
    res.json({ supports: safeSupports, liveAudienceScores: safeLiveScores, competitionLiveAudienceScore: { average: count ? total / count : null, total, count } });
  } catch (error) { next(error); }
});

coreRouter.get('/competitions/:competitionId/leaderboard', requireAuth, async (req, res, next) => {
  try {
    const competition = await Competition.findUnique({
      where: { id: req.params.competitionId },
      include: { categories: { orderBy: [{ sortOrder: 'asc' }, { minWeight: 'asc' }] } },
    });
    if (!competition) throw new AppError('Competition not found', 404);
    mustEventManager(req, competition.eventId);
    const { categoryId, grouped } = req.query;
    const entries = await RegistrationCompetition.findMany({
      where: {
        competitionId: competition.id,
        status: 'CONFIRMED',
        eventRegistration: { status: 'CONFIRMED' },
        ...(categoryId ? { categoryId: String(categoryId) } : {}),
      },
      select: { id: true, categoryId: true },
    });
    const entryIds = entries.map((r) => r.id);
    const results = entryIds.length
      ? await Result.findMany({
          where: { registrationCompetitionId: { in: entryIds }, status: { not: 'VOID' } },
          include: {
            registrationCompetition: {
              include: {
                category: true,
                eventRegistration: {
                  include: {
                    participant: {
                      include: { user: { select: { id: true, name: true, username: true, avatarUrl: true, weight: true } } },
                    },
                    eventOrganization: { include: { organization: { select: { id: true, name: true, slug: true } } } },
                  },
                },
              },
            },
          },
          orderBy: [{ rank: 'asc' }, { score: 'desc' }],
        })
      : [];

    if (String(grouped) === 'true') {
      const groups = competition.categories.map((cat) => ({
        category: cat,
        results: results.filter((r) => r.registrationCompetition?.categoryId === cat.id),
      }));
      const uncategorizedResults = results.filter((r) => !r.registrationCompetition?.categoryId);
      return res.json({ competitionId: competition.id, groups, uncategorizedResults });
    }

    res.json(results);
  } catch (error) { next(error); }
});

// --- Categories ---
coreRouter.post('/events/:eventId/categories', requireAuth, async (req, res, next) => {
  try {
    mustEventManager(req, req.params.eventId);
    const competition = await Competition.findFirst({ where: { id: req.body.competitionId, eventId: req.params.eventId } });
    if (!competition) throw new AppError('Competition not found', 404);
    const data = pick(req.body, ['competitionId', 'name', 'code', 'minWeight', 'maxWeight', 'rules', 'sortOrder']);
    const bounds = parseCategoryWeightBounds({ minWeight: data.minWeight, maxWeight: data.maxWeight });
    if (bounds.minWeight !== undefined) data.minWeight = bounds.minWeight;
    if (bounds.maxWeight !== undefined) data.maxWeight = bounds.maxWeight;
    validateCategoryWeightOrder({ minWeight: data.minWeight, maxWeight: data.maxWeight });
    await assertNoWeightOverlap(competition.id, { minWeight: data.minWeight, maxWeight: data.maxWeight });
    res.status(201).json(await Category.create({ data }));
  } catch (error) { next(error); }
});

coreRouter.get('/events/:eventId/categories', requireAuth, async (req, res, next) => {
  try {
    mustEventManager(req, req.params.eventId);
    const competitionId = req.query.competitionId ? String(req.query.competitionId) : null;
    const competitionIds = await Competition.findMany({
      where: { eventId: req.params.eventId, ...(competitionId ? { id: competitionId } : {}) },
      select: { id: true },
    }).then((rows) => rows.map((r) => r.id));
    res.json(await Category.findMany({
      where: { competitionId: { in: competitionIds } },
      orderBy: [{ sortOrder: 'asc' }, { minWeight: 'asc' }],
    }));
  } catch (error) { next(error); }
});

coreRouter.patch('/categories/:categoryId', requireAuth, async (req, res, next) => {
  try {
    const category = await Category.findUnique({ where: { id: req.params.categoryId }, include: { competition: true } });
    if (!category) throw new AppError('Category not found', 404);
    mustEventManager(req, category.competition.eventId);
    const data = pick(req.body, ['name', 'code', 'minWeight', 'maxWeight', 'rules', 'sortOrder']);
    const bounds = parseCategoryWeightBounds({ minWeight: data.minWeight, maxWeight: data.maxWeight });
    if (bounds.minWeight !== undefined) data.minWeight = bounds.minWeight;
    if (bounds.maxWeight !== undefined) data.maxWeight = bounds.maxWeight;
    const effectiveMin = 'minWeight' in data ? data.minWeight : category.minWeight;
    const effectiveMax = 'maxWeight' in data ? data.maxWeight : category.maxWeight;
    validateCategoryWeightOrder({ minWeight: effectiveMin, maxWeight: effectiveMax });
    await assertNoWeightOverlap(category.competitionId, { minWeight: effectiveMin, maxWeight: effectiveMax }, category.id);
    res.json(await Category.update({
      where: { id: category.id },
      data,
    }));
  } catch (error) { next(error); }
});

coreRouter.delete('/categories/:categoryId', requireAuth, async (req, res, next) => {
  try {
    const category = await Category.findUnique({ where: { id: req.params.categoryId }, include: { competition: true } });
    if (!category) throw new AppError('Category not found', 404);
    mustEventManager(req, category.competition.eventId);
    await Category.delete({ where: { id: category.id } });
    res.status(204).send();
  } catch (error) { next(error); }
});
