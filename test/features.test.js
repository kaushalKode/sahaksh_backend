import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import jwt from 'jsonwebtoken';
import { app } from '../src/app.js';
import { env } from '../src/config/env.js';
import {
  AuditLog,
  Category,
  Comment,
  Commission,
  Competition,
  Event,
  EventOrganization,
  EventPricing,
  EventRegistration,
  Order,
  OrderItem,
  Organization,
  OrganizationMember,
  Participant,
  Payment,
  RegistrationCompetition,
  Result,
  Role,
  Ticket,
  User,
  UserRole,
  Vote,
  prisma,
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
      let parsed = text;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        // non-JSON response (e.g. CSV)
      }
      resolve({ status: statusCode, headers: resHeaders, body: parsed });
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

test('org invite link -> participant & visitor self-registration -> mock payment -> QR tickets -> roster export', async () => {
  const snaps = snapshot([
    env, User, Role, UserRole, Organization, OrganizationMember, Event, EventOrganization,
    EventPricing, Competition, Category, Participant, EventRegistration, RegistrationCompetition,
    Order, OrderItem, Payment, Ticket, Commission, AuditLog, prisma,
  ]);

  let seq = 1;
  const nextId = (p) => `${p}-${seq++}`;
  const now = Date.now();
  const db = {
    users: [{ id: 'org-admin-1', name: 'Gym Boss', status: 'ACTIVE', tokenVersion: 0 }],
    roles: [
      { id: 'role-part', code: 'PARTICIPANT' },
      { id: 'role-vis', code: 'VISITOR' },
      { id: 'role-org', code: 'ORG_ADMIN' },
    ],
    userRoles: [{ userId: 'org-admin-1', role: { code: 'ORG_ADMIN' }, scopeType: 'ORGANIZATION', scopeId: 'org-1' }],
    orgs: [{ id: 'org-1', name: 'Iron Forge Gym', slug: 'iron-forge', inviteCode: null, status: 'ACTIVE' }],
    members: [],
    events: [{
      id: 'evt-1',
      name: 'Sahaksh Classic',
      slug: 'sahaksh-classic',
      status: 'PUBLISHED',
      startAt: new Date(now + 86400000),
      endAt: new Date(now + 172800000),
      registrationStart: new Date(now - 86400000),
      registrationEnd: new Date(now + 43200000),
      venueName: 'Main Arena',
      venueCity: 'Pune',
    }],
    eventOrgs: [{ id: 'eo-1', eventId: 'evt-1', organizationId: 'org-1', status: 'APPROVED', commissionParticipantAmount: 150, commissionVisitorAmount: 50 }],
    competitions: [{ id: 'comp-1', eventId: 'evt-1', name: 'Deadlift Max', slug: 'deadlift', type: 'STRENGTH', status: 'OPEN', rules: 'Conventional only' }],
    participants: [],
    registrations: [],
    regComps: [],
    orders: [],
    orderItems: [],
    payments: [],
    tickets: [],
    commissions: [],
    audits: [],
  };

  env.jwtSecret = 'test-secret-for-unit-tests-only-123456';
  env.nodeEnv = 'development';
  env.enableMockPayments = true;
  env.paymentProvider = 'MOCK';

  User.findUnique = async ({ where }) => db.users.find((u) => u.id === where.id || (where.username && u.username === where.username)) ?? null;
  User.findFirst = async ({ where }) => db.users.find((u) => (where.username && u.username === where.username) || (where.email && u.email === where.email)) ?? null;
  User.create = async ({ data }) => {
    const row = { id: nextId('usr'), status: 'ACTIVE', tokenVersion: 0, ...data };
    db.users.push(row);
    return row;
  };
  User.update = async ({ where, data }) => {
    const row = db.users.find((u) => u.id === where.id);
    Object.assign(row, data);
    return row;
  };
  Role.findUnique = async ({ where }) => db.roles.find((r) => r.code === where.code) ?? null;
  UserRole.findMany = async ({ where }) => db.userRoles.filter((ur) => ur.userId === where.userId);
  UserRole.create = async ({ data }) => {
    const role = db.roles.find((r) => r.id === data.roleId);
    const row = { ...data, role };
    db.userRoles.push(row);
    return row;
  };

  Organization.findUnique = async ({ where }) => db.orgs.find((o) => o.id === where.id) ?? null;
  Organization.findFirst = async ({ where }) => db.orgs.find((o) => (
    o.status === where.status &&
    where.OR.some((cond) => (cond.inviteCode && o.inviteCode === cond.inviteCode) || (cond.slug && o.slug === cond.slug))
  )) ?? null;
  Organization.update = async ({ where, data }) => {
    const row = db.orgs.find((o) => o.id === where.id);
    Object.assign(row, data);
    return row;
  };

  OrganizationMember.create = async ({ data }) => {
    const row = { id: nextId('mem'), joinedAt: new Date(), status: 'ACTIVE', ...data };
    db.members.push(row);
    return row;
  };
  OrganizationMember.findMany = async ({ where }) => db.members
    .filter((m) => m.organizationId === where.organizationId)
    .map((m) => {
      const u = db.users.find((user) => user.id === m.userId);
      const roles = db.userRoles.filter((ur) => ur.userId === m.userId);
      return { ...m, user: { ...u, roles } };
    });

  Event.findUnique = async ({ where }) => db.events.find((e) => e.id === where.id) ?? null;
  EventOrganization.findFirst = async ({ where }) => db.eventOrgs.find((eo) => (
    (!where.eventId || eo.eventId === where.eventId) &&
    (!where.organizationId || eo.organizationId === where.organizationId) &&
    (!where.status || eo.status === where.status)
  )) ?? null;
  EventOrganization.findUnique = async ({ where }) => db.eventOrgs.find((eo) => eo.id === where.id) ?? null;
  EventOrganization.findMany = async ({ where }) => db.eventOrgs
    .filter((eo) => eo.organizationId === where.organizationId)
    .map((eo) => ({ ...eo, event: db.events.find((e) => e.id === eo.eventId) }));

  Competition.findMany = async ({ where }) => db.competitions.filter((c) => c.eventId === where.eventId);
  EventPricing.findFirst = async ({ where }) => {
    if (where.chargeType === 'EVENT_REGISTRATION') return { id: 'p1', amount: 499, currency: 'INR' };
    if (where.chargeType === 'TICKET') return { id: 'p2', amount: 299, currency: 'INR' };
    return null;
  };

  Participant.create = async ({ data }) => {
    const row = { id: nextId('part'), ...data };
    db.participants.push(row);
    return row;
  };
  Participant.findUnique = async ({ where }) => db.participants.find((p) => p.userId === where.userId || p.id === where.id) ?? null;
  Participant.update = async ({ where, data }) => {
    const row = db.participants.find((p) => p.id === where.id);
    Object.assign(row, data);
    return row;
  };

  EventRegistration.create = async ({ data }) => {
    const row = { id: nextId('reg'), registeredAt: new Date(), ...data };
    db.registrations.push(row);
    return row;
  };
  EventRegistration.findMany = async () => db.registrations.map((r) => {
    const p = db.participants.find((part) => part.id === r.participantId);
    const u = db.users.find((user) => user.id === p.userId);
    const comps = db.regComps.filter((rc) => rc.eventRegistrationId === r.id).map((rc) => ({
      ...rc,
      competition: db.competitions.find((c) => c.id === rc.competitionId),
      orderItems: db.orderItems.filter((oi) => oi.registrationCompetitionId === rc.id).map((oi) => ({
        ...oi,
        order: db.orders.find((o) => o.id === oi.orderId),
      })),
    }));
    const tkt = db.tickets.find((t) => t.eventRegistrationId === r.id) ?? null;
    return {
      ...r,
      event: db.events.find((e) => e.id === r.eventId),
      participant: { ...p, user: u },
      eventOrganization: db.eventOrgs.find((eo) => eo.id === r.eventOrganizationId),
      competitions: comps,
      ticket: tkt,
    };
  });
  EventRegistration.updateMany = async ({ where, data }) => {
    for (const r of db.registrations) {
      if (where.id.in.includes(r.id)) Object.assign(r, data);
    }
    return { count: 1 };
  };

  RegistrationCompetition.create = async ({ data }) => {
    const row = { id: nextId('rc'), ...data };
    db.regComps.push(row);
    return row;
  };
  RegistrationCompetition.findMany = async ({ where }) => db.regComps.filter((rc) => where.id.in.includes(rc.id));
  RegistrationCompetition.updateMany = async ({ where, data }) => {
    for (const rc of db.regComps) {
      if (where.id.in.includes(rc.id)) Object.assign(rc, data);
    }
    return { count: 1 };
  };

  Order.create = async ({ data }) => {
    const row = { id: nextId('ord'), status: 'PENDING', createdAt: new Date(), ...data };
    db.orders.push(row);
    return row;
  };
  Order.findUnique = async ({ where }) => db.orders.find((o) => o.id === where.id) ?? null;
  Order.findMany = async () => db.orders.map((o) => ({
    ...o,
    event: db.events.find((e) => e.id === o.eventId),
    items: db.orderItems.filter((oi) => oi.orderId === o.id).map((oi) => ({
      ...oi,
      ticket: db.tickets.find((t) => t.orderItemId === oi.id) ?? null,
    })),
  }));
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
  OrderItem.findMany = async ({ where }) => db.orderItems.filter((i) => i.orderId === where.orderId && i.status === where.status);

  Payment.create = async ({ data }) => {
    const row = { id: nextId('pay'), ...data };
    db.payments.push(row);
    return row;
  };
  Payment.findUnique = async ({ where }) => db.payments.find((p) => p.providerPaymentId === where.providerPaymentId) ?? null;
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
      (where.orderItemId && t.orderItemId === where.orderItemId) ||
      (where.eventRegistrationId && t.eventRegistrationId === where.eventRegistrationId)
    ));
    if (!row) return null;
    const u = db.users.find((user) => user.id === row.userId);
    const ev = db.events.find((e) => e.id === row.eventId);
    const reg = row.eventRegistrationId
      ? db.registrations.find((r) => r.id === row.eventRegistrationId)
      : null;
    const comps = reg
      ? db.regComps.filter((rc) => rc.eventRegistrationId === reg.id).map((rc) => ({
          id: rc.id,
          status: rc.status,
          competition: db.competitions.find((c) => c.id === rc.competitionId),
          category: null,
        }))
      : undefined;
    return {
      ...row,
      user: u,
      event: ev,
      eventRegistration: reg ? { ...reg, eventOrganization: { organization: db.orgs[0] }, competitions: comps } : null,
    };
  };
  Ticket.findMany = async ({ where }) => db.tickets
    .filter((t) => !where.userId || t.userId === where.userId)
    .map((row) => ({
      ...row,
      user: db.users.find((user) => user.id === row.userId),
      event: db.events.find((e) => e.id === row.eventId),
      eventRegistration: null,
    }));

  Commission.findFirst = async () => null;
  Commission.create = async ({ data }) => {
    const row = { id: nextId('com'), ...data };
    db.commissions.push(row);
    return row;
  };
  AuditLog.create = async ({ data }) => {
    const row = { id: nextId('aud'), ...data };
    db.audits.push(row);
    return row;
  };

  prisma.$transaction = async (fn) => fn({
    user: User,
    userRole: UserRole,
    organizationMember: OrganizationMember,
    participant: Participant,
    eventRegistration: EventRegistration,
    registrationCompetition: RegistrationCompetition,
    order: Order,
    orderItem: OrderItem,
    payment: Payment,
    ticket: Ticket,
    commission: Commission,
    eventOrganization: EventOrganization,
    auditLog: AuditLog,
  });

  try {
    const orgToken = makeToken('org-admin-1');

    // 1. Org admin gets invite code/link (auto-generated)
    const inviteRes = await invokeApp({
      method: 'GET',
      url: '/api/v1/organizations/org-1/invite',
      headers: { authorization: `Bearer ${orgToken}` },
    });
    assert.equal(inviteRes.status, 200);
    assert.ok(inviteRes.body.inviteCode);
    assert.equal(inviteRes.body.invitePath, `/join/${inviteRes.body.inviteCode}`);

    // 2. Public lookup of org link
    const publicOrgRes = await invokeApp({
      method: 'GET',
      url: `/api/v1/public/organizations/${inviteRes.body.inviteCode}`,
    });
    assert.equal(publicOrgRes.status, 200);
    assert.equal(publicOrgRes.body.organization.name, 'Iron Forge Gym');
    assert.equal(publicOrgRes.body.events.length, 1);

    // 3. Participant self-registers via org link with username, age, weight
    const partRegRes = await invokeApp({
      method: 'POST',
      url: `/api/v1/public/organizations/${inviteRes.body.inviteCode}/register`,
      body: {
        role: 'PARTICIPANT',
        name: 'Rohan Sharma',
        username: 'Rohan_99',
        email: 'rohan@example.com',
        password: 'password123',
        age: 24,
        weight: 74.5,
        eventId: 'evt-1',
        competitionIds: ['comp-1'],
      },
    });
    assert.equal(partRegRes.status, 201);
    assert.equal(partRegRes.body.user.username, 'rohan_99');
    assert.equal(partRegRes.body.user.age, 24);
    assert.equal(partRegRes.body.user.weight, 74.5);
    assert.equal(partRegRes.body.order.total, 499);
    assert.ok(partRegRes.body.token);

    // 4. Participant runs mock checkout & payment -> gets PARTICIPANT QR ticket with weight & competitions
    const pCheckout = await invokeApp({
      method: 'POST',
      url: '/api/v1/payments/checkout',
      headers: { authorization: `Bearer ${partRegRes.body.token}` },
      body: { orderId: partRegRes.body.order.id },
    });
    assert.equal(pCheckout.status, 201);

    const pCapture = await invokeApp({
      method: 'POST',
      url: '/api/v1/payments/mock/simulate',
      headers: { authorization: `Bearer ${partRegRes.body.token}` },
      body: { providerPaymentId: pCheckout.body.checkout.providerPaymentId, outcome: 'CAPTURED' },
    });
    assert.equal(pCapture.status, 201);
    assert.equal(pCapture.body.tickets.length, 1);
    assert.equal(pCapture.body.tickets[0].ticketType, 'PARTICIPANT');

    const pQr = await invokeApp({
      method: 'GET',
      url: `/api/v1/tickets/${pCapture.body.tickets[0].id}/qr`,
      headers: { authorization: `Bearer ${partRegRes.body.token}` },
    });
    assert.equal(pQr.status, 200);
    assert.ok(pQr.body.qrToken);
    assert.equal(pQr.body.holder.weight, 74.5);
    assert.equal(pQr.body.competitions[0].name, 'Deadlift Max');

    // 5. Visitor self-registers via org link & pays -> gets VISITOR QR ticket
    const visRegRes = await invokeApp({
      method: 'POST',
      url: `/api/v1/public/organizations/${inviteRes.body.inviteCode}/register`,
      body: {
        role: 'VISITOR',
        name: 'Ananya Verma',
        username: 'ananya_v',
        phone: '+919999888877',
        password: 'password123',
        age: 26,
        weight: 58,
        eventId: 'evt-1',
        quantity: 1,
      },
    });
    assert.equal(visRegRes.status, 201);
    assert.equal(visRegRes.body.order.total, 299);

    const vCapture = await invokeApp({
      method: 'POST',
      url: '/api/v1/payments/mock/simulate',
      headers: { authorization: `Bearer ${visRegRes.body.token}` },
      body: { orderId: visRegRes.body.order.id, outcome: 'CAPTURED' },
    });
    assert.equal(vCapture.status, 201);
    assert.equal(vCapture.body.tickets[0].ticketType, 'VISITOR');

    // 6. Participant updates avatarUrl, bio, name via PATCH /users/me
    const patchRes = await invokeApp({
      method: 'PATCH',
      url: '/api/v1/users/me',
      headers: { authorization: `Bearer ${partRegRes.body.token}` },
      body: { bio: 'Powerlifter from Pune', avatarUrl: 'https://example.com/dp.png', weight: 75 },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.body.bio, 'Powerlifter from Pune');
    assert.equal(patchRes.body.weight, 75);

    // 7. Org admin inspects structured roster & downloads labeled CSV
    const rosterRes = await invokeApp({
      method: 'GET',
      url: '/api/v1/organizations/org-1/roster',
      headers: { authorization: `Bearer ${orgToken}` },
    });
    assert.equal(rosterRes.status, 200);
    assert.equal(rosterRes.body.participants.length, 1);
    assert.equal(rosterRes.body.visitors.length, 1);
    assert.equal(rosterRes.body.participants[0].username, 'rohan_99');
    assert.equal(rosterRes.body.visitors[0].username, 'ananya_v');

    const csvRes = await invokeApp({
      method: 'GET',
      url: '/api/v1/organizations/org-1/roster/export',
      headers: { authorization: `Bearer ${orgToken}` },
    });
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers['content-type'], /text\/csv/);
    assert.match(csvRes.body, /"Role".*"Weight \(kg\)".*"Competitions"/);
    assert.match(csvRes.body, /rohan_99/);
    assert.match(csvRes.body, /ananya_v/);
  } finally {
    restore(snaps);
  }
});

test('public discovery, competition comments, visitor /votes/me, /comments/me, and /users/me/events', async () => {
  const snaps = snapshot([
    env, User, UserRole, Event, Competition, RegistrationCompetition,
    EventRegistration, Participant, Ticket, Vote, Comment, Result, prisma,
  ]);

  const db = {
    comments: [],
    votes: [],
    event: { id: 'evt-1', name: 'Sahaksh Open', slug: 'sahaksh-open', status: 'LIVE', startAt: new Date(), endAt: new Date(), venueName: 'Arena 1', venueCity: 'Mumbai' },
    comp: {
      id: 'comp-1',
      eventId: 'evt-1',
      name: 'Bench Press',
      slug: 'bench-press',
      type: 'STRENGTH',
      status: 'LIVE',
      votingEnabled: true,
      preVoteOpenAt: new Date(Date.now() - 10000),
      preVoteCloseAt: new Date(Date.now() + 10000),
      liveVoteOpenAt: new Date(Date.now() - 10000),
      liveVoteCloseAt: new Date(Date.now() + 10000),
      liveVoteMin: 0,
      liveVoteMax: 5,
    },
  };

  env.jwtSecret = 'test-secret-for-unit-tests-only-123456';
  User.findUnique = async ({ where }) => ({ id: where.id, name: 'Visitor One', username: 'vis1', status: 'ACTIVE', tokenVersion: 0 });
  UserRole.findMany = async () => [{ role: { code: 'VISITOR' }, scopeType: 'GLOBAL', scopeId: null }];

  Event.findMany = async () => [{ ...db.event, competitions: [db.comp], _count: { registrations: 1, competitions: 1 } }];
  Event.findFirst = async () => db.event;
  Competition.findFirst = async () => db.comp;
  EventRegistration.findMany = async () => [{ id: 'reg-1', eventId: 'evt-1', participantId: 'part-1' }];
  RegistrationCompetition.findFirst = async () => ({ id: 'rc-1', eventRegistrationId: 'reg-1', competitionId: 'comp-1' });
  RegistrationCompetition.findMany = async () => [{
    id: 'rc-1',
    status: 'CONFIRMED',
    category: null,
    result: null,
    eventRegistration: {
      eventOrganization: { organization: { id: 'org-1', name: 'Iron Forge', slug: 'iron-forge' } },
      participant: { id: 'part-1', displayName: 'Athlete A', weight: 80, user: { id: 'u-part', name: 'Athlete A', username: 'ath_a', age: 25, weight: 80, avatarUrl: null, bio: 'Bio' } },
    },
  }];

  Vote.findFirst = async () => null;
  Vote.create = async ({ data }) => {
    const row = { id: `v-${db.votes.length + 1}`, createdAt: new Date(), ...data };
    db.votes.push(row);
    return row;
  };
  Vote.findMany = async ({ where }) => db.votes.filter((v) => v.voterUserId === where.voterUserId);

  Comment.create = async ({ data }) => {
    const row = { id: `c-${db.comments.length + 1}`, createdAt: new Date(), ...data };
    db.comments.push(row);
    return row;
  };
  Comment.findMany = async ({ where }) => db.comments.filter((c) => (!where.authorUserId || c.authorUserId === where.authorUserId));

  Ticket.findMany = async () => [{
    id: 'tkt-1',
    ticketNo: 'TKT-123',
    ticketType: 'VISITOR',
    status: 'USED',
    event: db.event,
    checkin: { checkedInAt: new Date() },
  }];
  Participant.findUnique = async () => null;
  prisma.$queryRaw = async () => [];

  try {
    const visToken = makeToken('vis-1');

    const pubEvents = await invokeApp({ method: 'GET', url: '/api/v1/public/events' });
    assert.equal(pubEvents.status, 200);
    assert.equal(pubEvents.body.length, 1);

    const voteRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/events/evt-1/competitions/comp-1/support',
      headers: { authorization: `Bearer ${visToken}` },
      body: { participantId: 'part-1' },
    });
    assert.equal(voteRes.status, 201);

    const commentRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/events/evt-1/competitions/comp-1/comments',
      headers: { authorization: `Bearer ${visToken}` },
      body: { participantId: 'part-1', body: 'Great lift!' },
    });
    assert.equal(commentRes.status, 201);

    const compView = await invokeApp({ method: 'GET', url: '/api/v1/public/events/sahaksh-open/competitions/comp-1' });
    assert.equal(compView.status, 200);
    assert.equal(compView.body.participants.length, 1);
    assert.equal(compView.body.comments.length, 1);

    const myVotes = await invokeApp({ method: 'GET', url: '/api/v1/votes/me', headers: { authorization: `Bearer ${visToken}` } });
    assert.equal(myVotes.status, 200);
    assert.equal(myVotes.body.length, 1);

    const myComments = await invokeApp({ method: 'GET', url: '/api/v1/comments/me', headers: { authorization: `Bearer ${visToken}` } });
    assert.equal(myComments.status, 200);
    assert.equal(myComments.body.length, 1);

    const myEvents = await invokeApp({ method: 'GET', url: '/api/v1/users/me/events', headers: { authorization: `Bearer ${visToken}` } });
    assert.equal(myEvents.status, 200);
    assert.equal(myEvents.body.visiting.length, 1);
    assert.equal(myEvents.body.visiting[0].visitState, 'VISITED');
  } finally {
    restore(snaps);
  }
});
