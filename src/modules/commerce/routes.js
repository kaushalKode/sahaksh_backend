import { Router } from 'express';
import crypto from 'node:crypto';
import {
  AuditLog, Commission, Competition, Event, EventOrganization, EventRegistration,
  Order, OrderItem, Payment, Refund, RegistrationCompetition,
} from '../../models/index.js';
import { allowRoles, hasRole, requireAuth } from '../../shared/auth.js';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';

export const commerceRouter = Router();
const refNo = (prefix) => `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

async function capturePayment(order, { provider, providerPaymentId }) {
  if (order.status !== 'PENDING') throw new AppError('Only pending orders can be recorded as paid', 422);
  const payment = await Payment.create({
    data: { orderId: order.id, provider, providerPaymentId, amount: order.total, currency: order.currency, status: 'CAPTURED', verifiedAt: new Date() },
  });
  const items = await OrderItem.findMany({ where: { orderId: order.id, type: 'COMPETITION_ENTRY', status: 'ACTIVE' } });
  const entryIds = items.map((item) => item.registrationCompetitionId).filter(Boolean);
  await RegistrationCompetition.updateMany({ where: { id: { in: entryIds } }, data: { status: 'CONFIRMED' } });
  const entries = await RegistrationCompetition.findMany({ where: { id: { in: entryIds } } });
  const registrationIds = [...new Set(entries.map((e) => e.eventRegistrationId))];
  const registrations = await EventRegistration.findMany({ where: { id: { in: registrationIds } } });
  for (const registration of registrations) {
    const eventOrganization = await EventOrganization.findUnique({ where: { id: registration.eventOrganizationId } });
    if (!eventOrganization || eventOrganization.status !== 'APPROVED') continue;
    const existing = await Commission.findFirst({
      where: { eventOrganizationId: eventOrganization.id, participantId: registration.participantId, status: { not: 'REVERSED' } },
    });
    if (existing) continue;
    const grossAmount = items
      .filter((item) => item.participantId === registration.participantId)
      .reduce((sum, item) => sum + item.totalAmount, 0);
    const commissionAmount = eventOrganization.commissionParticipantAmount;
    await Commission.create({
      data: {
        eventOrganizationId: eventOrganization.id,
        orderId: order.id,
        participantId: registration.participantId,
        grossAmount,
        commissionType: 'PARTICIPANT',
        commissionUnitAmount: commissionAmount,
        commissionAmount,
        netAmount: Math.max(0, grossAmount - commissionAmount),
        status: 'PENDING',
      },
    });
  }
  await EventRegistration.updateMany({
    where: { id: { in: registrations.map((r) => r.id) }, status: 'PENDING' },
    data: { status: 'CONFIRMED' },
  });
  await Order.update({ where: { id: order.id }, data: { status: 'PAID' } });
  return payment;
}

commerceRouter.post('/orders', requireAuth, async (req, res, next) => {
  try {
    const { eventId, registrationCompetitionIds } = req.body;
    const items = registrationCompetitionIds;
    if (!Array.isArray(items) || !items.length) throw new AppError('Order needs at least one item', 422);
    const entries = await RegistrationCompetition.findMany({
      where: { id: { in: items } },
      include: { eventRegistration: true },
    });
    if (entries.length !== items.length || entries.some((e) => e.eventRegistration.eventId !== eventId))
      throw new AppError('Invalid competition entries', 422);
    const ownedRegistrationIds = entries.map((e) => e.eventRegistrationId);
    const owned = await EventRegistration.findMany({
      where: { id: { in: ownedRegistrationIds } },
      include: { participant: true },
    });
    if (owned.some((r) => r.participant.userId !== req.user.id))
      throw new AppError("Cannot order another participant's entry", 403);
    const total = entries.reduce((sum, e) => sum + e.entryFee, 0);
    const currencies = [...new Set(entries.map((e) => e.currency))];
    if (currencies.length !== 1) throw new AppError('All competition entries in an order must have the same currency', 422);
    const currency = currencies[0];
    const order = await Order.create({ data: { orderNo: refNo('ORD'), userId: req.user.id, eventId, subtotal: total, total, currency } });
    const orderItems = await Promise.all(entries.map((entry) =>
      OrderItem.create({
        data: {
          orderId: order.id,
          eventId,
          participantId: entry.eventRegistration.participantId,
          registrationCompetitionId: entry.id,
          type: 'COMPETITION_ENTRY',
          description: 'Competition entry',
          quantity: 1,
          unitAmount: entry.entryFee,
          totalAmount: entry.entryFee,
          currency,
        },
      }),
    ));
    res.status(201).json({ order, items: orderItems });
  } catch (error) { next(error); }
});

commerceRouter.post('/payments/record', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const order = await Order.findUnique({ where: { id: req.body.orderId } });
    if (!order) throw new AppError('Order not found', 404);
    if (Number(req.body.amount) !== order.total || req.body.currency !== order.currency)
      throw new AppError('Payment amount or currency does not match order', 422);
    res.status(201).json(await capturePayment(order, req.body));
  } catch (error) { next(error); }
});

commerceRouter.post('/payments/mock', requireAuth, async (req, res, next) => {
  try {
    if (!env.enableMockPayments || env.nodeEnv === 'production') throw new AppError('Mock payments are disabled', 404);
    const order = await Order.findUnique({ where: { id: req.body.orderId } });
    if (!order) throw new AppError('Order not found', 404);
    if (!hasRole(req, 'OWNER') && order.userId !== req.user.id)
      throw new AppError("Cannot pay another user's order", 403);
    const payment = await capturePayment(order, { provider: 'MOCK', providerPaymentId: `MOCK-${crypto.randomUUID()}` });
    res.status(201).json({ payment, mode: 'MOCK' });
  } catch (error) { next(error); }
});

commerceRouter.post('/refunds', requireAuth, async (req, res, next) => {
  try {
    const { orderId, orderItemId, refundType, reason, amount } = req.body;
    const [order, item] = await Promise.all([
      Order.findUnique({ where: { id: orderId } }),
      OrderItem.findUnique({ where: { id: orderItemId } }),
    ]);
    if (!order || !item || item.orderId !== order.id) throw new AppError('Order item not found for order', 404);
    const event = await Event.findUnique({ where: { id: order.eventId } });
    if (!event) throw new AppError('Event not found', 404);
    if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', event.id) && !hasRole(req, 'OWNER'))
      throw new AppError('Insufficient permission', 403);
    if (amount > item.totalAmount) throw new AppError('Refund exceeds item amount', 422);
    const { prisma } = await import('../../models/index.js');
    const alreadyRefunded = await prisma.$queryRaw`
      SELECT COALESCE(SUM(amount), 0) AS total FROM refunds
      WHERE orderItemId = ${item.id} AND status IN ('PENDING','APPROVED','PROCESSING','COMPLETED')`;
    if (amount + Number(alreadyRefunded[0].total) > item.totalAmount)
      throw new AppError('Refund total exceeds item amount', 422);
    if (item.type === 'TICKET' && refundType !== 'EVENT_CANCELLED')
      throw new AppError('Visitor tickets are refundable only when the event is cancelled', 422);
    if (item.type === 'COMPETITION_ENTRY' && !['PARTICIPANT_COMPETITION_CANCELLED', 'EVENT_CANCELLED'].includes(refundType))
      throw new AppError('Participant entries are refundable only for competition or event cancellation', 422);
    if (refundType === 'PARTICIPANT_COMPETITION_CANCELLED') {
      const entry = await RegistrationCompetition.findUnique({ where: { id: item.registrationCompetitionId } });
      const competition = entry && await Competition.findUnique({ where: { id: entry.competitionId } });
      if (!competition || competition.status !== 'CANCELLED') throw new AppError('Competition is not cancelled', 422);
    }
    if (refundType === 'EVENT_CANCELLED' && event.status !== 'CANCELLED')
      throw new AppError('Event is not cancelled', 422);
    const refund = await Refund.create({
      data: {
        refundNo: refNo('REF'), orderId, orderItemId, eventId: event.id, userId: order.userId,
        participantId: item.participantId ?? null, refundType, reason, amount,
        currency: order.currency, initiatedBy: req.user.id,
      },
    });
    res.status(201).json(refund);
  } catch (error) { next(error); }
});

commerceRouter.post('/refunds/:refundId/process', requireAuth, async (req, res, next) => {
  try {
    const existingRefund = await Refund.findUnique({ where: { id: req.params.refundId } });
    if (!existingRefund) throw new AppError('Refund not found', 404);
    if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', existingRefund.eventId) && !hasRole(req, 'OWNER'))
      throw new AppError('Insufficient permission', 403);
    if (!['PENDING', 'APPROVED'].includes(existingRefund.status))
      throw new AppError('Refund cannot be processed from its current status', 422);
    const beforeJson = { ...existingRefund };
    const refund = await Refund.update({
      where: { id: existingRefund.id },
      data: { status: 'COMPLETED', approvedBy: req.user.id, processedAt: new Date(), providerRef: req.body.providerRef },
    });
    await OrderItem.update({ where: { id: refund.orderItemId }, data: { status: 'REFUNDED' } });
    const refundedItem = await OrderItem.findUnique({ where: { id: refund.orderItemId } });
    const refundedEntry = refundedItem?.registrationCompetitionId
      ? await RegistrationCompetition.findUnique({ where: { id: refundedItem.registrationCompetitionId } })
      : null;
    const refundedRegistration = refundedEntry
      ? await EventRegistration.findUnique({ where: { id: refundedEntry.eventRegistrationId } })
      : null;
    const commission = refundedRegistration
      ? await Commission.findFirst({
          where: { eventOrganizationId: refundedRegistration.eventOrganizationId, participantId: refund.participantId, status: { not: 'REVERSED' } },
        })
      : null;
    if (commission) {
      const remainingEntries = await OrderItem.count({
        where: { eventId: refund.eventId, participantId: refund.participantId, type: 'COMPETITION_ENTRY', status: 'ACTIVE' },
      });
      if (!remainingEntries) {
        await Commission.create({
          data: {
            eventOrganizationId: commission.eventOrganizationId,
            orderId: commission.orderId,
            participantId: commission.participantId,
            grossAmount: commission.grossAmount,
            commissionType: commission.commissionType,
            commissionUnitAmount: commission.commissionUnitAmount,
            commissionAmount: commission.commissionAmount,
            netAmount: commission.netAmount,
            status: 'REVERSED',
            reversalOf: commission.id,
          },
        });
        await Commission.update({ where: { id: commission.id }, data: { status: 'REVERSED' } });
      }
    }
    await AuditLog.create({
      data: { actorUserId: req.user.id, entityType: 'Refund', entityId: refund.id, action: 'REFUND_COMPLETED', beforeJson, afterJson: refund },
    });
    res.json(refund);
  } catch (error) { next(error); }
});
