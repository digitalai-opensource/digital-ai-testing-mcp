/**
 * debug_test_failure: the handler against a stub reporter — report,
 * step tree, history, other tests on the phone, the device list and a map on disk. Nothing typed ever in an answer.
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStubApi, connectTools, reply, accountInfo, type StubApi, type ToolClient, type StubRequest } from './helpers/offline.js';
import { registerTestDebugTools, repairHint } from '../src/tools/test-debug-tools.js';
import { serverGeneratedFailure, gridHandWrittenFailure, PASSWORD, USER } from './helpers/step-fixtures.js';
import AdmZip from 'adm-zip';

const NOW = Date.now();
const iso = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();
const U_FLOW = '11111111-1111-4111-8111-111111111111';
const U_GRID = '22222222-2222-4222-8222-222222222222';
const U_OTHER_PROJECT = '33333333-3333-4333-8333-333333333333';
const U_NO_STEPS = '55555555-5555-4555-8555-555555555555';

type Run = Record<string, unknown> & { test_id: number; uuid: string; name: string; status: string; start_time: string };
const FLOW_NAME = 'com.example.bank - explored flows';
const flowRun = (id: number, status: string, serial: string, minAgo: number, extra: Record<string, unknown> = {}): Run => ({
  test_id: id, uuid: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`, name: FLOW_NAME, status, start_time: iso(minAgo),
  'device.serialNumber': serial, 'device.name': `Phone ${serial}`, 'device.model': 'Model X', 'device.os': 'Android', 'device.version': '14',
  appReleaseVersion: '2.0', appBuildVersion: '7', explorationRun: 'explore-dbg1', explorationFlow: 'open-bill-pay', ...extra,
});
const RUNS: Run[] = [
  flowRun(100, 'Passed', 'SER-B', 300),
  flowRun(101, 'Passed', 'SER-C', 290),
  { test_id: 105, uuid: '00000000-0000-4000-8000-000000000105', name: 'Other test', status: 'Passed', start_time: iso(130), 'device.serialNumber': 'SER-A' },
  { test_id: 106, uuid: '00000000-0000-4000-8000-000000000106', name: 'Another test', status: 'Passed', start_time: iso(125), 'device.serialNumber': 'SER-A' },
  flowRun(120, 'Failed', 'SER-A', 120, { cause: 'NoSuchElementError: An element could not be located' }),
  { test_id: 130, uuid: U_GRID, name: 'Login and logout', status: 'Failed', start_time: iso(60), 'device.serialNumber': 'SER-G', cause: 'An element could not be located' },
  { test_id: 131, uuid: '00000000-0000-4000-8000-000000000131', name: 'Login and logout', status: 'Passed', start_time: iso(30), 'device.serialNumber': 'SER-H' },
];
RUNS[4].uuid = U_FLOW;
// An Appium Grid run that recorded no step tree, only the device log: the user name field found, never typed into and
// still empty; the password field typed into (a run that ended UNKNOWN).
const NO_STEPS_RUN: Run = { test_id: 140, uuid: U_NO_STEPS, name: 'Open checking', status: 'Failed', start_time: iso(45), 'device.serialNumber': 'SER-K', 'device.os': 'Android', cause: 'An element could not be located on the page using the given search parameters.' };
const editNode = (at: string, id: string, password = false) => `2026-12-04 ${at}: I/QueryController(1):Matched selector: UiSelector[CLASS=android.widget.EditText, INSTANCE=0] <<==>> [AccessibilityNodeInfo@1; className: android.widget.EditText; text: ; error: null; viewIdResName: ${id}; uniqueId: null; password: ${password}; scrollable: false]`;
const DEVICE_LOG_ZIP = (() => {
  const z = new AdmZip();
  z.addFile('ANDROID_phone_2026-12-04.log', Buffer.from([editNode('02:13:28.790', 'login.username'), editNode('02:13:28.799', 'login.password', true), editNode('02:13:31.134', 'login.password', true), `2026-12-04 02:13:31.140: D/UiObject(1):Setting text to '${PASSWORD}'.`].join('\n')));
  z.addFile('video.mp4', Buffer.from('x'));
  return z.toBuffer();
})();

/** The no-step run's tree: none, or (one test) the Appium Grid's command list. */
let noStepsTree: () => unknown = () => [];

/** The reporter's list, as far as these calls use it: =, >=, <, contains; sort by start_time or test_id; limit/page. */
let refuseSort = false;
function list(req: StubRequest) {
  const body = req.json as { filter?: Array<{ property: string; operator: string; value: unknown }>; sort?: Array<{ property: string; descending?: boolean }>; limit?: number; page?: number };
  // The reporter refuses the sorted history list (a filtered list sorted by start time): the caller then reads unsorted
  // pages, which come oldest first. The unfiltered lookups that bound the window still answer.
  if (refuseSort && body.sort?.[0]?.property === 'start_time' && body.filter?.length) return reply(403, { detail: 'Forbidden', status: 403, title: 'Forbidden' });
  let rows = RUNS.filter((r) => (body.filter ?? []).every((f) => {
    const v = r[f.property];
    if (f.operator === '=') return String(v) === String(f.value);
    if (f.operator === '>=') return Number(v) >= Number(f.value);
    if (f.operator === '<') return Number(v) < Number(f.value);
    if (f.operator === 'contains') return String(v ?? '').toLowerCase().includes(String(f.value).toLowerCase());
    return true;
  }));
  const s = body.sort?.[0];
  if (s) rows = [...rows].sort((a, b) => (s.property === 'test_id' ? a.test_id - b.test_id : Date.parse(a.start_time) - Date.parse(b.start_time)) * (s.descending ? -1 : 1));
  const limit = body.limit ?? 50, page = body.page ?? 1;
  return { count: rows.length, data: rows.slice((page - 1) * limit, page * limit) };
}

function report(r: Run, kv: Record<string, unknown> = {}) {
  const { test_id, uuid, name, status, start_time, ...rest } = r;
  return { uuid, id: test_id, name, status, startTime: start_time, duration: 9_300, projectName: 'Bank QA', keyValuePairs: { 'test.framework': 'Appium Server', errorCategory: 'unclassified', ...rest, ...kv }, video: { videoStartTimeStamp: 1_790_000_000_000 + 2_000 } };
}

const id = (v: string) => ({ using: 'id' as const, value: v });
const xp = (v: string) => ({ using: 'xpath' as const, value: v });
const MANIFEST = {
  app: { platform: 'android', appId: 'com.example.bank', activity: '.Main', version: '2.0', appReleaseVersion: '2.0', appBuildVersion: '7' },
  device: { name: 'Phone B', os: 'Android', version: '14' }, startedAt: '', stoppedBecause: 'finished', taps: 3, notes: [],
  screens: [
    { signature: 'a', title: 'Sign in', foreground: null, path: [], elements: 4, assertable: [], navigation: [], notVisited: [], login: 'done',
      loginLocators: { user: xp("(//*[contains(@class,'EditText')])[1]"), password: xp("(//*[contains(@class,'EditText')])[2]"), submit: id('com.example.bank:id/login') } },
    { signature: 'b', title: 'Home', foreground: null, path: [], elements: 10, assertable: [], navigation: [], notVisited: [] },
    { signature: 'c', title: 'Bill Pay', foreground: null, path: [{ label: 'Bill Pay', locator: xp("//*[@text='Bill Pay']") }], elements: 8,
      assertable: [{ label: 'Payee', locator: xp("//*[@text='Payee']") }], navigation: [], notVisited: [] },
  ],
  acceptedFlows: [{ id: 'open-bill-pay', title: 'Open Bill Pay', acceptedAt: '', purpose: 'let a customer reach bill payment' }],
};

let api: StubApi;
let tools: ToolClient;
const dir = mkdtempSync(join(tmpdir(), 'dai-debug-'));
const savedDir = process.env.MCP_EXPLORATION_DIR;

beforeAll(async () => {
  process.env.MCP_EXPLORATION_DIR = dir;
  writeFileSync(join(dir, 'explore-dbg1.json'), JSON.stringify(MANIFEST));
  api = await startStubApi((req) => {
    if (req.path === '/reporter/api/tests/list') return list(req);
    if (req.path === '/api/v1/users/my-account-info') return accountInfo('User', 'Bank QA', { username: 'qa@example.com' });
    if (req.path === `/reporter/api/reports/${U_FLOW}`) return report(RUNS[4]);
    if (req.path === `/reporter/api/reports/${U_FLOW}/testdata/steps`) return serverGeneratedFailure();
    if (req.path === `/reporter/api/reports/${U_GRID}`) return report(RUNS[5], { 'test.framework': 'Appium Grid', explorationRun: undefined });
    if (req.path === `/reporter/api/reports/${U_GRID}/testdata/steps`) return gridHandWrittenFailure();
    if (req.path === `/reporter/api/reports/${U_NO_STEPS}/testdata/steps`) return noStepsTree();
    if (req.path === `/reporter/api/reports/${U_NO_STEPS}/attachments`) return reply(200, [DEVICE_LOG_ZIP]);
    if (req.path === `/reporter/api/reports/${U_NO_STEPS}`) return report(NO_STEPS_RUN, { 'test.framework': 'Appium Grid' });
    if (req.path === `/reporter/api/reports/${U_OTHER_PROJECT}`) return reply(403, { detail: 'You have no permission to access the desired project.', status: 403, title: 'Forbidden' });
    const known = RUNS.find((r) => req.path === `/reporter/api/reports/${r.uuid}`);
    if (known) return report(known);
    if (req.path.startsWith('/reporter/api/reports/')) return reply(404, { detail: 'Test with uuid: x was not found', status: 404 });
    if (req.path === '/api/v1/devices') return { status: 'SUCCESS', data: [{ udid: 'ser-a', deviceName: 'Phone A', displayStatus: 'Available', currentStatus: 'Available', tags: [] }] };
    return undefined;
  });
  tools = await connectTools(registerTestDebugTools);
});
afterAll(async () => {
  await tools.close(); await api.close();
  if (savedDir === undefined) delete process.env.MCP_EXPLORATION_DIR; else process.env.MCP_EXPLORATION_DIR = savedDir;
  rmSync(dir, { recursive: true, force: true });
});

describe('debug_test_failure', () => {
  it('a generated test: failure point, the map flow\'s intent, history, verdict, proof level — and no typed value', async () => {
    const { res, text } = await tools.call('debug_test_failure', { uuid: U_FLOW, outputFormat: 'human' });
    assert.notEqual(res.isError, true, text);
    assert.match(text, /Broke in phase 2 of 2 "Go to Bill Pay" \(its first command\): Find Element \[ xpath=\/\/\*\[@text='Bill Pay'\] \] not found \(3 tries, 1\.9 s\), 6\.1 s into the run \(video at 0:04\)\./);
    assert.match(text, /Intent \(map explore-dbg1, flow open-bill-pay\): let a customer reach bill payment\. Expected outcome: the Bill Pay screen is shown \("Payee" is visible\)\. This step: Tap "Bill Pay" -> expect: the Bill Pay screen\./);
    assert.match(text, /History \(same flow, .*by build 2\.0\/7: 2 passed, 1 failed/);
    assert.match(text, /Same phone, ±3 h: 0 of 2 other test runs failed for a phone or environment reason\./);
    // A reproduction plan: the failing build, the same model, the map's screen the failing step runs on (the start screen
    // behind the login for a first step), and the locator with its step label.
    assert.match(text, /To reproduce \(one device session, after the user's yes; read-only route replay\): 1\) start_inspection_session mapFrom "explore-dbg1" appReleaseVersion "2\.0" appBuildVersion "7" deviceQuery "@os='android' and @model='Model X'"/);
    assert.match(text, /2\) go_to_screen "Home"/);
    assert.match(text, /3\) check_locators locators \[\{using: "xpath", value: "\/\/\*\[@text='Bill Pay'\]", step: "Bill Pay"\}\] screen "Home"\./);
    assert.match(text, /The phone now: Available/);
    assert.match(text, /Verdict: APP STATE OR TEST DATA/);
    assert.match(text, /Proof so far: level 0/);
    const json = await tools.callJson('debug_test_failure', { uuid: U_FLOW });
    for (const out of [text, JSON.stringify(json)]) {
      assert.ok(!out.includes(PASSWORD), 'the password typed in the run never appears');
      assert.ok(!out.includes(USER), 'nor the user name');
    }
    assert.equal(json.proofLevel, 0);
    assert.equal((json.intent as { source: string }).source, 'map');
    assert.equal((json.failure as { tries: number }).tries, 3);
    // Allow-listed capabilities only.
    assert.deepEqual(Object.keys(json.capabilities as object).sort(), ['appBuildVersion', 'appReleaseVersion', 'explorationFlow', 'explorationRun', 'test.framework']);
  });

  it('the history is read from the report\'s project, bounded by test id', async () => {
    api.requests.length = 0;
    await tools.callJson('debug_test_failure', { uuid: U_FLOW });
    const lists = api.requests.filter((r) => r.path === '/reporter/api/tests/list');
    assert.ok(lists.every((r) => r.query.get('projectName') === 'Bank QA'));
    const hist = lists.find((r) => (r.json.filter as Array<{ property: string }>)?.some((f) => f.property === 'explorationFlow'));
    assert.ok(hist, 'the same flow is matched by its report key');
    assert.ok((hist!.json.filter as Array<{ property: string; operator: string }>).some((f) => f.property === 'test_id' && f.operator === '>='));
    // A flow id is unique within one map only: two maps of an app can both have "open-bill-pay".
    assert.ok((hist!.json.filter as Array<{ property: string; value: unknown }>).some((f) => f.property === 'explorationRun' && f.value === 'explore-dbg1'), 'and by its map');
  });

  it('a hand-written Grid test with its script: intent from the script\'s own block and step comment', async () => {
    const script = [
      'class LoginTest {', '  /**', '   * Use case: a customer signs in and signs out.', '   * Expected outcome: the sign-in screen is shown again.', '   */',
      '  void loginAndLogout() {', '    // Tap "Log out" -> expect: the sign-in screen', '    find(AppiumBy.accessibilityId("logoutButton")).click();', '  }', '}',
    ].join('\n');
    const { res, text } = await tools.call('debug_test_failure', { uuid: U_GRID, scriptFiles: [{ fileName: 'LoginTest.java', content: script }], outputFormat: 'human' });
    assert.notEqual(res.isError, true, text);
    assert.match(text, /\(Appium Grid\)/);
    assert.match(text, /Broke at Find Element \[logoutButton,accessibility id\] not found/);
    assert.match(text, /Intent \(LoginTest\.java, line 8\): Use case: a customer signs in and signs out\. Expected outcome: the sign-in screen is shown again\. This step: Tap "Log out" -> expect: the sign-in screen/);
    assert.match(text, /The phone now: not in the device list/);
  });

  it('testName: the newest failed run of that test', async () => {
    const j = await tools.callJson('debug_test_failure', { testName: 'Login and logout' });
    assert.equal((j.report as { testId: number }).testId, 130);
    assert.match((j.notes as string[])[0], /newest failed run of "Login and logout" \(#130/);
  });

  it('testName: part of one test name finds that test; part of several names asks which', async () => {
    const j = await tools.callJson('debug_test_failure', { testName: 'LOGOUT' });
    assert.equal((j.report as { testId: number }).testId, 130);
    assert.match((j.notes as string[])[0], /the only test name that contains "LOGOUT"/);
    const many = await tools.call('debug_test_failure', { testName: 'test' });
    assert.equal(many.res.isError, true);
    assert.match(many.text, /no run named exactly "test"/);
    assert.match(many.text, /"Other test"/);
    assert.match(many.text, /"Another test"/);
    assert.match(many.text, /Ask the user which one/);
  });

  it('a report of another project, an unknown report, and bad arguments are errors with what to do', async () => {
    const forbidden = await tools.call('debug_test_failure', { uuid: U_OTHER_PROJECT });
    assert.equal(forbidden.res.isError, true);
    assert.match(forbidden.text, /not a member of .*switch_environment/);
    const missing = await tools.call('debug_test_failure', { uuid: '44444444-4444-4444-8444-444444444444' });
    assert.match(missing.text, /no report .*404/);
    const none = await tools.call('debug_test_failure', { testName: 'Never ran' });
    assert.match(none.text, /no run named "Never ran"/);
    const two = await tools.call('debug_test_failure', { uuid: U_FLOW, testName: 'x' });
    assert.equal(two.res.isError, true);
    assert.match(two.text, /exactly one of uuid, reportUrl, testName or failuresOf/);
  });
});

describe('debug_test_failure on a run with no step tree', () => {
  it('reads the device log for the text fields the test typed into, and never quotes what was typed', async () => {
    const j = await tools.callJson('debug_test_failure', { uuid: U_NO_STEPS });
    const v = j.verdict as { verdict: string; evidence: string[] };
    assert.equal(v.verdict, 'unknown');
    assert.ok(v.evidence.some((e) => /typed into login\.password, never into login\.username \(still empty at its last read at 02:13:28\)/.test(e)), JSON.stringify(v.evidence));
    assert.ok(!JSON.stringify(j).includes(PASSWORD), 'the typed value never appears');
  });
  it('an Appium Grid step tree (commands, no typing detail) is read the same way', async () => {
    noStepsTree = gridHandWrittenFailure;
    try {
      const j = await tools.callJson('debug_test_failure', { uuid: U_NO_STEPS });
      const v = j.verdict as { verdict: string; evidence: string[] };
      assert.equal((j.steps as { format: string }).format, 'grid');
      assert.equal(v.verdict, 'unknown');
      assert.ok(v.evidence.some((e) => /never into login\.username/.test(e)), JSON.stringify(v.evidence));
    } finally { noStepsTree = () => []; }
  });
  it('a run WITH a step tree is not read for its device log (the log comes inside the ZIP, with the video)', async () => {
    api.requests.length = 0;
    await tools.callJson('debug_test_failure', { uuid: U_FLOW });
    assert.ok(!api.requests.some((r) => r.path.endsWith('/attachments')));
  });
});

describe('the same phone: only failures that point at the phone count', () => {
  it('another test’s missing element or failed check is not counted against the phone', async () => {
    // Around the flow's failure on SER-A: a passing test (105) and one that failed a check (106 below, made Failed).
    const before = RUNS[3].status;
    RUNS[3].status = 'Failed';
    (RUNS[3] as Record<string, unknown>).cause = 'AssertionError: the total should read 10';
    try {
      const { text } = await tools.call('debug_test_failure', { uuid: U_FLOW, outputFormat: 'human' });
      assert.match(text, /Same phone, ±3 h: 0 of 2 other test runs failed for a phone or environment reason\./);
      (RUNS[3] as Record<string, unknown>).cause = 'Original error: Could not find session information';
      const again = await tools.call('debug_test_failure', { uuid: U_FLOW, outputFormat: 'human' });
      assert.match(again.text, /Same phone, ±3 h: 1 of 2 other test runs failed for a phone or environment reason\./);
    } finally { RUNS[3].status = before; delete (RUNS[3] as Record<string, unknown>).cause; }
  });
});


describe('debug_test_failure verify: after a repair', () => {
  it('no run since the failed one: says so, with what to do', async () => {
    const v = await tools.callJson('debug_test_failure', { uuid: U_FLOW, verify: true });
    assert.equal(v.outcome, 'no-run-yet');
    assert.match(String(v.text), /No run of "com\.example\.bank - explored flows" \(flow open-bill-pay\) since the failed run #120: run the repaired test first/);
  });

  it('verify_test_fix answers the same as verify, under the name an agent asked "did the fix work?" looks for', async () => {
    const v = await tools.callJson('verify_test_fix', { uuid: U_FLOW });
    assert.equal(v.outcome, 'no-run-yet');
    assert.match((await tools.call('verify_test_fix', {})).text, /the run that FAILED before the fix/);
  });

  it('a later run reported Passed with no status write and no phases is not proof', async () => {
    RUNS.push(flowRun(140, 'Passed', 'SER-A', 10));
    try {
      const v = await tools.callJson('debug_test_failure', { uuid: U_FLOW, verify: true });
      assert.equal(v.outcome, 'passed-without-proof');
      assert.equal(v.proofLevel, 0);
      assert.match(String(v.text), /shows no phases, and the test writes no status of its own/);
    } finally { RUNS.pop(); }
  });
});

describe('debug_test_failure on a run whose flow was repaired since', () => {
  it('a report answer about a repaired run, or a later run of the repaired flow, points at verify_test_fix', async () => {
    const repaired = { ...MANIFEST, acceptedFlows: [{ ...MANIFEST.acceptedFlows[0], repairs: [{ at: iso(60), report: '#120', verdict: 'app-changed', change: 'x' }] }] };
    writeFileSync(join(dir, 'explore-dbg1.json'), JSON.stringify(repaired));
    const later = flowRun(141, 'Passed', 'SER-D', 10);
    RUNS.push(later);
    try {
      assert.match(await repairHint({ uuid: U_FLOW, test_id: 120, start_time: iso(120) }) ?? '', /This run was repaired since \(flow open-bill-pay of map explore-dbg1, .*\): verify_test_fix on this run/);
      assert.match(await repairHint({ uuid: later.uuid, test_id: 141, start_time: later.start_time }) ?? '', /came after the repair of flow open-bill-pay .*verify_test_fix on the FAILED run \(#120\), not this report's status alone/);
      assert.equal(await repairHint({ uuid: '00000000-0000-4000-8000-000000000105', test_id: 105, start_time: iso(130) }), undefined, 'another test: nothing');
    } finally {
      RUNS.pop();
      writeFileSync(join(dir, 'explore-dbg1.json'), JSON.stringify(MANIFEST));
    }
  });

  it('says it is already repaired for this run, and leaves the repaired test\'s runs out of the history', async () => {
    const repaired = { ...MANIFEST, acceptedFlows: [{ ...MANIFEST.acceptedFlows[0], repairs: [{ at: iso(60), report: '#120', verdict: 'app-changed', build: '2.0/7', change: '"Bill Pay" xpath=//*[@text=\'Bill Pay\'] → id=com.example.bank:id/billpay' }] }] };
    writeFileSync(join(dir, 'explore-dbg1.json'), JSON.stringify(repaired));
    // The repaired test then passed on another phone.
    RUNS.push(flowRun(140, 'Passed', 'SER-D', 10));
    try {
      const text = (await tools.call('debug_test_failure', { uuid: U_FLOW, outputFormat: 'human' })).text;
      assert.match(text, /ALREADY REPAIRED for this run: "Bill Pay" xpath=.* → id=com\.example\.bank:id\/billpay \(build 2\.0\/7\)/);
      assert.match(text, /Do not repair it again\. If the test file predates the repair, regenerate it from the map \(get_test_boilerplate mapId explore-dbg1 flows \["open-bill-pay"\]/);
      assert.match(text, /1 later run\(s\) of this flow came after its repair .*: they ran the repaired test, so they are left out of the history/);
      assert.doesNotMatch(text, /SER-D|Phone SER-D/, 'the repaired test\'s run is not history of this one');
    } finally {
      RUNS.pop();
      writeFileSync(join(dir, 'explore-dbg1.json'), JSON.stringify(MANIFEST));
    }
  });
});

describe('debug_test_failure failuresOf: many failures at once', () => {
  it('diagnoses every failed run of the window and groups them by where they broke, with one next step each', async () => {
    const b = await tools.callJson('debug_test_failure', { failuresOf: { sinceHours: 24 } }) as { failedRuns: number; diagnosed: number; clusters: Array<{ runs: number; mapFlows: string[]; next: string; by: string }> };
    assert.equal(b.failedRuns, 2);
    assert.equal(b.diagnosed, 2);
    assert.equal(b.clusters.length, 2, 'two different failure points');
    const fromMap = b.clusters.find((c) => c.mapFlows.length);
    assert.deepEqual(fromMap?.mapFlows, ['explore-dbg1:open-bill-pay']);
    const text = (await tools.call('debug_test_failure', { failuresOf: { sinceHours: 24 }, outputFormat: 'human' })).text;
    assert.match(text, /Failed runs since .*: 2; diagnosed 2, in 2 group\(s\) by where they broke\./);
    assert.match(text, /Next: /);
    assert.match(text, /Read-only: nothing was run or changed/);
    assert.ok(!text.includes(PASSWORD) && !text.includes(USER), 'nothing typed in the answer');
  });

  it('leaves failed web runs out (this debugger reads Appium runs) and says how many', async () => {
    RUNS.push({ test_id: 150, uuid: '00000000-0000-4000-8000-000000000150', name: 'Checkout in Chrome', status: 'Failed', start_time: iso(5), 'test.framework': 'Selenium' });
    try {
      const b = await tools.callJson('debug_test_failure', { failuresOf: { sinceHours: 24 } }) as { diagnosed: number; notes: string[]; skipped: unknown[] };
      assert.equal(b.diagnosed, 2, 'the two Appium runs');
      assert.deepEqual(b.skipped, [], 'the web run is not tried');
      assert.ok(b.notes.some((n) => /1 failed web run\(s\) \(Selenium\) are not diagnosed here/.test(n)), JSON.stringify(b.notes));
    } finally { RUNS.pop(); }
  });

  it('mine: only the runs of the key\'s own user ("my failed runs")', async () => {
    RUNS[4].user = 'qa@example.com';
    try {
      const b = await tools.callJson('debug_test_failure', { failuresOf: { sinceHours: 24, mine: true } }) as { diagnosed: number; window: { user?: string } };
      assert.equal(b.diagnosed, 1, 'only the run by qa@example.com');
      assert.equal(b.window.user, 'qa@example.com');
      assert.match((await tools.call('debug_test_failure', { failuresOf: { sinceHours: 24, mine: true }, outputFormat: 'human' })).text, /runs by qa@example\.com/);
    } finally { delete RUNS[4].user; }
  });

  it('narrows to one map\'s tests, and refuses a mix with one run or verify', async () => {
    const b = await tools.callJson('debug_test_failure', { failuresOf: { sinceHours: 24, mapId: 'explore-dbg1' } }) as { diagnosed: number };
    assert.equal(b.diagnosed, 1);
    assert.match((await tools.call('debug_test_failure', { uuid: U_FLOW, failuresOf: { sinceHours: 24 } })).text, /exactly one of uuid, reportUrl, testName or failuresOf/);
    assert.match((await tools.call('debug_test_failure', { failuresOf: { sinceHours: 24 }, verify: true })).text, /verify works on one failed run/);
  });
});

// Last in this file: the refused sort is remembered for the credential, as in a real session.
describe('debug_test_failure when the sorted history list is refused', () => {
  afterAll(() => { refuseSort = false; });

  it('still reads the history newest first: "the last pass" is the latest one, not the oldest', async () => {
    refuseSort = true;
    const { res, text } = await tools.call('debug_test_failure', { uuid: U_FLOW, outputFormat: 'human' });
    assert.notEqual(res.isError, true, text);
    // Stored order is oldest first (#100, then #101): an unsorted page would name #100.
    assert.match(text, /Last pass #101 /);
  });
});
