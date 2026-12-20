import { Router } from 'express';
import crypto from 'node:crypto';
import { Checkin, Order, OrderItem, Ticket } from '../../models/index.js';
import { hasRole, requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const ticketsRouter = Router();
const ticketNo = () => `TKT-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
const qrToken = () => crypto.randomBytes(32).toString('base64url');
const canManageEvent = (req, eventId) =>
  hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId) || hasRole(req, 'OWNER');

const ticketSelectFields = {
  id: true,
  ticketNo: true,
  ticketType: true,
  eventId: true,
  userId: true,
  orderItemId: true,
  eventRegistrationId: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  user: {
    select: { id: true, name: true, username: true, age: true, weight: true, avatarUrl: true },
  },
  event: {
    select: {
      id: true, name: true, slug: true, startAt: true, endAt: true,
      venueName: true, venueAddress: true, venueCity: true, status: true,
    },
  },
  eventRegistration: {
    select: {
      id: true,
      registrationNo: true,
      status: true,
      eventOrganization: { select: { organization: { select: { id: true, name: true, slug: true } } } },
      competitions: {
        where: { status: { in: ['PENDING', 'CONFIRMED'] } },
        select: {
          id: true,
          status: true,
          registeredWeight: true,
          weighInWeight: true,
          weighInStatus: true,
          competition: { select: { id: true, name: true, slug: true, type: true } },
          category: { select: { id: true, name: true, code: true, minWeight: true, maxWeight: true } },
        },
      },
    },
  },
};

function formatTicketResponse(ticket, includeQr = false) {
  if (!ticket) return null;
  const { qrToken: token, user, eventRegistration, ...rest } = ticket;
  const formatted = {
    ...rest,
    ticketType: rest.ticketType ?? (rest.eventRegistrationId ? 'PARTICIPANT' : 'VISITOR'),
    holder: user ?? undefined,
    organization: eventRegistration?.eventOrganization?.organization ?? undefined,
    registrationNo: eventRegistration?.registrationNo ?? undefined,
    competitions: eventRegistration?.competitions?.map((entry) => ({
      id: entry.competition?.id ?? entry.id,
      name: entry.competition?.name,
      type: entry.competition?.type,
      status: entry.status,
      registeredWeight: entry.registeredWeight ?? null,
      weighInWeight: entry.weighInWeight ?? null,
      weighInStatus: entry.weighInStatus ?? 'PENDING',
      category: entry.category ?? null,
    })),
  };
  if (includeQr) formatted.qrToken = token;
  return formatted;
}

async function loadTicketForAccess(req, ticketId, includeQr = false) {
  const ticket = await Ticket.findUnique({
    where: { id: ticketId },
    select: { ...ticketSelectFields, qrToken: includeQr },
  });
  if (!ticket) throw new AppError('Ticket not found', 404);
  if (!canManageEvent(req, ticket.eventId) && ticket.userId !== req.user.id)
    throw new AppError('Insufficient permission', 403);
  return formatTicketResponse(ticket, includeQr);
}

ticketsRouter.post('/tickets', requireAuth, async (req, res, next) => {
  try {
    const item = await OrderItem.findUnique({ where: { id: req.body.orderItemId } });
    if (!item || item.type !== 'TICKET') throw new AppError('Paid ticket order item not found', 404);
    if (!canManageEvent(req, item.eventId)) throw new AppError('Insufficient permission', 403);
    const order = await Order.findUnique({ where: { id: item.orderId } });
    if (!order || order.status !== 'PAID') throw new AppError('Tickets can be issued only for paid orders', 422);
    const existing = await Ticket.findUnique({ where: { orderItemId: item.id } });
    if (existing) throw new AppError('A ticket already exists for this order item', 409);
    const ticket = await Ticket.create({
      data: { ticketNo: ticketNo(), qrToken: qrToken(), eventId: item.eventId, userId: order.userId, orderItemId: item.id },
    });
    res.status(201).json({
      id: ticket.id, ticketNo: ticket.ticketNo, eventId: ticket.eventId,
      userId: ticket.userId, orderItemId: ticket.orderItemId, status: ticket.status,
    });
  } catch (error) { next(error); }
});

ticketsRouter.get('/tickets/me', requireAuth, async (req, res, next) => {
  try {
    const tickets = await Ticket.findMany({
      where: { userId: req.user.id },
      orderBy: { createdAt: 'desc' },
      select: ticketSelectFields,
    });
    res.json(tickets.map((t) => formatTicketResponse(t, false)));
  } catch (error) { next(error); }
});

ticketsRouter.get('/tickets/:ticketId', requireAuth, async (req, res, next) => {
  try { res.json(await loadTicketForAccess(req, req.params.ticketId)); } catch (error) { next(error); }
});

ticketsRouter.get('/tickets/:ticketId/qr', requireAuth, async (req, res, next) => {
  try {
    const ticket = await loadTicketForAccess(req, req.params.ticketId, true);
    res.json({
      ticketId: ticket.id,
      ticketNo: ticket.ticketNo,
      ticketType: ticket.ticketType,
      qrToken: ticket.qrToken,
      status: ticket.status,
      holder: ticket.holder,
      event: ticket.event,
      organization: ticket.organization,
      registrationNo: ticket.registrationNo,
      competitions: ticket.competitions,
    });
  } catch (error) { next(error); }
});

async function checkInTicket(req, ticket, metadata) {
  if (!canManageEvent(req, ticket.eventId)) throw new AppError('Insufficient permission', 403);
  if (ticket.status !== 'VALID') throw new AppError('Ticket is not valid for check-in', 422);
  const existing = await Checkin.findUnique({ where: { ticketId: ticket.id } });
  if (existing) throw new AppError('Ticket has already been checked in', 409);
  const checkin = await Checkin.create({
    data: { ticketId: ticket.id, eventId: ticket.eventId, checkedInBy: req.user.id, metadata: metadata ?? null },
  });
  await Ticket.update({ where: { id: ticket.id }, data: { status: 'USED' } });
  return checkin;
}

ticketsRouter.post('/tickets/:ticketId/checkin', requireAuth, async (req, res, next) => {
  try {
    const ticket = await Ticket.findUnique({ where: { id: req.params.ticketId } });
    if (!ticket) throw new AppError('Ticket not found', 404);
    res.status(201).json(await checkInTicket(req, ticket, req.body.metadata));
  } catch (error) { next(error); }
});

ticketsRouter.get('/events/:eventId/tickets', requireAuth, async (req, res, next) => {
  try {
    if (!canManageEvent(req, req.params.eventId)) throw new AppError('Insufficient permission', 403);
    const tickets = await Ticket.findMany({
      where: { eventId: req.params.eventId },
      select: ticketSelectFields,
    });
    res.json(tickets.map((t) => formatTicketResponse(t, false)));
  } catch (error) { next(error); }
});

ticketsRouter.get('/events/:eventId/checkins', requireAuth, async (req, res, next) => {
  try {
    if (!canManageEvent(req, req.params.eventId)) throw new AppError('Insufficient permission', 403);
    res.json(await Checkin.findMany({
      where: { eventId: req.params.eventId },
      include: {
        ticket: { select: { id: true, ticketNo: true, userId: true } },
        checkedByUser: { select: { id: true, name: true, email: true } },
      },
    }));
  } catch (error) { next(error); }
});

ticketsRouter.post('/events/:eventId/checkins', requireAuth, async (req, res, next) => {
  try {
    const ticket = await Ticket.findFirst({ where: { id: req.body.ticketId, eventId: req.params.eventId } });
    if (!ticket) throw new AppError('Ticket not found for event', 404);
    res.status(201).json(await checkInTicket(req, ticket, req.body.metadata));
  } catch (error) { next(error); }
});

ticketsRouter.post('/events/:eventId/checkins/scan', requireAuth, async (req, res, next) => {
  try {
    if (!req.body.qrToken) throw new AppError('qrToken is required', 422);
    const ticket = await Ticket.findFirst({ where: { eventId: req.params.eventId, qrToken: req.body.qrToken } });
    if (!ticket) throw new AppError('Invalid ticket QR code', 404);
    res.status(201).json(await checkInTicket(req, ticket, req.body.metadata));
  } catch (error) { next(error); }
});
