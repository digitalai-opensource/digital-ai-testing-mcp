/**
 * Test debugging: diagnosis of one failed run, read-only, no device.
 * Reads the report and its step tree, the history of the same test (or the same map flow) by device, model, OS and
 * build, the other tests on the same phone around the run, the phone's state now, the platform's heals and its Root
 * Cause Analysis when one exists (never triggered), and the test's intent; answers a verdict with its evidence.
 *
 * Typed values never leave: step lines are masked in report-steps.ts before anything is built from them, and the
 * session capabilities are cut to an allow-list.
 */
import { listTests, listTestsSortedDesc, getRawReport, getReportSteps, buildRootCauseAnalysis, extractAttachmentLog, type RawReport } from './reporting.js';
import { untypedFieldsEvidence } from '../utils/device-log-fields.js';
import { firstTestIdsSince } from './report-recipes.js';
import { getAllDevices } from './devices.js';
import { apiGet } from './client.js';
import { parseReportRef } from '../utils/report-ref.js';
import { summarizeSteps, classifyFailure, sameLocator, maskStepLine, type StepTreeSummary, type FailureKind } from '../utils/report-steps.js';
import { judgeFailure, judgeHeal, parseHealedLocators, type HistoryRun, type HealedLocator, type VerdictResult } from '../utils/failure-verdict.js';
import { scriptIntent, type ScriptFile, type ScriptIntent } from '../utils/test-intent.js';
import { causeGroupKey, causeQuote, stripAnsi } from '../utils/failure-cause.js';
import { redact } from '../utils/remediation.js';
import { isDoNotUse, isLabFlagged } from '../utils/do-not-use.js';
import type { TestFilterField } from '../types/digital-ai.js';

export interface DebugRequest {
  uuid?: string;
  reportUrl?: string;
  testName?: string;
  projectName?: string;
  historyDays?: number;
  scriptFiles?: ScriptFile[];
}

/** The intent a map gives the failing step: the accepted flow, its purpose and outcome, and the step's own note. */
export interface MapIntent {
  mapId: string;
  flowId: string;
  title?: string;
  /** The user's own words, when they gave a purpose when accepting the flow. */
  purpose?: string;
  useCase: string;
  expectedOutcome: string;
  mapBuild?: string;
  /** The flow's operation that uses the failing locator (or the first of the failing phase). */
  step?: { phase: string; note: string; label?: string };
  /** Labels the map's flow means for each locator, to judge the platform's heals against. */
  labels: Array<{ locator: string; label: string }>;
  /** The mapped screen the failing step runs on (go_to_screen goes there for a reproduction). */
  screenBefore?: string;
  /** Repairs the user approved for this flow (app_map_flows repair), oldest first. */
  repairs?: Array<{ at: string; report?: string; verdict?: string; change: string; build?: string }>;
}

export interface DebugDeps {
  /** Reads a map by id and builds the flow's intent (the tool layer owns the maps). */
  mapIntent?: (mapId: string, flowId: string, locator?: string, phase?: string) => MapIntent | undefined;
  now?: () => number;
  /** Reads the run's device log (tests). */
  deviceLog?: (uuid: string) => Promise<string>;
}

export interface Diagnosis {
  report: {
    uuid: string; testId: number; name: string; status: string; projectName?: string; startTime?: string; durationMs?: number;
    framework?: string; device?: string; model?: string; os?: string; osVersion?: string; serial?: string; build?: string;
    errorCategory?: string; cause?: string;
  };
  steps: { available: boolean; format: StepTreeSummary['format']; count: number; commands: number; note?: string };
  failure?: StepTreeSummary['failure'] & { videoAtSec?: number };
  phases: Array<{ name: string; outcome: string; platform?: boolean }>;
  intent: {
    source: 'map' | 'script' | 'phases' | 'none';
    map?: Omit<MapIntent, 'labels'>;
    script?: ScriptIntent;
    phaseNames?: string[];
    ask?: string;
  };
  history: {
    by: 'flow' | 'name'; days: number; runs: number; passed: number; failed: number;
    byBuild: Array<{ build: string; passed: number; failed: number }>;
    byDevice: Array<{ device: string; model?: string; os?: string; passed: number; failed: number }>;
    lastPass?: { testId: number; startTime?: string; build?: string; device?: string };
    note?: string;
  };
  sameDevice?: { total: number; failed: number; windowHours: number };
  deviceNow?: { status?: string; setAside?: boolean; labFlagged?: boolean; note?: string };
  healed: HealedLocator[];
  selfHealing?: boolean;
  rca?: { status: string; hypothesis?: string };
  capabilities: Record<string, string>;
  verdict: VerdictResult;
  /** The calls that reproduce the failure on a device (only asked for after the user's yes: one device session). */
  reproduce?: { mapId: string; screen: string; locator: { using: string; value: string }; step?: string; appReleaseVersion?: string; appBuildVersion?: string; deviceQuery?: string; calls: string[] };
  proofLevel: 0;
  notes: string[];
}

const HISTORY_DAYS = 14;
const SAME_DEVICE_HOURS = 3;
/** Report keys that describe how the run was set up; nothing typed, no credential (allow-list). */
const CAP_KEYS = ['test.framework', 'platformName', 'platformVersion', 'automationName', 'appiumVersion', 'appPackage', 'appActivity', 'bundleId',
  'appReleaseVersion', 'appBuildVersion', 'deviceQuery', 'device.pool.actual', 'noReset', 'fullReset', 'explorationRun', 'explorationFlow'];

const stripCause = (v: unknown): string => stripAnsi(String(v ?? ''));
const s = (v: unknown): string | undefined => (v == null || v === '' ? undefined : String(v));
const passed = (st: string) => /^(passed|healed|success)$/i.test(st);
const failed = (st: string) => /^(failed|error)$/i.test(st);

function buildOf(kv: Record<string, unknown>): string | undefined {
  const r = s(kv.appReleaseVersion), b = s(kv.appBuildVersion);
  return r || b ? `${r ?? '?'}/${b ?? '?'}` : undefined;
}

/** Why a report could not be read, in words the user can act on. */
function reportError(e: Error, ref: string): Error {
  const m = e.message;
  if (/\[403\]/.test(m)) return new Error(`the report ${ref} belongs to a project this access key's user is not a member of (403: no permission to access that project). switch_environment to a profile of that project, or ask a Cloud Admin.`);
  if (/\[404\]/.test(m)) return new Error(`no report ${ref} (404). Check the id, or give testName to debug the latest failure of a test.`);
  if (/\[400\]/.test(m)) return new Error(`${ref} is not a report id the reporter accepts (400).`);
  return e;
}

/** The report to debug: a uuid / report URL, a numeric id, or the latest failed run of a test name. */
async function resolveReport(req: DebugRequest): Promise<{ raw: RawReport; picked?: string }> {
  const given = req.uuid ?? req.reportUrl;
  if (given) {
    const ref = parseReportRef(given);
    if (!ref) throw new Error(`no report id or UUID in "${given}".`);
    let uuid: string;
    if (ref.kind === 'uuid') uuid = ref.uuid;
    else {
      // Numeric ids are unique only per project: read through the project's list when one is named.
      if (req.projectName) {
        const res = await listTests({ filter: [{ property: 'test_id', operator: '=', value: ref.testId }], limit: 1 }, undefined, req.projectName);
        const rec = res.data?.[0];
        if (!rec) throw new Error(`no report with id ${ref.testId} in project ${req.projectName}.`);
        uuid = rec.uuid;
      } else {
        const rec = await apiGet<{ uuid: string }>(`/reporter/api/tests/${ref.testId}`).catch((e: Error) => { throw reportError(e, String(ref.testId)); });
        uuid = rec.uuid;
      }
    }
    const raw = await getRawReport(uuid).catch((e: Error) => { throw reportError(e, uuid); });
    return { raw };
  }
  if (!req.testName) throw new Error('give uuid (or reportUrl) of a failed run, or testName to debug its latest failure.');
  let name = req.testName;
  let runs = (await listTestsSortedDesc({ filter: [{ property: 'name', operator: '=', value: name }], limit: 25 }, undefined, req.projectName)).data ?? [];
  let byPart = false;
  let nearCut = false;
  if (!runs.length) {
    // The name as the user or the script says it ("test_login", "LoginTest") is often only part of the report name
    // ("LoginTest.test_login (Pixel 7)"): two calls were wasted guessing it. The reporter's contains ignores letter case;
    // _ and % are wildcards there, so the names are checked again here. ONE name that holds it is used, and the answer
    // says so; several are listed for the user to choose: a run of another test is never picked on a guess.
    const near = (await listTestsSortedDesc({ filter: [{ property: 'name', operator: 'contains', value: name }], limit: 100 }, undefined, req.projectName)).data ?? [];
    const names = [...new Set(near.map((t) => String(t.name ?? '')).filter((n) => n.toLowerCase().includes(name.toLowerCase())))];
    if (names.length === 1) {
      name = names[0]; byPart = true; nearCut = near.length >= 100;
      runs = near.filter((t) => t.name === name);
    } else if (names.length > 1) {
      throw new Error(`no run named exactly "${req.testName}"${req.projectName ? ` in project ${req.projectName}` : ''}. ${names.length} test names contain it${near.length >= 100 ? ' (among the newest 100 runs that match)' : ''}: ${names.slice(0, 10).map((n) => `"${n}"`).join(', ')}${names.length > 10 ? ', …' : ''}. Ask the user which one, then call again with that exact name.`);
    }
  }
  const pick = runs.find((t) => failed(String(t.status)));
  if (!pick) {
    throw new Error(runs.length
      ? `no failed run of "${name}" among its ${runs.length} newest run(s)${req.projectName ? ` in ${req.projectName}` : ''}: the newest is ${runs[0].status}.`
      : `no run named "${req.testName}", and no test name contains it,${req.projectName ? ` in project ${req.projectName}` : ' in this key\'s project (give projectName for another project)'}.`);
  }
  const raw = await getRawReport(pick.uuid).catch((e: Error) => { throw reportError(e, pick.uuid); });
  return { raw, picked: `the newest failed run of "${name}"${byPart ? ` (the only test name that contains "${req.testName}"${nearCut ? ' among the newest 100 runs that match: an older test may hold it too' : ''})` : ''} (#${pick.test_id}, ${String(pick.start_time ?? '').slice(0, 16).replace('T', ' ')})` };
}

type Row = Record<string, unknown>;

function withoutLabels(m: MapIntent): Omit<MapIntent, 'labels'> {
  const out: Partial<MapIntent> = { ...m };
  delete out.labels;
  return out as Omit<MapIntent, 'labels'>;
}

function historyRun(r: Row): HistoryRun {
  const build = buildOf(r);
  return {
    testId: Number(r.test_id), status: String(r.status ?? ''),
    ...(s(r.start_time) ? { startTime: s(r.start_time) } : {}),
    ...(build ? { build } : {}),
    ...(s(r['device.serialNumber']) ? { serial: s(r['device.serialNumber'])!.toLowerCase() } : {}),
    ...(s(r['device.name']) ? { device: s(r['device.name']) } : {}),
    ...(s(r['device.model']) ? { model: s(r['device.model']) } : {}),
    ...(s(r['device.os']) ? { os: s(r['device.os']) } : {}),
    ...(s(r['device.version']) ? { osVersion: s(r['device.version']) } : {}),
    ...(s(r.cause) ? { causeKey: causeGroupKey(String(r.cause)) } : {}),
  };
}

export async function diagnoseFailure(req: DebugRequest, deps: DebugDeps = {}): Promise<Diagnosis> {
  const now = deps.now?.() ?? Date.now();
  const notes: string[] = [];
  const { raw, picked } = await resolveReport(req);
  if (picked) notes.push(`Debugging ${picked}.`);
  const kv = raw.keyValuePairs ?? {};
  const project = raw.projectName ?? req.projectName;
  const serial = s(kv['device.serialNumber'])?.toLowerCase();
  const build = buildOf(kv);
  const runStart = Date.parse(raw.startTime ?? '') || now;
  const days = Math.min(Math.max(req.historyDays ?? HISTORY_DAYS, 1), 90);

  // Step tree, history bounds: in parallel (each is one or a few reporter calls).
  const [stepsRes, bounds] = await Promise.all([
    getReportSteps(raw.uuid).then((r) => ({ ok: true as const, r }), (e: Error) => ({ ok: false as const, e })),
    // History: from `days` before the run (an older run still gets its own history), to now. Same phone: ± a few hours.
    firstTestIdsSince([runStart - days * 86_400_000, runStart - SAME_DEVICE_HOURS * 3_600_000, runStart + SAME_DEVICE_HOURS * 3_600_000], project).catch(() => [null, null, null] as Array<number | null>),
  ]);
  const summary = summarizeSteps(stepsRes.ok ? stepsRes.r : []);
  let stepsNote: string | undefined;
  if (!stepsRes.ok) stepsNote = `the step tree could not be read (${redact(stepsRes.e.message).slice(0, 160)}); the failure point comes from the cause only.`;
  else if (summary.format === 'empty') stepsNote = 'this run recorded no step tree (older runs, and some runs, have none); the failure point comes from the cause only.';

  const runId = s(kv.explorationRun) ?? summary.properties.explorationRun;
  const flowId = s(kv.explorationFlow) ?? summary.properties.explorationFlow;
  const keys = ['device.serialNumber', 'device.name', 'device.model', 'device.os', 'device.version', 'appReleaseVersion', 'appBuildVersion', 'cause', 'errorCategory'];

  // A flow id is unique within ONE map only (two maps of an app both have "open-search"): the map's run key narrows it.
  const historyFilter: TestFilterField[] = [{ property: 'name', operator: '=', value: raw.name }, ...(flowId ? [{ property: 'explorationFlow', operator: '=', value: flowId }] : []), ...(flowId && runId ? [{ property: 'explorationRun', operator: '=', value: runId }] : [])];
  const [historyRows, deviceRows, devices] = await Promise.all([
    bounds[0] == null ? Promise.resolve<Row[] | Error>([])
      // Newest first whatever the credential: when the sort is refused, the helper reads the window and sorts it itself
      // (an unsorted page is the OLDEST runs, and "the last pass" would be the first one).
      : listTestsSortedDesc({ filter: [{ property: 'test_id', operator: '>=', value: bounds[0] }, ...historyFilter], keys, limit: 100 }, undefined, project)
        .then((r) => (r.data ?? []) as unknown as Row[], (e: Error) => e),
    !serial || bounds[1] == null ? Promise.resolve<Row[] | Error>([])
      : listTests({ filter: [{ property: 'test_id', operator: '>=', value: bounds[1] }, { property: 'device.serialNumber', operator: '=', value: s(kv['device.serialNumber'])! }, ...(bounds[2] != null ? [{ property: 'test_id', operator: '<', value: bounds[2] }] : [])], keys: ['cause', 'errorCategory'], limit: 200 }, undefined, project)
        .then((r) => (r.data ?? []) as unknown as Row[], (e: Error) => e),
    serial ? getAllDevices().catch((e: Error) => e) : Promise.resolve(undefined),
  ]);

  // The map flow's intent (read here: its repairs decide which runs are history of THIS test).
  const failure = summary.failure;
  let mapIntent: MapIntent | undefined;
  if (runId && flowId && deps.mapIntent) {
    mapIntent = deps.mapIntent(runId, flowId, failure?.locator?.value, failure?.phase);
    if (!mapIntent) notes.push(`The run names map ${runId}, flow ${flowId}, but that map is not on this server: pass it with app_map_flows mapContent (or explorationFile) and debug again for the flow's intent.`);
  }
  // A repair recorded after this run: the runs since then ran the REPAIRED test, so they say nothing about why this one
  // failed (a pass there is not a sign the old locator still works). They are left out of the history, and said so.
  const runMs = Date.parse(raw.startTime ?? '') || runStart;
  const repairsSince = (mapIntent?.repairs ?? []).filter((r) => Date.parse(r.at) > runMs);
  const repairedAt = repairsSince.length ? Math.min(...repairsSince.map((r) => Date.parse(r.at))) : undefined;
  const ref = (v: string | undefined) => (v ?? '').replace(/^#/, '').toLowerCase();
  const forThisRun = (mapIntent?.repairs ?? []).filter((r) => r.report && [String(raw.id), raw.uuid.toLowerCase()].includes(ref(r.report)));

  // History of the same test (or flow), this run left out.
  let historyNote: string | undefined;
  const allHistory: HistoryRun[] = historyRows instanceof Error ? [] : historyRows.filter((r) => Number(r.test_id) !== raw.id).map(historyRun);
  const history = repairedAt === undefined ? allHistory : allHistory.filter((r) => !r.startTime || Date.parse(r.startTime) <= repairedAt);
  const afterRepair = allHistory.length - history.length;
  if (afterRepair) notes.push(`${afterRepair} later run(s) of this flow came after its repair of ${new Date(repairedAt!).toISOString().slice(0, 16).replace('T', ' ')} UTC: they ran the repaired test, so they are left out of the history (debug_test_failure verify reads them).`);
  if (historyRows instanceof Error) historyNote = `history could not be read: ${redact(historyRows.message).slice(0, 160)}`;
  else if (bounds[0] == null) historyNote = `no run in ${project ?? 'the project'} since ${days} days before this run`;
  const tally = <K extends string>(rows: HistoryRun[], key: (r: HistoryRun) => K | undefined) => {
    const m = new Map<K, { passed: number; failed: number; sample: HistoryRun }>();
    for (const r of rows) { const k = key(r); if (!k) continue; const e = m.get(k) ?? { passed: 0, failed: 0, sample: r }; if (passed(r.status)) e.passed++; else if (failed(r.status)) e.failed++; m.set(k, e); }
    return m;
  };
  const withThis: HistoryRun[] = [{ testId: raw.id, status: raw.status, ...(build ? { build } : {}), ...(serial ? { serial } : {}), ...(s(kv['device.name']) ? { device: s(kv['device.name']) } : {}), ...(s(kv['device.model']) ? { model: s(kv['device.model']) } : {}), ...(s(kv['device.os']) ? { os: s(kv['device.os']) } : {}) }, ...history];
  const byBuild = [...tally(withThis, (r) => r.build ?? 'unknown')].map(([b, v]) => ({ build: b, passed: v.passed, failed: v.failed }));
  const byDevice = [...tally(withThis, (r) => r.device ?? r.serial)].map(([d, v]) => ({ device: d, ...(v.sample.model ? { model: v.sample.model } : {}), ...(v.sample.os ? { os: `${v.sample.os}${v.sample.osVersion ? ` ${v.sample.osVersion}` : ''}` } : {}), passed: v.passed, failed: v.failed }));
  const lastPass = history.find((r) => passed(r.status));

  // Other tests on the same phone, within a few hours either side of the run.
  let sameDevice: Diagnosis['sameDevice'];
  if (Array.isArray(deviceRows)) {
    const near = deviceRows.filter((r) => Number(r.test_id) !== raw.id && r.name !== raw.name && Math.abs((Date.parse(String(r.start_time ?? '')) || runStart) - runStart) <= SAME_DEVICE_HOURS * 3_600_000);
    // Only failures that point at the PHONE count: a lost session, a server error, an install or a crash, no device, or the
    // platform's own device / environment / network classification. Another test's missing element or failed check
    // says nothing about the phone.
    const phoneFailure = (r: Row) => failed(String(r.status)) && (/^(device|environment|network)$/i.test(String(r.errorCategory ?? '')) || ['session-lost', 'server-error', 'no-device', 'app-install', 'app-crashed'].includes(classifyFailure(stripCause(r.cause))));
    if (near.length) sameDevice = { total: near.length, failed: near.filter(phoneFailure).length, windowHours: SAME_DEVICE_HOURS };
  }

  // The phone now.
  let deviceNow: Diagnosis['deviceNow'];
  if (Array.isArray(devices)) {
    const d = devices.find((x) => [x.udid, x.iosUdid].some((u) => u && u.toLowerCase() === serial));
    if (d) deviceNow = { status: d.displayStatus || d.currentStatus, ...(isDoNotUse(d) ? { setAside: true } : {}), ...(isLabFlagged(d) ? { labFlagged: true } : {}) };
    else deviceNow = { note: 'not in the device list this key can see.' };
  } else if (devices instanceof Error) deviceNow = { note: `the device list could not be read (${redact(devices.message).slice(0, 120)}).` };

  // Intent: the map flow first, then the script, then the report's phases.
  const script = req.scriptFiles?.length ? scriptIntent(req.scriptFiles, { ...(flowId ? { flowId } : {}), ...(failure?.locator ? { locator: failure.locator.value } : {}) }) : undefined;
  if (req.scriptFiles?.length && !script) notes.push('The script files given have no intent block (Use case / Expected outcome) and no "-> expect:" comment at the failing step.');
  const phaseNames = summary.phases.filter((p) => !p.platform).map((p) => p.name);
  const intent: Diagnosis['intent'] = mapIntent ? { source: 'map', map: withoutLabels(mapIntent), ...(script ? { script } : {}) }
    : script ? { source: 'script', script }
    : phaseNames.length ? { source: 'phases', phaseNames }
    : { source: 'none', ask: 'What is this test for, in one sentence? Its purpose decides how the failing step may be repaired (and an intent block in the test keeps it for the next time).' };

  // The platform's heals, judged against the step's intent where the map names it.
  const healed = parseHealedLocators(s(kv['Healed Locators'])).map((h) => {
    const label = mapIntent?.labels.find((l) => sameLocator(l.locator, h.from))?.label;
    return judgeHeal(h, label);
  });

  const rcaView = buildRootCauseAnalysis({ uuid: raw.uuid, id: raw.id, name: raw.name, status: raw.status, keyValuePairs: kv }, null, null);
  const rca = rcaView.status !== 'none' ? { status: rcaView.status, ...(rcaView.hypothesis ? { hypothesis: redact(rcaView.hypothesis).slice(0, 400) } : {}) } : undefined;

  const cause = s(kv.cause);
  const causeKind: FailureKind | undefined = cause ? classifyFailure(cause) : undefined;
  const verdict = judgeFailure({
    status: raw.status,
    ...(s(kv.errorCategory) ? { errorCategory: s(kv.errorCategory) } : {}),
    ...(cause ? { causeKey: causeGroupKey(cause) } : {}),
    appCrashed: String(kv.appCrashed) === 'true',
    ...(failure ? { failure } : {}),
    ...(causeKind ? { causeKind } : {}),
    ...(build ? { build } : {}),
    ...(serial ? { serial } : {}),
    history,
    ...(raw.startTime ? { startTime: raw.startTime } : {}),
    ...(sameDevice ? { sameDevice } : {}),
    ...(deviceNow && !deviceNow.note ? { deviceNow } : {}),
    ...(/^true$/i.test(s(kv.noReset) ?? '') ? { keptAppData: true } : {}),
    ...(s(kv['device.version']) ? { osVersion: s(kv['device.version']) } : {}),
    healed,
  });
  if (mapIntent?.mapBuild && build && mapIntent.mapBuild !== build) {
    verdict.evidence.push(`The map ${mapIntent.mapId} was made on build ${mapIntent.mapBuild}; this run used ${build}.`);
  }
  if (rca?.hypothesis) verdict.evidence.push(`The platform's Root Cause Analysis: ${rca.hypothesis}`);
  // No verdict and no Appium Server step tree (an Appium Grid tree lists the commands, not whether the typing reached a
  // field; some runs have no tree at all): the device log can show which text fields the test typed into. Read only
  // then: the log comes inside the attachment ZIP, with the video.
  if (verdict.verdict === 'unknown' && summary.format !== 'server' && /android/i.test(s(kv['device.os']) ?? '')) {
    const readLog = deps.deviceLog ?? ((uuid: string) => extractAttachmentLog(uuid, 'device').then((l) => l.content));
    const log = await readLog(raw.uuid).catch(() => undefined);
    const line = log ? untypedFieldsEvidence(log) : undefined;
    if (line) verdict.evidence.push(line);
  }
  if (forThisRun.length && mapIntent) {
    const last = forThisRun[forThisRun.length - 1];
    verdict.evidence.unshift(`ALREADY REPAIRED for this run: ${last.change}${last.build ? ` (build ${last.build})` : ''}, recorded ${last.at.slice(0, 16).replace('T', ' ')} UTC in map ${mapIntent.mapId}.`);
    verdict.next = `Do not repair it again. If the test file predates the repair, regenerate it from the map (get_test_boilerplate mapId ${mapIntent.mapId} flows ["${mapIntent.flowId}"]; its use case and expected outcome stay word for word), run it, then debug_test_failure verify: true on this run.`;
  }

  const videoStart = raw.video?.videoStartTimeStamp;
  // A reproduction plan when the failure can be looked at on a device: the map's screen the failing step runs on, the
  // failing run's build, and (unless the phone itself is suspected) the same kind of phone.
  let reproduce: Diagnosis['reproduce'];
  const loc = failure?.locator;
  if (mapIntent?.screenBefore && loc && ['app-changed', 'app-state-or-test-data', 'unknown', 'test-logic'].includes(verdict.verdict)) {
    const [rel, bld] = (build ?? '').split('/');
    const model = s(kv['device.model']);
    const deviceQuery = verdict.verdict === 'device-or-environment' || !model ? undefined : `@os='${(s(kv['device.os']) ?? 'android').toLowerCase().includes('ios') ? 'ios' : 'android'}' and @model='${model.replace(/'/g, '')}'`;
    const using = loc.using ?? 'xpath';
    // The app as the test's session installs it: the repository app by package (and activity), the build named apart.
    const pkg = s(kv.appPackage) ?? s(kv.bundleId);
    const act = s(kv.appActivity);
    const appRef = pkg ? `cloud:${pkg}${act ? `/${act}` : ''}` : undefined;
    const step = mapIntent.step?.label;
    reproduce = {
      mapId: mapIntent.mapId, screen: mapIntent.screenBefore, locator: { using, value: loc.value }, ...(step ? { step } : {}),
      ...(rel && rel !== '?' ? { appReleaseVersion: rel } : {}), ...(bld && bld !== '?' ? { appBuildVersion: bld } : {}), ...(deviceQuery ? { deviceQuery } : {}),
      calls: [
        `start_inspection_session mapFrom "${mapIntent.mapId}"${appRef ? ` app "${appRef}" appPackage "${pkg}"${act ? ` appActivity "${act}"` : ''}` : ''}${rel && rel !== '?' ? ` appReleaseVersion "${rel}"` : ''}${bld && bld !== '?' ? ` appBuildVersion "${bld}"` : ''}${deviceQuery ? ` deviceQuery "${deviceQuery}"` : ''};`,
        `go_to_screen "${mapIntent.screenBefore}" (a step not found on the way is where the app changed);`,
        `check_locators locators [{using: "${using}", value: "${loc.value.replace(/"/g, '\\"')}"${step ? `, step: "${step}"` : ''}}] screen "${mapIntent.screenBefore}".`,
      ],
    };
  }
  const capabilities: Record<string, string> = {};
  for (const k of CAP_KEYS) if (s(kv[k])) capabilities[k] = redact(String(kv[k])).slice(0, 200);

  return {
    report: {
      uuid: raw.uuid, testId: raw.id, name: raw.name, status: raw.status,
      ...(project ? { projectName: project } : {}), ...(raw.startTime ? { startTime: raw.startTime } : {}),
      ...(raw.duration != null ? { durationMs: raw.duration } : {}),
      ...(s(kv['test.framework']) ? { framework: s(kv['test.framework']) } : {}),
      ...(s(kv['device.name']) ? { device: s(kv['device.name']) } : {}),
      ...(s(kv['device.model']) ? { model: s(kv['device.model']) } : {}),
      ...(s(kv['device.os']) ? { os: s(kv['device.os']) } : {}),
      ...(s(kv['device.version']) ? { osVersion: s(kv['device.version']) } : {}),
      ...(serial ? { serial: s(kv['device.serialNumber']) } : {}),
      ...(build ? { build } : {}),
      ...(s(kv.errorCategory) ? { errorCategory: s(kv.errorCategory) } : {}),
      ...(cause ? { cause: redact(maskStepLine(causeQuote(cause, 300))) } : {}),
    },
    steps: { available: summary.format !== 'empty', format: summary.format, count: summary.steps, commands: summary.commands, ...(stepsNote ? { note: stepsNote } : {}) },
    ...(failure ? { failure: { ...failure, ...(videoStart && failure.at ? { videoAtSec: Math.max(0, Math.round((failure.at - videoStart) / 1000)) } : {}) } } : {}),
    phases: summary.phases.map((p) => ({ name: p.name, outcome: p.outcome, ...(p.platform ? { platform: true } : {}) })),
    intent,
    history: {
      by: flowId ? 'flow' : 'name', days, runs: history.length,
      passed: history.filter((r) => passed(r.status)).length, failed: history.filter((r) => failed(r.status)).length,
      byBuild, byDevice,
      ...(lastPass ? { lastPass: { testId: lastPass.testId, ...(lastPass.startTime ? { startTime: lastPass.startTime } : {}), ...(lastPass.build ? { build: lastPass.build } : {}), ...(lastPass.device ? { device: lastPass.device } : {}) } } : {}),
      ...(historyNote ? { note: historyNote } : {}),
    },
    ...(sameDevice ? { sameDevice } : {}),
    ...(deviceNow ? { deviceNow } : {}),
    healed,
    ...(s(kv.selfHealing) ? { selfHealing: String(kv.selfHealing) === 'true' } : {}),
    ...(rca ? { rca } : {}),
    capabilities,
    verdict,
    ...(reproduce ? { reproduce } : {}),
    proofLevel: 0,
    notes,
  };
}

const secs = (ms: number | undefined) => (ms == null ? '' : ms < 1000 ? `${ms} ms` : `${Math.round(ms / 100) / 10} s`);
const sentence = (s: string) => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);
const label = (v: string) => v.replace(/-/g, ' ').toUpperCase();

/** The answer as text, every line from the Diagnosis above. */
export function formatDiagnosis(d: Diagnosis): string {
  const r = d.report;
  const f = d.failure;
  const lines: string[] = [];
  const where = [r.model ?? r.device, r.os ? `${r.os}${r.osVersion ? ` ${r.osVersion}` : ''}` : undefined].filter(Boolean).join(', ');
  lines.push(`Test "${r.name}" ${r.status}${where ? ` on ${where}` : ''}${r.build ? `, build ${r.build}` : ''}${r.startTime ? `, ${r.startTime.slice(0, 16).replace('T', ' ')} UTC` : ''}${r.framework ? ` (${r.framework})` : ''}. Report #${r.testId}${r.projectName ? ` in ${r.projectName}` : ''}.`);
  if (f) {
    const phase = f.phase ? `in ${f.phaseIndex ? `phase ${f.phaseIndex} of ${f.phaseCount} ` : 'the platform\'s phase '}"${f.phase}"${f.firstInPhase ? ' (its first command)' : ''}: ` : '';
    const tried = f.line ? `${f.line} ${f.kind === 'not-found' ? 'not found' : 'failed'}${f.tries > 1 ? ` (${f.tries} tries${f.lookedMs != null ? `, ${secs(f.lookedMs)}` : ''})` : ''}` : '';
    const what = f.kind === 'assertion' || !f.line ? `at the test's own check${f.clientError ? ` (${f.clientError})` : ''}${tried ? `; just before it: ${tried}` : ''}` : tried;
    lines.push(`Broke ${phase || (f.kind === 'assertion' || !f.line ? '' : 'at ')}${what}${f.atMs != null ? `, ${secs(f.atMs)} into the run` : ''}${f.videoAtSec != null ? ` (video at ${Math.floor(f.videoAtSec / 60)}:${String(f.videoAtSec % 60).padStart(2, '0')})` : ''}.`);
    if (f.message && f.line) lines.push(`Driver: ${f.message}`);
    if (f.clientError && f.line && f.kind !== 'assertion' && !(f.message && f.clientError.includes(f.message))) lines.push(`Client: ${f.clientError}`);
    if (f.lastPassed) lines.push(`Last command that worked: ${f.lastPassed}.`);
    if (f.earlierFailures) lines.push(`${f.earlierFailures} earlier failed command(s) the test got past (optional waits or retries).`);
  } else if (d.steps.note) {
    lines.push(`Failure point: ${d.steps.note}${r.cause ? ` Cause: ${r.cause}` : ''}`);
  }
  const done = d.phases.filter((p) => !p.platform);
  if (done.length) lines.push(`Phases: ${done.map((p) => `${p.name} (${p.outcome.replace('-', ' ')})`).join(' → ')}.`);

  const i = d.intent;
  if (i.source === 'map' && i.map) {
    lines.push(`Intent (map ${i.map.mapId}, flow ${i.map.flowId}): ${sentence(i.map.useCase)} Expected outcome: ${i.map.expectedOutcome}${i.map.step ? ` This step: ${i.map.step.note}.` : ''}`);
  } else if (i.source === 'script' && i.script) {
    lines.push(`Intent (${i.script.fileName}${i.script.stepLine ? `, line ${i.script.stepLine}` : ''}): ${[i.script.useCase && `Use case: ${i.script.useCase}`, i.script.expectedOutcome && `Expected outcome: ${i.script.expectedOutcome}`, i.script.stepNote && `This step: ${i.script.stepNote}`].filter(Boolean).join(' ')}`);
  } else if (i.source === 'phases') {
    lines.push(`Intent (from the report's phases only): ${i.phaseNames!.join(' → ')}.`);
  } else lines.push(`Intent: unknown. Ask the user: ${i.ask}`);
  if (i.source === 'map' && i.script?.stepNote) lines.push(`The script's note at this step: ${i.script.stepNote}`);

  const h = d.history;
  if (h.runs) {
    const builds = h.byBuild.map((b) => `${b.build}: ${b.passed} passed, ${b.failed} failed`).join('; ');
    const devs = h.byDevice.slice(0, 6).map((x) => `${x.device}${x.os ? ` (${x.os})` : ''} ${x.passed}/${x.failed}`).join(', ');
    lines.push(`History (same ${h.by === 'flow' ? 'flow' : 'test'}, from ${h.days} days before this run to now, this run included): by build ${builds}. By phone (passed/failed): ${devs}.${h.lastPass ? ` Last pass #${h.lastPass.testId}${h.lastPass.device ? ` on ${h.lastPass.device}` : ''}${h.lastPass.build ? `, build ${h.lastPass.build}` : ''}.` : ' No pass in that time.'}`);
  } else lines.push(`History: no other run of this ${h.by === 'flow' ? 'flow' : 'test'} in ${h.days} days${h.note ? ` (${h.note})` : ''}.`);
  if (d.sameDevice) lines.push(`Same phone, ±${d.sameDevice.windowHours} h: ${d.sameDevice.failed} of ${d.sameDevice.total} other test runs failed for a phone or environment reason.`);
  if (d.deviceNow) lines.push(`The phone now: ${d.deviceNow.note ?? `${d.deviceNow.status ?? 'status unknown'}${d.deviceNow.setAside ? ', set aside by a team (do-not-use tag or name)' : ''}${d.deviceNow.labFlagged ? ', flagged by the lab\'s monitor as possibly faulty (name starts with "acknowledged")' : ''}`}`);
  if (d.healed.length) {
    lines.push(`Platform heals in this run (evidence that the app changed at those steps): ${d.healed.map((x) => `${x.from} → ${x.to}${x.confidence != null ? ` (${x.confidence})` : ''}${x.contradicts ? ` — CONTRADICTS THE STEP'S INTENT: ${x.contradicts}` : ''}`).join('; ')}.`);
  }
  if (d.rca) lines.push(d.rca.hypothesis ? `Root Cause Analysis (the platform's own, ${d.rca.status}): ${d.rca.hypothesis}` : `Root Cause Analysis: the last attempt ended "${d.rca.status}" with no result.`);

  const v = d.verdict;
  lines.push('', `Verdict: ${label(v.verdict)}${v.verdict === 'unknown' || v.verdict === 'not-failed' ? '' : ` (${v.confidence})`}.${v.alsoPossible ? ` Also possible: ${label(v.alsoPossible)}.` : ''}`);
  if (v.evidence.length) lines.push(...v.evidence.map((e) => `- ${e}`));
  if (v.missing?.length) lines.push(`Missing: ${v.missing.join('; ')}.`);
  lines.push(`Next: ${v.next}`);
  if (d.reproduce) lines.push(`To reproduce (one device session, after the user's yes; read-only route replay): ${d.reproduce.calls.map((c, i) => `${i + 1}) ${c}`).join(' ')}`);
  lines.push('Proof so far: level 0, diagnosis only (no device used, nothing changed).');
  if (d.notes.length) lines.push('', ...d.notes);
  return lines.join('\n');
}

// ── Confirm a repair ───────────────────────────────────────────────────────────────────────────────────────────────

export interface Verification {
  failed: { testId: number; name: string; phase?: string; at?: string };
  /** The newest run of the same test (or map flow) since the failed one. */
  after?: { testId: number; uuid: string; status: string; startTime?: string; build?: string; phases: Array<{ name: string; outcome: string }>; failure?: string; statusWritten: boolean };
  outcome: 'confirmed' | 'still-failing' | 'no-run-yet' | 'passed-without-proof';
  proofLevel: 0 | 4;
  text: string;
}

/**
 * After a repair: the newest run of the same test (the same map flow, when the run carries one) since the failed run,
 * and whether it passed THROUGH the phase that broke. A Passed status alone is weak when the test does not write its own
 * status: the report status then reflects the session (no WebDriver errors), not the test's own checks.
 */
export async function verifyAfterFailure(req: DebugRequest): Promise<Verification> {
  const { raw } = await resolveReport(req);
  const kv = raw.keyValuePairs ?? {};
  const project = raw.projectName ?? req.projectName;
  const flow = s(kv.explorationFlow), map = s(kv.explorationRun);
  const before = summarizeSteps(await getReportSteps(raw.uuid).catch(() => []));
  const brokePhase = before.failure?.phase;
  const filter: TestFilterField[] = [{ property: 'test_id', operator: '>=', value: raw.id + 1 }, { property: 'name', operator: '=', value: raw.name },
    ...(flow ? [{ property: 'explorationFlow', operator: '=', value: flow }] : []), ...(map ? [{ property: 'explorationRun', operator: '=', value: map }] : [])];
  const rows = ((await listTestsSortedDesc({ filter, keys: ['appReleaseVersion', 'appBuildVersion'], limit: 5 }, undefined, project)).data ?? []) as unknown as Row[];
  const failed = { testId: raw.id, name: raw.name, ...(brokePhase ? { phase: brokePhase } : {}), ...(raw.startTime ? { at: raw.startTime } : {}) };
  const newest = rows.sort((a, b) => Number(b.test_id) - Number(a.test_id))[0];
  if (!newest) {
    return { failed, outcome: 'no-run-yet', proofLevel: 0, text: `No run of "${raw.name}"${flow ? ` (flow ${flow})` : ''} since the failed run #${raw.id}: run the repaired test first (in Claude Code after the user's yes; elsewhere the user runs it), then verify again.` };
  }
  const steps = await getReportSteps(String(newest.uuid)).catch(() => []);
  const after = summarizeSteps(steps);
  const statusWritten = JSON.stringify(steps).includes('setReportStatus');
  const phases = after.phases.filter((p) => !p.platform).map((p) => ({ name: p.name, outcome: p.outcome }));
  const build = buildOf({ appReleaseVersion: newest.appReleaseVersion, appBuildVersion: newest.appBuildVersion });
  const status = String(newest.status ?? '');
  const a = {
    testId: Number(newest.test_id), uuid: String(newest.uuid), status, ...(s(newest.start_time) ? { startTime: s(newest.start_time) } : {}), ...(build ? { build } : {}),
    phases, ...(after.failure ? { failure: `${after.failure.command ?? 'the test\'s own check'}${after.failure.locator ? ` [${after.failure.locator.value}]` : ''}${after.failure.phase ? ` in "${after.failure.phase}"` : ''}` } : {}), statusWritten,
  };
  const throughPhase = !brokePhase || phases.some((p) => p.name === brokePhase && p.outcome === 'passed');
  if (/^passed$/i.test(status) && !after.failure) {
    // Passed, but nothing shows the run went through the step that broke: no step list, or no phase of that name.
    if (!throughPhase || !phases.length) {
      const why = !phases.length
        ? `its step list shows no phases${statusWritten ? '' : ', and the test writes no status of its own (the report status then reflects the session, not the checks in the test)'}`
        : `none of its phases is "${brokePhase}", the phase that broke`;
      return { failed, after: a, outcome: 'passed-without-proof', proofLevel: 0, text: `Run #${a.testId} is reported Passed, but ${why}. Look at the run before calling the repair confirmed.` };
    }
    return { failed, after: a, outcome: 'confirmed', proofLevel: 4, text: `Confirmed: run #${a.testId}${build ? ` on build ${build}` : ''} passed${brokePhase ? ` THROUGH "${brokePhase}", the phase that broke in #${raw.id}` : ''}${phases.length ? ` (phases: ${phases.map((p) => `${p.name} ${p.outcome}`).join(', ')})` : ''}. Proof level 4: the repaired test ran and passed.` };
  }
  return { failed, after: a, outcome: 'still-failing', proofLevel: 0, text: `Not fixed: run #${a.testId} is ${status}${a.failure ? `, at ${a.failure}` : ''}. Debug it: debug_test_failure uuid ${a.uuid}.` };
}
