import { Router } from 'express';
import crypto from 'node:crypto';
import {
  AuditLog, Competition, Event, EventOrganization, EventRegistration, Participant, RegistrationCompetition,
} from '../../models/index.js';
import { requireAuth, hasRole } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';
import { resolveEventPrice } from '../../shared/pricing.js';

export const registrationRouter = Router({ mergeParams: true });
const registrationNo = () => `REG-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
const hasExactRole = (req, code, scopeType, scopeId) =>
  req.roles.some(
    (a) => a.role.code === code && a.scopeType === scopeType && String(a.scopeId) === String(scopeId),
  );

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
    if (adminOverride && !hasExactRole(req, 'EVENT_ADMIN', 'EVENT', event.id))
      throw new AppError('Only the assigned event admin may override registration', 403);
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

    const participant = await Participant.findFirst({ where: { id: registration.participantId, userId: req.user.id } });
    if (!participant && !hasRole(req, 'EVENT_ADMIN', 'EVENT', req.params.eventId) && !hasRole(req, 'OWNER'))
      throw new AppError('Insufficient permission', 403);

    const competition = await Competition.findFirst({
      where: { id: req.body.competitionId, eventId: req.params.eventId, status: { not: 'CANCELLED' } },
    });
    if (!competition) throw new AppError('Competition not found or unavailable', 404);

    if (req.body.categoryId) {
      const { Category } = await import('../../models/index.js');
      const catExists = await Category.findFirst({ where: { id: req.body.categoryId, competitionId: competition.id } });
      if (!catExists) throw new AppError('Category does not belong to competition', 422);
    }

    const entryCount = await RegistrationCompetition.count({ where: { eventRegistrationId: registration.id } });
    const pricing = await resolveEventPrice({
      eventId: req.params.eventId,
      competitionId: competition.id,
      categoryId: req.body.categoryId,
      chargeType: entryCount === 0 ? 'EVENT_REGISTRATION' : 'COMPETITION_ENTRY',
    });
    res.status(201).json(await RegistrationCompetition.create({
      data: {
        eventRegistrationId: registration.id,
        competitionId: competition.id,
        categoryId: req.body.categoryId ?? null,
        entryFee: pricing.amount,
        currency: pricing.currency,
      },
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
    res.json(await EventRegistration.update({ where: { id: registration.id }, data }));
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
