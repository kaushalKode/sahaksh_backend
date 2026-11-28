import test from 'node:test';
import assert from 'node:assert/strict';
import { Event, Vote } from '../src/models/index.js';

const id = '000000000000000000000001';

test('event end must be after its start', async () => {
  const event = new Event({ name: 'Test', slug: 'test', startAt: new Date('2026-01-02'), endAt: new Date('2026-01-01'), createdBy: id });
  await assert.rejects(event.validate());
});

test('live vote must be a score from zero to five with no participant', async () => {
  const vote = new Vote({ voterUserId: id, eventId: id, competitionId: id, participantId: id, voteType: 'LIVE_SCORE', voteValue: 5 });
  await assert.rejects(vote.validate());
});

test('support vote needs a participant and exactly one value', async () => {
  const vote = new Vote({ voterUserId: id, eventId: id, competitionId: id, voteType: 'PRE_EVENT_SUPPORT', voteValue: 2 });
  await assert.rejects(vote.validate());
});
