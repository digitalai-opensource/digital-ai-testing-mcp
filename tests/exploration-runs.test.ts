/**
 * Runs of the tests generated from a map, as app_map_flows shows them (src/api/exploration-runs.ts). The reporter's
 * list answers in storage order (oldest first) unless a sort is sent: the newest runs must be the ones returned.
 * A stub reporter: no network.
 */
import { describe, it, beforeAll, afterAll, vi } from 'vitest';
import assert from 'node:assert/strict';
import { startStubApi, type StubApi, type StubRequest } from './helpers/offline.js';

// The first test id since the map was made is found by its own lookups (tests/report-recipes.test.ts covers them).
vi.mock('../src/api/report-recipes.js', () => ({ firstTestIdSince: async () => 1 }));

const { explorationRuns } = await import('../src/api/exploration-runs.js');

const T0 = Date.parse('2030-01-01T00:00:00Z');
// 250 nightly runs of one flow, stored oldest first; the last 3 nights failed.
const RUNS = Array.from({ length: 250 }, (_, i) => ({
  test_id: i + 1, name: 'explored flows', status: i >= 247 ? 'Failed' : 'Passed', start_time: new Date(T0 + i * 86_400_000).toISOString(),
  explorationRun: 'explore-nightly1', explorationFlow: 'open-orders',
}));

function list(req: StubRequest) {
  const body = req.json as { sort?: Array<{ property: string; descending?: boolean }>; limit?: number; page?: number };
  const s = body.sort?.[0];
  const rows = s ? [...RUNS].sort((a, b) => (Date.parse(a.start_time) - Date.parse(b.start_time)) * (s.descending ? -1 : 1)) : RUNS;
  const limit = body.limit ?? 50, page = body.page ?? 1;
  return { count: rows.length, data: rows.slice((page - 1) * limit, page * limit) };
}

describe('explorationRuns', () => {
  let api: StubApi;
  beforeAll(async () => { api = await startStubApi((req) => (req.path === '/reporter/api/tests/list' ? list(req) : undefined)); });
  afterAll(async () => { await api.close(); });

  it('returns the NEWEST runs when a map’s tests ran more often than the limit', async () => {
    const runs = await explorationRuns('explore-nightly1', T0);
    assert.equal(runs.length, 200);
    assert.equal(runs[0].testId, 250, 'the newest run first');
    assert.equal(runs[0].status, 'Failed', 'tonight’s result, not the first night’s');
    assert.ok(runs.every((r) => r.testId > 50), 'the oldest 50 are the ones left out');
    const asked = api.requests.find((r) => r.path === '/reporter/api/tests/list')!.json as { sort?: Array<{ property: string; descending?: boolean }> };
    assert.deepEqual(asked.sort, [{ property: 'start_time', descending: true }]);
  });
});
