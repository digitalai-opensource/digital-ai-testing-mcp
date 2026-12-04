/**
 * Runs of tests generated from an app exploration, found in the reporter by their report key
 * digitalai:explorationRun (column "explorationRun") and the flow each test records (column "explorationFlow").
 * A filter on the custom column alone is slow over a whole project, so it is bounded by the first
 * test id since the exploration (firstTestIdSince).
 */
import { listTestsSortedDesc } from './reporting.js';
import { firstTestIdSince } from './report-recipes.js';

export interface ExplorationRun { testId: number; flow?: string; status: string; startTime?: string; name: string }

/**
 * The runs carrying this exploration's key since `sinceMs`, newest first (at most `limit`). Asked for newest first: an
 * unsorted list answers in storage order, oldest first, and a map whose tests ran more than `limit` times would show
 * its first runs for ever.
 */
export async function explorationRuns(jobId: string, sinceMs: number, limit = 200): Promise<ExplorationRun[]> {
  const first = await firstTestIdSince(sinceMs);
  if (first === null) return [];
  const res = await listTestsSortedDesc({
    filter: [{ property: 'test_id', operator: '>=', value: first }, { property: 'explorationRun', operator: '=', value: jobId }],
    keys: ['explorationFlow'], limit,
  });
  const rows = (res.data ?? []) as unknown as Array<Record<string, unknown>>;
  return rows
    .map((t) => ({
      testId: Number(t.test_id), status: String(t.status ?? ''), name: String(t.name ?? ''),
      ...(t.explorationFlow ? { flow: String(t.explorationFlow) } : {}),
      ...(t.start_time ? { startTime: String(t.start_time) } : {}),
    }))
    .sort((a, b) => b.testId - a.testId);
}
