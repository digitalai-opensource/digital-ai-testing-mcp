/**
 * Transaction tool handlers against a stub reporter (tests/api/transactions.test.ts covers the live API itself).
 *  - deviceOs arrives as "IOS"/"ANDROID" for recent records → normalised once at the API boundary
 *  - every transaction JSON carries Speed Index semantics — it is a composite score, not a duration
 *  - groups without a Speed Index sort strictly last in the performance summary
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { normaliseDeviceOs, listTransactions } from '../src/api/transactions.js';
import { registerTransactionTools } from '../src/tools/transaction-tools.js';
import { startStubApi, connectTools, type StubApi, type ToolClient } from './helpers/offline.js';

const TXS = [
  { id: 1, name: 'Login', deviceOs: 'IOS', startTime: '2026-09-17T00:00:00Z', duration: 1000, speedIndex: -1 },
  { id: 2, name: 'Login', deviceOs: 'iOS', startTime: '2024-11-05T00:00:00Z', duration: 1000, speedIndex: 900 },
  { id: 3, name: 'Login', deviceOs: 'ANDROID', startTime: '2026-09-01T00:00:00Z', duration: 1000, speedIndex: 800 },
  { id: 4, name: 'Checkout', deviceOs: 'Android', startTime: '2026-09-02T00:00:00Z', duration: 1000, speedIndex: 0 },
  { id: 5, name: 'NoSI', deviceOs: 'Android', startTime: '2026-09-03T00:00:00Z', duration: 1000, speedIndex: -1 },
];

let api: StubApi;
let tools: ToolClient;

beforeAll(async () => {
  api = await startStubApi((req) => (req.path === '/reporter/api/transactions/list' ? { count: null, data: TXS } : undefined));
  tools = await connectTools(registerTransactionTools);
});
afterAll(async () => { await tools.close(); await api.close(); });

describe('normaliseDeviceOs (pure)', () => {
  it('folds every casing to iOS / Android and leaves anything else alone', () => {
    for (const v of ['IOS', 'ios', 'iOS', ' iOS ']) assert.equal(normaliseDeviceOs(v), 'iOS');
    for (const v of ['ANDROID', 'android', 'Android']) assert.equal(normaliseDeviceOs(v), 'Android');
    assert.equal(normaliseDeviceOs('Windows'), 'Windows');
    assert.equal(normaliseDeviceOs(undefined), undefined);
  });
});

describe('deviceOs casing at the API boundary', () => {
  it('listTransactions returns normalised deviceOs and still maps the -1 Speed Index sentinel to null', async () => {
    const txs = await listTransactions();
    assert.deepEqual(txs.slice(0, 3).map((t) => t.deviceOs), ['iOS', 'iOS', 'Android']);
    assert.equal(txs[0].speedIndex, null);
  });

  it('list_transactions(deviceOs: "iOS") includes records the API stored as "IOS"', async () => {
    const j = await tools.callJson('list_transactions', { deviceOs: 'iOS' });
    assert.deepEqual((j.transactions as Array<{ id: number }>).map((t) => t.id).sort(), [1, 2]);
  });
});

describe('Speed Index semantics', () => {
  it('transaction JSON says Speed Index is a composite score, not a duration', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['list_transactions', {}],
      ['get_transaction_performance_summary', { groupBy: 'name' }],
      ['get_performance_trend', { lookbackDays: 730 }],
    ];
    for (const [tool, args] of cases) {
      const j = await tools.callJson(tool, args);
      const si = (j.metricSemantics as { speedIndex?: { unit?: string; notADuration?: boolean } } | undefined)?.speedIndex;
      assert.equal(si?.unit, 'SI', tool);
      assert.equal(si?.notADuration, true, tool);
    }
  });

  it('get_transaction_performance_summary sorts groups without a Speed Index strictly last; 0 or less is not recorded', async () => {
    const j = await tools.callJson('get_transaction_performance_summary', { groupBy: 'name' });
    const groups = j.groups as Array<{ name: string; avgSpeedIndex: number | null; speedIndexRecorded: number }>;
    const order = groups.map((g) => [g.name, g.avgSpeedIndex] as const);
    assert.equal(order[0][0], 'Login', 'the one group with a Speed Index first');
    // Login: -1 (not recorded), 900, 800 -> 850, from 2 recorded runs. A 0 or -1 would have ranked a group as the best.
    assert.equal(groups.find((g) => g.name === 'Login')!.avgSpeedIndex, 850);
    assert.equal(groups.find((g) => g.name === 'Login')!.speedIndexRecorded, 2);
    assert.equal(groups.find((g) => g.name === 'Checkout')!.avgSpeedIndex, null, 'a Speed Index of 0 is not recorded');
  });
});

describe('get_transaction_performance_summary size controls', () => {
  it('topN caps the groups and reports totalGroups / truncated', async () => {
    const j = await tools.callJson('get_transaction_performance_summary', { groupBy: 'name', topN: 1 });
    assert.equal(j.totalGroups, 3);
    assert.equal(j.truncated, true);
    assert.equal((j.groups as unknown[]).length, 1);
  });

  it('minCount drops thin groups and counts them; the default shows everything untruncated', async () => {
    const j = await tools.callJson('get_transaction_performance_summary', { groupBy: 'name', minCount: 2 });
    assert.deepEqual((j.groups as Array<{ name: string }>).map((g) => g.name), ['Login']);
    assert.equal(j.groupsBelowMinCount, 2);
    const all = await tools.callJson('get_transaction_performance_summary', { groupBy: 'name' });
    assert.equal(all.truncated, false);
    assert.equal(all.groupsBelowMinCount, undefined);
  });

  it('the text output says how many groups were left out', async () => {
    const { text } = await tools.call('get_transaction_performance_summary', { groupBy: 'name', topN: 1, outputFormat: 'human' });
    assert.match(text, /showing 1\)/);
    assert.match(text, /2 more group\(s\) not shown/);
  });
});
