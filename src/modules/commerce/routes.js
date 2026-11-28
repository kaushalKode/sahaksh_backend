import { Router } from 'express';
import crypto from 'node:crypto';
import { AuditLog, Commission, Competition, Event, EventOrganization, EventRegistration, Order, OrderItem, Payment, Refund, RegistrationCompetition } from '../../models/index.js';
import { allowRoles, hasRole, requireAuth } from '../../shared/auth.js';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';

export const commerceRouter = Router();
const refNo = (prefix) => `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

async function capturePayment(order, { provider, providerPaymentId }) {
  if (order.status !== 'PENDING') throw new AppError('Only pending orders can be recorded as paid', 422);
  const payment = await Payment.create({ orderId: order.id, provider, providerPaymentId, amount: order.total, currency: order.currency, status: 'CAPTURED', verifiedAt: new Date() });
  const items = await OrderItem.find({ orderId: order.id, type: 'COMPETITION_ENTRY', status: 'ACTIVE' });
  const entryIds = items.map((item) => item.registrationCompetitionId).filter(Boolean);
  await RegistrationCompetition.updateMany({ _id: { $in: entryIds } }, { status: 'CONFIRMED' });
  const entries = await RegistrationCompetition.find({ _id: { $in: entryIds } });
  const registrations = await EventRegistration.find({ _id: { $in: entries.map((entry) => entry.eventRegistrationId) } });
  for (const registration of registrations) {
    const eventOrganization = await EventOrganization.findById(registration.eventOrganizationId);
    if (!eventOrganization || eventOrganization.status !== 'APPROVED') continue;
    if (await Commission.exists({ eventOrganizationId: eventOrganization.id, participantId: registration.participantId, status: { $ne: 'REVERSED' } })) continue;
    const grossAmount = items.filter((item) => String(item.participantId) === String(registration.participantId)).reduce((sum, item) => sum + item.totalAmount, 0);
    const commissionAmount = eventOrganization.commissionParticipantAmount;
    await Commission.create({ eventOrganizationId: eventOrganization.id, orderId: order.id, participantId: registration.participantId, grossAmount, commissionType: 'PARTICIPANT', commissionUnitAmount: commissionAmount, commissionAmount, netAmount: Math.max(0, grossAmount - commissionAmount), status: 'PENDING' });
  }
  await EventRegistration.updateMany({ _id: { $in: registrations.map((registration) => registration.id) }, status: 'PENDING' }, { status: 'CONFIRMED' });
  order.status = 'PAID';
  await order.save();
  return payment;
}
commerceRouter.post('/orders', requireAuth, async (req, res, next) => {
  try {
    const { eventId, registrationCompetitionIds } = req.body;
    const items = registrationCompetitionIds;
    if (!Array.isArray(items) || !items.length) throw new AppError('Order needs at least one item', 422);
    const entries = await RegistrationCompetition.find({ _id: { $in: items } }).populate('eventRegistrationId');
    if (entries.length !== items.length || entries.some((entry) => String(entry.eventRegistrationId.eventId) !== String(eventId))) throw new AppError('Invalid competition entries', 422);
    const ownedRegistrationIds = entries.map((entry) => entry.eventRegistrationId.id);
    const owned = await EventRegistration.find({ _id: { $in: ownedRegistrationIds } }).populate('participantId');
    if (owned.some((registration) => String(registration.participantId.userId) !== String(req.user.id))) throw new AppError('Cannot order another participant\'s entry', 403);
    const total = entries.reduce((sum, entry) => sum + entry.entryFee, 0);
    const currencies = [...new Set(entries.map((entry) => entry.currency))];
    if (currencies.length !== 1) throw new AppError('All competition entries in an order must have the same currency', 422);
    const currency = currencies[0];
    const order = await Order.create({ orderNo: refNo('ORD'), userId: req.user.id, eventId, subtotal: total, total, currency });
    const orderItems = await OrderItem.insertMany(entries.map((entry) => ({ orderId: order.id, eventId, participantId: entry.eventRegistrationId.participantId, registrationCompetitionId: entry.id, type: 'COMPETITION_ENTRY', description: 'Competition entry', quantity: 1, unitAmount: entry.entryFee, totalAmount: entry.entryFee, currency })));
    res.status(201).json({ order, items: orderItems });
  } catch (error) { next(error); }
});
// Payment status is accepted only from a verified gateway integration. This endpoint is intentionally owner-only until a webhook adapter is configured.
commerceRouter.post('/payments/record', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const order = await Order.findById(req.body.orderId);
    if (!order) throw new AppError('Order not found', 404);
    if (Number(req.body.amount) !== order.total || req.body.currency !== order.currency) throw new AppError('Payment amount or currency does not match order', 422);
    res.status(201).json(await capturePayment(order, req.body));
  } catch (error) { next(error); }
});

// Development-only adapter. It preserves the same order/payment/commission transitions as a gateway capture.
commerceRouter.post('/payments/mock', requireAuth, async (req, res, next) => {
  try {
    if (!env.enableMockPayments || env.nodeEnv === 'production') throw new AppError('Mock payments are disabled', 404);
    const order = await Order.findById(req.body.orderId);
    if (!order) throw new AppError('Order not found', 404);
    if (!hasRole(req, 'OWNER') && String(order.userId) !== String(req.user.id)) throw new AppError('Cannot pay another user\'s order', 403);
    const payment = await capturePayment(order, { provider: 'MOCK', providerPaymentId: `MOCK-${crypto.randomUUID()}` });
    res.status(201).json({ payment, mode: 'MOCK' });
  } catch (error) { next(error); }
});
commerceRouter.post('/refunds', requireAuth, async (req, res, next) => {
  try {
    const { orderId, orderItemId, refundType, reason, amount } = req.body;
    const order = await Order.findById(orderId); const item = await OrderItem.findById(orderItemId);
    if (!order || !item || String(item.orderId) !== String(order.id)) throw new AppError('Order item not found for order', 404);
    const event = await Event.findById(order.eventId); if (!event) throw new AppError('Event not found', 404);
    if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', event.id) && !hasRole(req, 'OWNER')) throw new AppError('Insufficient permission', 403);
    if (amount > item.totalAmount) throw new AppError('Refund exceeds item amount', 422);
    const alreadyRefunded = await Refund.aggregate([{ $match: { orderItemId: item._id, status: { $in: ['PENDING', 'APPROVED', 'PROCESSING', 'COMPLETED'] } } }, { $group: { _id: null, total: { $sum: '$amount' } } }]);
    if (amount + (alreadyRefunded[0]?.total ?? 0) > item.totalAmount) throw new AppError('Refund total exceeds item amount', 422);
    if (item.type === 'TICKET' && refundType !== 'EVENT_CANCELLED') throw new AppError('Visitor tickets are refundable only when the event is cancelled', 422);
    if (item.type === 'COMPETITION_ENTRY' && !['PARTICIPANT_COMPETITION_CANCELLED', 'EVENT_CANCELLED'].includes(refundType)) throw new AppError('Participant entries are refundable only for competition or event cancellation', 422);
    if (refundType === 'PARTICIPANT_COMPETITION_CANCELLED') {
      const entry = await RegistrationCompetition.findById(item.registrationCompetitionId);
      const competition = entry && await Competition.findById(entry.competitionId);
      if (!competition || competition.status !== 'CANCELLED') throw new AppError('Competition is not cancelled', 422);
    }
    if (refundType === 'EVENT_CANCELLED' && event.status !== 'CANCELLED') throw new AppError('Event is not cancelled', 422);
    const refund = await Refund.create({ refundNo: refNo('REF'), orderId, orderItemId, eventId: event.id, userId: order.userId, participantId: item.participantId, refundType, reason, amount, currency: order.currency, initiatedBy: req.user.id });
    res.status(201).json(refund);
  } catch (error) { next(error); }
});
commerceRouter.post('/refunds/:refundId/process', requireAuth, async (req, res, next) => {
  try {
    const existingRefund = await Refund.findById(req.params.refundId); if (!existingRefund) throw new AppError('Refund not found', 404);
    if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', existingRefund.eventId) && !hasRole(req, 'OWNER')) throw new AppError('Insufficient permission', 403);
    const beforeJson = existingRefund.toObject();
    const refund = await Refund.findOneAndUpdate({ _id: existingRefund.id, status: { $in: ['PENDING', 'APPROVED'] } }, { status: 'COMPLETED', approvedBy: req.user.id, processedAt: new Date(), providerRef: req.body.providerRef }, { new: true, runValidators: true });
    if (!refund) throw new AppError('Refund cannot be processed from its current status', 422);
    await OrderItem.findByIdAndUpdate(refund.orderItemId, { status: 'REFUNDED' });
    const refundedEntry = await RegistrationCompetition.findById((await OrderItem.findById(refund.orderItemId)).registrationCompetitionId);
    const refundedRegistration = refundedEntry && await EventRegistration.findById(refundedEntry.eventRegistrationId);
    const commission = refundedRegistration && await Commission.findOne({ eventOrganizationId: refundedRegistration.eventOrganizationId, participantId: refund.participantId, status: { $ne: 'REVERSED' } });
    if (commission) {
      const remainingEntries = await OrderItem.countDocuments({ eventId: refund.eventId, participantId: refund.participantId, type: 'COMPETITION_ENTRY', status: 'ACTIVE' });
      if (!remainingEntries) {
        await Commission.create({ eventOrganizationId: commission.eventOrganizationId, orderId: commission.orderId, participantId: commission.participantId, grossAmount: commission.grossAmount, commissionType: commission.commissionType, commissionUnitAmount: commission.commissionUnitAmount, commissionAmount: commission.commissionAmount, netAmount: commission.netAmount, status: 'REVERSED', reversalOf: commission.id });
        commission.status = 'REVERSED'; await commission.save();
      }
    }
    await AuditLog.create({ actorUserId: req.user.id, entityType: 'Refund', entityId: refund.id, action: 'REFUND_COMPLETED', beforeJson, afterJson: refund.toObject() });
    res.json(refund);
  } catch (error) { next(error); }
});
