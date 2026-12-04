/**
 * Test debugging, many failures at once ("after the app update half my tests fail"): the diagnoses of a batch of failed
 * runs grouped by where they broke. Runs that failed at the same step (the same phase and the same locator) are one cause,
 * whatever the test; runs that failed without a step locator are grouped by verdict and the cause with its run-specific
 * parts (ids, numbers, times) taken out. Each group gets one next step, so a cause is fixed once, not once per test. Pure.
 */
import type { Verdict } from './failure-verdict.js';

export interface BatchItem {
  uuid: string;
  testId: number;
  name: string;
  verdict: Verdict;
  confidence: 'likely' | 'possible';
  phase?: string;
  locator?: string;
  /** The cause with its run-specific parts taken out (causeGroupKey), or the failure kind when there is no cause. */
  causeKey?: string;
  /** A short quote of the cause, for the answer. */
  cause?: string;
  build?: string;
  device?: string;
  mapId?: string;
  flowId?: string;
}

export interface FailureCluster {
  /** "step" = same phase and locator; "cause" = same verdict and cause. */
  by: 'step' | 'cause';
  verdict: Verdict;
  /** How many runs had each verdict (a group can mix them; the commonest names the group). */
  verdicts: Partial<Record<Verdict, number>>;
  runs: number;
  tests: string[];
  builds: string[];
  devices: string[];
  phase?: string;
  locator?: string;
  cause?: string;
  /** Map flows in the group (mapId:flowId), for a repair through the map. */
  mapFlows: string[];
  example: { uuid: string; testId: number; name: string };
  next: string;
}

const uniq = (xs: Array<string | undefined>) => [...new Set(xs.filter((x): x is string => !!x))];

function nextStep(c: Omit<FailureCluster, 'next'>): string {
  const ex = `report ${c.example.uuid}`;
  switch (c.verdict) {
    case 'app-changed':
      return c.mapFlows.length
        ? `One cause for ${c.runs} run(s): map the new build${c.builds.length ? ` (${c.builds.join(', ')})` : ''} read-only (start_app_exploration), compare it with the old map (app_map_compare), then repair each flow once with app_map_flows repair (${c.mapFlows.join(', ')}); debug_test_failure on ${ex} shows the step.`
        : `One cause for ${c.runs} run(s): debug ${ex} (debug_test_failure), check that step's locator on a phone with the new build (check_locators); the same change repairs every test in this group.`;
    case 'device-or-environment':
      return `Not the tests: ${c.devices.length ? `the phone(s) ${c.devices.join(', ')}` : 'the phones or the lab'}. Re-run on another phone before changing any test; debug ${ex} for the evidence.`;
    case 'app-state-or-test-data':
      return `The app's state or the test data, not the steps: debug ${ex} for what the run started from (kept app data, a login, a value).`;
    case 'possible-app-defect':
      return `Possibly the app itself: debug ${ex} and report it to the app team with that run. Never weaken the check to make it pass.`;
    case 'test-logic':
      return `The test's own code: debug ${ex}; fix the code, keeping its checks.`;
    default:
      return `Debug ${ex} on its own (debug_test_failure); the evidence here does not settle it.`;
  }
}

/** Groups diagnosed failures; the largest group first. */
export function clusterFailures(items: BatchItem[]): FailureCluster[] {
  const groups = new Map<string, BatchItem[]>();
  for (const i of items) {
    const key = i.locator ? `step|${i.phase ?? ''}|${i.locator}` : `cause|${i.verdict}|${i.causeKey ?? ''}`;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  const out: FailureCluster[] = [];
  for (const [key, g] of groups) {
    const verdicts: Partial<Record<Verdict, number>> = {};
    for (const i of g) verdicts[i.verdict] = (verdicts[i.verdict] ?? 0) + 1;
    const verdict = (Object.entries(verdicts) as Array<[Verdict, number]>).sort((a, b) => b[1] - a[1])[0][0];
    const newest = [...g].sort((a, b) => b.testId - a.testId)[0];
    const base = {
      by: key.startsWith('step|') ? 'step' as const : 'cause' as const,
      verdict, verdicts, runs: g.length,
      tests: uniq(g.map((i) => i.name)), builds: uniq(g.map((i) => i.build)), devices: uniq(g.map((i) => i.device)),
      ...(newest.phase ? { phase: newest.phase } : {}), ...(newest.locator ? { locator: newest.locator } : {}), ...(newest.cause ? { cause: newest.cause } : {}),
      mapFlows: uniq(g.map((i) => (i.mapId && i.flowId ? `${i.mapId}:${i.flowId}` : undefined))),
      example: { uuid: newest.uuid, testId: newest.testId, name: newest.name },
    };
    out.push({ ...base, next: nextStep(base) });
  }
  return out.sort((a, b) => b.runs - a.runs || b.tests.length - a.tests.length);
}
