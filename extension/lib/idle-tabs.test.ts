import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { idleTabProtection } from './idle-tabs.ts';

const url = 'https://example.com/lesson';
const tab = { url, status: 'complete', lastAccessed: 10_000 };
const policy = { kept: false, expectUrl: url, sleep: true, graceMs: 60_000, now: 70_000 };

test('only unchanged, idle browser tabs pass the check', () => {
  assert.equal(idleTabProtection(tab, policy), null);
  for (const change of [
    { active: true }, { pinned: true }, { audible: true }, { status: 'loading' },
    { pendingUrl: url }, { url: 'https://other.example/' }, { lastAccessed: 10_001 },
    { lastAccessed: undefined },
  ]) assert.ok(idleTabProtection({ ...tab, ...change }, policy), JSON.stringify(change));
  assert.ok(idleTabProtection(tab, { ...policy, kept: true }));
  assert.ok(idleTabProtection({ ...tab, url: 'about:blank' }, { ...policy, expectUrl: 'about:blank' }));
});

test('sleep never re-discards sleeping or browser-protected tabs; later archive is independent', () => {
  for (const change of [{ discarded: true }, { autoDiscardable: false }]) {
    assert.ok(idleTabProtection({ ...tab, ...change }, policy));
    assert.equal(idleTabProtection({ ...tab, ...change }, { ...policy, sleep: false }), null);
  }
});
