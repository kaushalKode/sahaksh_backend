import test from 'node:test';
import assert from 'node:assert/strict';
import { hasRole } from '../src/shared/auth.js';
import { prisma } from '../src/models/index.js';
import { eventDisplayRouter } from '../src/modules/public/event-display.js';

const admin = (path, method, duties = [], eventId = 'event-1') => ({
  method, originalUrl: `/api/v1${path}`,
  roles: [{ role: { code: 'EVENT_ADMIN' }, scopeType: 'EVENT', scopeId: eventId }],
  eventDuties: duties.map((duty) => ({ eventId, duty })),
});

test('event admin rights are restricted to the assigned duty and event', () => {
  const checkin = admin('/events/event-1/checkins/scan', 'POST', ['CHECK_IN']);
  assert.equal(hasRole(checkin, 'EVENT_ADMIN', 'EVENT', 'event-1'), true);
  assert.equal(hasRole(checkin, 'EVENT_ADMIN', 'EVENT', 'event-2'), false);
  assert.equal(hasRole(admin('/results', 'POST', ['CHECK_IN']), 'EVENT_ADMIN', 'EVENT', 'event-1'), false);
  assert.equal(hasRole(admin('/results', 'POST', ['JUDGE']), 'EVENT_ADMIN', 'EVENT', 'event-1'), true);
  assert.equal(hasRole(admin('/events/event-1/competitions', 'POST', ['JUDGE']), 'EVENT_ADMIN', 'EVENT', 'event-1'), false);
  const creator = admin('/events/event-1/attendees', 'POST', ['PARTICIPANT_CREATION']);
  creator.body = { role: 'PARTICIPANT' };
  assert.equal(hasRole(creator, 'EVENT_ADMIN', 'EVENT', 'event-1'), true);
  creator.body.role = 'VISITOR';
  assert.equal(hasRole(creator, 'EVENT_ADMIN', 'EVENT', 'event-1'), false);
  assert.equal(hasRole(admin('/events/event-1', 'PATCH', ['CHECK_IN']), 'EVENT_ADMIN', 'EVENT', 'event-1'), false);
  assert.equal(hasRole(admin('/events/event-1', 'PATCH', ['EVENT_OPERATIONS']), 'EVENT_ADMIN', 'EVENT', 'event-1'), true);
  assert.equal(hasRole(admin('/media/media-1/moderation', 'PATCH', ['PHOTO_VERIFICATION']), 'EVENT_ADMIN', 'EVENT', 'event-1'), true);
  assert.equal(hasRole(admin('/media/media-1/moderation', 'PATCH', ['CHECK_IN']), 'EVENT_ADMIN', 'EVENT', 'event-1'), false);
  assert.equal(hasRole(admin('/organizations', 'POST', ['ORGANIZATION_REGISTRATION']), 'EVENT_ADMIN', 'EVENT', 'event-1'), true);
  assert.equal(hasRole(admin('/events/event-1/display', 'PATCH'), 'EVENT_ADMIN', 'EVENT', 'event-1'), true);
  assert.equal(hasRole({ roles: [{ role: { code: 'OWNER' } }] }, 'EVENT_ADMIN', 'EVENT', 'any'), true);
});

test('public display masks pending and disputed judge scores and returns audience metrics', async () => {
  const saved = [
    [prisma.event, 'findFirst'], [prisma.competition, 'findMany'],
    [prisma.registrationCompetition, 'findMany'], [prisma.media, 'findMany'], [prisma.vote, 'groupBy'],
  ].map(([obj, key]) => [obj, key, obj[key]]);
  const settings = { enabled: true, showParticipants: true, showScores: true, showCompetitions: false, showActivities: false };
  const result = { score: 12, rank: 1, points: 3, status: 'LIVE', updatedAt: new Date(Date.now() - 700000), disputes: [{ id: 'dispute' }] };
  prisma.event.findFirst = async () => ({ id: 'event-1', slug: 'event', displaySettings: settings });
  prisma.registrationCompetition.findMany = async () => [{ id: 'entry', competitionId: 'comp', competition: { id: 'comp' }, category: { id: 'cat' }, eventRegistration: { participant: { id: 'part' }, eventOrganization: { organization: { id: 'org' } } }, result }];
  prisma.vote.groupBy = async () => [{ participantId: 'part', competitionId: 'comp', voteType: 'LIVE_SCORE', _count: { _all: 2 }, _avg: { voteValue: 4 }, _sum: { voteValue: 8 } }];
  const handler = eventDisplayRouter.stack.find((layer) => layer.route?.path === '/public/events/:slug/event-day').route.stack[0].handle;
  try {
    const response = {};
    const res = { json(body) { response.body = body; } };
    const next = (error) => { if (error) throw error; };
    await handler({ params: { slug: 'event' } }, res, next);
    assert.equal(response.body.entries[0].judgeResult, null);
    assert.deepEqual(response.body.entries[0].liveAudienceScore, { average: 4, total: 8, count: 2 });
    assert.equal('activities' in response.body, false);
    result.disputes = [];
    await handler({ params: { slug: 'event' } }, res, next);
    assert.equal(response.body.entries[0].judgeResult.score, 12);
    result.updatedAt = new Date();
    await handler({ params: { slug: 'event' } }, res, next);
    assert.equal(response.body.entries[0].judgeResult, null);
  } finally {
    for (const [obj, key, original] of saved) obj[key] = original;
  }
});
