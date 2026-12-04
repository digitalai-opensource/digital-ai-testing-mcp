/**
 * Test debugging, many failures at once: diagnosed failures grouped by where they broke (src/utils/failure-clusters.ts).
 */
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { clusterFailures, type BatchItem } from '../src/utils/failure-clusters.js';

const run = (testId: number, name: string, o: Partial<BatchItem>): BatchItem => ({ uuid: `u-${testId}`, testId, name, verdict: 'app-changed', confidence: 'likely', ...o });

describe('failures grouped by where they broke', () => {
  it('runs of different tests that broke at the same step are one cause, fixed once through the map', () => {
    const items = [
      run(1, 'Open Bill Pay', { phase: 'Go to Bill Pay', locator: 'com.acme:id/billpay', build: '2.0/7', device: 'Phone A', mapId: 'map-1', flowId: 'open-bill-pay' }),
      run(2, 'Pay a bill', { phase: 'Go to Bill Pay', locator: 'com.acme:id/billpay', build: '2.0/7', device: 'Phone B', mapId: 'map-1', flowId: 'submit-bill-pay' }),
      run(3, 'Open Bill Pay', { phase: 'Go to Bill Pay', locator: 'com.acme:id/billpay', build: '2.0/7', device: 'Phone C', mapId: 'map-1', flowId: 'open-bill-pay' }),
      run(4, 'Transfer', { phase: 'Go to Transfer', locator: 'com.acme:id/transfer', build: '2.0/7', device: 'Phone A' }),
    ];
    const c = clusterFailures(items);
    assert.equal(c.length, 2);
    assert.equal(c[0].runs, 3);
    assert.deepEqual(c[0].tests, ['Open Bill Pay', 'Pay a bill']);
    assert.deepEqual(c[0].mapFlows, ['map-1:open-bill-pay', 'map-1:submit-bill-pay']);
    assert.equal(c[0].example.testId, 3, 'the newest run is the example');
    assert.match(c[0].next, /One cause for 3 run\(s\): map the new build \(2\.0\/7\) read-only[\s\S]*app_map_compare[\s\S]*app_map_flows repair/);
    assert.match(c[1].next, /check that step's locator on a phone with the new build \(check_locators\); the same change repairs every test in this group/);
  });

  it('failures without a step are grouped by verdict and cause; a device group says no test needs changing', () => {
    const items = [
      run(10, 'A', { verdict: 'device-or-environment', causeKey: 'session lost', device: 'Phone D' }),
      run(11, 'B', { verdict: 'device-or-environment', causeKey: 'session lost', device: 'Phone D' }),
      run(12, 'C', { verdict: 'test-logic', causeKey: 'session lost' }),
    ];
    const c = clusterFailures(items);
    assert.equal(c.length, 2, 'the same cause under two verdicts stays two groups');
    assert.equal(c[0].verdict, 'device-or-environment');
    assert.match(c[0].next, /Not the tests: the phone\(s\) Phone D\. Re-run on another phone before changing any test/);
  });

  it('a group of mixed verdicts is named by the commonest and lists the others', () => {
    const c = clusterFailures([
      run(1, 'A', { locator: 'x', verdict: 'app-changed' }), run(2, 'B', { locator: 'x', verdict: 'app-changed' }), run(3, 'C', { locator: 'x', verdict: 'unknown' }),
    ]);
    assert.equal(c.length, 1);
    assert.equal(c[0].verdict, 'app-changed');
    assert.deepEqual(c[0].verdicts, { 'app-changed': 2, unknown: 1 });
  });

  it('a possible app defect is never to be made to pass', () => {
    assert.match(clusterFailures([run(1, 'A', { verdict: 'possible-app-defect', causeKey: 'expected 3 got 2' })])[0].next, /Never weaken the check/);
  });
});
