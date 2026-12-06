import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import jwt from 'jsonwebtoken';
import { app } from '../src/app.js';
import { env } from '../src/config/env.js';
import {
  AuditLog, Checkin, Commission, Event, EventOrganization, EventPricing,
  EventRegistration, Order, OrderItem, OrganizationMember, Payment, Refund,
  RegistrationCompetition, Ticket, User, UserRole, prisma,
} from '../src/models/index.js';

function invokeApp({ method = 'GET', url, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const rawBody = body === undefined ? '' : JSON.stringify(body);
    const req = new PassThrough();
    req.url = url;
    req.originalUrl = url;
    req.method = method;
    req.headers = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    req.socket = { remoteAddress: '127.0.0.1', destroy() {} };
    req.connection = req.socket;
    if (rawBody) {
      req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(Buffer.byteLength(rawBody));
    }

    const resHeaders = {};
    let statusCode = 200;
    const chunks = [];
    const res = new EventEmitter();
    res.locals = {};
    Object.defineProperty(res, 'statusCode', {
      get: () => statusCode,
      set: (v) => { statusCode = v; },
    });
    res.setHeader = (k, v) => { resHeaders[k.toLowerCase()] = v; };
    res.getHeader = (k) => resHeaders[k.toLowerCase()];
    res.removeHeader = (k) => { delete resHeaders[k.toLowerCase()]; };
    res.writeHead = (code, hdrs = {}) => {
      statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) res.setHeader(k, v);
      return res;
    };
    res.write = (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true; };
    res.end = (chunk) => {
      if (chunk !== undefined) res.write(chunk);
      res.finished = true;
      res.emit('finish');
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({ status: statusCode, body: text ? JSON.parse(text) : null });
    };

    app(req, res, reject);
    if (rawBody) req.push(rawBody);
    req.push(null);
  });
}

function makeToken(userId) {
  return jwt.sign(
    { sub: userId, tv: 0 },
    env.jwtSecret,
    { expiresIn: '1h', algorithm: 'HS256', issuer: env.jwtIssuer, audience: env.jwtAudience },
  );
}

function snapshot(objs) {
  return objs.map((obj) => ({ obj, copy: { ...obj } }));
}

function restore(snaps) {
  for (const { obj, copy } of snaps) {
    for (const k of Object.keys(obj)) {
      if (!(k in copy)) delete obj[k];
    }
    Object.assign(obj, copy);
  }
}

test('visitor ticket checkout -> simulated failure + retry -> auto ticket issuance + QR check-in -> refund reversal', async () => {
  const snaps = snapshot([
    env, User, UserRole, Event, EventPricing, OrganizationMember,
    EventOrganization, Order, OrderItem, Payment, Ticket, Checkin,
    Commission, Refund, AuditLog, prisma,
  ]);

  const db = {
    orders: [],
    orderItems: [],
    payments: [],
    tickets: [],
    checkins: [],
    commissions: [],
    refunds: [],
    audits: [],
    event: { id: 'evt-1', name: 'Sahaksh League 2026', slug: 'sahaksh-2026', status: 'PUBLISHED' },
  };
  let seq = 1;
  const nextId = (p) => `${p}-${seq++}`;

  env.jwtSecret = 'test-secret-for-unit-tests-only-123456';
  env.nodeEnv = 'development';
  env.enableMockPayments = true;
  env.paymentProvider = 'MOCK';

  User.findUnique = async ({ where }) => ({ id: where.id, status: 'ACTIVE', tokenVersion: 0 });
  UserRole.findMany = async ({ where }) => {
    if (where.userId === 'admin-1') {
      return [{ role: { code: 'EVENT_ADMIN' }, scopeType: 'EVENT', scopeId: 'evt-1' }];
    }
    return [{ role: { code: 'VISITOR' }, scopeType: 'GLOBAL', scopeId: null }];
  };

  Event.findUnique = async ({ where }) => (where.id === 'evt-1' ? db.event : null);
  EventPricing.findFirst = async ({ where }) => (
    where.chargeType === 'TICKET' ? { id: 'prc-1', amount: 299, currency: 'INR' } : null
  );
  OrganizationMember.findMany = async () => [{ organizationId: 'org-1' }];
  EventOrganization.findFirst = async () => ({
    id: 'eo-1', eventId: 'evt-1', organizationId: 'org-1',
    status: 'APPROVED', commissionParticipantAmount: 150, commissionVisitorAmount: 50,
  });
  EventOrganization.findUnique = async ({ where }) => (
    where.id === 'eo-1'
      ? { id: 'eo-1', eventId: 'evt-1', organizationId: 'org-1', status: 'APPROVED', commissionVisitorAmount: 50 }
      : null
  );

  Order.create = async ({ data }) => {
    const row = { id: nextId('ord'), status: 'PENDING', createdAt: new Date(), ...data };
    db.orders.push(row);
    return row;
  };
  Order.findUnique = async ({ where }) => db.orders.find((o) => o.id === where.id) ?? null;
  Order.update = async ({ where, data }) => {
    const row = db.orders.find((o) => o.id === where.id);
    Object.assign(row, data);
    return row;
  };

  OrderItem.create = async ({ data }) => {
    const row = { id: nextId('oi'), status: 'ACTIVE', ...data };
    db.orderItems.push(row);
    return row;
  };
  OrderItem.findUnique = async ({ where }) => db.orderItems.find((i) => i.id === where.id) ?? null;
  OrderItem.findMany = async ({ where }) => db.orderItems.filter((i) => (
    (!where.orderId || i.orderId === where.orderId) &&
    (!where.status || i.status === where.status)
  ));
  OrderItem.update = async ({ where, data }) => {
    const row = db.orderItems.find((i) => i.id === where.id);
    Object.assign(row, data);
    return row;
  };
  OrderItem.count = async ({ where }) => db.orderItems.filter((i) => (
    (!where.orderId || i.orderId === where.orderId) &&
    (!where.type || i.type === where.type) &&
    (!where.status || i.status === where.status)
  )).length;

  Payment.create = async ({ data }) => {
    const row = { id: nextId('pay'), ...data };
    db.payments.push(row);
    return row;
  };
  Payment.findUnique = async ({ where }) => db.payments.find((p) => (
    (where.id && p.id === where.id) ||
    (where.providerPaymentId && p.providerPaymentId === where.providerPaymentId)
  )) ?? null;
  Payment.update = async ({ where, data }) => {
    const row = db.payments.find((p) => p.id === where.id);
    Object.assign(row, data);
    return row;
  };

  Ticket.create = async ({ data }) => {
    const row = { id: nextId('tkt'), createdAt: new Date(), updatedAt: new Date(), ...data };
    db.tickets.push(row);
    return { ...row };
  };
  Ticket.findUnique = async ({ where }) => {
    const row = db.tickets.find((t) => (
      (where.id && t.id === where.id) ||
      (where.orderItemId && t.orderItemId === where.orderItemId)
    ));
    return row ? { ...row } : null;
  };
  Ticket.findFirst = async ({ where }) => {
    const row = db.tickets.find((t) => (
      (!where.eventId || t.eventId === where.eventId) &&
      (!where.qrToken || t.qrToken === where.qrToken)
    ));
    return row ? { ...row } : null;
  };
  Ticket.findMany = async ({ where }) => db.tickets
    .filter((t) => (!where.userId || t.userId === where.userId))
    .map(({ qrToken: _q, ...rest }) => ({ ...rest, event: db.event }));
  Ticket.update = async ({ where, data }) => {
    const row = db.tickets.find((t) => t.id === where.id);
    Object.assign(row, data);
    return { ...row };
  };
  Ticket.updateMany = async ({ where, data }) => {
    for (const row of db.tickets) {
      if (!where.orderItemId || row.orderItemId === where.orderItemId) Object.assign(row, data);
    }
    return { count: 1 };
  };

  Checkin.findUnique = async ({ where }) => db.checkins.find((c) => c.ticketId === where.ticketId) ?? null;
  Checkin.create = async ({ data }) => {
    const row = { id: nextId('chk'), checkedInAt: new Date(), ...data };
    db.checkins.push(row);
    return row;
  };

  Commission.findFirst = async ({ where }) => db.commissions.find((c) => (
    (!where.orderId || c.orderId === where.orderId) &&
    (!where.commissionType || c.commissionType === where.commissionType) &&
    (!where.status?.not || c.status !== where.status.not)
  )) ?? null;
  Commission.create = async ({ data }) => {
    const row = { id: nextId('com'), ...data };
    db.commissions.push(row);
    return row;
  };
  Commission.update = async ({ where, data }) => {
    const row = db.commissions.find((c) => c.id === where.id);
    Object.assign(row, data);
    return row;
  };

  Refund.create = async ({ data }) => {
    const row = { id: nextId('ref'), status: 'PENDING', ...data };
    db.refunds.push(row);
    return row;
  };
  Refund.findUnique = async ({ where }) => db.refunds.find((r) => r.id === where.id) ?? null;
  Refund.update = async ({ where, data }) => {
    const row = db.refunds.find((r) => r.id === where.id);
    Object.assign(row, data);
    return row;
  };
  AuditLog.create = async ({ data }) => {
    const row = { id: nextId('aud'), ...data };
    db.audits.push(row);
    return row;
  };

  prisma.$queryRaw = async () => [{ total: 0 }];
  prisma.$transaction = async (fn) => fn({
    order: Order,
    orderItem: OrderItem,
    payment: Payment,
    ticket: Ticket,
    commission: Commission,
    eventOrganization: EventOrganization,
    registrationCompetition: RegistrationCompetition,
    eventRegistration: EventRegistration,
  });

  try {
    const visitorToken = makeToken('vis-1');
    const adminToken = makeToken('admin-1');

    // 1. Visitor creates a ticket order for 2 tickets
    const orderRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/orders/tickets',
      headers: { authorization: `Bearer ${visitorToken}` },
      body: { eventId: 'evt-1', quantity: 2 },
    });
    assert.equal(orderRes.status, 201);
    assert.equal(orderRes.body.order.total, 598);
    assert.equal(orderRes.body.items.length, 2);
    const orderId = orderRes.body.order.id;

    // 2. Initiate simulated checkout session
    const checkoutRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/payments/checkout',
      headers: { authorization: `Bearer ${visitorToken}` },
      body: { orderId },
    });
    assert.equal(checkoutRes.status, 201);
    assert.equal(checkoutRes.body.payment.status, 'PENDING');
    assert.equal(checkoutRes.body.checkout.mode, 'SIMULATED');
    const sessionPaymentId = checkoutRes.body.checkout.providerPaymentId;

    // 3. Simulate FAILED payment -> order stays PENDING for retry
    const failRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/payments/mock/simulate',
      headers: { authorization: `Bearer ${visitorToken}` },
      body: { providerPaymentId: sessionPaymentId, outcome: 'FAILED', failureReason: 'Insufficient funds' },
    });
    assert.equal(failRes.status, 200);
    assert.equal(failRes.body.payment.status, 'FAILED');
    assert.equal(failRes.body.orderStatus, 'PENDING');
    assert.equal(db.tickets.length, 0);

    // 4. Retry checkout & simulate CAPTURED -> tickets auto-issued + VISITOR commission recorded
    const retryCheckout = await invokeApp({
      method: 'POST',
      url: '/api/v1/payments/checkout',
      headers: { authorization: `Bearer ${visitorToken}` },
      body: { orderId },
    });
    assert.equal(retryCheckout.status, 201);

    const captureRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/payments/mock/simulate',
      headers: { authorization: `Bearer ${visitorToken}` },
      body: { providerPaymentId: retryCheckout.body.checkout.providerPaymentId, outcome: 'CAPTURED' },
    });
    assert.equal(captureRes.status, 201);
    assert.equal(captureRes.body.payment.status, 'CAPTURED');
    assert.equal(captureRes.body.tickets.length, 2);
    assert.equal(captureRes.body.tickets[0].qrToken, undefined);
    assert.equal(db.orders[0].status, 'PAID');
    assert.equal(db.commissions.length, 1);
    assert.equal(db.commissions[0].commissionType, 'VISITOR');
    assert.equal(db.commissions[0].commissionAmount, 100);

    // 5. Visitor views /tickets/me and fetches QR for ticket 1, Event Admin scans QR
    const myTicketsRes = await invokeApp({
      method: 'GET',
      url: '/api/v1/tickets/me',
      headers: { authorization: `Bearer ${visitorToken}` },
    });
    assert.equal(myTicketsRes.status, 200);
    assert.equal(myTicketsRes.body.length, 2);
    assert.equal(myTicketsRes.body[0].qrToken, undefined);

    const tkt1 = myTicketsRes.body[0];
    const qrRes = await invokeApp({
      method: 'GET',
      url: `/api/v1/tickets/${tkt1.id}/qr`,
      headers: { authorization: `Bearer ${visitorToken}` },
    });
    assert.equal(qrRes.status, 200);
    assert.ok(qrRes.body.qrToken);

    const scanRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/events/evt-1/checkins/scan',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { qrToken: qrRes.body.qrToken },
    });
    assert.equal(scanRes.status, 201);
    assert.equal(db.tickets.find((t) => t.id === tkt1.id).status, 'USED');

    // 6. Event cancelled -> refund both items -> tickets become REFUNDED and VISITOR commission reverses
    db.event.status = 'CANCELLED';
    for (const item of db.orderItems) {
      const refCreate = await invokeApp({
        method: 'POST',
        url: '/api/v1/refunds',
        headers: { authorization: `Bearer ${adminToken}` },
        body: { orderId, orderItemId: item.id, refundType: 'EVENT_CANCELLED', reason: 'Event cancelled', amount: 299 },
      });
      assert.equal(refCreate.status, 201);
      const refProcess = await invokeApp({
        method: 'POST',
        url: `/api/v1/refunds/${refCreate.body.id}/process`,
        headers: { authorization: `Bearer ${adminToken}` },
        body: { providerRef: 'SIM-REF-1' },
      });
      assert.equal(refProcess.status, 200);
    }
    assert.equal(db.orders[0].status, 'REFUNDED');
    assert.ok(db.tickets.every((t) => t.status === 'REFUNDED'));
    assert.equal(db.commissions[0].status, 'REVERSED');
    assert.equal(db.commissions.length, 2);
  } finally {
    restore(snaps);
  }
});

test('POST /api/v1/payments/mock works for participant entries and is blocked in production', async () => {
  const snaps = snapshot([
    env, User, UserRole, RegistrationCompetition, EventRegistration,
    EventOrganization, Order, OrderItem, Payment, Ticket, Commission, prisma,
  ]);

  const db = {
    orders: [],
    orderItems: [],
    payments: [],
    tickets: [],
    commissions: [],
    reg: { id: 'reg-1', eventId: 'evt-1', participantId: 'part-1', eventOrganizationId: 'eo-1', status: 'PENDING' },
    entry: { id: 'rc-1', eventRegistrationId: 'reg-1', competitionId: 'comp-1', entryFee: 499, currency: 'INR', status: 'PENDING' },
  };
  let seq = 1;
  const nextId = (p) => `${p}-${seq++}`;

  env.jwtSecret = 'test-secret-for-unit-tests-only-123456';
  env.nodeEnv = 'development';
  env.enableMockPayments = true;
  env.paymentProvider = 'MOCK';

  User.findUnique = async ({ where }) => ({ id: where.id, status: 'ACTIVE', tokenVersion: 0 });
  UserRole.findMany = async () => [{ role: { code: 'ORG_ADMIN' }, scopeType: 'ORGANIZATION', scopeId: 'org-1' }];

  RegistrationCompetition.findMany = async () => [{ ...db.entry, eventRegistration: db.reg }];
  RegistrationCompetition.updateMany = async ({ data }) => {
    Object.assign(db.entry, data);
    return { count: 1 };
  };
  EventRegistration.findMany = async () => [{
    ...db.reg,
    participant: { id: 'part-1', userId: 'part-user-1' },
    eventOrganization: { id: 'eo-1', organizationId: 'org-1', status: 'APPROVED', commissionParticipantAmount: 150 },
  }];
  EventRegistration.updateMany = async ({ data }) => {
    Object.assign(db.reg, data);
    return { count: 1 };
  };
  EventOrganization.findUnique = async () => ({
    id: 'eo-1', organizationId: 'org-1', status: 'APPROVED', commissionParticipantAmount: 150,
  });

  OrderItem.findFirst = async () => null;
  OrderItem.create = async ({ data }) => {
    const row = { id: nextId('oi'), status: 'ACTIVE', ...data };
    db.orderItems.push(row);
    return row;
  };
  OrderItem.findMany = async () => db.orderItems;
  Order.create = async ({ data }) => {
    const row = { id: nextId('ord'), status: 'PENDING', ...data };
    db.orders.push(row);
    return row;
  };
  Order.findUnique = async ({ where }) => db.orders.find((o) => o.id === where.id) ?? null;
  Order.update = async ({ where, data }) => {
    const row = db.orders.find((o) => o.id === where.id);
    Object.assign(row, data);
    return row;
  };
  Payment.findUnique = async () => null;
  Payment.create = async ({ data }) => {
    const row = { id: nextId('pay'), ...data };
    db.payments.push(row);
    return row;
  };
  Commission.findFirst = async () => null;
  Commission.create = async ({ data }) => {
    const row = { id: nextId('com'), ...data };
    db.commissions.push(row);
    return row;
  };
  Ticket.findUnique = async ({ where }) => (
    db.tickets.find((t) => (
      (where.eventRegistrationId && t.eventRegistrationId === where.eventRegistrationId) ||
      (where.orderItemId && t.orderItemId === where.orderItemId)
    )) ?? null
  );
  Ticket.create = async ({ data }) => {
    const row = { id: nextId('tkt'), createdAt: new Date(), updatedAt: new Date(), ...data };
    db.tickets.push(row);
    return { ...row };
  };

  prisma.$transaction = async (fn) => fn({
    order: Order,
    orderItem: OrderItem,
    payment: Payment,
    ticket: Ticket,
    commission: Commission,
    eventOrganization: EventOrganization,
    registrationCompetition: RegistrationCompetition,
    eventRegistration: EventRegistration,
  });

  try {
    const orgAdminToken = makeToken('org-admin-1');

    // Org admin creates order for their participant's pending competition entry
    const orderRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/orders',
      headers: { authorization: `Bearer ${orgAdminToken}` },
      body: { eventId: 'evt-1', registrationCompetitionIds: ['rc-1'] },
    });
    assert.equal(orderRes.status, 201);
    assert.equal(orderRes.body.order.total, 499);

    // Org admin pays via 1-step mock payment
    const payRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/payments/mock',
      headers: { authorization: `Bearer ${orgAdminToken}` },
      body: { orderId: orderRes.body.order.id },
    });
    assert.equal(payRes.status, 201);
    assert.equal(db.entry.status, 'CONFIRMED');
    assert.equal(db.reg.status, 'CONFIRMED');
    assert.equal(db.tickets.length, 1);
    assert.equal(db.tickets[0].ticketType, 'PARTICIPANT');
    assert.equal(db.tickets[0].userId, 'part-user-1');
    assert.equal(db.commissions[0].commissionType, 'PARTICIPANT');
    assert.equal(db.commissions[0].commissionAmount, 150);

    // Blocked in production
    env.nodeEnv = 'production';
    const prodRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/payments/mock',
      headers: { authorization: `Bearer ${orgAdminToken}` },
      body: { orderId: orderRes.body.order.id },
    });
    assert.equal(prodRes.status, 404);
  } finally {
    restore(snaps);
  }
});
