import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import {
  AuditLog,
  Category,
  Comment,
  Competition,
  Event,
  EventOrganization,
  EventPricing,
  EventRegistration,
  Order,
  OrderItem,
  Organization,
  OrganizationMember,
  Participant,
  RegistrationCompetition,
  Result,
  Role,
  User,
  UserRole,
  Vote,
  prisma,
} from '../../models/index.js';
import { signToken } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';
import { resolveEventPrice } from '../../shared/pricing.js';
import {
  normalizeUsername,
  parseAge,
  parseAvatarUrl,
  parseBio,
  parseWeight,
  publicUserFields,
} from '../../shared/users.js';
import { refNo } from '../commerce/gateway.js';

export const publicRouter = Router();

const PUBLIC_EVENT_STATUSES = ['PUBLISHED', 'LIVE', 'COMPLETED'];

function shapePublicEvent(event) {
  return {
    ...event,
    venue:
      event.venueName || event.venueAddress || event.venueCity
        ? { name: event.venueName, address: event.venueAddress, city: event.venueCity }
        : null,
  };
}

async function findActiveOrganizationByCodeOrSlug(codeOrSlug) {
  const raw = String(codeOrSlug ?? '').trim();
  if (!raw) throw new AppError('Organization code or slug is required', 422);
  const organization = await Organization.findFirst({
    where: {
      status: 'ACTIVE',
      OR: [{ inviteCode: raw }, { inviteCode: raw.toUpperCase() }, { slug: raw.toLowerCase() }],
    },
  });
  if (!organization) throw new AppError('Active organization not found for this link or code', 404);
  return organization;
}

publicRouter.get('/events', async (_req, res, next) => {
  try {
    const events = await Event.findMany({
      where: { status: { in: PUBLIC_EVENT_STATUSES } },
      include: {
        competitions: {
          where: { status: { not: 'CANCELLED' } },
          select: {
            id: true,
            name: true,
            slug: true,
            type: true,
            status: true,
            votingEnabled: true,
            preVoteOpenAt: true,
            preVoteCloseAt: true,
            liveVoteOpenAt: true,
            liveVoteCloseAt: true,
          },
          orderBy: { name: 'asc' },
        },
        _count: { select: { registrations: true, competitions: true } },
      },
      orderBy: { startAt: 'asc' },
    });
    res.json(events.map(shapePublicEvent));
  } catch (error) { next(error); }
});

publicRouter.get('/events/:slug', async (req, res, next) => {
  try {
    const now = new Date();
    const event = await Event.findFirst({
      where: { slug: req.params.slug, status: { in: PUBLIC_EVENT_STATUSES } },
      include: {
        competitions: {
          where: { status: { not: 'CANCELLED' } },
          include: { categories: { orderBy: { sortOrder: 'asc' } } },
          orderBy: { name: 'asc' },
        },
        eventOrganizations: {
          where: { status: 'APPROVED' },
          include: {
            organization: {
              select: { id: true, name: true, slug: true, type: true, inviteCode: true },
            },
          },
        },
        pricings: {
          where: {
            status: 'ACTIVE',
            effectiveFrom: { lte: now },
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
          },
          orderBy: { effectiveFrom: 'desc' },
        },
      },
    });
    if (!event) throw new AppError('Event not found', 404);
    const { eventOrganizations, pricings, ...rest } = event;
    res.json({
      ...shapePublicEvent(rest),
      organizations: eventOrganizations.map((eo) => ({
        eventOrganizationId: eo.id,
        ...eo.organization,
      })),
      pricings,
    });
  } catch (error) { next(error); }
});

publicRouter.get('/events/:slug/leaderboard', async (req, res, next) => {
  try {
    const event = await Event.findFirst({
      where: { slug: req.params.slug, status: { in: PUBLIC_EVENT_STATUSES } },
    });
    if (!event) throw new AppError('Event not found', 404);

    const entries = await RegistrationCompetition.findMany({
      include: {
        eventRegistration: {
          where: { eventId: event.id },
          include: {
            participant: {
              select: {
                id: true,
                displayName: true,
                weight: true,
                user: { select: { id: true, name: true, username: true, age: true, weight: true, avatarUrl: true } },
              },
            },
          },
        },
        competition: { select: { id: true, name: true, slug: true, type: true } },
        category: { select: { id: true, name: true, code: true } },
      },
    });
    const filteredEntries = entries.filter((e) => e.eventRegistration !== null);
    const entryIds = filteredEntries.map((e) => e.id);

    const results = await Result.findMany({
      where: { registrationCompetitionId: { in: entryIds }, status: { not: 'VOID' } },
    });

    const [supports, liveScores] = await Promise.all([
      prisma.$queryRaw`
        SELECT participantId AS _id, COUNT(*) AS count
        FROM votes
        WHERE eventId = ${event.id} AND voteType = 'PRE_EVENT_SUPPORT'
        GROUP BY participantId`,
      prisma.$queryRaw`
        SELECT competitionId AS _id, AVG(voteValue) AS average, COUNT(*) AS count
        FROM votes
        WHERE eventId = ${event.id} AND voteType = 'LIVE_SCORE'
        GROUP BY competitionId`,
    ]);

    res.json({ results, entries: filteredEntries, preEventSupports: supports, liveAudienceScores: liveScores });
  } catch (error) { next(error); }
});

publicRouter.get('/events/:slug/competitions/:competitionId', async (req, res, next) => {
  try {
    const event = await Event.findFirst({
      where: { slug: req.params.slug, status: { in: PUBLIC_EVENT_STATUSES } },
    });
    if (!event) throw new AppError('Event not found', 404);

    const competition = await Competition.findFirst({
      where: { id: req.params.competitionId, eventId: event.id, status: { not: 'CANCELLED' } },
      include: { categories: { orderBy: { sortOrder: 'asc' } } },
    });
    if (!competition) throw new AppError('Competition not found', 404);

    const [entries, comments, supportRows, liveScoreRows] = await Promise.all([
      RegistrationCompetition.findMany({
        where: { competitionId: competition.id, status: { in: ['CONFIRMED', 'PENDING'] } },
        include: {
          category: { select: { id: true, name: true, code: true } },
          result: true,
          eventRegistration: {
            include: {
              eventOrganization: {
                include: { organization: { select: { id: true, name: true, slug: true } } },
              },
              participant: {
                include: {
                  user: {
                    select: { id: true, name: true, username: true, age: true, weight: true, avatarUrl: true, bio: true },
                  },
                },
              },
            },
          },
        },
      }),
      Comment.findMany({
        where: { eventId: event.id, competitionId: competition.id },
        include: {
          author: { select: { id: true, name: true, username: true, avatarUrl: true } },
          participant: { select: { id: true, displayName: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      prisma.$queryRaw`
        SELECT participantId AS _id, COUNT(*) AS count
        FROM votes
        WHERE competitionId = ${competition.id} AND voteType = 'PRE_EVENT_SUPPORT'
        GROUP BY participantId`,
      prisma.$queryRaw`
        SELECT competitionId AS _id, AVG(voteValue) AS average, COUNT(*) AS count
        FROM votes
        WHERE competitionId = ${competition.id} AND voteType = 'LIVE_SCORE'
        GROUP BY competitionId`,
    ]);

    const supportMap = new Map(supportRows.map((row) => [row._id, Number(row.count)]));
    const participants = entries.map((entry) => {
      const p = entry.eventRegistration?.participant;
      const u = p?.user;
      return {
        entryId: entry.id,
        entryStatus: entry.status,
        participantId: p?.id,
        displayName: p?.displayName ?? u?.name ?? 'Participant',
        username: u?.username ?? null,
        age: u?.age ?? null,
        weight: u?.weight ?? p?.weight ?? null,
        avatarUrl: u?.avatarUrl ?? null,
        bio: u?.bio ?? null,
        organization: entry.eventRegistration?.eventOrganization?.organization ?? null,
        category: entry.category ?? null,
        supportCount: supportMap.get(p?.id) ?? 0,
        result: entry.result && entry.result.status !== 'VOID' ? entry.result : null,
      };
    });

    const liveRow = liveScoreRows[0];
    res.json({
      event: shapePublicEvent(event),
      competition,
      participants,
      liveAudienceScores: {
        average: liveRow?.average !== null && liveRow?.average !== undefined ? Number(liveRow.average) : null,
        count: liveRow ? Number(liveRow.count) : 0,
      },
      comments,
    });
  } catch (error) { next(error); }
});

publicRouter.get('/participants/:participantId', async (req, res, next) => {
  try {
    const participant = await Participant.findUnique({
      where: { id: req.params.participantId },
      include: {
        user: {
          select: { id: true, name: true, username: true, age: true, weight: true, avatarUrl: true, bio: true },
        },
      },
    });
    if (!participant) throw new AppError('Participant not found', 404);

    const [registrations, totalVotesReceived, comments] = await Promise.all([
      EventRegistration.findMany({
        where: {
          participantId: participant.id,
          event: { status: { in: PUBLIC_EVENT_STATUSES } },
        },
        include: {
          event: true,
          eventOrganization: {
            include: { organization: { select: { id: true, name: true, slug: true } } },
          },
          competitions: {
            include: {
              competition: { select: { id: true, name: true, slug: true, type: true, status: true } },
              category: { select: { id: true, name: true, code: true } },
              result: true,
            },
          },
        },
        orderBy: { registeredAt: 'desc' },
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

    const totalCompetitions = registrations.reduce((sum, r) => sum + r.competitions.length, 0);
    const totalComments = await Comment.count({ where: { participantId: participant.id } });

    res.json({
      participant: {
        id: participant.id,
        displayName: participant.displayName ?? participant.user?.name,
        username: participant.user?.username ?? null,
        age: participant.user?.age ?? null,
        weight: participant.user?.weight ?? participant.weight ?? null,
        avatarUrl: participant.user?.avatarUrl ?? null,
        bio: participant.user?.bio ?? null,
      },
      stats: {
        totalEvents: registrations.length,
        totalCompetitions,
        totalVotesReceived,
        totalComments,
      },
      registrations: registrations.map((r) => ({
        id: r.id,
        status: r.status,
        event: shapePublicEvent(r.event),
        organization: r.eventOrganization?.organization ?? null,
        competitions: r.competitions.map((c) => ({
          id: c.id,
          status: c.status,
          competition: c.competition,
          category: c.category,
          result: c.result && c.result.status !== 'VOID' ? c.result : null,
        })),
      })),
      comments,
    });
  } catch (error) { next(error); }
});

publicRouter.get('/organizations/:codeOrSlug', async (req, res, next) => {
  try {
    const organization = await findActiveOrganizationByCodeOrSlug(req.params.codeOrSlug);
    const now = new Date();
    const associations = await EventOrganization.findMany({
      where: {
        organizationId: organization.id,
        status: 'APPROVED',
        event: { status: { in: ['PUBLISHED', 'LIVE'] } },
      },
      include: {
        event: {
          include: {
            competitions: {
              where: { status: { not: 'CANCELLED' } },
              include: { categories: { orderBy: { sortOrder: 'asc' } } },
              orderBy: { name: 'asc' },
            },
            pricings: {
              where: {
                status: 'ACTIVE',
                effectiveFrom: { lte: now },
                OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
              },
              orderBy: { effectiveFrom: 'desc' },
            },
          },
        },
      },
    });

    res.json({
      organization: {
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        type: organization.type,
        inviteCode: organization.inviteCode,
      },
      events: associations.map((eo) => ({
        eventOrganizationId: eo.id,
        event: shapePublicEvent(eo.event),
      })),
    });
  } catch (error) { next(error); }
});

publicRouter.post('/organizations/:codeOrSlug/register', async (req, res, next) => {
  try {
    const organization = await findActiveOrganizationByCodeOrSlug(req.params.codeOrSlug);
    const {
      role = 'PARTICIPANT',
      name,
      username,
      email,
      phone,
      password,
      age,
      weight,
      avatarUrl,
      bio,
      eventId,
      competitionIds,
      competitionEntries,
      quantity = 1,
    } = req.body;

    if (!['PARTICIPANT', 'VISITOR'].includes(role)) {
      throw new AppError('Self-registration role must be PARTICIPANT or VISITOR', 422);
    }
    if (!name || !String(name).trim() || !password || String(password).length < 8 || (!email && !phone)) {
      throw new AppError('Name, contact (email or phone), and an 8-character password are required', 422);
    }
    if (!eventId) throw new AppError('eventId is required', 422);

    const cleanUsername = normalizeUsername(username);
    if (!cleanUsername) throw new AppError('Unique username is required', 422);
    const cleanAge = parseAge(age, { required: true });
    const cleanWeight = parseWeight(weight, { required: true });
    const cleanAvatar = parseAvatarUrl(avatarUrl);
    const cleanBio = parseBio(bio);

    const [roleDoc, event, eventOrganization] = await Promise.all([
      Role.findUnique({ where: { code: role } }),
      Event.findUnique({ where: { id: eventId } }),
      EventOrganization.findFirst({ where: { eventId, organizationId: organization.id, status: 'APPROVED' } }),
    ]);
    if (!roleDoc) throw new AppError('System roles have not been seeded', 503);
    if (!event) throw new AppError('Event not found', 404);
    if (event.status === 'CANCELLED' || event.status === 'DRAFT') {
      throw new AppError('Event is not open for public registration', 422);
    }
    if (!eventOrganization) {
      throw new AppError('This organization is not approved for the selected event', 422);
    }

    const passwordHash = await bcrypt.hash(String(password), 12);

    let normalizedEntries = [];
    let resolvedEntryPrices = [];
    let ticketPricing = null;
    let ticketQty = 1;

    if (role === 'PARTICIPANT') {
      const now = new Date();
      if (
        !event.registrationStart ||
        !event.registrationEnd ||
        now < event.registrationStart ||
        now > event.registrationEnd ||
        now >= event.startAt
      ) {
        throw new AppError('Participant registration is closed', 422);
      }
      const rawEntries = Array.isArray(competitionEntries) && competitionEntries.length
        ? competitionEntries
        : Array.isArray(competitionIds)
          ? competitionIds.map((competitionId) => ({ competitionId }))
          : [];
      if (!rawEntries.length || rawEntries.some((e) => !e || !e.competitionId)) {
        throw new AppError('Select at least one competition to register', 422);
      }
      const uniqueIds = new Set(rawEntries.map((e) => e.competitionId));
      if (uniqueIds.size !== rawEntries.length) {
        throw new AppError('Each competition can be selected only once', 422);
      }
      const competitions = await Competition.findMany({
        where: { id: { in: [...uniqueIds] }, eventId, status: { not: 'CANCELLED' } },
      });
      if (competitions.length !== uniqueIds.size) {
        throw new AppError('One or more competitions are unavailable for this event', 422);
      }
      for (const entry of rawEntries) {
        if (entry.categoryId) {
          const catExists = await Category.findFirst({
            where: { id: entry.categoryId, competitionId: entry.competitionId },
          });
          if (!catExists) throw new AppError('Category does not belong to its competition', 422);
        }
      }
      normalizedEntries = rawEntries;
      for (let i = 0; i < normalizedEntries.length; i++) {
        const reqEntry = normalizedEntries[i];
        const chargeType = i === 0 ? 'EVENT_REGISTRATION' : 'COMPETITION_ENTRY';
        const pricing = await resolveEventPrice({
          eventId,
          competitionId: reqEntry.competitionId,
          categoryId: reqEntry.categoryId ?? null,
          chargeType,
        });
        resolvedEntryPrices.push(pricing);
      }
    } else {
      ticketQty = Number(quantity);
      if (!Number.isInteger(ticketQty) || ticketQty < 1 || ticketQty > 20) {
        throw new AppError('quantity must be a whole number between 1 and 20', 422);
      }
      ticketPricing = await resolveEventPrice({ eventId, chargeType: 'TICKET' });
    }

    const txResult = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          name: String(name).trim(),
          username: cleanUsername,
          email: email ? String(email).toLowerCase().trim() : undefined,
          phone: phone ? String(phone).trim() : undefined,
          age: cleanAge,
          weight: cleanWeight,
          avatarUrl: cleanAvatar,
          bio: cleanBio,
          passwordHash,
          status: 'ACTIVE',
        },
      });
      await tx.userRole.create({ data: { userId: user.id, roleId: roleDoc.id, scopeType: 'GLOBAL' } });
      const membership = await tx.organizationMember.create({
        data: { organizationId: organization.id, userId: user.id, status: 'ACTIVE' },
      });

      if (role === 'PARTICIPANT') {
        const participant = await tx.participant.create({
          data: { userId: user.id, displayName: user.name, weight: cleanWeight },
        });
        const registration = await tx.eventRegistration.create({
          data: {
            eventId,
            participantId: participant.id,
            eventOrganizationId: eventOrganization.id,
            registrationNo: `REG-${Date.now()}-${crypto.randomUUID().slice(-6).toUpperCase()}`,
            registeredBy: user.id,
            status: 'PENDING',
          },
        });
        const competitionEntryDocs = [];
        for (let i = 0; i < normalizedEntries.length; i++) {
          const reqEntry = normalizedEntries[i];
          const pricing = resolvedEntryPrices[i];
          const entry = await tx.registrationCompetition.create({
            data: {
              eventRegistrationId: registration.id,
              competitionId: reqEntry.competitionId,
              categoryId: reqEntry.categoryId ?? null,
              entryFee: pricing.amount,
              currency: pricing.currency,
              status: 'PENDING',
            },
          });
          competitionEntryDocs.push(entry);
        }
        const total = competitionEntryDocs.reduce((sum, e) => sum + e.entryFee, 0);
        const currency = competitionEntryDocs[0]?.currency ?? 'INR';
        const order = await tx.order.create({
          data: {
            orderNo: refNo('ORD'),
            userId: user.id,
            eventId,
            subtotal: total,
            total,
            currency,
            metadata: { organizationId: organization.id, eventOrganizationId: eventOrganization.id },
          },
        });
        const items = [];
        for (const entry of competitionEntryDocs) {
          items.push(
            await tx.orderItem.create({
              data: {
                orderId: order.id,
                eventId,
                participantId: participant.id,
                registrationCompetitionId: entry.id,
                type: 'COMPETITION_ENTRY',
                description: 'Competition entry',
                quantity: 1,
                unitAmount: entry.entryFee,
                totalAmount: entry.entryFee,
                currency,
              },
            }),
          );
        }
        await tx.auditLog.create({
          data: {
            actorUserId: user.id,
            entityType: 'EventRegistration',
            entityId: registration.id,
            action: 'ORG_LINK_PARTICIPANT_SELF_REGISTERED',
            afterJson: { userId: user.id, organizationId: organization.id, orderId: order.id },
          },
        });
        return {
          user,
          membership,
          participant,
          registration,
          competitionEntries: competitionEntryDocs,
          order,
          items,
        };
      }

      const total = ticketPricing.amount * ticketQty;
      const order = await tx.order.create({
        data: {
          orderNo: refNo('ORD'),
          userId: user.id,
          eventId,
          subtotal: total,
          total,
          currency: ticketPricing.currency,
          metadata: {
            ticketHolderUserId: user.id,
            eventOrganizationId: eventOrganization.id,
            organizationId: organization.id,
          },
        },
      });
      const items = [];
      for (let i = 0; i < ticketQty; i++) {
        items.push(
          await tx.orderItem.create({
            data: {
              orderId: order.id,
              eventId,
              type: 'TICKET',
              description: `${event.name} — Visitor Ticket`,
              quantity: 1,
              unitAmount: ticketPricing.amount,
              totalAmount: ticketPricing.amount,
              currency: ticketPricing.currency,
            },
          }),
        );
      }
      await tx.auditLog.create({
        data: {
          actorUserId: user.id,
          entityType: 'Order',
          entityId: order.id,
          action: 'ORG_LINK_VISITOR_SELF_REGISTERED',
          afterJson: { userId: user.id, organizationId: organization.id, orderId: order.id },
        },
      });
      return {
        user,
        membership,
        participant: null,
        registration: null,
        competitionEntries: [],
        order,
        items,
      };
    });

    res.status(201).json({
      user: publicUserFields(txResult.user),
      token: signToken(txResult.user),
      membership: txResult.membership,
      participant: txResult.participant,
      organization: {
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        inviteCode: organization.inviteCode,
      },
      eventOrganization,
      registration: txResult.registration,
      competitionEntries: txResult.competitionEntries,
      order: txResult.order,
      items: txResult.items,
    });
  } catch (error) { next(error); }
});
