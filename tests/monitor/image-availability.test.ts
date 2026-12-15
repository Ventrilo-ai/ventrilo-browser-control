import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  screenshotAvailability,
  type ImageState,
} from '../../extension/agents/images.ts';

const loading = { state: 'loading' } satisfies ImageState;
const missing = {
  state: 'unavailable',
  reason: 'missing',
} satisfies ImageState;

void it('uses the saving browser’s access state for an unavailable screenshot', () => {
  assert.deepEqual(screenshotAvailability(loading, 'removed'), {
    state: 'unavailable',
    reason: 'removed',
  });
  assert.deepEqual(screenshotAvailability(missing, 'uninstall-reported'), {
    state: 'unavailable',
    reason: 'uninstall-reported',
  });
  assert.deepEqual(screenshotAvailability(loading, 'sign-in-required'), {
    state: 'unavailable',
    reason: 'sign-in-required',
  });
  assert.deepEqual(screenshotAvailability(loading, 'owner-unknown'), {
    state: 'unavailable',
    reason: 'owner-unknown',
  });
  assert.equal(screenshotAvailability(loading, null), loading);
});

void it('retains loaded pixels and distinguishes confirmed absence from offline', () => {
  const ready = {
    state: 'ready',
    id: 'screenshot',
    url: 'blob:preview',
  } satisfies ImageState;
  const noReceipt = {
    state: 'unavailable',
    reason: 'receipt-unavailable',
  } satisfies ImageState;
  assert.equal(screenshotAvailability(ready, 'removed'), ready);
  assert.equal(screenshotAvailability(missing, 'offline'), missing);
  assert.equal(screenshotAvailability(missing, 'sign-in-required'), missing);
  assert.equal(screenshotAvailability(missing, 'owner-unknown'), missing);
  assert.equal(screenshotAvailability(noReceipt, 'offline'), noReceipt);
  assert.deepEqual(screenshotAvailability(loading, 'offline'), {
    state: 'unavailable',
    reason: 'offline',
  });
  assert.equal(screenshotAvailability(null, 'removed'), null);
});

void it('keeps a relay removal through a delayed offline snapshot until a newer grant is known', () => {
  const removal = {
    state: 'unavailable',
    reason: 'uninstall-reported',
  } satisfies ImageState;
  assert.equal(screenshotAvailability(removal, 'offline'), removal);
  assert.deepEqual(screenshotAvailability(removal, 'offline', true), {
    state: 'unavailable',
    reason: 'offline',
  });
});
