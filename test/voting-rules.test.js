import test from 'node:test';
import assert from 'node:assert/strict';
import { validateLiveVoteRange } from '../src/shared/dates.js';

test('live scoring range accepts ordered integer bounds from zero to five', () => {
  assert.doesNotThrow(() => validateLiveVoteRange(0, 5));
  assert.doesNotThrow(() => validateLiveVoteRange(2, 2));
  for (const [min, max] of [[-1, 5], [0, 6], [4, 3], [0.5, 5], [0, '5']]) {
    assert.throws(() => validateLiveVoteRange(min, max), /Live vote range/);
  }
});
