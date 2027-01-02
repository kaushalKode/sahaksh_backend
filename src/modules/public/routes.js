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
  EmailVerification,
  Order,
  OrderItem,
  Organization,
  OrganizationMember,
  Participant,
  RegistrationCompetition,
  RegistrationIntent,
  Result, SiteSettings, Sponsor,
  User,
  UserRole,
  Vote,
  prisma,
} from '../../models/index.js';
import { env } from '../../config/env.js';
import { signRegistrationToken } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';
import { applyDiscountCoupon, calculateGstAmount, resolveCompetitionEntryPrices, resolveEventPrice } from '../../shared/pricing.js';
import {
  normalizeUsername,
  parseAge,
  parseAvatarUrl,
  parseBio,
  parseWeight,
} from '../../shared/users.js';
import { refNo } from '../commerce/gateway.js';
import { resolveCategoryForWeight } from '../../shared/categories.js';

export const publicRouter = Router();

publicRouter.get('/site-settings', async (_req, res, next) => {
  try {
    const settings = await SiteSettings.findUnique({ where: { id: 'global' } });
    res.json({
      facebookUrl: settings?.facebookUrl ?? null,
      instagramUrl: settings?.instagramUrl ?? null,
      youtubeUrl: settings?.youtubeUrl ?? null,
    });
  } catch (error) { next(error); }
});

publicRouter.get('/sponsors', async (_req, res, next) => {
  try { res.json(await Sponsor.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] })); } catch (error) { next(error); }
});

const PUBLIC_EVENT_STATUSES = ['PUBLISHED', 'LIVE', 'COMPLETED'];
const publicResultWhere = () => ({ status: { not: 'VOID' }, updatedAt: { lte: new Date(Date.now() - 600000) }, disputes: { none: { status: 'OPEN' } } });
const visibleResult = (result) => result && result.status !== 'VOID' && new Date(result.updatedAt).getTime() <= Date.now() - 600000 && !result.disputes?.some((d) => d.status === 'OPEN')
  ? (({ disputes, ...safe }) => safe)(result) : null;

function shapePublicEvent(event) {
  return {
    ...event,
    shareUrl: `/events/${event.slug}`,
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
            categories: { orderBy: [{ sortOrder: 'asc' }, { minWeight: 'asc' }] },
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
              select: { id: true, name: true, slug: true, type: true, inviteCode: true, logoUrl: true },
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
      include: {
        competitions: {
          where: { status: { not: 'CANCELLED' } },
          include: { categories: { orderBy: [{ sortOrder: 'asc' }, { minWeight: 'asc' }] } },
          orderBy: { name: 'asc' },
        },
      },
    });
    if (!event) throw new AppError('Event not found', 404);

    const { categoryId, competitionId } = req.query;
    const entries = await RegistrationCompetition.findMany({
      where: {
        eventRegistration: { eventId: event.id, status: 'CONFIRMED' },
        status: 'CONFIRMED',
        competition: { status: { not: 'CANCELLED' } },
        ...(categoryId ? { categoryId: String(categoryId) } : {}),
        ...(competitionId ? { competitionId: String(competitionId) } : {}),
      },
      include: {
        eventRegistration: {
          include: {
            eventOrganization: { include: { organization: { select: { id: true, name: true, slug: true, logoUrl: true } } } },
            participant: {
              select: {
                id: true,
                displayName: true,
                weight: true,
                user: { select: { id: true, name: true, username: true, age: true, weight: true, avatarUrl: true, facebookUrl: true, instagramUrl: true, whatsappNumber: true, registrationSource: true, referredBy: { select: { id: true, name: true, username: true } } } },
              },
            },
          },
        },
        competition: { select: { id: true, name: true, slug: true, type: true } },
        category: { select: { id: true, name: true, code: true, minWeight: true, maxWeight: true } },
      },
    });
    const filteredEntries = entries.filter((e) => e.eventRegistration !== null);
    const entryIds = filteredEntries.map((e) => e.id);

    const results = entryIds.length
      ? await Result.findMany({
          where: { registrationCompetitionId: { in: entryIds }, ...publicResultWhere() },
          orderBy: [{ rank: 'asc' }, { score: 'desc' }],
        })
      : [];

    const resultByEntryId = new Map(results.map((r) => [r.registrationCompetitionId, r]));
    const [supportRows, liveRows] = await Promise.all([prisma.$queryRaw`
      SELECT participantId AS _id, competitionId, COUNT(*) AS count
      FROM votes WHERE eventId = ${event.id} AND voteType = 'PRE_EVENT_SUPPORT'
      GROUP BY participantId, competitionId`, prisma.$queryRaw`
      SELECT participantId, competitionId, SUM(voteValue) AS total, COUNT(*) AS count
      FROM votes WHERE eventId = ${event.id} AND voteType = 'LIVE_SCORE'
      GROUP BY participantId, competitionId`]);
    const supportMap = new Map(supportRows.map((row) => [`${row._id}:${row.competitionId}`, Number(row.count)]));
    const liveMap = new Map(liveRows.map((row) => [`${row.participantId}:${row.competitionId}`, { total: Number(row.total), count: Number(row.count) }]));
    const participantBoard = new Map();
    const gymBoard = new Map();
    const referralGroups = new Map();
    for (const entry of filteredEntries) {
      const participant = entry.eventRegistration?.participant;
      const organization = entry.eventRegistration?.eventOrganization?.organization;
      const result = resultByEntryId.get(entry.id);
      const score = Number(result?.score ?? 0);
      const points = Number(result?.points ?? 0);
      const supportVotes = supportMap.get(`${participant?.id}:${entry.competitionId}`) ?? 0;
      const live = liveMap.get(`${participant?.id}:${entry.competitionId}`) ?? { total: 0, count: 0 };
      if (participant?.id) {
        const current = participantBoard.get(participant.id) ?? {
          participantId: participant.id,
          displayName: participant.displayName ?? participant.user?.name ?? 'Participant',
          username: participant.user?.username ?? null,
          avatarUrl: participant.user?.avatarUrl ?? null,
          score: 0, points: 0, votes: 0, competitions: 0, liveScoreTotal: 0, liveVoteCount: 0,
        };
        current.score += score; current.points += points; current.votes += supportVotes; current.competitions += 1;
        current.liveScoreTotal += live.total; current.liveVoteCount += live.count;
        participantBoard.set(participant.id, current);
      }
      const isUserReferral = participant?.user?.registrationSource === 'USER_REFERRAL' && participant.user.referredBy?.id;
      if (isUserReferral) {
        const referrer = participant.user.referredBy;
        const current = referralGroups.get(referrer.id) ?? {
          groupId: `referral-${referrer.id}`, referrerUserId: referrer.id,
          name: `${referrer.name}'s referral group`, referralUsername: referrer.username ?? null,
          score: 0, points: 0, votes: 0, participants: new Set(), liveScoreTotal: 0, liveVoteCount: 0,
        };
        current.score += score; current.points += points; current.votes += supportVotes;
        current.liveScoreTotal += live.total; current.liveVoteCount += live.count;
        current.participants.add(participant.id);
        referralGroups.set(referrer.id, current);
      } else if (organization?.id) {
        const current = gymBoard.get(organization.id) ?? {
          organizationId: organization.id, name: organization.name, slug: organization.slug,
          logoUrl: organization.logoUrl ?? null, score: 0, points: 0, votes: 0, participants: new Set(), liveScoreTotal: 0, liveVoteCount: 0,
        };
        current.score += score; current.points += points; current.votes += supportVotes;
        current.liveScoreTotal += live.total; current.liveVoteCount += live.count;
        if (participant?.id) current.participants.add(participant.id);
        gymBoard.set(organization.id, current);
      }
    }
    const participantLeaderboard = [...participantBoard.values()].sort((a, b) => b.points - a.points || b.votes - a.votes || b.score - a.score);
    const gymLeaderboard = [
      ...[...gymBoard.values()].map((row) => ({ ...row, participants: row.participants.size, groupType: 'GYM' })),
      ...[...referralGroups.values()].filter((row) => row.participants.size >= 5).map((row) => ({ ...row, participants: row.participants.size, groupType: 'USER_REFERRAL' })),
    ].sort((a, b) => b.points - a.points || b.votes - a.votes || b.score - a.score);
    const categoryLeaderboards = event.competitions
      .filter((comp) => !competitionId || comp.id === String(competitionId))
      .map((comp) => {
        const compEntries = filteredEntries.filter((e) => e.competitionId === comp.id);
        const groups = comp.categories
          .filter((cat) => !categoryId || cat.id === String(categoryId))
          .map((cat) => {
            const catEntries = compEntries.filter((e) => e.categoryId === cat.id);
            const catResults = catEntries
              .map((e) => resultByEntryId.get(e.id))
              .filter(Boolean)
              .sort((a, b) => (a.rank ?? 9999) - (b.rank ?? 9999) || (b.score ?? 0) - (a.score ?? 0));
            return { category: cat, entries: catEntries, results: catResults };
          });
        const uncategorizedEntries = compEntries.filter((e) => !e.categoryId);
        return {
          competition: { id: comp.id, name: comp.name, slug: comp.slug, type: comp.type },
          categories: groups,
          uncategorizedEntries,
        };
      });

    const liveScores = await prisma.$queryRaw`
        SELECT participantId, competitionId, AVG(voteValue) AS average, COUNT(*) AS count
        FROM votes
        WHERE eventId = ${event.id} AND voteType = 'LIVE_SCORE'
        GROUP BY participantId, competitionId`;
    const allowedPairs = new Set(filteredEntries.map((entry) => `${entry.eventRegistration.participantId}:${entry.competitionId}`));
    const normalizedSupports = supportRows.filter((row) => allowedPairs.has(`${row._id}:${row.competitionId}`)).map((row) => ({ ...row, count: Number(row.count) }));
    const normalizedLiveScores = liveScores.map((row) => ({
      ...row,
      average: row.average === null || row.average === undefined ? row.average : Number(row.average),
      count: Number(row.count),
    })).filter((row) => allowedPairs.has(`${row.participantId}:${row.competitionId}`));

    res.json({
      results,
      entries: filteredEntries,
      categoryLeaderboards,
      preEventSupports: normalizedSupports,
      liveAudienceScores: normalizedLiveScores,
      participantLeaderboard,
      gymLeaderboard,
    });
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
      include: { categories: { orderBy: [{ sortOrder: 'asc' }, { minWeight: 'asc' }] } },
    });
    if (!competition) throw new AppError('Competition not found', 404);

    const filterCategoryId = req.query.categoryId ? String(req.query.categoryId) : null;
    const [entries, comments, supportRows, liveScoreRows] = await Promise.all([
      RegistrationCompetition.findMany({
        where: {
          competitionId: competition.id,
          status: 'CONFIRMED',
          eventRegistration: { status: 'CONFIRMED' },
          ...(filterCategoryId ? { categoryId: filterCategoryId } : {}),
        },
        include: {
          category: { select: { id: true, name: true, code: true, minWeight: true, maxWeight: true } },
          result: { include: { disputes: { where: { status: 'OPEN' }, select: { id: true, status: true } } } },
          eventRegistration: {
            include: {
              eventOrganization: {
                include: { organization: { select: { id: true, name: true, slug: true, logoUrl: true } } },
              },
              participant: {
                include: {
                  user: {
                    select: { id: true, name: true, username: true, age: true, weight: true, avatarUrl: true, bio: true, facebookUrl: true, instagramUrl: true, whatsappNumber: true },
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
          author: {
            select: {
              id: true, name: true, username: true, avatarUrl: true,
              organizationMembers: {
                where: {
                  status: 'ACTIVE',
                  organization: { eventOrganizations: { some: { eventId: event.id, status: 'APPROVED' } } },
                },
                take: 1,
                select: { organization: { select: { id: true, name: true, slug: true } } },
              },
            },
          },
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
        SELECT participantId AS _id, AVG(voteValue) AS average, SUM(voteValue) AS total, COUNT(*) AS count
        FROM votes
        WHERE competitionId = ${competition.id} AND voteType = 'LIVE_SCORE'
        GROUP BY participantId`,
    ]);

    const supportMap = new Map(supportRows.map((row) => [row._id, Number(row.count)]));
    const liveMap = new Map(liveScoreRows.map((row) => [row._id, { average: Number(row.average), total: Number(row.total), count: Number(row.count) }]));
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
        registeredWeight: entry.registeredWeight ?? null,
        weighInWeight: entry.weighInWeight ?? null,
        weighInStatus: entry.weighInStatus ?? 'PENDING',
        avatarUrl: u?.avatarUrl ?? null,
          bio: u?.bio ?? null,
          facebookUrl: u?.facebookUrl ?? null,
          instagramUrl: u?.instagramUrl ?? null,
          whatsappNumber: u?.whatsappNumber ?? null,
        organization: entry.eventRegistration?.eventOrganization?.organization ?? null,
        category: entry.category ?? null,
        supportCount: supportMap.get(p?.id) ?? 0,
        liveAudienceScore: liveMap.get(p?.id) ?? { average: null, total: 0, count: 0 },
        result: visibleResult(entry.result),
      };
    });

    const categoryGroups = (competition.categories ?? []).map((cat) => ({
      category: cat,
      participants: participants.filter((p) => p.category?.id === cat.id),
    }));
    const uncategorizedParticipants = participants.filter((p) => !p.category);

    const liveCount = liveScoreRows.reduce((sum, row) => sum + Number(row.count), 0);
    const liveTotal = liveScoreRows.reduce((sum, row) => sum + Number(row.total), 0);
    res.json({
      event: shapePublicEvent(event),
      competition,
      participants,
      categoryGroups,
      uncategorizedParticipants,
      liveAudienceScores: {
        average: liveCount ? liveTotal / liveCount : null,
        total: liveTotal,
        count: liveCount,
      },
      comments,
    });
  } catch (error) { next(error); }
});

publicRouter.get('/events/:slug/live-judge-scores', async (req, res, next) => {
  try {
    const event = await Event.findFirst({ where: { slug: req.params.slug, status: 'LIVE' }, select: { id: true, name: true, slug: true } });
    if (!event) throw new AppError('Live event not found', 404);
    const results = await Result.findMany({
      where: { ...publicResultWhere(), registrationCompetition: { status: 'CONFIRMED', competition: { status: 'LIVE' }, eventRegistration: { eventId: event.id, status: 'CONFIRMED' } } },
      include: { registrationCompetition: { include: { category: true, competition: { select: { id: true, name: true, slug: true } }, eventRegistration: { include: { participant: { select: { id: true, displayName: true, user: { select: { name: true } } } } } } } } },
    });
    res.json({ event, results });
  } catch (error) { next(error); }
});

publicRouter.get('/participants/:participantId', async (req, res, next) => {
  try {
    const participant = await Participant.findUnique({
      where: { id: req.params.participantId },
      include: {
        user: {
          select: { id: true, name: true, username: true, age: true, weight: true, avatarUrl: true, bio: true, facebookUrl: true, instagramUrl: true, whatsappNumber: true },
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
            include: { organization: { select: { id: true, name: true, slug: true, logoUrl: true } } },
          },
          competitions: {
            include: {
              competition: { select: { id: true, name: true, slug: true, type: true, status: true } },
              category: { select: { id: true, name: true, code: true, minWeight: true, maxWeight: true } },
              result: { include: { disputes: { where: { status: 'OPEN' }, select: { id: true, status: true } } } },
            },
          },
        },
        orderBy: { registeredAt: 'desc' },
      }),
      Vote.count({ where: { participantId: participant.id, voteType: 'PRE_EVENT_SUPPORT' } }),
      Comment.findMany({
        where: { participantId: participant.id },
        include: {
          author: {
            select: {
              id: true, name: true, username: true, avatarUrl: true,
              organizationMembers: {
                where: { status: 'ACTIVE' },
                take: 1,
                select: { organization: { select: { id: true, name: true, slug: true } } },
              },
            },
          },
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
        facebookUrl: participant.user?.facebookUrl ?? null,
        instagramUrl: participant.user?.instagramUrl ?? null,
        whatsappNumber: participant.user?.whatsappNumber ?? null,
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
          registeredWeight: c.registeredWeight ?? null,
          weighInWeight: c.weighInWeight ?? null,
          weighInStatus: c.weighInStatus ?? 'PENDING',
          result: visibleResult(c.result),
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
    const [associations, adminMembership] = await Promise.all([
      EventOrganization.findMany({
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
      }),
      OrganizationMember.findFirst({
        where: {
          organizationId: organization.id,
          status: 'ACTIVE',
          user: {
            status: 'ACTIVE',
            roles: {
              some: {
                scopeType: 'ORGANIZATION',
                scopeId: organization.id,
                role: { code: 'ORG_ADMIN' },
              },
            },
          },
        },
        select: { user: { select: { name: true, email: true, phone: true } } },
      }),
    ]);

    res.json({
      organization: {
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        type: organization.type,
        inviteCode: organization.inviteCode,
        logoUrl: organization.logoUrl,
        contactEmail: organization.contactEmail,
        contactPhone: organization.contactPhone,
        facebookUrl: organization.facebookUrl,
        instagramUrl: organization.instagramUrl,
        whatsappNumber: organization.whatsappNumber,
        googleMapsUrl: organization.googleMapsUrl,
        address: organization.address,
        admin: adminMembership?.user ?? null,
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
      fitnessIndustryRelated = false,
      fitnessIndustryRole,
      eventId,
      competitionIds,
      competitionEntries,
      quantity = 1,
      emailVerificationId,
      couponCode,
    } = req.body;

    if (!['PARTICIPANT', 'VISITOR'].includes(role)) {
      throw new AppError('Self-registration role must be PARTICIPANT or VISITOR', 422);
    }
    if (!name || !String(name).trim() || !password || String(password).length < 8 || (!email && !phone)) {
      throw new AppError('Name, contact (email or phone), and an 8-character password are required', 422);
    }
    if (!eventId) throw new AppError('eventId is required', 422);
    if (typeof fitnessIndustryRelated !== 'boolean') throw new AppError('fitnessIndustryRelated must be a boolean', 422);
    const cleanFitnessRole = fitnessIndustryRole ? String(fitnessIndustryRole).toUpperCase() : null;
    if (fitnessIndustryRelated && !['GYM_OWNER', 'TRAINER', 'COACH', 'OTHER'].includes(cleanFitnessRole)) throw new AppError('fitnessIndustryRole is required and must be GYM_OWNER, TRAINER, COACH, or OTHER', 422);
    if (!fitnessIndustryRelated && fitnessIndustryRole) throw new AppError('fitnessIndustryRole requires fitnessIndustryRelated=true', 422);

    let verifiedEmail = null;
    if (email) {
      verifiedEmail = await EmailVerification.findUnique({ where: { id: String(emailVerificationId ?? '') } });
      if (!verifiedEmail || verifiedEmail.email !== String(email).trim().toLowerCase() || !verifiedEmail.verifiedAt || verifiedEmail.consumedAt || verifiedEmail.expiresAt <= new Date()) {
        throw new AppError('Email verification is required before registration and payment', 422);
      }
    }

    const cleanUsername = normalizeUsername(username);
    if (!cleanUsername) throw new AppError('Unique username is required', 422);
    const cleanAge = parseAge(age, { required: true });
    const cleanWeight = parseWeight(weight, { required: true });
    const cleanAvatar = parseAvatarUrl(avatarUrl);
    const cleanBio = parseBio(bio);

    if (await User.findUnique({ where: { username: cleanUsername }, select: { id: true } })) {
      throw new AppError('Username is already taken', 409);
    }
    if (email && await User.findFirst({ where: { email: String(email).trim().toLowerCase() }, select: { id: true } })) {
      throw new AppError('Email is already registered', 409);
    }
    if (phone && await User.findFirst({ where: { phone: String(phone).trim() }, select: { id: true } })) {
      throw new AppError('Phone number is already registered', 409);
    }

    const [event, eventOrganization] = await Promise.all([
      Event.findUnique({ where: { id: eventId } }),
      EventOrganization.findFirst({ where: { eventId, organizationId: organization.id, status: 'APPROVED' } }),
    ]);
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
        now <= event.startAt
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
      const competitionById = new Map(competitions.map((c) => [c.id, c]));
      normalizedEntries = [];
      for (const entry of rawEntries) {
        const resolvedCat = await resolveCategoryForWeight({
          competitionId: entry.competitionId,
          competitionName: competitionById.get(entry.competitionId)?.name,
          requestedCategoryId: entry.categoryId ?? null,
          weight: cleanWeight,
        });
        normalizedEntries.push({ ...entry, categoryId: resolvedCat?.id ?? null });
      }
      resolvedEntryPrices = await resolveCompetitionEntryPrices({ eventId, entries: normalizedEntries });
    } else {
      ticketQty = Number(quantity);
      if (!Number.isInteger(ticketQty) || ticketQty < 1 || ticketQty > 20) {
        throw new AppError('quantity must be a whole number between 1 and 20', 422);
      }
      ticketPricing = await resolveEventPrice({ eventId, chargeType: 'TICKET' });
    }

    // Keep the account-less order and registration payload until payment capture.
    // The legacy creation block below is intentionally unreachable and is kept
    // temporarily as a migration aid for deployments that still have old mocks.
    const intentId = crypto.randomUUID();
    const total = role === 'PARTICIPANT'
      ? resolvedEntryPrices.reduce((sum, pricing) => sum + pricing.amount, 0)
      : ticketPricing.amount * ticketQty;
    const currency = role === 'PARTICIPANT' ? (resolvedEntryPrices[0]?.currency ?? 'INR') : ticketPricing.currency;
    const coupon = await applyDiscountCoupon({ couponCode, organizationId: organization.id, subtotal: total, currency });
    const pendingResult = await prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          orderNo: refNo('ORD'),
          userId: null,
          eventId,
          subtotal: total,
          discount: coupon.discount,
          couponCode: coupon.couponCode,
          total: coupon.subtotal + calculateGstAmount(coupon.subtotal),
          currency,
          metadata: { registrationIntentId: intentId, organizationId: organization.id, eventOrganizationId: eventOrganization.id },
        },
      });
      const intent = await tx.registrationIntent.create({
        data: {
          id: intentId,
          role,
          organizationId: organization.id,
          eventId,
          eventOrganizationId: eventOrganization.id,
          orderId: order.id,
          name: String(name).trim(),
          username: cleanUsername,
          email: email ? String(email).toLowerCase().trim() : null,
          phone: phone ? String(phone).trim() : null,
          passwordHash,
          age: cleanAge,
          weight: cleanWeight,
          avatarUrl: cleanAvatar,
          bio: cleanBio,
          fitnessIndustryRole: cleanFitnessRole,
          quantity: ticketQty,
          emailVerificationId: verifiedEmail?.id ?? null,
          competitionEntries: role === 'PARTICIPANT'
            ? normalizedEntries.map((entry, index) => ({
              ...entry,
              entryFee: resolvedEntryPrices[index].amount,
              currency: resolvedEntryPrices[index].currency,
            }))
            : undefined,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });
      const items = [];
      if (role === 'PARTICIPANT') {
        for (let i = 0; i < normalizedEntries.length; i++) {
          items.push(await tx.orderItem.create({
            data: {
              orderId: order.id, eventId, type: 'COMPETITION_ENTRY', description: 'Competition entry',
              quantity: 1, unitAmount: resolvedEntryPrices[i].amount, totalAmount: resolvedEntryPrices[i].amount,
              currency: resolvedEntryPrices[i].currency,
            },
          }));
        }
      } else {
        for (let i = 0; i < ticketQty; i++) {
          items.push(await tx.orderItem.create({
            data: {
              orderId: order.id, eventId, type: 'TICKET', description: `${event.name} â€” Visitor Ticket`,
              quantity: 1, unitAmount: ticketPricing.amount, totalAmount: ticketPricing.amount, currency: ticketPricing.currency,
            },
          }));
        }
      }
      return { intent, order, items };
    });
    const registrationToken = signRegistrationToken(pendingResult.intent);
    return res.status(201).json({
      user: {
        name: pendingResult.intent.name,
        username: pendingResult.intent.username,
        email: pendingResult.intent.email,
        phone: pendingResult.intent.phone,
        age: pendingResult.intent.age,
        weight: pendingResult.intent.weight,
      },
      registrationToken,
      // Backwards-compatible alias; this is a checkout token, not an account token.
      token: registrationToken,
      membership: null,
      participant: null,
      organization: { id: organization.id, name: organization.name, slug: organization.slug, inviteCode: organization.inviteCode },
      eventOrganization,
      registration: null,
      competitionEntries: [],
      order: pendingResult.order,
      items: pendingResult.items,
    });

    /* Legacy account-first implementation retained only in source history.
      if (verifiedEmail) {
        const consumed = await tx.emailVerification.updateMany({
          where: { id: verifiedEmail.id, email: String(email).trim().toLowerCase(), verifiedAt: { not: null }, consumedAt: null, expiresAt: { gt: new Date() } },
          data: { consumedAt: new Date() },
        });
        if (consumed.count !== 1) throw new AppError('Email verification is required before registration and payment', 422);
      }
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
              registeredWeight: cleanWeight,
              weighInStatus: 'PENDING',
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
            total: total + calculateGstAmount(total),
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
          total: total + calculateGstAmount(total),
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

    void notifyOnboarding(txResult.user, role).catch((error) => console.error('[notifications] onboarding failed:', error));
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
    */
  } catch (error) { next(error); }
});

// Unified self/referral signup: create the account and its event entry only after checkout capture.
publicRouter.post('/coupons/validate', async (req, res, next) => {
  try {
    const code = String(req.body.couponCode ?? '').trim().toUpperCase();
    const source = String(req.body.registrationSource ?? 'SELF').toUpperCase();
    const gymCode = req.body.gymCode;
    const currency = String(req.body.currency ?? 'INR').toUpperCase();
    const subtotal = Number(req.body.subtotal ?? 0);
    if (!code) throw new AppError('Enter a coupon code to check', 422);
    if (!['SELF', 'GYM', 'USER_REFERRAL'].includes(source)) throw new AppError('Invalid registration source', 422);
    if (source === 'GYM' && !gymCode) throw new AppError('Gym referral code is required', 422);
    if (!Number.isFinite(subtotal) || subtotal < 0) throw new AppError('A valid subtotal is required to check this coupon', 422);

    const organization = source === 'GYM' ? await findActiveOrganizationByCodeOrSlug(gymCode) : null;
    const coupon = await applyDiscountCoupon({
      couponCode: code,
      organizationId: organization?.id ?? null,
      subtotal,
      currency,
    });
    const payableTotal = coupon.subtotal + calculateGstAmount(coupon.subtotal);
    if (env.paymentProvider === 'RAZORPAY' && Math.round(payableTotal * 100) < 100) {
      throw new AppError('The amount after discount must be at least INR 1.00 for Razorpay checkout', 422);
    }
    res.json({ valid: true, couponCode: coupon.couponCode, discount: coupon.discount, payableTotal, currency });
  } catch (error) { next(error); }
});
// Unified self/referral signup: create the account and its event entry only after checkout capture.
publicRouter.post('/registrations', async (req, res, next) => {
  try {
    const {
      role = 'PARTICIPANT', name, username, email, phone, password, age, weight, avatarUrl, bio,
      registrationSource = 'SELF', gymCode, referralCode, eventId, competitionIds, quantity = 1,
      emailVerificationId, fitnessIndustryRelated = false, fitnessIndustryRole, couponCode,
    } = req.body;
    const source = String(registrationSource).toUpperCase();
    if (!['PARTICIPANT', 'VISITOR'].includes(role)) throw new AppError('Role must be PARTICIPANT or VISITOR', 422);
    if (!['SELF', 'GYM', 'USER_REFERRAL'].includes(source)) throw new AppError('Invalid registration source', 422);
    if (!name || !String(name).trim() || !password || String(password).length < 8 || (!email && !phone)) {
      throw new AppError('Name, contact (email or phone), and an 8-character password are required', 422);
    }
    if (!eventId) throw new AppError('Select an event before continuing', 422);
    if (source === 'GYM' && !gymCode) throw new AppError('Gym referral code is required', 422);
    if (source !== 'GYM' && gymCode) throw new AppError('Gym code is only valid for gym referrals', 422);
    if (source === 'USER_REFERRAL' && !referralCode) throw new AppError('User referral code is required', 422);
    if (typeof fitnessIndustryRelated !== 'boolean') throw new AppError('fitnessIndustryRelated must be a boolean', 422);
    const cleanFitnessRole = fitnessIndustryRole ? String(fitnessIndustryRole).toUpperCase() : null;
    if (fitnessIndustryRelated && !['GYM_OWNER', 'TRAINER', 'COACH', 'OTHER'].includes(cleanFitnessRole)) throw new AppError('A valid fitness-industry role is required', 422);
    if (!fitnessIndustryRelated && fitnessIndustryRole) throw new AppError('fitnessIndustryRole requires fitnessIndustryRelated=true', 422);
    if (source !== 'USER_REFERRAL' && referralCode) throw new AppError('User referral code is only valid for user referrals', 422);

    const cleanUsername = normalizeUsername(username);
    if (!cleanUsername) throw new AppError('Unique username is required', 422);
    const cleanAge = parseAge(age, { required: true });
    const cleanWeight = parseWeight(weight, { required: true });
    const cleanAvatar = parseAvatarUrl(avatarUrl);
    const cleanBio = parseBio(bio);
    const normalizedEmail = email ? String(email).trim().toLowerCase() : null;
    const normalizedPhone = phone ? String(phone).trim() : null;

    if (email) {
      const verification = await EmailVerification.findUnique({ where: { id: String(emailVerificationId ?? '') } });
      if (!verification || verification.email !== normalizedEmail || !verification.verifiedAt || verification.consumedAt || verification.expiresAt <= new Date()) {
        throw new AppError('Email verification is required before registration and payment', 422);
      }
    }
    if (await User.findUnique({ where: { username: cleanUsername }, select: { id: true } })) throw new AppError('Username is already taken', 409);
    if (normalizedEmail && await User.findUnique({ where: { email: normalizedEmail }, select: { id: true } })) throw new AppError('Email is already registered', 409);
    if (normalizedPhone && await User.findUnique({ where: { phone: normalizedPhone }, select: { id: true } })) throw new AppError('Phone number is already registered', 409);
    const activeIntent = await RegistrationIntent.findFirst({ where: { username: cleanUsername, status: 'PENDING', expiresAt: { gt: new Date() } }, select: { id: true } });
    if (activeIntent) throw new AppError('Username is already reserved by a pending checkout', 409);

    const organization = source === 'GYM' ? await findActiveOrganizationByCodeOrSlug(gymCode) : null;
    const referrer = source === 'USER_REFERRAL'
      ? await User.findFirst({ where: { referralCode: String(referralCode).trim().toUpperCase(), status: 'ACTIVE' }, select: { id: true } })
      : null;
    if (source === 'USER_REFERRAL' && !referrer) throw new AppError('Active user not found for this referral code', 404);

    const event = await Event.findUnique({ where: { id: eventId }, include: { competitions: { where: { status: { not: 'CANCELLED' } } } } });
    if (!event || !['PUBLISHED', 'LIVE'].includes(event.status)) throw new AppError('Event is not open for registration', 422);
    let eventOrganization = null;
    if (organization) {
      eventOrganization = await EventOrganization.findFirst({ where: { eventId, organizationId: organization.id, status: 'APPROVED' } });
      if (!eventOrganization) throw new AppError('This organization is not approved for the selected event', 422);
    }

    const cleanRole = String(role).toUpperCase();
    let competitionEntries = [];
    let prices = [];
    let ticketPricing = null;
    let ticketQuantity = 1;
    if (cleanRole === 'PARTICIPANT') {
      const now = new Date();
      if (!event.registrationStart || !event.registrationEnd || now < event.registrationStart || now > event.registrationEnd || now <= event.startAt) {
        throw new AppError('Participant registration is closed', 422);
      }
      if (!Array.isArray(competitionIds) || !competitionIds.length) throw new AppError('Select at least one competition to register', 422);
      const uniqueIds = new Set(competitionIds.map(String));
      if (uniqueIds.size !== competitionIds.length) throw new AppError('Each competition can be selected only once', 422);
      const competitions = await Competition.findMany({ where: { id: { in: [...uniqueIds] }, eventId, status: { not: 'CANCELLED' } } });
      if (competitions.length !== uniqueIds.size) throw new AppError('One or more competitions are unavailable for this event', 422);
      const competitionById = new Map(competitions.map((competition) => [competition.id, competition]));
      for (const competitionId of uniqueIds) {
        const resolvedCategory = await resolveCategoryForWeight({ competitionId, competitionName: competitionById.get(competitionId)?.name, weight: cleanWeight });
        competitionEntries.push({ competitionId, categoryId: resolvedCategory?.id ?? null });
      }
      prices = await resolveCompetitionEntryPrices({ eventId, entries: competitionEntries });
    } else {
      ticketQuantity = Number(quantity);
      if (!Number.isInteger(ticketQuantity) || ticketQuantity < 1 || ticketQuantity > 20) throw new AppError('Ticket quantity must be between 1 and 20', 422);
      ticketPricing = await resolveEventPrice({ eventId, chargeType: 'TICKET' });
    }

    const total = cleanRole === 'PARTICIPANT' ? prices.reduce((sum, price) => sum + price.amount, 0) : ticketPricing.amount * ticketQuantity;
    const currency = cleanRole === 'PARTICIPANT' ? prices[0]?.currency ?? 'INR' : ticketPricing.currency;
    const coupon = await applyDiscountCoupon({
      couponCode,
      organizationId: source === 'GYM' ? organization?.id ?? null : null,
      subtotal: total,
      currency,
    });
    const payableTotal = coupon.subtotal + calculateGstAmount(coupon.subtotal);
    if (env.paymentProvider === 'RAZORPAY' && Math.round(payableTotal * 100) < 100) {
      throw new AppError('The amount after discount must be at least INR 1.00 for Razorpay checkout', 422);
    }
    const passwordHash = await bcrypt.hash(String(password), 12);
    const intentId = crypto.randomUUID();
    const pending = await prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          orderNo: refNo('ORD'), userId: null, eventId, subtotal: total, discount: coupon.discount, couponCode: coupon.couponCode,
          total: coupon.subtotal + calculateGstAmount(coupon.subtotal), currency,
          metadata: { registrationIntentId: intentId, ...(organization ? { organizationId: organization.id } : {}), ...(eventOrganization ? { eventOrganizationId: eventOrganization.id } : {}) },
        },
      });
      const intent = await tx.registrationIntent.create({
        data: {
          id: intentId, role: cleanRole, organizationId: organization?.id ?? null, eventId,
          eventOrganizationId: eventOrganization?.id ?? null, orderId: order.id, name: String(name).trim(),
          username: cleanUsername, email: normalizedEmail, phone: normalizedPhone, passwordHash,
          age: cleanAge, weight: cleanWeight, avatarUrl: cleanAvatar, bio: cleanBio, fitnessIndustryRole: cleanFitnessRole,
          registrationSource: source, referredByUserId: referrer?.id ?? null,
          quantity: ticketQuantity, emailVerificationId: emailVerificationId ?? null,
          competitionEntries: cleanRole === 'PARTICIPANT' ? competitionEntries.map((entry, index) => ({ ...entry, entryFee: prices[index].amount, currency: prices[index].currency })) : undefined,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });
      const items = [];
      if (cleanRole === 'PARTICIPANT') {
        for (let i = 0; i < competitionEntries.length; i++) {
          items.push(await tx.orderItem.create({ data: { orderId: order.id, eventId, type: 'COMPETITION_ENTRY', description: 'Competition entry', quantity: 1, unitAmount: prices[i].amount, totalAmount: prices[i].amount, currency: prices[i].currency } }));
        }
      } else {
        for (let i = 0; i < ticketQuantity; i++) {
          items.push(await tx.orderItem.create({ data: { orderId: order.id, eventId, type: 'TICKET', description: `${event.name} � Visitor Ticket`, quantity: 1, unitAmount: ticketPricing.amount, totalAmount: ticketPricing.amount, currency: ticketPricing.currency } }));
        }
      }
      return { intent, order, items };
    });
    const registrationToken = signRegistrationToken(pending.intent);
    res.status(201).json({
      user: { name: pending.intent.name, username: pending.intent.username, email: pending.intent.email, phone: pending.intent.phone, age: pending.intent.age, weight: pending.intent.weight },
      registrationToken, token: registrationToken, membership: null, participant: null,
      organization: organization ? { id: organization.id, name: organization.name, slug: organization.slug, inviteCode: organization.inviteCode } : null,
      eventOrganization, registration: null, competitionEntries: [], order: pending.order, items: pending.items,
    });
  } catch (error) { next(error); }
});
