/**
 * Test debugging: debug_test_failure, a diagnosis of one failed run from its report,
 * step tree, history and intent; read-only, no device, no question.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { diagnoseFailure, verifyAfterFailure, formatDiagnosis, type MapIntent } from '../api/test-debug.js';
import { outputFormatParam, respond } from '../utils/output-format.js';
import { diagnoseBatch, formatBatch } from '../api/test-debug-batch.js';
import { loadManifest, listMaps } from './exploration-tools.js';
import { getRawReport } from '../api/reporting.js';
import { getMyAccountInfo } from '../api/users.js';
import { codegenInput } from '../utils/exploration-flows.js';
import { flowIntent, flowOps } from '../utils/flow-codegen.js';
import { sameLocator } from '../utils/report-steps.js';

/**
 * The intent of a map flow at the failing step: the flow's use case and expected outcome (as the generated test states
 * them), and the operation that uses the failing locator — or the first of the failing phase.
 */
export function mapFlowIntent(mapId: string, flowId: string, locator?: string, phase?: string): MapIntent | undefined {
  const m = loadManifest(mapId);
  if (!m) return undefined;
  const { flows, login } = codegenInput(m, [flowId]);
  const f = flows[0];
  if (!f) return undefined;
  const lines = flowIntent(f, login);
  const field = (name: string) => lines.find((l) => l.startsWith(`${name}:`))?.slice(name.length + 1).trim() ?? '';
  const ops = flowOps(f, login);
  const op = (locator ? ops.find((o) => 'at' in o && sameLocator(o.at.value, locator)) : undefined) ?? (phase ? ops.find((o) => o.phase === phase) : undefined);
  const labels: MapIntent['labels'] = [
    ...f.steps.map((st) => ({ locator: st.locator.value, label: st.label })),
    ...(f.fields ?? []).map((x) => ({ locator: x.locator.value, label: x.label })),
    ...(f.choices ?? []).map((x) => ({ locator: x.locator.value, label: x.label })),
    ...(f.action ? [{ locator: f.action.locator.value, label: f.action.label }] : []),
    ...(f.check ? [{ locator: f.check.locator.value, label: f.check.label }] : []),
  ];
  const stepLabel = op && 'at' in op ? labels.find((l) => sameLocator(l.locator, op.at.value))?.label : undefined;
  // The screen the failing operation runs on: before a route step, the screen its earlier steps reach (the start screen
  // for the first); for a field, a submit or the check, the flow's own screen.
  const steps = f.steps as Array<{ label: string; locator: { value: string }; leadsTo?: string }>;
  const stepIdx = op && 'at' in op ? steps.findIndex((st) => sameLocator(st.locator.value, op.at.value)) : -1;
  const start = m.screens.find((x) => !x.login && !x.noRoute && x.path.length === 0)?.title;
  const screenBefore = stepIdx > 0 ? steps[stepIdx - 1].leadsTo : stepIdx === 0 ? start : f.screen;
  const build = m.app.appReleaseVersion || m.app.appBuildVersion ? `${m.app.appReleaseVersion ?? '?'}/${m.app.appBuildVersion ?? '?'}` : undefined;
  const accepted = m.acceptedFlows?.find((a) => a.id === flowId);
  return {
    mapId, flowId, title: f.title,
    ...(accepted?.purpose ? { purpose: accepted.purpose } : {}),
    useCase: field('Use case'), expectedOutcome: field('Expected outcome'),
    ...(build ? { mapBuild: build } : {}),
    ...(op ? { step: { phase: op.phase, note: op.note, ...(stepLabel ? { label: stepLabel } : {}) } } : {}),
    labels,
    ...(screenBefore ? { screenBefore } : {}),
    ...(accepted?.repairs?.length ? { repairs: accepted.repairs } : {}),
  };
}

/**
 * A line for a report answer when a repair recorded in a map concerns this run: the run the repair names (verify it), or
 * a later run of the repaired flow (its status alone does not prove the fix). Reads local maps first; the run's keys are
 * fetched only when some map holds a repair.
 */
export async function repairHint(r: { uuid?: string; test_id: number; start_time?: string }): Promise<string | undefined> {
  const repairs = listMaps().filter((e) => e.accepted > 0)
    .flatMap((e) => (loadManifest(e.jobId)?.acceptedFlows ?? []).flatMap((f) => (f.repairs ?? []).map((rep) => ({ mapId: e.jobId, flowId: f.id, rep }))));
  if (!repairs.length) return undefined;
  const ref = (v: string | undefined) => (v ?? '').replace(/^#/, '').toLowerCase();
  const mine = repairs.find((x) => [String(r.test_id), (r.uuid ?? '').toLowerCase()].includes(ref(x.rep.report)));
  if (mine) return `This run was repaired since (flow ${mine.flowId} of map ${mine.mapId}, ${mine.rep.at.slice(0, 16).replace('T', ' ')} UTC): verify_test_fix on this run shows whether the fix worked.`;
  if (!r.uuid) return undefined;
  const kv = (await getRawReport(r.uuid).catch(() => undefined))?.keyValuePairs ?? {};
  const start = Date.parse(r.start_time ?? '');
  const prior = repairs.filter((x) => x.mapId === String(kv.explorationRun ?? '') && x.flowId === String(kv.explorationFlow ?? '') && Date.parse(x.rep.at) < start)
    .sort((a, b) => Date.parse(a.rep.at) - Date.parse(b.rep.at)).pop();
  return prior
    ? `This run came after the repair of flow ${prior.flowId} (map ${prior.mapId}, ${prior.rep.at.slice(0, 16).replace('T', ' ')} UTC): whether the fix worked is verify_test_fix on the FAILED run (${prior.rep.report ?? 'the run the repair names'}), not this report's status alone.`
    : undefined;
}

export function registerTestDebugTools(server: McpServer): void {
  // Its own tool, not only debug_test_failure verify: clients that load tools on demand choose them by name, and an
  // agent asked "did the fix work?" compared two report statuses by hand instead.
  server.tool(
    'verify_test_fix',
    'Did the fix work? After a failed Appium test was repaired: finds the newest run of the same test (the same app-map ' +
    'flow) since the failed run and says whether it passed THROUGH the step that broke, from its step list (proof level 4), ' +
    'still fails, passed without proof (a Passed status alone, with no phases or status written by the test), or has not ' +
    'run yet. Read-only. Give the FAILED run, not the new one.',
    {
      uuid: z.string().optional().describe('The failed run\'s report UUID or numeric id.'),
      reportUrl: z.string().optional().describe('Instead of uuid: the failed run\'s report link.'),
      testName: z.string().optional().describe('Instead of uuid: the test name; its newest failed run is the one checked.'),
      projectName: z.string().optional().describe('Reporter project of the run. Default: the key\'s own project.'),
      outputFormat: outputFormatParam,
    },
    async ({ uuid, reportUrl, testName, projectName, outputFormat }) => {
      if ([uuid, reportUrl, testName].filter((v) => v != null && v !== '').length !== 1) {
        return { content: [{ type: 'text', text: 'Give exactly one of uuid, reportUrl or testName: the run that FAILED before the fix.' }], isError: true };
      }
      try {
        const v = await verifyAfterFailure({ ...(uuid ? { uuid } : {}), ...(reportUrl ? { reportUrl } : {}), ...(testName ? { testName } : {}), ...(projectName ? { projectName } : {}) });
        return respond(outputFormat, v, v.text);
      } catch (e) {
        return { content: [{ type: 'text', text: `verify_test_fix: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'debug_test_failure',
    'Debug a failed Appium test run (Appium Server or Appium Grid, Android or iOS): why did test X fail? Read-only, no ' +
    'device: reads the report and its step tree (the failing command, its locator, how many tries, the phase it broke in, ' +
    'the last command that worked), the test\'s intent (the app map flow it was generated from, else the script\'s Use case ' +
    '/ "-> expect:" comments, else the report\'s phases), the same test\'s history by build and phone, other tests on the ' +
    'same phone, the phone\'s state now, the platform\'s locator heals (a heal that contradicts the step\'s intent is ' +
    'flagged) and its Root Cause Analysis when one exists (never started here). Answers a verdict with its evidence: device ' +
    'or environment, app state or test data, app changed, possible app defect, test logic, or unknown — and the next step. ' +
    'Typed values in the steps (passwords) are never shown. Never edit a test on a device or app-state verdict, and never ' +
    'weaken a check to make a possible app defect pass.',
    {
      uuid: z.string().optional().describe('The failed run\'s report UUID (preferred) or numeric id.'),
      reportUrl: z.string().optional().describe('Instead of uuid: a report link (…/reporter/video-report/<uuid>, html-report, …).'),
      testName: z.string().optional().describe('Instead of uuid: the exact test name; its newest failed run is debugged.'),
      projectName: z.string().optional().describe('Reporter project of the run (for testName, a numeric id, and the history). Default: the key\'s own project.'),
      historyDays: z.number().int().min(1).max(90).optional().describe('How far back to read the same test\'s runs (default 14).'),
      scriptFiles: z.array(z.object({ fileName: z.string(), content: z.string() })).optional()
        .describe('The test\'s source, when it is not generated from a map (or the server cannot read the project, e.g. Docker / Claude Desktop): its Use case / Expected outcome block and the "-> expect:" comment at the failing step are read; nothing else of it is returned.'),
      failuresOf: z.object({
        sinceHours: z.number().min(1).max(24 * 30).optional().describe('How far back (default 24).'),
        since: z.string().optional().describe('Instead of sinceHours: an ISO start time ("after last night\'s update").'),
        mapId: z.string().optional().describe('Only the tests generated from this app map.'),
        nameContains: z.string().optional().describe('Only tests whose name contains this text.'),
        mine: z.boolean().optional().describe('Only the runs of the user this access key belongs to: "MY failed runs". Default: every run of the project.'),
        limit: z.number().int().min(1).max(50).optional().describe('At most this many failed runs are diagnosed, newest first (default 20).'),
      }).optional().describe('Instead of one run: "after the app update half my tests fail", "which of my failed runs share a cause?" (mine: true for the user\'s own runs). The failed runs of a window are each diagnosed (read-only) and grouped by where they broke (same phase and locator = one cause, whatever the test), each group with its verdict and ONE next step, so a cause is fixed once. A device or environment group needs no test change.'),
      verify: z.boolean().optional().describe('After a repair: instead of diagnosing, find the newest run of the same test (the same map flow) since this failed run and say whether it passed THROUGH the phase that broke (proof level 4), still fails, or has not run yet.'),
      outputFormat: outputFormatParam,
    },
    async ({ uuid, reportUrl, testName, projectName, historyDays, scriptFiles, failuresOf, verify, outputFormat }) => {
      if ([uuid, reportUrl, testName, failuresOf].filter((v) => v != null && v !== '').length !== 1) {
        return { content: [{ type: 'text', text: 'Give exactly one of uuid, reportUrl, testName or failuresOf.' }], isError: true };
      }
      if (failuresOf) {
        if (verify) return { content: [{ type: 'text', text: 'verify works on one failed run (uuid, reportUrl or testName), not on failuresOf.' }], isError: true };
        try {
          const { mine, ...rest } = failuresOf;
          const user = mine ? (await getMyAccountInfo()).username : undefined;
          const b = await diagnoseBatch({ ...rest, ...(user ? { user } : {}), ...(projectName ? { projectName } : {}) }, { mapIntent: mapFlowIntent });
          return respond(outputFormat, b, formatBatch(b));
        } catch (e) {
          return { content: [{ type: 'text', text: `debug_test_failure failuresOf: ${(e as Error).message}` }], isError: true };
        }
      }
      if (verify) {
        try {
          const v = await verifyAfterFailure({ ...(uuid ? { uuid } : {}), ...(reportUrl ? { reportUrl } : {}), ...(testName ? { testName } : {}), ...(projectName ? { projectName } : {}) });
          return respond(outputFormat, v, v.text);
        } catch (e) {
          return { content: [{ type: 'text', text: `debug_test_failure verify: ${(e as Error).message}` }], isError: true };
        }
      }
      try {
        const d = await diagnoseFailure(
          { ...(uuid ? { uuid } : {}), ...(reportUrl ? { reportUrl } : {}), ...(testName ? { testName } : {}), ...(projectName ? { projectName } : {}), ...(historyDays ? { historyDays } : {}), ...(scriptFiles ? { scriptFiles } : {}) },
          { mapIntent: mapFlowIntent },
        );
        return respond(outputFormat, d, formatDiagnosis(d));
      } catch (e) {
        return { content: [{ type: 'text', text: `debug_test_failure: ${(e as Error).message}` }], isError: true };
      }
    }
  );
}
