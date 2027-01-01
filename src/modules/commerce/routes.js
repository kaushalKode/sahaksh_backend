import { Router } from 'express';
import jwt from 'jsonwebtoken';
import {
  AuditLog, Commission, Competition, Event, EventOrganization, EventRegistration,
  Order, OrderItem, OrganizationMember, Payment, Refund, RegistrationCompetition, RegistrationIntent,
  Ticket, User, prisma,
} from '../../models/index.js';
import { allowRoles, hasRole, requireAuth, signToken } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';
import { applyDiscountCoupon, calculateGstAmount, resolveEventPrice } from '../../shared/pricing.js';
import { env } from '../../config/env.js';
import {
  assertMockGatewayEnabled, captureOrderPayment, getPaymentGateway,
  recordFailedPayment, refNo,
} from './gateway.js';
import { createRazorpayOrder, verifyRazorpaySignature } from './razorpay.js';
import { notifyRefundProcessed, notifyRegistrationStatus } from '../../services/notifications.js';

export const commerceRouter = Router();

async function requirePaymentAuth(req, _res, next) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!token) return next(new AppError('Authentication required', 401));
  try {
    const payload = jwt.verify(token, env.jwtSecret, {
      algorithms: ['HS256'], issuer: env.jwtIssuer, audience: env.jwtAudience,
    });
    if (payload.kind === 'REGISTRATION') {
      const intent = await RegistrationIntent.findUnique({ where: { id: payload.sub } });
      if (!intent || intent.status !== 'PENDING' || intent.expiresAt <= new Date()) {
        throw new AppError('Registration checkout session has expired', 401);
      }
      req.registrationIntent = intent;
      req.roles = [];
      return next();
    }
    return requireAuth(req, _res, next);
  } catch (error) {
    return next(error.name === 'JsonWebTokenError' ? new AppError('Invalid access token', 401) : error);
  }
}

function canActOnOrder(req, order) {
  if (req.registrationIntent) return order.metadata?.registrationIntentId === req.registrationIntent.id;
  if (hasRole(req, 'OWNER') || order.userId === req.user.id) return true;
  const orgId = order.metadata?.organizationId;
  return Boolean(orgId && hasRole(req, 'ORG_ADMIN', 'ORGANIZATION', orgId));
}

async function resolveVisitorAttribution(eventId, holderUserId, requestedEventOrgId) {
  if (requestedEventOrgId) {
    const eo = await EventOrganization.findFirst({
      where: { id: requestedEventOrgId, eventId, status: 'APPROVED' },
    });
    if (!eo) throw new AppError('Approved event organization not found for this event', 422);
    return eo;
  }
  const memberships = await OrganizationMember.findMany({
    where: { userId: holderUserId, status: 'ACTIVE' },
    select: { organizationId: true },
  });
  if (!memberships.length) return null;
  return EventOrganization.findFirst({
    where: {
      eventId,
      status: 'APPROVED',
      organizationId: { in: memberships.map((m) => m.organizationId) },
    },
    orderBy: { joinedAt: 'asc' },
  });
}

async function reverseCommission(commission) {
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

commerceRouter.post('/orders', requireAuth, async (req, res, next) => {
  try {
    const { eventId, registrationCompetitionIds, couponCode } = req.body;
    const items = registrationCompetitionIds;
    if (!Array.isArray(items) || !items.length) throw new AppError('Order needs at least one item', 422);
    const entries = await RegistrationCompetition.findMany({
      where: { id: { in: items } },
      include: { eventRegistration: true },
    });
    if (entries.length !== items.length || entries.some((e) => e.eventRegistration.eventId !== eventId))
      throw new AppError('Invalid competition entries', 422);
    if (entries.some((e) => e.status !== 'PENDING'))
      throw new AppError('Only pending competition entries can be ordered', 422);

    const existingPaidItem = await OrderItem.findFirst({
      where: {
        registrationCompetitionId: { in: items },
        status: 'ACTIVE',
        order: { status: 'PAID' },
      },
    });
    if (existingPaidItem) throw new AppError('One or more competition entries have already been paid', 409);

    const ownedRegistrationIds = [...new Set(entries.map((e) => e.eventRegistrationId))];
    const owned = await EventRegistration.findMany({
      where: { id: { in: ownedRegistrationIds } },
      include: { participant: true, eventOrganization: true },
    });

    const isOwner = hasRole(req, 'OWNER');
    const isAllParticipantOwned = owned.every((r) => r.participant.userId === req.user.id);
    const isAllOrgAdminOwned = owned.every((r) =>
      hasRole(req, 'ORG_ADMIN', 'ORGANIZATION', r.eventOrganization.organizationId),
    );
    if (!isOwner && !isAllParticipantOwned && !isAllOrgAdminOwned)
      throw new AppError("Cannot order another participant's entry", 403);

    const total = entries.reduce((sum, e) => sum + e.entryFee, 0);
    const currencies = [...new Set(entries.map((e) => e.currency))];
    if (currencies.length !== 1) throw new AppError('All competition entries in an order must have the same currency', 422);
    const currency = currencies[0];
    const coupon = await applyDiscountCoupon({ couponCode, subtotal: total, currency });
    const orgIds = [...new Set(owned.map((r) => r.eventOrganization.organizationId))];
    const metadata = orgIds.length === 1 ? { organizationId: orgIds[0] } : undefined;

    const order = await Order.create({
      data: { orderNo: refNo('ORD'), userId: req.user.id, eventId, subtotal: total, discount: coupon.discount, couponCode: coupon.couponCode, total: coupon.subtotal + calculateGstAmount(coupon.subtotal), currency, metadata },
    });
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

commerceRouter.post('/orders/tickets', requireAuth, async (req, res, next) => {
  try {
    const { eventId, quantity = 1, eventOrganizationId: requestedEventOrgId, visitorUserId, couponCode } = req.body;
    if (!eventId) throw new AppError('eventId is required', 422);
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 20)
      throw new AppError('quantity must be a whole number between 1 and 20', 422);

    const event = await Event.findUnique({ where: { id: eventId } });
    if (!event) throw new AppError('Event not found', 404);
    if (event.status === 'CANCELLED') throw new AppError('Cannot purchase tickets for a cancelled event', 422);

    let holderUserId = req.user.id;
    if (visitorUserId && visitorUserId !== req.user.id) {
      const targetUser = await User.findUnique({ where: { id: visitorUserId } });
      if (!targetUser || targetUser.status !== 'ACTIVE') throw new AppError('Active visitor user not found', 404);
      const isEventStaff = hasRole(req, 'OWNER') || hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId);
      if (!isEventStaff) {
        const visitorMemberships = await OrganizationMember.findMany({
          where: { userId: visitorUserId, status: 'ACTIVE' },
          select: { organizationId: true },
        });
        const managesVisitorOrg = visitorMemberships.some((m) =>
          hasRole(req, 'ORG_ADMIN', 'ORGANIZATION', m.organizationId),
        );
        if (!managesVisitorOrg) throw new AppError('Insufficient permission to buy tickets for another user', 403);
      }
      holderUserId = targetUser.id;
    }

    const pricing = await resolveEventPrice({ eventId, chargeType: 'TICKET' });
    const eventOrganization = await resolveVisitorAttribution(eventId, holderUserId, requestedEventOrgId);
    const total = pricing.amount * qty;
    const coupon = await applyDiscountCoupon({ couponCode, subtotal: total, currency: pricing.currency });

    const metadata = {
      ticketHolderUserId: holderUserId,
      ...(eventOrganization ? { eventOrganizationId: eventOrganization.id, organizationId: eventOrganization.organizationId } : {}),
    };

    const { order, items } = await prisma.$transaction(async (tx) => {
      const createdOrder = await tx.order.create({
        data: {
          orderNo: refNo('ORD'),
          userId: req.user.id,
          eventId,
          subtotal: total,
          discount: coupon.discount,
          couponCode: coupon.couponCode,
          total: coupon.subtotal + calculateGstAmount(coupon.subtotal),
          currency: pricing.currency,
          metadata,
        },
      });
      const createdItems = [];
      for (let i = 0; i < qty; i++) {
        const item = await tx.orderItem.create({
          data: {
            orderId: createdOrder.id,
            eventId,
            type: 'TICKET',
            description: `${event.name} — Visitor Ticket`,
            quantity: 1,
            unitAmount: pricing.amount,
            totalAmount: pricing.amount,
            currency: pricing.currency,
          },
        });
        createdItems.push(item);
      }
      return { order: createdOrder, items: createdItems };
    });

    res.status(201).json({ order, items });
  } catch (error) { next(error); }
});

commerceRouter.get('/orders/me', requireAuth, async (req, res, next) => {
  try {
    const orders = await Order.findMany({
      where: { userId: req.user.id },
      orderBy: { createdAt: 'desc' },
      include: {
        items: {
          include: {
            ticket: { select: { id: true, ticketNo: true, status: true, eventId: true } },
          },
        },
        payments: true,
      },
    });
    res.json(orders);
  } catch (error) { next(error); }
});

commerceRouter.get('/orders/:orderId', requireAuth, async (req, res, next) => {
  try {
    const order = await Order.findUnique({
      where: { id: req.params.orderId },
      include: {
        items: {
          include: {
            ticket: { select: { id: true, ticketNo: true, status: true, eventId: true } },
          },
        },
        payments: true,
        refunds: true,
      },
    });
    if (!order) throw new AppError('Order not found', 404);
    if (!canActOnOrder(req, order) && !hasRole(req, 'EVENT_ADMIN', 'EVENT', order.eventId)) {
      throw new AppError('Insufficient permission', 403);
    }
    res.json(order);
  } catch (error) { next(error); }
});

commerceRouter.post('/payments/checkout', requirePaymentAuth, async (req, res, next) => {
  try {
    const order = await Order.findUnique({ where: { id: req.body.orderId } });
    if (!order) throw new AppError('Order not found', 404);
    if (!canActOnOrder(req, order)) throw new AppError("Cannot pay another user's order", 403);
    if (order.status !== 'PENDING') throw new AppError('Only pending orders can initiate checkout', 422);

    const gateway = getPaymentGateway();
    const session = gateway.createCheckoutSession(order);
    const payment = await Payment.create({
      data: {
        orderId: order.id,
        provider: session.provider,
        providerPaymentId: session.providerPaymentId,
        amount: order.total,
        currency: order.currency,
        status: 'PENDING',
        rawWebhook: { providerOrderId: session.providerOrderId, mode: session.mode },
      },
    });

    res.status(201).json({ payment, checkout: session });
  } catch (error) { next(error); }
});

commerceRouter.post('/payments/razorpay/create-order', requirePaymentAuth, async (req, res, next) => {
  try {
    if (env.paymentProvider !== 'RAZORPAY') throw new AppError('Razorpay payments are not enabled', 501);
    const order = await Order.findUnique({ where: { id: req.body.orderId } });
    if (!order) throw new AppError('Order not found', 404);
    if (!canActOnOrder(req, order)) throw new AppError("Cannot pay another user's order", 403);
    if (order.status !== 'PENDING') throw new AppError('Only pending orders can initiate checkout', 422);
    if (order.currency !== 'INR') throw new AppError('Razorpay checkout currently supports INR orders only', 422);

    const amount = Math.round(Number(order.total) * 100);
    if (!Number.isInteger(amount) || amount < 100) throw new AppError('Order amount must be at least 100 paise', 422);
    const razorpayOrder = await createRazorpayOrder({ amount, currency: order.currency, receipt: order.orderNo });
    res.status(201).json({
      order_id: razorpayOrder.id,
      amount: razorpayOrder.amount,
      currency: razorpayOrder.currency,
      key_id: env.razorpayKeyId,
    });
  } catch (error) { next(error); }
});

commerceRouter.post('/payments/razorpay/verify-payment', requirePaymentAuth, async (req, res, next) => {
  try {
    if (env.paymentProvider !== 'RAZORPAY') throw new AppError('Razorpay payments are not enabled', 501);
    const { razorpay_payment_id: paymentId, razorpay_order_id: providerOrderId, razorpay_signature: signature, orderId } = req.body;
    if (!paymentId || !providerOrderId || !signature || !orderId)
      throw new AppError('orderId, razorpay_payment_id, razorpay_order_id and razorpay_signature are required', 400);

    const order = await Order.findUnique({ where: { id: orderId } });
    if (!order) throw new AppError('Order not found', 404);
    if (!canActOnOrder(req, order)) throw new AppError("Cannot pay another user's order", 403);
    if (order.status !== 'PENDING') throw new AppError('Only pending orders can be verified', 422);

    if (!verifyRazorpaySignature({ orderId: providerOrderId, paymentId, signature }))
      throw new AppError('Invalid Razorpay payment signature', 400);

    const result = await captureOrderPayment(order.id, {
      provider: 'RAZORPAY',
      providerPaymentId: paymentId,
      rawWebhook: { providerOrderId, signatureVerified: true },
    });
    res.status(200).json({ verified: true, payment: result.payment, tickets: result.tickets, token: result.registrationUser ? signToken(result.registrationUser) : undefined });
  } catch (error) { next(error); }
});

commerceRouter.post('/payments/mock/simulate', requirePaymentAuth, async (req, res, next) => {
  try {
    assertMockGatewayEnabled();
    const { orderId, providerPaymentId, outcome = 'CAPTURED', failureReason } = req.body;

    let resolvedOrderId = orderId;
    if (!resolvedOrderId && providerPaymentId) {
      const existing = await Payment.findUnique({ where: { providerPaymentId } });
      if (!existing) throw new AppError('Payment session not found', 404);
      resolvedOrderId = existing.orderId;
    }
    if (!resolvedOrderId) throw new AppError('orderId or providerPaymentId is required', 422);

    const order = await Order.findUnique({ where: { id: resolvedOrderId } });
    if (!order) throw new AppError('Order not found', 404);
    if (!canActOnOrder(req, order)) throw new AppError("Cannot simulate payment for another user's order", 403);

    const gateway = getPaymentGateway();
    const event = gateway.parseSimulationEvent({ providerPaymentId, outcome, failureReason });

    if (event.outcome === 'FAILED') {
      const payment = await recordFailedPayment(order.id, event);
      return res.status(200).json({ payment, orderStatus: order.status, mode: 'MOCK' });
    }

    const result = await captureOrderPayment(order.id, event);
    return res.status(201).json({ payment: result.payment, tickets: result.tickets, mode: 'MOCK', token: result.registrationUser ? signToken(result.registrationUser) : undefined });
  } catch (error) { next(error); }
});

commerceRouter.post('/payments/record', requireAuth, allowRoles('OWNER'), async (req, res, next) => {
  try {
    const order = await Order.findUnique({ where: { id: req.body.orderId } });
    if (!order) throw new AppError('Order not found', 404);
    if (Number(req.body.amount) !== order.total || req.body.currency !== order.currency)
      throw new AppError('Payment amount or currency does not match order', 422);
    const { payment } = await captureOrderPayment(order.id, {
      provider: req.body.provider,
      providerPaymentId: req.body.providerPaymentId,
      rawWebhook: req.body.metadata ?? null,
    });
    res.status(201).json(payment);
  } catch (error) { next(error); }
});

commerceRouter.post('/payments/mock', requirePaymentAuth, async (req, res, next) => {
  try {
    assertMockGatewayEnabled();
    const order = await Order.findUnique({ where: { id: req.body.orderId } });
    if (!order) throw new AppError('Order not found', 404);
    if (!canActOnOrder(req, order))
      throw new AppError("Cannot pay another user's order", 403);

    const outcome = req.body.outcome ?? 'CAPTURED';
    const event = getPaymentGateway().parseSimulationEvent({
      providerPaymentId: req.body.providerPaymentId,
      outcome,
      failureReason: req.body.failureReason,
    });

    if (event.outcome === 'FAILED') {
      const payment = await recordFailedPayment(order.id, event);
      return res.status(200).json({ payment, orderStatus: order.status, mode: 'MOCK' });
    }

    const result = await captureOrderPayment(order.id, event);
    res.status(201).json({ payment: result.payment, tickets: result.tickets, mode: 'MOCK', token: result.registrationUser ? signToken(result.registrationUser) : undefined });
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
    if (order.status === 'PENDING' || order.status === 'CANCELLED')
      throw new AppError('Only paid orders can be refunded', 422);
    const event = await Event.findUnique({ where: { id: order.eventId } });
    if (!event) throw new AppError('Event not found', 404);
    if (!hasRole(req, 'EVENT_ADMIN', 'EVENT', event.id) && !hasRole(req, 'OWNER'))
      throw new AppError('Insufficient permission', 403);
    if (amount > item.totalAmount) throw new AppError('Refund exceeds item amount', 422);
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

    if (refundedItem?.type === 'TICKET') {
      await Ticket.updateMany({ where: { orderItemId: refundedItem.id }, data: { status: 'REFUNDED' } });
      const remainingTickets = await OrderItem.count({
        where: { orderId: refund.orderId, type: 'TICKET', status: 'ACTIVE' },
      });
      if (!remainingTickets) {
        const visitorCommission = await Commission.findFirst({
          where: { orderId: refund.orderId, commissionType: 'VISITOR', status: { not: 'REVERSED' } },
        });
        if (visitorCommission) await reverseCommission(visitorCommission);
      }
    }

    if (refundedItem?.registrationCompetitionId) {
      const refundedEntry = await RegistrationCompetition.update({
        where: { id: refundedItem.registrationCompetitionId },
        data: { status: 'REFUNDED' },
      });
      const activeRegEntries = await RegistrationCompetition.count({
        where: { eventRegistrationId: refundedEntry.eventRegistrationId, status: { in: ['PENDING', 'CONFIRMED'] } },
      });
      if (!activeRegEntries) {
        const updatedRegistration = await EventRegistration.update({
          where: { id: refundedEntry.eventRegistrationId },
          data: { status: 'REFUNDED' },
        });
        void notifyRegistrationStatus(updatedRegistration.id, updatedRegistration.status).catch((error) => console.error('[notifications] registration refund status failed:', error));
        await Ticket.updateMany({
          where: { eventRegistrationId: refundedEntry.eventRegistrationId },
          data: { status: 'REFUNDED' },
        });
      }
      const refundedRegistration = await EventRegistration.findUnique({
        where: { id: refundedEntry.eventRegistrationId },
      });
      const commission = refundedRegistration
        ? await Commission.findFirst({
            where: { eventOrganizationId: refundedRegistration.eventOrganizationId, participantId: refund.participantId, status: { not: 'REVERSED' } },
          })
        : null;
      if (commission) {
        const remainingEntries = await OrderItem.count({
          where: { eventId: refund.eventId, participantId: refund.participantId, type: 'COMPETITION_ENTRY', status: 'ACTIVE' },
        });
        if (!remainingEntries) await reverseCommission(commission);
      }
    }

    const remainingActiveItems = await OrderItem.count({ where: { orderId: refund.orderId, status: 'ACTIVE' } });
    await Order.update({
      where: { id: refund.orderId },
      data: { status: remainingActiveItems ? 'PARTIALLY_REFUNDED' : 'REFUNDED' },
    });

    await AuditLog.create({
      data: { actorUserId: req.user.id, entityType: 'Refund', entityId: refund.id, action: 'REFUND_COMPLETED', beforeJson, afterJson: refund },
    });
    void notifyRefundProcessed(refund.id).catch((error) => console.error('[notifications] refund failed:', error));
    res.json(refund);
  } catch (error) { next(error); }
});
