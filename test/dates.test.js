import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import jwt from 'jsonwebtoken';
import { app } from '../src/app.js';
import { env } from '../src/config/env.js';
import { Event, User, UserRole } from '../src/models/index.js';
import {
  normalizeDateFields,
  parseDateInput,
  validateCompetitionDates,
  validateEventDates,
} from '../src/shared/dates.js';
import { AppError, errorHandler } from '../src/shared/errors.js';

test('parseDateInput accepts datetime-local, full ISO, and Date inputs', () => {
  const local = parseDateInput('2026-12-20T13:00', 'startAt', { required: true });
  assert.ok(local instanceof Date);
  assert.ok(!Number.isNaN(local.valueOf()));

  const iso = parseDateInput('2026-12-20T13:00:00.000Z', 'startAt', { required: true });
  assert.equal(iso.toISOString(), '2026-12-20T13:00:00.000Z');

  const dateObj = new Date('2026-12-20T19:00:00.000Z');
  assert.equal(parseDateInput(dateObj, 'endAt'), dateObj);
});

test('parseDateInput handles optional empty/null and rejects invalid dates', () => {
  assert.equal(parseDateInput(undefined, 'registrationStart'), undefined);
  assert.equal(parseDateInput('', 'registrationStart'), null);
  assert.equal(parseDateInput(null, 'registrationStart'), null);

  assert.throws(
    () => parseDateInput('', 'startAt', { required: true }),
    (err) => err instanceof AppError && err.statusCode === 422,
  );
  assert.throws(
    () => parseDateInput('not-a-date', 'startAt', { required: true }),
    (err) => err instanceof AppError && err.statusCode === 422,
  );
});

test('normalizeDateFields and chronological validators enforce date ordering', () => {
  const payload = {
    startAt: '2026-12-20T13:00',
    endAt: '2026-12-20T19:00',
    registrationStart: '',
  };
  normalizeDateFields(payload, ['registrationStart', 'registrationEnd'], ['startAt', 'endAt']);
  assert.ok(payload.startAt instanceof Date);
  assert.ok(payload.endAt instanceof Date);
  assert.equal(payload.registrationStart, null);
  assert.equal('registrationEnd' in payload, false);

  assert.doesNotThrow(() => validateEventDates(payload));
  assert.throws(
    () => validateEventDates({ startAt: new Date('2026-12-20T19:00:00Z'), endAt: new Date('2026-12-20T13:00:00Z') }),
    (err) => err instanceof AppError && err.statusCode === 422,
  );
  assert.throws(
    () => validateCompetitionDates({ preVoteOpenAt: new Date('2026-12-10T10:00:00Z'), preVoteCloseAt: new Date('2026-12-09T10:00:00Z') }),
    (err) => err instanceof AppError && err.statusCode === 422,
  );
});

function invokeApp({ method, url, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = new PassThrough();
    req.method = method;
    req.url = url;
    req.originalUrl = url;
    req.headers = { ...headers };
    req.socket = { remoteAddress: '127.0.0.1' };
    req.connection = req.socket;

    const rawBody = body === undefined ? '' : JSON.stringify(body);
    if (body !== undefined) {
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

test('POST /api/v1/events converts datetime-local startAt/endAt to Date instances before Prisma create', async () => {
  const origSecret = env.jwtSecret;
  const origUserFindUnique = User.findUnique;
  const origUserRoleFindMany = UserRole.findMany;
  const origEventCreate = Event.create;

  let capturedData;
  env.jwtSecret = 'test-secret-for-unit-tests-only-123456';
  User.findUnique = async () => ({ id: 'owner-1', status: 'ACTIVE', tokenVersion: 0 });
  UserRole.findMany = async () => [{ role: { code: 'OWNER' }, scopeType: 'GLOBAL', scopeId: null }];
  Event.create = async ({ data }) => {
    capturedData = data;
    return { id: 'evt-1', ...data };
  };

  try {
    const token = jwt.sign(
      { sub: 'owner-1', tv: 0 },
      env.jwtSecret,
      { expiresIn: '1h', algorithm: 'HS256', issuer: env.jwtIssuer, audience: env.jwtAudience },
    );
    const res = await invokeApp({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: `Bearer ${token}` },
      body: {
        name: 'Sahaksh League 2026',
        slug: 'sahaksh-league-2026',
        startAt: '2026-12-20T13:00',
        endAt: '2026-12-20T19:00',
        type: 'FITNESS',
        status: 'DRAFT',
        description: 'Sahaksh League is an event of four competitions including BenchPress, DeadLift, PushUps, PullUps.',
      },
    });

    assert.equal(res.status, 201);
    assert.ok(capturedData.startAt instanceof Date);
    assert.ok(capturedData.endAt instanceof Date);
    assert.equal(capturedData.createdBy, 'owner-1');
    assert.ok(capturedData.endAt > capturedData.startAt);
  } finally {
    env.jwtSecret = origSecret;
    User.findUnique = origUserFindUnique;
    UserRole.findMany = origUserRoleFindMany;
    Event.create = origEventCreate;
  }
});

test('PATCH /api/v1/events/:eventId normalizes datetime-local dates and validates against existing event', async () => {
  const origSecret = env.jwtSecret;
  const origUserFindUnique = User.findUnique;
  const origUserRoleFindMany = UserRole.findMany;
  const origEventFindUnique = Event.findUnique;
  const origEventUpdate = Event.update;

  let capturedData;
  env.jwtSecret = 'test-secret-for-unit-tests-only-123456';
  User.findUnique = async () => ({ id: 'owner-1', status: 'ACTIVE', tokenVersion: 0 });
  UserRole.findMany = async () => [{ role: { code: 'OWNER' }, scopeType: 'GLOBAL', scopeId: null }];
  Event.findUnique = async () => ({
    id: 'evt-1',
    startAt: new Date('2026-12-20T13:00:00Z'),
    endAt: new Date('2026-12-20T19:00:00Z'),
    registrationStart: null,
    registrationEnd: null,
  });
  Event.update = async ({ data }) => {
    capturedData = data;
    return { id: 'evt-1', ...data };
  };

  try {
    const token = jwt.sign(
      { sub: 'owner-1', tv: 0 },
      env.jwtSecret,
      { expiresIn: '1h', algorithm: 'HS256', issuer: env.jwtIssuer, audience: env.jwtAudience },
    );

    const okRes = await invokeApp({
      method: 'PATCH',
      url: '/api/v1/events/evt-1',
      headers: { authorization: `Bearer ${token}` },
      body: { registrationStart: '2026-12-01T09:00', registrationEnd: '2026-12-19T23:59' },
    });
    assert.equal(okRes.status, 200);
    assert.ok(capturedData.registrationStart instanceof Date);
    assert.ok(capturedData.registrationEnd instanceof Date);

    const badRes = await invokeApp({
      method: 'PATCH',
      url: '/api/v1/events/evt-1',
      headers: { authorization: `Bearer ${token}` },
      body: { endAt: '2026-12-19T10:00:00Z' },
    });
    assert.equal(badRes.status, 422);
  } finally {
    env.jwtSecret = origSecret;
    User.findUnique = origUserFindUnique;
    UserRole.findMany = origUserRoleFindMany;
    Event.findUnique = origEventFindUnique;
    Event.update = origEventUpdate;
  }
});

test('errorHandler maps Prisma errors to appropriate HTTP status codes', () => {
  const makeRes = () => {
    const out = { statusCode: null, body: null };
    return {
      out,
      status(code) { out.statusCode = code; return this; },
      json(payload) { out.body = payload; return this; },
    };
  };

  const r1 = makeRes();
  errorHandler({ name: 'PrismaClientValidationError', message: 'bad input' }, {}, r1, () => {});
  assert.equal(r1.out.statusCode, 422);

  const r2 = makeRes();
  errorHandler({ code: 'P2002', meta: { target: 'events_slug_key' } }, {}, r2, () => {});
  assert.equal(r2.out.statusCode, 409);

  const r3 = makeRes();
  errorHandler({ code: 'P2025' }, {}, r3, () => {});
  assert.equal(r3.out.statusCode, 404);
});
