import crypto from 'node:crypto';
import { prisma } from '../../models/index.js';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';
import { notifyOnboarding, notifyPaymentCaptured, notifyPaymentFailed } from '../../services/notifications.js';

export const refNo = (prefix) => `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
const generateQrToken = () => crypto.randomBytes(32).toString('base64url');

async function materializeRegistrationIntent(tx, order) {
  const intentId = order.metadata?.registrationIntentId;
  if (!intentId) return { order, user: null };

  const intent = await tx.registrationIntent.findUnique({ where: { id: intentId } });
  if (!intent || intent.orderId !== order.id) throw new AppError('Registration checkout session not found', 404);
  if (intent.status !== 'PENDING' || intent.expiresAt <= new Date()) {
    throw new AppError('Registration checkout session has expired', 422);
  }

  if (intent.emailVerificationId) {
    const consumed = await tx.emailVerification.updateMany({
      where: {
        id: intent.emailVerificationId,
        email: intent.email,
        verifiedAt: { not: null },
        consumedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { consumedAt: new Date() },
    });
    if (consumed.count !== 1) throw new AppError('Email verification is required before registration and payment', 422);
  }

  const role = await tx.role.findUnique({ where: { code: intent.role } });
  if (!role) throw new AppError('System roles have not been seeded', 503);
  const user = await tx.user.create({
    data: {
      name: intent.name,
      username: intent.username,
      email: intent.email,
      phone: intent.phone,
      age: intent.age,
      weight: intent.weight,
      avatarUrl: intent.avatarUrl,
      bio: intent.bio,
      referralCode: crypto.randomBytes(6).toString('hex').toUpperCase(),
      registrationSource: intent.registrationSource ?? 'GYM',
      referredByUserId: intent.referredByUserId ?? undefined,
      fitnessIndustryRole: intent.fitnessIndustryRole ?? null,
      passwordHash: intent.passwordHash,
      status: 'ACTIVE',
    },
  });
  await tx.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType: 'GLOBAL' } });
  if (intent.organizationId) await tx.organizationMember.create({ data: { organizationId: intent.organizationId, userId: user.id, status: 'ACTIVE' } });

  let participant = null;
  let registration = null;
  if (intent.role === 'PARTICIPANT') {
    participant = await tx.participant.create({ data: { userId: user.id, displayName: user.name, weight: intent.weight } });
    registration = await tx.eventRegistration.create({
      data: {
        eventId: intent.eventId,
        participantId: participant.id,
        eventOrganizationId: intent.eventOrganizationId,
        registrationNo: `REG-${Date.now()}-${crypto.randomUUID().slice(-6).toUpperCase()}`,
        registeredBy: user.id,
        status: 'PENDING',
      },
    });
    const entries = Array.isArray(intent.competitionEntries) ? intent.competitionEntries : [];
    const items = await tx.orderItem.findMany({ where: { orderId: order.id, status: 'ACTIVE' }, orderBy: { createdAt: 'asc' } });
    for (let i = 0; i < entries.length; i++) {
      const requested = entries[i];
      const entry = await tx.registrationCompetition.create({
        data: {
          eventRegistrationId: registration.id,
          competitionId: requested.competitionId,
          categoryId: requested.categoryId ?? null,
          entryFee: requested.entryFee,
          currency: requested.currency,
          registeredWeight: intent.weight,
          weighInStatus: 'PENDING',
          status: 'PENDING',
        },
      });
      if (!items[i]) throw new AppError('Registration order is invalid', 422);
      await tx.orderItem.update({ where: { id: items[i].id }, data: { participantId: participant.id, registrationCompetitionId: entry.id } });
    }
  }

  const metadata = { ...(order.metadata ?? {}), ...(intent.role === 'VISITOR' ? { ticketHolderUserId: user.id } : {}) };
  const updatedOrder = await tx.order.update({ where: { id: order.id }, data: { userId: user.id, metadata } });
  await tx.registrationIntent.update({ where: { id: intent.id }, data: { status: 'COMPLETED', userId: user.id } });
  await tx.auditLog.create({
    data: {
      actorUserId: user.id,
      entityType: intent.role === 'PARTICIPANT' ? 'EventRegistration' : 'Order',
      entityId: intent.role === 'PARTICIPANT' ? registration.id : order.id,
      action: intent.role === 'PARTICIPANT' ? 'PAID_PARTICIPANT_REGISTERED' : 'PAID_VISITOR_REGISTERED',
      afterJson: { userId: user.id, organizationId: intent.organizationId, orderId: order.id },
    },
  });
  return { order: updatedOrder, user, participant, registration, role: intent.role };
}

export function assertMockGatewayEnabled() {
  if (!env.enableMockPayments || env.nodeEnv === 'production') {
    throw new AppError('Mock payments are disabled', 404);
  }
}

const mockGateway = {
  provider: 'MOCK',
  createCheckoutSession(order) {
    assertMockGatewayEnabled();
    return {
      provider: 'MOCK',
      providerOrderId: `sim_order_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`,
      providerPaymentId: `sim_pay_${crypto.randomUUID()}`,
      amount: order.total,
      currency: order.currency,
      checkoutUrl: null,
      mode: 'SIMULATED',
    };
  },
  parseSimulationEvent({ providerPaymentId, outcome = 'CAPTURED', failureReason = null }) {
    assertMockGatewayEnabled();
    if (!['CAPTURED', 'FAILED'].includes(outcome)) {
      throw new AppError('Simulated outcome must be CAPTURED or FAILED', 422);
    }
    const paymentId = providerPaymentId || `MOCK-${crypto.randomUUID()}`;
    return {
      outcome,
      provider: 'MOCK',
      providerPaymentId: paymentId,
      failureReason: outcome === 'FAILED' ? (failureReason || 'Simulated payment declined') : null,
      rawWebhook: {
        simulated: true,
        event: outcome === 'CAPTURED' ? 'payment.captured' : 'payment.failed',
        providerPaymentId: paymentId,
        failureReason: outcome === 'FAILED' ? (failureReason || 'Simulated payment declined') : null,
        receivedAt: new Date().toISOString(),
      },
    };
  },
};

export function getPaymentGateway() {
  if (env.paymentProvider === 'MOCK') {
    return mockGateway;
  }
  throw new AppError(`Payment provider "${env.paymentProvider}" is not yet integrated`, 501);
}

async function confirmParticipantEntries(tx, order, competitionItems) {
  if (!competitionItems.length) return [];
  const entryIds = competitionItems.map((item) => item.registrationCompetitionId).filter(Boolean);
  await tx.registrationCompetition.updateMany({ where: { id: { in: entryIds } }, data: { status: 'CONFIRMED' } });
  const entries = await tx.registrationCompetition.findMany({ where: { id: { in: entryIds } } });
  const registrationIds = [...new Set(entries.map((e) => e.eventRegistrationId))];
  const registrations = await tx.eventRegistration.findMany({
    where: { id: { in: registrationIds } },
    include: { participant: true },
  });

  for (const registration of registrations) {
    if (!registration.eventOrganizationId) continue;
    const eventOrganization = await tx.eventOrganization.findUnique({ where: { id: registration.eventOrganizationId } });
    if (!eventOrganization || eventOrganization.status !== 'APPROVED') continue;
    const existing = await tx.commission.findFirst({
      where: { eventOrganizationId: eventOrganization.id, participantId: registration.participantId, status: { not: 'REVERSED' } },
    });
    if (existing) continue;
    const grossAmount = competitionItems
      .filter((item) => item.participantId === registration.participantId)
      .reduce((sum, item) => sum + item.totalAmount, 0);
    const commissionAmount = eventOrganization.commissionParticipantAmount;
    await tx.commission.create({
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

  await tx.eventRegistration.updateMany({
    where: { id: { in: registrations.map((r) => r.id) }, status: 'PENDING' },
    data: { status: 'CONFIRMED' },
  });

  const issuedParticipantTickets = [];
  for (const registration of registrations) {
    const holderUserId = registration.participant?.userId;
    if (!holderUserId || typeof tx.ticket?.findUnique !== 'function' || typeof tx.ticket?.create !== 'function') {
      continue;
    }
    let ticket = await tx.ticket.findUnique({ where: { eventRegistrationId: registration.id } });
    if (!ticket) {
      ticket = await tx.ticket.create({
        data: {
          ticketNo: refNo('TKT'),
          qrToken: generateQrToken(),
          ticketType: 'PARTICIPANT',
          eventId: order.eventId,
          userId: holderUserId,
          eventRegistrationId: registration.id,
          status: 'VALID',
        },
      });
    }
    const { qrToken: _hidden, ...publicTicket } = ticket;
    issuedParticipantTickets.push(publicTicket);
  }
  return issuedParticipantTickets;
}

async function issueTicketsAndVisitorCommission(tx, order, ticketItems) {
  if (!ticketItems.length) return [];
  const holderUserId = order.metadata?.ticketHolderUserId ?? order.userId;
  const issuedTickets = [];

  for (const item of ticketItems) {
    let ticket = await tx.ticket.findUnique({ where: { orderItemId: item.id } });
    if (!ticket) {
      ticket = await tx.ticket.create({
        data: {
          ticketNo: refNo('TKT'),
          qrToken: generateQrToken(),
          ticketType: 'VISITOR',
          eventId: order.eventId,
          userId: holderUserId,
          orderItemId: item.id,
          status: 'VALID',
        },
      });
    }
    const { qrToken: _hidden, ...publicTicket } = ticket;
    issuedTickets.push(publicTicket);
  }

  const eventOrganizationId = order.metadata?.eventOrganizationId;
  if (eventOrganizationId) {
    const eventOrganization = await tx.eventOrganization.findFirst({
      where: { id: eventOrganizationId, eventId: order.eventId, status: 'APPROVED' },
    });
    if (eventOrganization) {
      const existingCommission = await tx.commission.findFirst({
        where: { eventOrganizationId: eventOrganization.id, orderId: order.id, commissionType: 'VISITOR', status: { not: 'REVERSED' } },
      });
      if (!existingCommission) {
        const grossAmount = ticketItems.reduce((sum, item) => sum + item.totalAmount, 0);
        const unitAmount = eventOrganization.commissionVisitorAmount;
        const commissionAmount = unitAmount * ticketItems.length;
        await tx.commission.create({
          data: {
            eventOrganizationId: eventOrganization.id,
            orderId: order.id,
            participantId: null,
            grossAmount,
            commissionType: 'VISITOR',
            commissionUnitAmount: unitAmount,
            commissionAmount,
            netAmount: Math.max(0, grossAmount - commissionAmount),
            status: 'PENDING',
          },
        });
      }
    }
  }

  return issuedTickets;
}

export async function captureOrderPayment(orderId, { provider, providerPaymentId, rawWebhook = null }) {
  const result = await prisma.$transaction(async (tx) => {
    let order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw new AppError('Order not found', 404);
    if (order.status !== 'PENDING') throw new AppError('Only pending orders can be recorded as paid', 422);

    const materialized = await materializeRegistrationIntent(tx, order);
    order = materialized.order;

    const existingPayment = await tx.payment.findUnique({ where: { providerPaymentId } });
    let payment;
    if (existingPayment) {
      if (existingPayment.orderId !== order.id) {
        throw new AppError('Payment reference already used for another order', 409);
      }
      if (existingPayment.status === 'CAPTURED') {
        throw new AppError('Payment has already been captured', 409);
      }
      payment = await tx.payment.update({
        where: { id: existingPayment.id },
        data: { provider, status: 'CAPTURED', verifiedAt: new Date(), rawWebhook },
      });
    } else {
      payment = await tx.payment.create({
        data: {
          orderId: order.id,
          provider,
          providerPaymentId,
          amount: order.total,
          currency: order.currency,
          status: 'CAPTURED',
          verifiedAt: new Date(),
          rawWebhook,
        },
      });
    }

    const items = await tx.orderItem.findMany({ where: { orderId: order.id, status: 'ACTIVE' } });
    const competitionItems = items.filter((item) => item.type === 'COMPETITION_ENTRY');
    const ticketItems = items.filter((item) => item.type === 'TICKET');

    const participantTickets = await confirmParticipantEntries(tx, order, competitionItems);
    const visitorTickets = await issueTicketsAndVisitorCommission(tx, order, ticketItems);
    const tickets = [...participantTickets, ...visitorTickets];
    await tx.order.update({ where: { id: order.id }, data: { status: 'PAID' } });

    return { orderId: order.id, payment, tickets, registrationUser: materialized.user, registrationRole: materialized.role };
  });
  if (result.registrationUser) {
    void notifyOnboarding(result.registrationUser, result.registrationRole).catch((error) => console.error('[notifications] onboarding failed:', error));
  }
  void notifyPaymentCaptured(result.orderId).catch((error) => console.error('[notifications] payment failed:', error));
  return result;
}

export async function recordFailedPayment(orderId, { provider, providerPaymentId, rawWebhook = null }) {
  const payment = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw new AppError('Order not found', 404);
    if (order.status !== 'PENDING') throw new AppError('Only pending orders can record a failed payment', 422);

    const existingPayment = await tx.payment.findUnique({ where: { providerPaymentId } });
    if (existingPayment) {
      if (existingPayment.orderId !== order.id) {
        throw new AppError('Payment reference already used for another order', 409);
      }
      return tx.payment.update({
        where: { id: existingPayment.id },
        data: { provider, status: 'FAILED', rawWebhook },
      });
    }

    return tx.payment.create({
      data: {
        orderId: order.id,
        provider,
        providerPaymentId,
        amount: order.total,
        currency: order.currency,
        status: 'FAILED',
        rawWebhook,
      },
    });
  });
  void notifyPaymentFailed(orderId).catch((error) => console.error('[notifications] payment failed email:', error));
  return payment;
}
