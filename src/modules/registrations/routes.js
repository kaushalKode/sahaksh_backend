import { Router } from 'express';
import crypto from 'node:crypto';
import {
  AuditLog, Competition, Event, EventOrganization, EventRegistration, Participant,
  RegistrationCompetition, User, prisma,
} from '../../models/index.js';
import { requireAuth, hasRole } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';
import { resolveEventPrice } from '../../shared/pricing.js';
import { resolveCategoryForWeight } from '../../shared/categories.js';
import { parseWeight } from '../../shared/users.js';
import { notifyRegistrationStatus } from '../../services/notifications.js';

export const registrationRouter = Router({ mergeParams: true });
const registrationNo = () => `REG-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
const hasExactRole = (req, code, scopeType, scopeId) =>
  req.roles.some(
    (a) => a.role.code === code && a.scopeType === scopeType && String(a.scopeId) === String(scopeId),
  ) && (code !== 'EVENT_ADMIN' || hasRole(req, code, scopeType, scopeId));

async function createRegistration(req, res, next, adminOverride) {
  try {
    const event = await Event.findUnique({ where: { id: req.params.eventId } });
    if (!event) throw new AppError('Event not found', 404);

    const participant = adminOverride
      ? await Participant.findUnique({ where: { id: req.body.participantId } })
      : await Participant.findUnique({ where: { userId: req.user.id } });
    if (!participant) throw new AppError('Participant profile not found', 404);

    if (!adminOverride && !req.roles.some((a) => a.role.code === 'PARTICIPANT'))
      throw new AppError('Only participant accounts may register for an event', 403);

    const now = new Date();
    const outsideNormalWindow =
      !event.registrationStart || !event.registrationEnd ||
      now < event.registrationStart || now > event.registrationEnd || now >= event.startAt;
    if (outsideNormalWindow && !adminOverride) throw new AppError('Participant registration is closed', 422);
    if (adminOverride && !hasExactRole(req, 'EVENT_ADMIN', 'EVENT', event.id) && !hasRole(req, 'OWNER'))
      throw new AppError('Only the Owner or assigned event admin may override registration', 403);
    if (adminOverride && !req.body.overrideReason) throw new AppError('An override reason is required', 422);

    const eventOrganization = await EventOrganization.findFirst({
      where: { id: req.body.eventOrganizationId, eventId: event.id, status: 'APPROVED' },
    });
    if (!eventOrganization) throw new AppError('Approved event organization not found', 422);

    const registration = await EventRegistration.create({
      data: {
        eventId: event.id,
        participantId: participant.id,
        eventOrganizationId: eventOrganization.id,
        registrationNo: registrationNo(),
        registeredBy: req.user.id,
        isAdminOverride: adminOverride,
        overrideReason: adminOverride ? req.body.overrideReason : undefined,
        status: 'PENDING',
      },
    });
    if (adminOverride) {
      await AuditLog.create({
        data: {
          actorUserId: req.user.id,
          entityType: 'EventRegistration',
          entityId: registration.id,
          action: 'ADMIN_REGISTRATION_OVERRIDE',
          reason: req.body.overrideReason,
          afterJson: registration,
        },
      });
    }
    res.status(201).json(registration);
  } catch (error) { next(error); }
}

registrationRouter.post('/', requireAuth, (req, res, next) => createRegistration(req, res, next, false));
registrationRouter.post('/admin-override', requireAuth, (req, res, next) => createRegistration(req, res, next, true));

registrationRouter.post('/:registrationId/competitions', requireAuth, async (req, res, next) => {
  try {
    const registration = await EventRegistration.findFirst({
      where: { id: req.params.registrationId, eventId: req.params.eventId },
    });
    if (!registration) throw new AppError('Event registration not found', 404);

    const participantProfile = await Participant.findUnique({
      where: { id: registration.participantId },
      include: { user: { select: { id: true, weight: true } } },
    });
    const isSelf = participantProfile?.userId === req.user.id;
    if (!isSelf && !hasRole(req, 'EVENT_ADMIN', 'EVENT', req.params.eventId) && !hasRole(req, 'OWNER'))
      throw new AppError('Insufficient permission', 403);

    const competition = await Competition.findFirst({
      where: { id: req.body.competitionId, eventId: req.params.eventId, status: { not: 'CANCELLED' } },
    });
    if (!competition) throw new AppError('Competition not found or unavailable', 404);

    const explicitWeight = req.body.weight !== undefined ? parseWeight(req.body.weight, { required: true }) : undefined;
    const effectiveWeight = explicitWeight ?? participantProfile?.weight ?? participantProfile?.user?.weight ?? null;

    const resolvedCategory = await resolveCategoryForWeight({
      competitionId: competition.id,
      competitionName: competition.name,
      requestedCategoryId: req.body.categoryId ?? null,
      weight: effectiveWeight,
    });
    const resolvedCategoryId = resolvedCategory?.id ?? null;

    if (explicitWeight !== undefined && participantProfile) {
      await Participant.update({ where: { id: participantProfile.id }, data: { weight: explicitWeight } });
      await User.update({ where: { id: participantProfile.userId }, data: { weight: explicitWeight } });
    }

    const entryCount = await RegistrationCompetition.count({ where: { eventRegistrationId: registration.id } });
    const pricing = await resolveEventPrice({
      eventId: req.params.eventId,
      competitionId: competition.id,
      categoryId: resolvedCategoryId,
      chargeType: entryCount === 0 ? 'EVENT_REGISTRATION' : 'COMPETITION_ENTRY',
    });
    res.status(201).json(await RegistrationCompetition.create({
      data: {
        eventRegistrationId: registration.id,
        competitionId: competition.id,
        categoryId: resolvedCategoryId,
        entryFee: pricing.amount,
        currency: pricing.currency,
        registeredWeight: effectiveWeight,
        weighInStatus: 'PENDING',
      },
      include: { category: true, competition: true },
    }));
  } catch (error) { next(error); }
});

async function canManageRegistration(req, registration) {
  const participant = await Participant.findFirst({ where: { id: registration.participantId, userId: req.user.id } });
  return Boolean(participant) || hasRole(req, 'EVENT_ADMIN', 'EVENT', registration.eventId) || hasRole(req, 'OWNER');
}

registrationRouter.get('/:registrationId', requireAuth, async (req, res, next) => {
  try {
    const registration = await EventRegistration.findFirst({
      where: { id: req.params.registrationId, eventId: req.params.eventId },
      include: { participant: true, eventOrganization: true },
    });
    if (!registration) throw new AppError('Event registration not found', 404);
    if (!(await canManageRegistration(req, registration))) throw new AppError('Insufficient permission', 403);
    res.json(registration);
  } catch (error) { next(error); }
});

registrationRouter.patch('/:registrationId', requireAuth, async (req, res, next) => {
  try {
    const registration = await EventRegistration.findFirst({
      where: { id: req.params.registrationId, eventId: req.params.eventId },
    });
    if (!registration) throw new AppError('Event registration not found', 404);
    if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', registration.eventId) && !hasRole(req, 'OWNER'))
      throw new AppError('Insufficient permission', 403);
    const allowed = ['status', 'eventOrganizationId'];
    const data = Object.fromEntries(Object.entries(req.body).filter(([key]) => allowed.includes(key)));
    if (data.eventOrganizationId) {
      const eoExists = await EventOrganization.findFirst({
        where: { id: data.eventOrganizationId, eventId: registration.eventId, status: 'APPROVED' },
      });
      if (!eoExists) throw new AppError('Approved event organization not found', 422);
    }
    const updated = await EventRegistration.update({ where: { id: registration.id }, data });
    if (data.status && data.status !== registration.status) {
      void notifyRegistrationStatus(updated.id, updated.status).catch((error) => console.error('[notifications] registration status failed:', error));
    }
    res.json(updated);
  } catch (error) { next(error); }
});

registrationRouter.get('/:registrationId/competitions', requireAuth, async (req, res, next) => {
  try {
    const registration = await EventRegistration.findFirst({
      where: { id: req.params.registrationId, eventId: req.params.eventId },
    });
    if (!registration) throw new AppError('Event registration not found', 404);
    if (!(await canManageRegistration(req, registration))) throw new AppError('Insufficient permission', 403);
    res.json(await RegistrationCompetition.findMany({
      where: { eventRegistrationId: registration.id },
      include: { competition: true, category: true },
    }));
  } catch (error) { next(error); }
});

registrationRouter.delete('/:registrationId/competitions/:registrationCompetitionId', requireAuth, async (req, res, next) => {
  try {
    const registration = await EventRegistration.findFirst({
      where: { id: req.params.registrationId, eventId: req.params.eventId },
    });
    if (!registration) throw new AppError('Event registration not found', 404);
    if (!(await canManageRegistration(req, registration))) throw new AppError('Insufficient permission', 403);
    const entry = await RegistrationCompetition.findFirst({
      where: { id: req.params.registrationCompetitionId, eventRegistrationId: registration.id },
    });
    if (!entry) throw new AppError('Competition entry not found', 404);
    if (entry.status === 'CONFIRMED')
      throw new AppError('Confirmed competition entries must be cancelled through the refund workflow', 422);
    await RegistrationCompetition.delete({ where: { id: entry.id } });
    res.status(204).send();
  } catch (error) { next(error); }
});

async function finalizeEntryWeighIn({ actorUserId, entry, weighInWeight, requestedCategoryId, overrideCategory, notes }) {
  const resolvedCategory = await resolveCategoryForWeight({
    competitionId: entry.competitionId,
    competitionName: entry.competition?.name,
    requestedCategoryId: requestedCategoryId ?? null,
    weight: weighInWeight,
    allowOutOfRange: Boolean(overrideCategory),
  });
  const beforeJson = {
    categoryId: entry.categoryId,
    registeredWeight: entry.registeredWeight,
    weighInWeight: entry.weighInWeight,
    weighInStatus: entry.weighInStatus,
  };
  const updated = await RegistrationCompetition.update({
    where: { id: entry.id },
    data: {
      categoryId: resolvedCategory?.id ?? entry.categoryId ?? null,
      weighInWeight,
      weighInStatus: 'FINALIZED',
      weighedInBy: actorUserId,
      weighedInAt: new Date(),
      weighInNotes: notes ? String(notes).trim() : null,
    },
    include: { category: true, competition: { select: { id: true, name: true, slug: true } } },
  });
  await AuditLog.create({
    data: {
      actorUserId,
      entityType: 'RegistrationCompetition',
      entityId: entry.id,
      action: 'WEIGH_IN_FINALIZED',
      reason: notes ? String(notes).trim() : undefined,
      beforeJson,
      afterJson: {
        categoryId: updated.categoryId,
        weighInWeight: updated.weighInWeight,
        weighInStatus: updated.weighInStatus,
      },
    },
  });
  return updated;
}

registrationRouter.post('/:registrationId/weigh-in', requireAuth, async (req, res, next) => {
  try {
    if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', req.params.eventId) && !hasRole(req, 'OWNER'))
      throw new AppError('Only Owner or assigned Event Admin may finalize weigh-in', 403);

    const weighInWeight = parseWeight(req.body.weighInWeight, { required: true });
    const { categoryOverrides = {}, overrideCategory = false, notes } = req.body;
    const registration = await EventRegistration.findFirst({
      where: { id: req.params.registrationId, eventId: req.params.eventId },
    });
    if (!registration) throw new AppError('Event registration not found', 404);

    const entries = await RegistrationCompetition.findMany({
      where: { eventRegistrationId: registration.id, status: { in: ['PENDING', 'CONFIRMED'] } },
      include: { competition: { select: { id: true, name: true } } },
    });
    if (!entries.length) throw new AppError('No active competition entries found for registration', 422);

    const updatedEntries = [];
    for (const entry of entries) {
      const updated = await finalizeEntryWeighIn({
        actorUserId: req.user.id,
        entry,
        weighInWeight,
        requestedCategoryId: categoryOverrides?.[entry.id] ?? null,
        overrideCategory,
        notes,
      });
      updatedEntries.push(updated);
    }

    res.json({
      registrationId: registration.id,
      weighInWeight,
      weighInStatus: 'FINALIZED',
      entries: updatedEntries,
    });
  } catch (error) { next(error); }
});

registrationRouter.post('/:registrationId/competitions/:registrationCompetitionId/weigh-in', requireAuth, async (req, res, next) => {
  try {
    if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', req.params.eventId) && !hasRole(req, 'OWNER'))
      throw new AppError('Only Owner or assigned Event Admin may finalize weigh-in', 403);

    const weighInWeight = parseWeight(req.body.weighInWeight, { required: true });
    const registration = await EventRegistration.findFirst({
      where: { id: req.params.registrationId, eventId: req.params.eventId },
    });
    if (!registration) throw new AppError('Event registration not found', 404);

    const entry = await RegistrationCompetition.findFirst({
      where: { id: req.params.registrationCompetitionId, eventRegistrationId: registration.id },
      include: { competition: { select: { id: true, name: true } } },
    });
    if (!entry) throw new AppError('Competition entry not found', 404);
    if (!['PENDING', 'CONFIRMED'].includes(entry.status))
      throw new AppError('Only active competition entries can be weighed in', 422);

    const updated = await finalizeEntryWeighIn({
      actorUserId: req.user.id,
      entry,
      weighInWeight,
      requestedCategoryId: req.body.categoryId ?? null,
      overrideCategory: Boolean(req.body.overrideCategory),
      notes: req.body.notes,
    });
    res.json(updated);
  } catch (error) { next(error); }
});
