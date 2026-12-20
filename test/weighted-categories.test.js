import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import jwt from 'jsonwebtoken';
import { app } from '../src/app.js';
import { env } from '../src/config/env.js';
import {
  AuditLog, Category, Comment, Competition, Event, EventOrganization,
  EventPricing, EventRegistration, OrganizationMember, Participant,
  RegistrationCompetition, Result, User, UserRole, prisma,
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

test('weighted category creation, auto-assignment on registration, weigh-in finalization, and grouped views', async () => {
  const snaps = snapshot([
    env, User, UserRole, Event, Competition, Category, EventOrganization,
    OrganizationMember, Participant, EventPricing, EventRegistration,
    RegistrationCompetition, Result, Comment, AuditLog, prisma,
  ]);

  const now = Date.now();
  const db = {
    event: {
      id: 'evt-1',
      name: 'Sahaksh League 2026',
      slug: 'sahaksh-2026',
      status: 'LIVE',
      startAt: new Date(now + 86400000 * 5),
      endAt: new Date(now + 86400000 * 6),
      registrationStart: new Date(now - 86400000),
      registrationEnd: new Date(now + 86400000 * 4),
    },
    competition: { id: 'comp-1', eventId: 'evt-1', name: 'Bench Press', slug: 'bench-press', type: 'STRENGTH', status: 'OPEN' },
    categories: [],
    registrations: [],
    entries: [],
    results: [],
    audits: [],
    participant: {
      id: 'part-1',
      userId: 'part-user-1',
      displayName: 'Aarav',
      weight: 72,
      user: { id: 'part-user-1', name: 'Aarav', username: 'aarav', age: 24, weight: 72, avatarUrl: null, bio: null },
    },
    org: { id: 'org-1', name: 'Iron Gym', slug: 'iron-gym' },
    eo: { id: 'eo-1', eventId: 'evt-1', organizationId: 'org-1', status: 'APPROVED' },
  };
  let seq = 1;
  const nextId = (p) => `${p}-${seq++}`;

  env.jwtSecret = 'test-secret-for-unit-tests-only-123456';

  User.findUnique = async ({ where }) => ({ id: where.id, name: 'Test User', status: 'ACTIVE', tokenVersion: 0 });
  User.update = async ({ data }) => {
    Object.assign(db.participant.user, data);
    return db.participant.user;
  };
  UserRole.findMany = async ({ where }) => {
    if (where.userId === 'admin-1') {
      return [{ role: { code: 'EVENT_ADMIN' }, scopeType: 'EVENT', scopeId: 'evt-1' }];
    }
    if (where.userId === 'org-admin-1') {
      return [{ role: { code: 'ORG_ADMIN' }, scopeType: 'ORGANIZATION', scopeId: 'org-1' }];
    }
    return [{ role: { code: 'PARTICIPANT' }, scopeType: 'GLOBAL', scopeId: null }];
  };

  Event.findUnique = async ({ where }) => (where.id === 'evt-1' ? db.event : null);
  Event.findFirst = async ({ where }) => (where.slug === 'sahaksh-2026' ? db.event : null);
  Competition.findFirst = async ({ where }) => (
    (!where.id || where.id === 'comp-1') && (!where.eventId || where.eventId === 'evt-1')
      ? { ...db.competition, categories: [...db.categories] }
      : null
  );
  Competition.findUnique = async ({ where }) => (
    where.id === 'comp-1' ? { ...db.competition, categories: [...db.categories] } : null
  );
  Competition.findMany = async () => [{ ...db.competition, categories: [...db.categories] }];

  Category.findMany = async ({ where }) => db.categories
    .filter((c) => (!where?.competitionId || c.competitionId === where.competitionId) && (!where?.id?.not || c.id !== where.id.not))
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.minWeight ?? 0) - (b.minWeight ?? 0));
  Category.create = async ({ data }) => {
    const row = { id: nextId('cat'), minWeight: null, maxWeight: null, sortOrder: 0, ...data };
    db.categories.push(row);
    return row;
  };

  EventOrganization.findFirst = async () => db.eo;
  OrganizationMember.findFirst = async () => ({ id: 'mem-1', organizationId: 'org-1', userId: 'part-user-1', status: 'ACTIVE' });
  Participant.findUnique = async () => db.participant;
  Participant.update = async ({ data }) => {
    Object.assign(db.participant, data);
    return db.participant;
  };
  EventPricing.findFirst = async () => ({ id: 'prc-1', amount: 499, currency: 'INR' });

  EventRegistration.findFirst = async ({ where }) => db.registrations.find((r) => (
    (!where.id || r.id === where.id) &&
    (!where.eventId || r.eventId === where.eventId) &&
    (!where.participantId || r.participantId === where.participantId)
  )) ?? null;
  EventRegistration.create = async ({ data }) => {
    const row = { id: nextId('reg'), ...data };
    db.registrations.push(row);
    return row;
  };

  RegistrationCompetition.findMany = async ({ where }) => db.entries
    .filter((e) => (
      (!where?.eventRegistrationId || e.eventRegistrationId === where.eventRegistrationId) &&
      (!where?.competitionId || e.competitionId === where.competitionId) &&
      (!where?.categoryId || e.categoryId === where.categoryId) &&
      (!where?.weighInStatus || e.weighInStatus === where.weighInStatus)
    ))
    .map((e) => ({
      ...e,
      competition: db.competition,
      category: db.categories.find((c) => c.id === e.categoryId) ?? null,
      result: db.results.find((r) => r.registrationCompetitionId === e.id) ?? null,
      eventRegistration: {
        ...db.registrations.find((r) => r.id === e.eventRegistrationId),
        participant: db.participant,
        eventOrganization: { ...db.eo, organization: db.org },
      },
    }));
  RegistrationCompetition.create = async ({ data }) => {
    const row = { id: nextId('rc'), ...data };
    db.entries.push(row);
    return row;
  };
  RegistrationCompetition.update = async ({ where, data }) => {
    const row = db.entries.find((e) => e.id === where.id);
    Object.assign(row, data);
    return {
      ...row,
      category: db.categories.find((c) => c.id === row.categoryId) ?? null,
      competition: db.competition,
    };
  };

  Result.findMany = async ({ where }) => db.results
    .filter((r) => !where?.registrationCompetitionId?.in || where.registrationCompetitionId.in.includes(r.registrationCompetitionId))
    .map((r) => {
      const entry = db.entries.find((e) => e.id === r.registrationCompetitionId);
      return {
        ...r,
        registrationCompetition: {
          ...entry,
          category: db.categories.find((c) => c.id === entry.categoryId) ?? null,
          eventRegistration: {
            ...db.registrations.find((reg) => reg.id === entry.eventRegistrationId),
            participant: db.participant,
            eventOrganization: { ...db.eo, organization: db.org },
          },
        },
      };
    });

  Comment.findMany = async () => [];
  AuditLog.create = async ({ data }) => {
    const row = { id: nextId('aud'), ...data };
    db.audits.push(row);
    return row;
  };
  prisma.$queryRaw = async () => [];
  prisma.$transaction = async (fn) => fn({
    eventRegistration: EventRegistration,
    registrationCompetition: RegistrationCompetition,
    participant: Participant,
    user: User,
    auditLog: AuditLog,
  });

  try {
    const adminToken = makeToken('admin-1');
    const orgAdminToken = makeToken('org-admin-1');
    const participantToken = makeToken('part-user-1');

    // 1. Create 3 non-overlapping weighted categories
    const c1 = await invokeApp({
      method: 'POST',
      url: '/api/v1/events/evt-1/categories',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { competitionId: 'comp-1', name: 'Lightweight (<= 65 kg)', code: 'U65', maxWeight: 65, sortOrder: 1 },
    });
    assert.equal(c1.status, 201);

    const c2 = await invokeApp({
      method: 'POST',
      url: '/api/v1/events/evt-1/categories',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { competitionId: 'comp-1', name: 'Middleweight (65 - 80 kg)', code: '65_80', minWeight: 65, maxWeight: 80, sortOrder: 2 },
    });
    assert.equal(c2.status, 201);

    const c3 = await invokeApp({
      method: 'POST',
      url: '/api/v1/events/evt-1/categories',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { competitionId: 'comp-1', name: 'Heavyweight (80+ kg)', code: '80_PLUS', minWeight: 80, sortOrder: 3 },
    });
    assert.equal(c3.status, 201);

    // Reject overlapping category range
    const overlapRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/events/evt-1/categories',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { competitionId: 'comp-1', name: 'Bad Overlap', code: 'BAD', minWeight: 70, maxWeight: 90 },
    });
    assert.equal(overlapRes.status, 422);

    // Reject maxWeight <= minWeight
    const badOrderRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/events/evt-1/categories',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { competitionId: 'comp-1', name: 'Bad Order', code: 'ORD', minWeight: 90, maxWeight: 80 },
    });
    assert.equal(badOrderRes.status, 422);

    // 2. Reject explicit out-of-range category during registration
    const badRegRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/organizations/org-1/event-registrations',
      headers: { authorization: `Bearer ${orgAdminToken}` },
      body: {
        eventId: 'evt-1',
        participantId: 'part-1',
        competitionEntries: [{ competitionId: 'comp-1', categoryId: c1.body.id }],
      },
    });
    assert.equal(badRegRes.status, 422);

    // 3. Auto-drop 72 kg participant into Middleweight (65 - 80 kg), weighInStatus = PENDING
    const regRes = await invokeApp({
      method: 'POST',
      url: '/api/v1/organizations/org-1/event-registrations',
      headers: { authorization: `Bearer ${orgAdminToken}` },
      body: {
        eventId: 'evt-1',
        participantId: 'part-1',
        competitionEntries: [{ competitionId: 'comp-1' }],
      },
    });
    assert.equal(regRes.status, 201);
    const entry = regRes.body.competitionEntries[0];
    assert.equal(entry.categoryId, c2.body.id);
    assert.equal(entry.registeredWeight, 72);
    assert.equal(entry.weighInStatus, 'PENDING');
    const registrationId = regRes.body.registration.id;

    // 4. Weigh-in day: non-admin cannot finalize weigh-in
    const unauthWeighIn = await invokeApp({
      method: 'POST',
      url: `/api/v1/events/evt-1/registrations/${registrationId}/weigh-in`,
      headers: { authorization: `Bearer ${participantToken}` },
      body: { weighInWeight: 82.5 },
    });
    assert.equal(unauthWeighIn.status, 403);

    // Event Admin finalizes weigh-in at 82.5 kg -> moves participant to Heavyweight (80+ kg)
    const weighInRes = await invokeApp({
      method: 'POST',
      url: `/api/v1/events/evt-1/registrations/${registrationId}/weigh-in`,
      headers: { authorization: `Bearer ${adminToken}` },
      body: { weighInWeight: 82.5, notes: 'Official scale weigh-in' },
    });
    assert.equal(weighInRes.status, 200);
    assert.equal(weighInRes.body.weighInStatus, 'FINALIZED');
    assert.equal(weighInRes.body.entries[0].categoryId, c3.body.id);
    assert.equal(weighInRes.body.entries[0].weighInWeight, 82.5);
    assert.equal(weighInRes.body.entries[0].registeredWeight, 72);
    assert.ok(db.audits.some((a) => a.action === 'WEIGH_IN_FINALIZED'));

    // 5. Verify weigh-in list & category-grouped leaderboard/public views
    const weighInList = await invokeApp({
      method: 'GET',
      url: '/api/v1/events/evt-1/weigh-ins?weighInStatus=FINALIZED',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(weighInList.status, 200);
    assert.equal(weighInList.body.length, 1);

    db.results.push({ id: 'res-1', registrationCompetitionId: entry.id, score: 120, rank: 1, points: 10, status: 'VERIFIED' });

    const groupedLb = await invokeApp({
      method: 'GET',
      url: '/api/v1/competitions/comp-1/leaderboard?grouped=true',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(groupedLb.status, 200);
    assert.equal(groupedLb.body.groups.length, 3);
    assert.equal(groupedLb.body.groups[2].category.id, c3.body.id);
    assert.equal(groupedLb.body.groups[2].results.length, 1);

    const publicComp = await invokeApp({
      method: 'GET',
      url: `/api/v1/public/events/sahaksh-2026/competitions/comp-1?categoryId=${c3.body.id}`,
    });
    assert.equal(publicComp.status, 200);
    assert.equal(publicComp.body.participants.length, 1);
    assert.equal(publicComp.body.participants[0].weighInStatus, 'FINALIZED');
    assert.equal(publicComp.body.participants[0].weighInWeight, 82.5);
    assert.equal(publicComp.body.categoryGroups.length, 3);
  } finally {
    restore(snaps);
  }
});
