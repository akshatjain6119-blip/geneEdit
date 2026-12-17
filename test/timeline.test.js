import test from 'node:test';
import assert from 'node:assert/strict';
import { pxFromEvent, pxToTimeSec, timeSecToPx, clipMediaTimeSec } from '../public/timelineMath.js';

test('timeline px <-> seconds and clip seek math', () => {
  const px = pxFromEvent(230, 50, 20); // 200
  assert.equal(px, 200);
  assert.equal(pxToTimeSec(px), 10);
  assert.equal(pxToTimeSec(100), 0);
  assert.equal(timeSecToPx(10), 200);
  assert.equal(clipMediaTimeSec(12, 10, 5, 3000), 5);
  assert.equal(clipMediaTimeSec(15, 10, 5, 3000), null);
});
