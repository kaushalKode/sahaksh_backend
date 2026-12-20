import PDFDocument from 'pdfkit';
import { Router } from 'express';
import { Event, EventRegistration, Order, Ticket } from '../../models/index.js';
import { hasRole, requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const reportsRouter = Router();

reportsRouter.get('/transactions', requireAuth, async (req, res, next) => {
  try {
    const eventId = req.query.eventId ? String(req.query.eventId) : null;
    const organizationId = req.query.organizationId ? String(req.query.organizationId) : null;
    const owner = hasRole(req, 'OWNER');
    const eventAdmin = eventId && hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId);
    const orgAdmin = organizationId && hasRole(req, 'ORG_ADMIN', 'ORGANIZATION', organizationId);
    if (!owner && !eventAdmin && !orgAdmin) throw new AppError('Owner, Event Admin, or Organization Admin permission is required', 403);
    if (!owner && !eventId && !organizationId) throw new AppError('eventId or organizationId is required', 422);
    const orders = await Order.findMany({
      where: eventId ? { eventId } : {},
      include: { user: { select: { id: true, name: true, email: true, phone: true } }, payments: true, refunds: true, items: true },
      orderBy: { createdAt: 'desc' },
    });
    const visible = organizationId ? orders.filter((order) => order.metadata?.organizationId === organizationId) : orders;
    res.json(visible.map((order) => ({ order, transactions: [
      ...order.payments.map((payment) => ({ type: 'PAYMENT', id: payment.id, status: payment.status, amount: payment.amount, currency: payment.currency, createdAt: payment.createdAt, provider: payment.provider, providerPaymentId: payment.providerPaymentId })),
      ...order.refunds.map((refund) => ({ type: 'REFUND', id: refund.id, status: refund.status, amount: refund.amount, currency: refund.currency, createdAt: refund.createdAt, refundNo: refund.refundNo })),
    ] })));
  } catch (error) { next(error); }
});

function csvCell(value) { return `"${String(value ?? '').replaceAll('"', '""')}"`; }

async function loadAttendees(req) {
  if (!hasRole(req, 'OWNER') && !hasRole(req, 'EVENT_ADMIN', 'EVENT', req.params.eventId)) throw new AppError('Insufficient permission', 403);
  const event = await Event.findUnique({ where: { id: req.params.eventId }, select: { id: true, name: true } });
  if (!event) throw new AppError('Event not found', 404);
  const [tickets, registrations] = await Promise.all([Ticket.findMany({
    where: { eventId: event.id, ...(req.query.ticketType ? { ticketType: String(req.query.ticketType).toUpperCase() } : {}) },
    include: { user: true, eventRegistration: { include: { eventOrganization: { include: { organization: true } } } } },
    orderBy: { createdAt: 'asc' },
  }), EventRegistration.findMany({
    where: { eventId: event.id },
    include: { participant: { include: { user: true } }, eventOrganization: { include: { organization: true } }, ticket: true },
    orderBy: { registeredAt: 'asc' },
  })]);
  const participantRows = registrations
    .filter((registration) => !req.query.ticketType || String(req.query.ticketType).toUpperCase() === 'PARTICIPANT')
    .map((registration) => ({
      image: registration.participant?.user?.avatarUrl ?? '', name: registration.participant?.user?.name ?? '', email: registration.participant?.user?.email ?? '', phone: registration.participant?.user?.phone ?? '',
      ticketNo: registration.ticket?.ticketNo ?? '', ticketType: 'PARTICIPANT', ticketStatus: registration.ticket?.status ?? 'NOT_ISSUED',
      organization: registration.eventOrganization?.organization?.name ?? '', createdAt: registration.registeredAt,
    }));
  const visitorRows = tickets
    .filter((ticket) => ticket.ticketType === 'VISITOR')
    .map((ticket) => ({
      image: ticket.user?.avatarUrl ?? '', name: ticket.user?.name ?? '', email: ticket.user?.email ?? '', phone: ticket.user?.phone ?? '',
      ticketNo: ticket.ticketNo, ticketType: ticket.ticketType, ticketStatus: ticket.status,
      organization: ticket.eventRegistration?.eventOrganization?.organization?.name ?? '', createdAt: ticket.createdAt,
    }));
  const search = String(req.query.search ?? '').trim().toLowerCase();
  return { event, rows: [...participantRows, ...visitorRows].filter((row) => !search || [row.name, row.email, row.phone, row.ticketNo, row.organization].some((value) => String(value).toLowerCase().includes(search))) };
}

reportsRouter.get('/events/:eventId/attendees/export', requireAuth, async (req, res, next) => {
  try {
    const { event, rows } = await loadAttendees(req);
    const format = String(req.query.format ?? 'csv').toLowerCase();
    if (format === 'csv') {
      const headers = ['Image URL', 'Name', 'Email', 'Phone', 'Ticket No', 'Ticket Type', 'Ticket Status', 'Organization', 'Issued At'];
      const content = [headers, ...rows.map((row) => [row.image, row.name, row.email, row.phone, row.ticketNo, row.ticketType, row.ticketStatus, row.organization, new Date(row.createdAt).toISOString()])].map((line) => line.map(csvCell).join(',')).join('\r\n');
      res.type('text/csv').attachment(`${event.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-attendees.csv`).send(content);
      return;
    }
    if (format !== 'pdf') throw new AppError('format must be csv or pdf', 422);
    res.type('application/pdf').attachment(`${event.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-attendees.pdf`);
    const doc = new PDFDocument({ margin: 36, size: 'A4' });
    doc.pipe(res);
    doc.fontSize(18).fillColor('#111827').text('SAHAKSH LEAGUE', { continued: false });
    doc.fontSize(12).fillColor('#374151').text(`Attendee report — ${event.name}`);
    doc.moveDown().fontSize(8).fillColor('#111827');
    rows.forEach((row, index) => {
      if (doc.y > 760) doc.addPage();
      doc.text(`${index + 1}. ${row.name} | ${row.ticketNo} | ${row.ticketType} | ${row.ticketStatus} | ${row.phone || row.email}${row.organization ? ` | ${row.organization}` : ''}`);
    });
    doc.end();
  } catch (error) { next(error); }
});
