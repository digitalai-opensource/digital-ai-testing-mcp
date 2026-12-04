/**
 * Test debugging, many failures at once: the failed runs of a window (optionally one map's tests, or names that contain a
 * text), each diagnosed read-only as debug_test_failure does, then grouped by where they broke (failure-clusters.ts).
 */
import { listTests } from './reporting.js';
import { firstTestIdSince } from './report-recipes.js';
import { diagnoseFailure, type DebugDeps } from './test-debug.js';
import { clusterFailures, type BatchItem, type FailureCluster } from '../utils/failure-clusters.js';
import { causeGroupKey, causeQuote } from '../utils/failure-cause.js';
import type { TestFilterField } from '../types/digital-ai.js';

export interface BatchRequest {
  projectName?: string;
  /** How far back (hours, default 24), or an ISO start time. */
  sinceHours?: number;
  since?: string;
  /** Only the tests generated from this map (their report key explorationRun). */
  mapId?: string;
  nameContains?: string;
  /** Only runs by this user (the key's own user name for "my failures"). */
  user?: string;
  /** At most this many failed runs are diagnosed (newest first; default 20, at most 50). */
  limit?: number;
}

export interface BatchResult {
  window: { from: string; project?: string; mapId?: string; nameContains?: string; user?: string };
  failedRuns: number;
  diagnosed: number;
  /** Runs that could not be diagnosed, with the reason. */
  skipped: Array<{ uuid: string; name: string; reason: string }>;
  clusters: FailureCluster[];
  notes: string[];
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const CONCURRENCY = 4;

interface Row { uuid?: string; test_id?: number; name?: string; status?: string; 'test.framework'?: string }

export async function diagnoseBatch(req: BatchRequest, deps: DebugDeps = {}): Promise<BatchResult> {
  const now = deps.now?.() ?? Date.now();
  const fromMs = req.since ? Date.parse(req.since) : now - (req.sinceHours ?? 24) * 3_600_000;
  if (!Number.isFinite(fromMs)) throw new Error(`since "${req.since}" is not a date (use an ISO time such as 2030-01-01T08:00:00Z, or sinceHours).`);
  const limit = Math.min(Math.max(req.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  const window = { from: new Date(fromMs).toISOString(), ...(req.projectName ? { project: req.projectName } : {}), ...(req.mapId ? { mapId: req.mapId } : {}), ...(req.nameContains ? { nameContains: req.nameContains } : {}), ...(req.user ? { user: req.user } : {}) };
  const notes: string[] = [];
  const first = await firstTestIdSince(fromMs, req.projectName);
  if (first == null) return { window, failedRuns: 0, diagnosed: 0, skipped: [], clusters: [], notes: ['No run in the window.'] };
  const scope: TestFilterField[] = [
    { property: 'test_id', operator: '>=', value: first },
    ...(req.mapId ? [{ property: 'explorationRun', operator: '=' as const, value: req.mapId }] : []),
    ...(req.nameContains ? [{ property: 'name', operator: 'contains' as const, value: req.nameContains }] : []),
    // Appium runs carry the user in "user" (web runs in "digitalai:user"; those are not diagnosed here).
    ...(req.user ? [{ property: 'user', operator: '=' as const, value: req.user }] : []),
  ];
  // Failed and Error runs: one equality each (the reporter matches one status per filter).
  const pages = await Promise.all(['Failed', 'Error'].map((status) =>
    listTests({ filter: [...scope, { property: 'status', operator: '=', value: status }], keys: ['test.framework'], limit: MAX_LIMIT * 4 }, undefined, req.projectName)));
  const all = pages.flatMap((p) => (p.data ?? []) as unknown as Row[]).filter((r) => r.uuid);
  // The debugger reads Appium runs (their step lists and map flows). Web runs (Selenium, Playwright) are left out and counted.
  const isWeb = (r: Row) => !!r['test.framework'] && !/appium/i.test(r['test.framework']);
  const web = all.filter(isWeb);
  const rows = all.filter((r) => !isWeb(r));
  if (web.length) notes.push(`${web.length} failed web run(s) (${[...new Set(web.map((r) => r['test.framework']))].join(', ')}) are not diagnosed here: this debugger reads Appium runs. summarize_test_failures covers them.`);
  const failedRuns = pages.reduce((n, p) => n + (typeof p.count === 'number' ? p.count : (p.data ?? []).length), 0);
  const picked = [...rows].sort((a, b) => (b.test_id ?? 0) - (a.test_id ?? 0)).slice(0, limit);
  if (failedRuns > picked.length) notes.push(`${failedRuns} failed run(s) in the window; the newest ${picked.length} were diagnosed (limit ${limit}). Groups show the pattern; raise limit (up to ${MAX_LIMIT}) or narrow with mapId / nameContains for the rest.`);

  const items: BatchItem[] = [];
  const skipped: BatchResult['skipped'] = [];
  let next = 0;
  const worker = async () => {
    while (next < picked.length) {
      const r = picked[next++];
      try {
        const d = await diagnoseFailure({ uuid: r.uuid!, ...(req.projectName ? { projectName: req.projectName } : {}) }, deps);
        const cause = d.report.cause ?? d.failure?.message ?? d.failure?.clientError;
        items.push({
          uuid: d.report.uuid, testId: d.report.testId, name: d.report.name,
          verdict: d.verdict.verdict, confidence: d.verdict.confidence,
          ...(d.failure?.phase ? { phase: d.failure.phase } : {}),
          ...(d.failure?.locator?.value ? { locator: d.failure.locator.value } : {}),
          causeKey: cause ? causeGroupKey(cause) : (d.failure?.kind ?? undefined),
          ...(cause ? { cause: causeQuote(cause) } : {}),
          ...(d.report.build ? { build: d.report.build } : {}),
          ...(d.report.device ?? d.report.model ? { device: d.report.device ?? d.report.model } : {}),
          ...(d.intent.map ? { mapId: d.intent.map.mapId, flowId: d.intent.map.flowId } : {}),
        });
      } catch (e) {
        skipped.push({ uuid: r.uuid!, name: r.name ?? '', reason: (e as Error).message.slice(0, 160) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, picked.length) }, worker));
  return { window, failedRuns, diagnosed: items.length, skipped, clusters: clusterFailures(items), notes };
}

const VERDICT_WORDS: Record<string, string> = {
  'app-changed': 'APP CHANGED', 'device-or-environment': 'DEVICE OR ENVIRONMENT', 'app-state-or-test-data': 'APP STATE OR TEST DATA',
  'possible-app-defect': 'POSSIBLE APP DEFECT', 'test-logic': 'TEST LOGIC', unknown: 'UNKNOWN', 'not-failed': 'NOT FAILED',
};

export function formatBatch(b: BatchResult): string {
  const scope = [b.window.project ? `project ${b.window.project}` : 'the key\'s own project', b.window.mapId ? `tests from map ${b.window.mapId}` : '', b.window.nameContains ? `names containing "${b.window.nameContains}"` : '', b.window.user ? `runs by ${b.window.user}` : ''].filter(Boolean).join(', ');
  const lines = [`Failed runs since ${b.window.from} (${scope}): ${b.failedRuns}; diagnosed ${b.diagnosed}, in ${b.clusters.length} group(s) by where they broke.`];
  if (!b.clusters.length && !b.skipped.length) lines.push('Nothing failed in the window.');
  b.clusters.forEach((c, i) => {
    const where = c.by === 'step' ? `broke at ${c.phase ? `"${c.phase}", ` : ''}${c.locator}` : `same cause${c.cause ? `: ${c.cause}` : ''}`;
    const mixed = Object.keys(c.verdicts).length > 1 ? ` (verdicts: ${Object.entries(c.verdicts).map(([v, n]) => `${v} ${n}`).join(', ')})` : '';
    lines.push('', `${i + 1}. ${VERDICT_WORDS[c.verdict] ?? c.verdict}${mixed}: ${c.runs} run(s) of ${c.tests.length} test(s), ${where}.`,
      `   Tests: ${c.tests.slice(0, 8).join('; ')}${c.tests.length > 8 ? `; and ${c.tests.length - 8} more` : ''}`,
      ...(c.builds.length ? [`   Builds: ${c.builds.join(', ')}`] : []),
      ...(c.devices.length ? [`   Phones: ${c.devices.slice(0, 6).join(', ')}${c.devices.length > 6 ? ` and ${c.devices.length - 6} more` : ''}`] : []),
      `   Next: ${c.next}`);
  });
  if (b.skipped.length) lines.push('', `Not diagnosed (${b.skipped.length}): ${b.skipped.slice(0, 5).map((s) => `${s.name || s.uuid} (${s.reason})`).join('; ')}`);
  if (b.notes.length) lines.push('', ...b.notes);
  lines.push('', 'Read-only: nothing was run or changed. Fix a group once; a device or environment group needs no test change.');
  return lines.join('\n');
}
