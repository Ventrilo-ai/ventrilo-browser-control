import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  browserDefaultName,
  browserDisplayName,
} from '../../extension/agents/browser-names.ts';
import type { MonitorBrowser } from '../../src/monitor/index.ts';

void it('keeps labels readable and extends matching short identifiers only when needed', () => {
  const revision = '33333333-3333-4333-8333-333333333333';
  const work: MonitorBrowser = {
    id: 'abcd1111-1111-4111-8111-111111111111',
    online: false,
    lastSeen: 0,
    version: '0.83.0',
    naming: { nickname: 'Café', revision, platform: 'mac' },
    access: { state: 'authorized', revision },
  };
  const personal: MonitorBrowser = {
    ...work,
    id: 'abcd2222-2222-4222-8222-222222222222',
    naming: { nickname: 'cafe\u0301', revision, platform: 'win' },
  };
  const defaulted: MonitorBrowser = {
    ...work,
    id: 'ffff1111-1111-4111-8111-111111111111',
    naming: { nickname: null, revision, platform: 'mac' },
  };
  const browsers = [work, personal, defaulted];
  assert.equal(browserDefaultName(personal), 'Chrome on Windows');
  assert.equal(browserDisplayName(work.id, browsers), 'Café · abcd1');
  assert.equal(browserDisplayName(personal.id, browsers), 'cafe\u0301 · abcd2');
  assert.equal(browserDisplayName(defaulted.id, browsers), 'Chrome on Mac');
  assert.equal(browserDisplayName(work.id, [work]), 'Café');
  assert.equal(browserDisplayName(personal.id, [work]), 'Chrome · abcd2222');

  const chromeAccount: MonitorBrowser = {
    ...defaulted,
    naming: { ...defaulted.naming, defaultName: 'me@example.test - Device 2' },
  };
  const custom: MonitorBrowser = {
    ...work,
    naming: { ...work.naming, nickname: 'me@example.test - Device 2' },
  };
  assert.equal(browserDefaultName(chromeAccount), 'me@example.test - Device 2');
  assert.equal(
    browserDisplayName(chromeAccount.id, [chromeAccount, custom]),
    'me@example.test - Device 2',
  );
  assert.equal(
    browserDisplayName(custom.id, [chromeAccount, custom]),
    'me@example.test - Device 2 · abcd',
  );
});
