/**
 * Reporting tool handlers against a stub reporter (tests/api/reporting.test.ts covers the live API itself).
 * Regression targets, all from live runs:
 *  - get_distinct_test_key_values / get_grouped_test_reports fold device.os case variants (ANDROID/Android/IOS/iOS)
 *  - get_grouped_test_reports adds totalRecords (the platform's count is the number of groups)
 *  - get_daily_execution_trend names the missing range and suggests a maxRecords value when capped
 *  - get_test_report no longer invents status_code/project_id = 0 and counts attachment files
 *  - list_active_test_executions ignores Incomplete records older than maxAgeHours (fallback path)
 *  - list_active_test_executions reads the platform's running test requests, passing through allow-listed fields only
 *  - list_test_reports never sends always-returned columns in keys (searchValue + keys:[start_time] → platform 400)
 *    and explains the opaque 400 a comparison filter on a text key produces
 */
import { describe, it, beforeAll, afterAll, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import AdmZip from 'adm-zip';
import { registerReportingTools, mergeReportLists, webUserTwin, defaultGroupOrder, utcDayCoverage } from '../src/tools/reporting-tools.js';
import type { TestReport } from '../src/types/digital-ai.js';
import { clearReporterProjectNameCacheForTests } from '../src/api/reporter-projects.js';
import { formatGroupedTestReports } from '../src/utils/response-formatter.js';
import { startStubApi, connectTools, accountInfo, reply, groupedAnswer, type GroupedBody, type StubApi, type ToolClient } from './helpers/offline.js';

const HOUR = 3_600_000;
const NOW = Date.now();
let spacingMs = HOUR; // gap between consecutive runs in the fake reporter
let listFixture: 'trend' | 'incomplete' | 'failures' | 'failures-no-keys' | 'delete-preview' = 'trend';
let reporterProjectsFixture: Array<{ id: number; name: string }> = [{ id: 1, name: 'Default' }, { id: 89, name: 'Project B' }];
let runningFixture: unknown = undefined; // undefined → 404 → list_active_test_executions falls back to the reporter heuristic

// One run per `spacingMs`, newest first — 100 hourly records cover ~4 days of a 14-day window.
const trendRows = (page: number, limit = 500) =>
  Array.from({ length: limit }, (_, i) => {
    const n = (page - 1) * limit + i;
    return { test_id: n + 1, name: `t${n}`, status: 'Passed', start_time: new Date(NOW - n * spacingMs).toISOString() };
  });
const INCOMPLETE = [
  { test_id: 1, uuid: 'u1', name: 'running', status: 'Incomplete', duration: null, start_time: new Date(NOW - HOUR).toISOString(), project_id: 2 },
  { test_id: 2, uuid: 'u2', name: 'abandoned', status: 'Incomplete', duration: null, start_time: new Date(NOW - 72 * HOUR).toISOString(), project_id: 2 },
];
const FAILURES = [
  { test_id: 501, name: 'login', status: 'Failed', start_time: new Date(NOW - HOUR).toISOString(), errorClassification: 'element_not_found', errorCategory: 'assertion' },
  { test_id: 502, name: 'login', status: 'Failed', start_time: new Date(NOW - 2 * HOUR).toISOString(), errorClassification: 'element_not_found', errorCategory: 'assertion' },
  { test_id: 503, name: 'pay', status: 'Failed', start_time: new Date(NOW - 3 * HOUR).toISOString(), errorClassification: 'application_crash', errorCategory: 'application' },
];
const GROUPED_BY_OS_STATUS = [
  { 'device.os': 'ANDROID', status: 'Error', _count_: 22 }, { 'device.os': 'Android', status: 'Error', _count_: 100 },
  { 'device.os': 'Android', status: 'Passed', _count_: 900 }, { 'device.os': 'IOS', status: 'Passed', _count_: 5 }, { 'device.os': null, status: 'Passed', _count_: 7 },
];

// One test on both platforms, the OS stored in two spellings each; Android has 2 runs with no verdict.
const DIVERGENCE_ROWS = [
  { name: 'login', 'device.os': 'ANDROID', _count_: 6, passedCount: 2, failedCount: 2, incompleteCount: 2 },
  { name: 'login', 'device.os': 'Android', _count_: 4, passedCount: 2, failedCount: 2 },
  { name: 'login', 'device.os': 'IOS', _count_: 5, passedCount: 5 },
  { name: 'login', 'device.os': 'iOS', _count_: 5, passedCount: 5 },
];
// A browser column holding "" for some runs and nothing for others, and two spellings of one browser.
const BROWSER_ROWS = [
  { browserName: 'chrome', _count_: 5 }, { browserName: '', _count_: 3 }, { browserName: null, _count_: 4 },
  { browserName: 'Safari', _count_: 9 }, { browserName: 'Chrome', _count_: 2 }, { browserName: 'Edge', _count_: 1 },
];

// Attachment ZIPs by report UUID: only a device log (common on mobile), none (browser reports), and two logs.
const zipOf = (files: Record<string, string>) => {
  const z = new AdmZip();
  for (const [name, text] of Object.entries(files)) z.addFile(name, Buffer.from(text));
  return z.toBuffer();
};
const ATTACHMENT_ZIPS: Record<string, Buffer> = {
  'only-device': zipOf({ 'device.log': 'boot\nE/App: crash\n', 'video.mp4': 'x' }),
  'no-logs': zipOf({ 'screenshot.png': 'x' }),
  'two-logs': zipOf({ 'device.log': 'd\n', 'ws_on_device.log': 'w\n' }),
};

let api: StubApi;
let tools: ToolClient;

beforeAll(async () => {
  api = await startStubApi((req) => {
    if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default');
    if (req.path === '/api/v2/test-requests/running') return runningFixture;
    if (req.path === '/reporter/api/projects') return reporterProjectsFixture;
    if (req.path === '/reporter/api/tests/grouped') {
      const groupBy: string[] = req.json.groupBy ?? [];
      if (groupBy.join() === 'name,device.os') return { count: DIVERGENCE_ROWS.length, data: DIVERGENCE_ROWS };
      if (groupBy.join() === 'browserName') return { count: BROWSER_ROWS.length, data: BROWSER_ROWS };
      // As on the platform: web reports have no "user" value; a digitalai:user filter finds them.
      const userKey = (req.json.filter ?? []).find((f: { property: string }) => f.property === 'user' || f.property === 'digitalai:user')?.property;
      const project = req.query.get('projectName');
      // The reporter's answer for a project it does not have.
      if (project === 'NoSuch') return reply(500, { message: 'Cannot invoke "com.experitest.manager.entities.server.Project.getName()" because "project" is null' });
      // Mobile reports carry "user", web reports "digitalai:user"; both keys group.
      if (groupBy.includes('user') && groupBy.includes('digitalai:user') && !userKey) {
        return { count: 3, data: [{ user: 'ana', 'digitalai:user': null, _count_: 5, passedCount: 5, failedCount: 0 }, { user: null, 'digitalai:user': 'ana', _count_: 2, passedCount: 1, failedCount: 1 }, { user: null, 'digitalai:user': null, _count_: 1, passedCount: 0, failedCount: 0 }] };
      }
      if (project === 'Project B' && !groupBy.includes('device.os')) return { count: 1, data: [{ status: 'Passed', _count_: 7 }] };
      if (userKey) {
        // A row carries every key that was grouped: the mobile runs have the user in "user", the web runs in "digitalai:user".
        const who = { ...(groupBy.includes('user') && { user: userKey === 'user' ? 'me@x.io' : null }), ...(groupBy.includes('digitalai:user') && { 'digitalai:user': userKey === 'digitalai:user' ? 'me@x.io' : null }) };
        if (groupBy.includes('status')) return { count: 2, data: [{ status: 'Passed', ...who, _count_: 90 }, { status: 'Failed', ...who, _count_: 10 }] };
        return userKey === 'user' ? { count: 1, data: [{ ...who, _count_: 5, failedCount: 1 }] } : { count: 1, data: [{ ...who, _count_: 3, failedCount: 2 }] };
      }
      return groupBy.includes('device.os')
        ? { count: GROUPED_BY_OS_STATUS.length, data: GROUPED_BY_OS_STATUS }
        : { count: 2, data: [{ status: 'Passed', _count_: 90 }, { status: 'Failed', _count_: 10 }] };
    }
    if (req.path === '/reporter/api/tests/distinct') {
      return { count: 4, data: [{ 'device.os': 'ANDROID' }, { 'device.os': 'Android' }, { 'device.os': 'IOS' }, { 'device.os': 'iOS' }] };
    }
    if (req.path === '/reporter/api/tests/list') {
      if (listFixture === 'delete-preview') {
        const all = Array.from({ length: 7 }, (_, i) => ({ test_id: 900 + i, name: 'nightly_check', status: 'Passed', start_time: new Date(Date.UTC(2026, 0, 1 + ((i * 3) % 7))).toISOString() }));
        const rows = req.json.sort ? [...all].sort((a, b) => b.start_time.localeCompare(a.start_time)) : all;
        return { count: all.length, data: rows.slice(0, req.json.limit ?? 50) };
      }
      const idFilter = (req.json.filter ?? []).find((f: { property: string }) => f.property === 'test_id');
      if (idFilter) {
        // Project-scoped lookup by id: only Project B has 501 (as a different record than the Default scope's 501).
        return req.query.get('projectName') === 'Project B' && idFilter.value === 501
          ? { count: 1, data: [{ test_id: 501, name: 'sso_record', status: 'Passed', start_time: '2026-11-01T00:00:00Z' }] }
          : { count: 0, data: [] };
      }
      const projectFilter = (req.json.filter ?? []).find((f: { property: string }) => f.property === 'project_id');
      if (projectFilter) {
        // As on the platform: the filter only matches the project the call is scoped to (reporter id 1 = Default here).
        return projectFilter.value === 1
          ? { count: 1, data: [{ test_id: 77, name: 'own_project', status: 'Passed', start_time: new Date(NOW - HOUR).toISOString(), project_id: 1 }] }
          : { count: 0, data: [] };
      }
      // As on the platform: mobile reports carry the user in "user", web reports in "digitalai:user".
      const userProp = (req.json.filter ?? []).find((f: { property: string }) => f.property === 'user' || f.property === 'digitalai:user')?.property;
      if (userProp === 'user') return { count: 1, data: [{ test_id: 61, name: 'mobile', status: 'Failed', start_time: new Date(NOW).toISOString(), ...((req.json.keys ?? []).includes('user') && { user: 'me@x.io' }) }] };
      if (userProp === 'digitalai:user') {
        const keys: string[] = req.json.keys ?? [];
        return { count: 1, data: [{ test_id: 62, name: 'web', status: 'Failed', start_time: new Date(NOW).toISOString(), ...(keys.includes('user') && { user: null }), ...(keys.includes('digitalai:user') && { 'digitalai:user': 'me@x.io' }) }] };
      }
      if (req.json.searchValue === 'with_files') {
        return { count: 1, data: [{ test_id: 70, name: 'with_files', status: 'Passed', start_time: new Date(NOW).toISOString(), attachment_count: 4, attachments_size: 30_400_000 }] };
      }
      if ((req.json.filter ?? []).some((f: { operator: string }) => f.operator === '>')) {
        return reply(400, { status: 'ERROR', message: 'Failed to retrieve data. Please check log for details.' });
      }
      if (listFixture === 'failures' || listFixture === 'failures-no-keys') {
        const withKeys = listFixture === 'failures' && (req.json.keys ?? []).includes('errorClassification');
        return { count: null, data: FAILURES.map((r) => (withKeys ? r : { test_id: r.test_id, name: r.name, status: r.status, start_time: r.start_time })) };
      }
      return listFixture === 'trend'
        ? { count: null, data: trendRows(req.json.page ?? 1, req.json.limit ?? 500) }
        : { count: INCOMPLETE.length, data: INCOMPLETE };
    }
    const detail = req.path.match(/^\/reporter\/api\/tests\/(50[123])$/);
    if (detail) {
      const r = FAILURES.find((x) => String(x.test_id) === detail[1])!;
      return { id: r.test_id, name: r.name, status: r.status, startTime: r.start_time, keyValuePairs: { errorClassification: r.errorClassification, errorCategory: r.errorCategory } };
    }
    // A report asked for by its id: get_test_log turns it into the uuid first.
    if (req.path === '/reporter/api/tests/854727') return { id: 854727, uuid: 'only-device', name: 'by id', status: 'Failed' };
    const zipFor = req.path.match(/^\/reporter\/api\/reports\/([\w-]+)\/attachments$/);
    if (zipFor && ATTACHMENT_ZIPS[zipFor[1]]) return reply(200, [ATTACHMENT_ZIPS[zipFor[1]]]);
    // The uuid route carries the sharing setting the id route leaves out; 854727's uuid route does not answer.
    if (req.path === '/reporter/api/reports/3ed64d18-1146-4e95-9e67-cc7c20a4d559') return { uuid: '3ed64d18-1146-4e95-9e67-cc7c20a4d559', id: 742904, name: 'health_check', status: 'Failed', sharingEnabled: true };
    if (req.path === '/reporter/api/tests/742904') {
      return {
        uuid: '3ed64d18-1146-4e95-9e67-cc7c20a4d559', id: 742904, name: 'health_check', startTime: new Date(NOW).toISOString(),
        duration: 1000, status: 'Failed', success: false, keyValuePairs: {}, projectName: 'Default',
        testAttachments: [{ type: 'log', filePath: 'a.log', size: 1 }, { type: 'video', filePath: 'v.mp4', size: 2 }],
      };
    }
    return undefined;
  });
  tools = await connectTools(registerReportingTools);
});
afterAll(async () => { await tools.close(); await api.close(); });

describe('device.os case folding', () => {
  it('get_distinct_test_key_values folds OS case variants and keeps the raw spellings', async () => {
    const r = await tools.callJson('get_distinct_test_key_values', { keys: ['device.os'] });
    assert.deepEqual(r['device.os'], ['Android', 'iOS']);
    assert.deepEqual((r.rawValues as Record<string, unknown>)['device.os'], ['ANDROID', 'Android', 'IOS', 'iOS']);
  });

  it('get_grouped_test_reports merges OS casings per FULL group key and reports the merged count', async () => {
    const j = await tools.callJson('get_grouped_test_reports', { groupBy: ['device.os', 'status'] });
    const rows = (j.data as Array<Record<string, unknown>>).map((r) => `${r['device.os']}/${r.status}=${r._count_}`).sort();
    assert.deepEqual(rows, ['Android/Error=122', 'Android/Passed=900', 'iOS/Passed=5', 'null/Passed=7']);
    assert.equal(j.count, 4);
  });
});

describe('web reports keep the user in digitalai:user', () => {
  const userFailed = [{ property: 'user', operator: '=', value: 'me@x.io' }, { property: 'status', operator: '=', value: 'Failed' }];
  const listBodies = () => api.requests.filter((r) => r.path === '/reporter/api/tests/list').map((r) => r.json);

  it('a user filter also queries digitalai:user and merges mobile and web reports into one answer', async () => {
    api.requests.length = 0;
    const j = await tools.callJson('list_test_reports', { filter: userFailed });
    assert.deepEqual((j.reports as Array<{ test_id: number }>).map((r) => r.test_id).sort(), [61, 62]);
    assert.equal(j.total, 2);
    assert.match(String(j.note), /covered mobile AND web reports: .* \(matching: 1 through "user", 1 through "digitalai:user"\)/);
    // The second query keeps the other filters and swaps only the user key.
    assert.deepEqual(listBodies().map((b) => b.filter), [userFailed, [{ ...userFailed[0], property: 'digitalai:user' }, userFailed[1]]]);

    api.requests.length = 0;
    const viaWebKey = await tools.callJson('list_test_reports', { filter: [{ property: 'digitalai:user', operator: '=', value: 'me@x.io' }] });
    assert.equal(viaWebKey.note, undefined, 'no note once the web key is used');
    assert.equal(listBodies().length, 1, 'a digitalai:user filter runs once');
    const plain = await tools.callJson('list_test_reports', { filter: [{ property: 'status', operator: '=', value: 'Failed' }] });
    assert.equal(plain.note, undefined);
  });

  it('merges on the startDate scan path too', async () => {
    const j = await tools.callJson('list_test_reports', { filter: userFailed, startDate: new Date(NOW - HOUR).toISOString(), returnTotalCount: true });
    assert.deepEqual((j.reports as Array<{ test_id: number }>).map((r) => r.test_id).sort(), [61, 62]);
    assert.equal(j.total, 2);
    assert.match(String(j.note), /matching: 1 through "user", 1 through "digitalai:user"/);
  });

  it('a page too deep to merge keeps one query and says which second query to run', async () => {
    api.requests.length = 0;
    const j = await tools.callJson('list_test_reports', { filter: userFailed, page: 20, limit: 50 });
    assert.equal(listBodies().length, 1);
    assert.match(String(j.note), /\{"property":"digitalai:user","operator":"=","value":"me@x\.io"\}/);
  });

  it('mergeReportLists keeps the sort order and drops duplicates; webUserTwin only rewrites an equality user filter', () => {
    const r = (test_id: number, start_time: string, uuid = `u${test_id}`) => ({ test_id, start_time, uuid }) as unknown as TestReport;
    const a = [r(1, '2026-11-20T10:00:00Z'), r(2, '2026-11-18T10:00:00Z')];
    const b = [r(3, '2026-11-19T10:00:00Z'), r(1, '2026-11-20T10:00:00Z')];
    assert.deepEqual(mergeReportLists(a, b).map((x) => x.test_id), [1, 3, 2]);
    assert.deepEqual(mergeReportLists(a, b, [{ property: 'test_id', descending: false }]).map((x) => x.test_id), [1, 2, 3]);
    // Records without the sort value go LAST in both directions — first, they would push real records off a page.
    const d = (test_id: number, duration?: number) => ({ test_id, uuid: `d${test_id}`, ...(duration == null ? {} : { duration }) }) as unknown as TestReport;
    const mobile = [d(10, 900), d(11, 100)];
    const web = [d(20), d(21, 500), d(22)];
    assert.deepEqual(mergeReportLists(mobile, web, [{ property: 'duration', descending: true }]).map((x) => x.test_id), [10, 21, 11, 20, 22]);
    assert.deepEqual(mergeReportLists(mobile, web, [{ property: 'duration', descending: false }]).map((x) => x.test_id), [11, 21, 10, 20, 22]);
    assert.equal(webUserTwin([{ property: 'status', operator: '=', value: 'Failed' }]), undefined);
    assert.equal(webUserTwin([{ property: 'user', operator: 'contains', value: 'me' }]), undefined);
    assert.equal(webUserTwin([{ property: 'user', operator: '=', value: 'a' }, { property: 'digitalai:user', operator: '=', value: 'a' }]), undefined);
  });

  it('get_grouped_test_reports sums mobile and web rows per group and files web rows under the filtered user', async () => {
    const byUser = await tools.callJson('get_grouped_test_reports', { groupBy: ['user'], filter: [{ property: 'user', operator: '=', value: 'me@x.io' }], returnTotalCount: true });
    assert.deepEqual(byUser.data, [{ user: 'me@x.io', _count_: 8, failedCount: 3 }]);
    assert.equal(byUser.count, 1);
    assert.equal(byUser.totalRecords, 8);
    assert.match(String(byUser.note), /matching: 5 through "user", 3 through "digitalai:user"/);
    const byStatus = await tools.callJson('get_grouped_test_reports', { groupBy: ['status'], filter: [{ property: 'user', operator: '=', value: 'me@x.io' }] });
    assert.deepEqual(byStatus.data, [{ status: 'Passed', _count_: 180 }, { status: 'Failed', _count_: 20 }]);
  });

  it('a user written in another letter case: web rows are filed under the stored spelling, not the written one', async () => {
    const j = await tools.callJson('get_grouped_test_reports', { groupBy: ['user'], filter: [{ property: 'user', operator: '=', value: 'ME@X.IO' }], returnTotalCount: true });
    assert.deepEqual(j.data, [{ user: 'me@x.io', _count_: 8, failedCount: 3 }]);
    assert.equal(j.spellingsMerged, undefined, 'the spelling the caller wrote is not one the platform stores');
    assert.deepEqual(j.filterMatched, { user: ['me@x.io'], 'digitalai:user': ['me@x.io'] });
  });

  it('asking for the user key fills it from digitalai:user on web records', async () => {
    api.requests.length = 0;
    const j = await tools.callJson('list_test_reports', { filter: [{ property: 'digitalai:user', operator: '=', value: 'me@x.io' }], keys: ['user'] });
    const sent = api.requests.find((r) => r.path === '/reporter/api/tests/list')!;
    assert.deepEqual(sent.json.keys, ['user', 'digitalai:user']);
    assert.equal((j.reports as Array<Record<string, unknown>>)[0].user, 'me@x.io');
  });

  it('grouping by user counts web reports under their own user (both keys are grouped and merged)', async () => {
    const j = await tools.callJson('get_grouped_test_reports', { groupBy: ['user'], pivotBy: ['status'] });
    const sent = api.requests.filter((r) => r.path === '/reporter/api/tests/grouped').at(-1)!;
    assert.deepEqual((sent.json as { groupBy: string[] }).groupBy, ['user', 'digitalai:user']);
    const rows = j.data as Array<Record<string, unknown>>;
    assert.deepEqual(rows.map((r) => [r.user, r._count_, r.passedCount, r.failedCount]), [['ana', 7, 6, 1], [null, 1, 0, 0]], 'the web row joined its user; only a report with no user at all stays in the null row');
    assert.ok(rows.every((r) => !('digitalai:user' in r)), 'the second key is not shown');
    assert.equal(j.count, 2);
    assert.match(String(j.note), /Web \(Selenium\) reports are counted under their user/);
    const t = await tools.call('get_grouped_test_reports', { groupBy: ['status'] });
    assert.doesNotMatch(t.text, /digitalai:user/);
  });

  it('says which projects the numbers cover: with no project, the key\'s own project only', async () => {
    const own = await tools.callJson('get_grouped_test_reports', { groupBy: ['status'] });
    assert.match(String(own.scope), /the access key's own project ONLY, not the whole instance \(allProjects: true/);
    assert.equal((await tools.callJson('get_grouped_test_reports', { groupBy: ['status'], projectName: 'Default' })).scope, 'project Default');
    assert.match((await tools.call('get_grouped_test_reports', { groupBy: ['status'], outputFormat: 'human' })).text, /^Scope: the access key's own project ONLY/);
  });

  it('allProjects asks every reporter project and tags each row with its project', async () => {
    const j = await tools.callJson('get_grouped_test_reports', { groupBy: ['status'], allProjects: true, returnTotalCount: true });
    assert.equal(j.scope, 'all 2 reporter projects this access key can see');
    assert.equal(j.projectsQueried, 2);
    const rows = (j.data as Array<Record<string, unknown>>).map((r) => `${r.project}/${r.status}/${r._count_}`).sort();
    assert.deepEqual(rows, ['Default/Failed/10', 'Default/Passed/90', 'Project B/Passed/7']);
    assert.equal(j.totalRecords, 107);
    const both = await tools.call('get_grouped_test_reports', { groupBy: ['status'], allProjects: true, projectName: 'Default' });
    assert.equal(both.res.isError, true);
    assert.match(both.text, /leave out projectId and projectName/);
    // A key that cannot list reporter projects (Project User) is told why, not handed an empty result.
    const before = reporterProjectsFixture;
    reporterProjectsFixture = [];
    try {
      const none = await tools.call('get_grouped_test_reports', { groupBy: ['status'], allProjects: true });
      assert.equal(none.res.isError, true);
      assert.match(none.text, /cannot list the reporter's projects .* run the query without allProjects/);
    } finally {
      reporterProjectsFixture = before;
    }
  });

  it('a project the reporter does not have is named as such, after ONE request (not a Java error after three)', async () => {
    const from = api.requests.length;
    const r = await tools.call('get_grouped_test_reports', { groupBy: ['status'], projectName: 'NoSuch' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /The reporter has no project named "NoSuch"\. .*get_reporter_project_storage lists the reporter's projects/);
    assert.ok(!/getName|null/.test(r.text), r.text);
    assert.equal(api.requests.slice(from).filter((q) => q.path === '/reporter/api/tests/grouped').length, 1, 'the same answer every time: not retried');
  });
});

describe('get_grouped_test_reports totals', () => {
  it("adds totalRecords when returnTotalCount is true (the platform's count is the number of groups)", async () => {
    const r = await tools.callJson('get_grouped_test_reports', { groupBy: ['status'], returnTotalCount: true });
    assert.equal(r.count, 2);
    assert.equal(r.totalRecords, 100);
    const without = await tools.callJson('get_grouped_test_reports', { groupBy: ['status'], returnTotalCount: false });
    assert.equal('totalRecords' in without, false);
  });
});

describe('reporter projectId is the REPORTER id, sent as its name', () => {
  // A numeric projectId param is not accepted and a project_id filter only filters inside the current context, so the
  // reporter id is sent as the project's name; without that the call would answer for the default project.
  it('maps a reporter projectId to projectName on the request', async () => {
    api.requests.length = 0;
    await tools.callJson('get_grouped_test_reports', { groupBy: ['status'], projectId: 89 });
    const sent = api.requests.find((r) => r.path === '/reporter/api/tests/grouped')!;
    assert.equal(sent.query.get('projectName'), 'Project B');
    assert.equal(sent.query.get('projectId'), null);
  });

  it('an id the credential cannot see is an error naming projectName, never a silent default-project answer', async () => {
    const r = await tools.call('get_grouped_test_reports', { groupBy: ['status'], projectId: 2 });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /Reporter project ID 2 .*projectName/);
  });

  it('a key that cannot list reporter projects (Project User → []) is told so, not that the id is invisible', async () => {
    const saved = reporterProjectsFixture;
    reporterProjectsFixture = [];
    clearReporterProjectNameCacheForTests();
    try {
      const r = await tools.call('get_grouped_test_reports', { groupBy: ['status'], projectId: 7 });
      assert.equal(r.res.isError, true);
      assert.match(r.text, /cannot list reporter projects.*omit projectId/);
    } finally {
      reporterProjectsFixture = saved;
      clearReporterProjectNameCacheForTests();
    }
  });

  it('projectName wins over projectId and needs no lookup', async () => {
    api.requests.length = 0;
    await tools.callJson('get_grouped_test_reports', { groupBy: ['status'], projectId: 89, projectName: 'Default' });
    assert.equal(api.requests.find((r) => r.path === '/reporter/api/tests/grouped')!.query.get('projectName'), 'Default');
  });
});

describe('delete_test_reports preview reads the records from the project the delete runs in', () => {
  // GET /tests/{id} always answers from the default scope; the same id is a different record in another project
  //. The preview must show what will actually be deleted.
  it('with a projectId, previews through the project-scoped list — never the default-scope GET', async () => {
    api.requests.length = 0;
    const r = await tools.call('delete_test_reports', { ids: [501], projectId: 89 });
    assert.notEqual(r.res.isError, true);
    assert.match(r.text, /sso_record/);
    assert.match(r.text, /Delete 1 test report\(s\) in project "Project B"/, 'the preview names the project the id resolved to');
    assert.equal(api.requests.some((q) => q.path === '/reporter/api/tests/501'), false);
    const list = api.requests.find((q) => q.path === '/reporter/api/tests/list')!;
    assert.equal(list.query.get('projectName'), 'Project B');
    assert.equal(api.requests.some((q) => q.path === '/reporter/api/tests/delete'), false, 'preview only');
  });

  it('an id absent from that project blocks the preview and names the project', async () => {
    const r = await tools.call('delete_test_reports', { ids: [502], projectName: 'Project B' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /could not be resolved in project "Project B": \[502\]/);
  });

  it('without a project the preview still uses the single-record GET', async () => {
    api.requests.length = 0;
    const r = await tools.call('delete_test_reports', { ids: [501] });
    assert.notEqual(r.res.isError, true);
    assert.ok(api.requests.some((q) => q.path === '/reporter/api/tests/501'));
  });
});

describe('get_daily_execution_trend when maxRecords caps the window', () => {
  it('names the missing range and suggests a maxRecords value', async () => {
    const r = await tools.callJson('get_daily_execution_trend', { lookbackDays: 14, maxRecords: 100 });
    assert.equal(r.windowComplete, false);
    const missing = r.missingRange as { from: string; to: string };
    assert.ok(new Date(missing.from).getTime() < new Date(missing.to).getTime());
    // 336 hourly runs in 14 days, measured, +5%, rounded up to 500 → 500
    assert.equal(r.suggestedMaxRecords, 500);
    assert.equal(r.fittingLookbackDays, undefined);
  });

  it('says when even the 25,000 maximum cannot cover the window', async () => {
    // Measured (sorted): 8,760 hourly runs in 365 days, +5% headroom, rounded up to the next 500 → 9,500.
    const r = await tools.callJson('get_daily_execution_trend', { lookbackDays: 365, maxRecords: 100 });
    assert.equal(r.suggestionBasis, 'measured');
    assert.equal(r.suggestedMaxRecords, 9500);
    // A busy project: one run every 10 minutes (~144/day) — 365 days would need ~58k records.
    spacingMs = 10 * 60_000;
    try {
      const r2 = await tools.callJson('get_daily_execution_trend', { lookbackDays: 365, maxRecords: 100 });
      assert.equal(r2.suggestedMaxRecords, undefined, 'no maxRecords is offered when even 25,000 does not cover the window');
      const fitting = r2.fittingLookbackDays;
      assert.ok(typeof fitting === 'number' && fitting > 100 && fitting < 200);
    } finally {
      spacingMs = HOUR;
    }
  });
});

describe('get_cross_platform_divergence', () => {
  it('reads the OS case-blind and counts the runs behind the pass rate', async () => {
    const r = await tools.callJson('get_cross_platform_divergence', { minRunsPerPlatform: 3 });
    const t = (r.divergentTests as Array<Record<string, unknown>>)[0];
    assert.equal(t.name, 'login');
    assert.equal(t.androidPassRate, 50);
    assert.equal(t.androidRuns, 8, 'runs with a verdict: the denominator of the rate');
    assert.equal(t.androidRunsAll, 10);
    assert.equal(t.iosRuns, 10);
    assert.equal(t.iosPassRate, 100);
    const text = (await tools.call('get_cross_platform_divergence', { outputFormat: 'human' })).text;
    assert.match(text, /50% pass of 8 runs with a verdict \(10 in all\)/);
  });
});

describe('get_grouped_test_reports sortBy and blank values', () => {
  it('sortBy count puts the most runs first (the default); value sorts A to Z with no value last; platform keeps the platform order', async () => {
    const byCount = (await tools.callJson('get_grouped_test_reports', { groupBy: ['browserName'], sortBy: 'count' })).data as Array<Record<string, unknown>>;
    assert.deepEqual(byCount.map((x) => x.browserName), ['Safari', 'chrome', null, 'Edge']);
    const byValue = (await tools.callJson('get_grouped_test_reports', { groupBy: ['browserName'], sortBy: 'value' })).data as Array<Record<string, unknown>>;
    assert.deepEqual(byValue.map((x) => x.browserName), ['chrome', 'Edge', 'Safari', null]);
    // R-2026-12-03-P5: the platform's order is neither by count nor by value, and its first rows were read as "the most".
    const byDefault = (await tools.callJson('get_grouped_test_reports', { groupBy: ['browserName'] })).data as Array<Record<string, unknown>>;
    assert.deepEqual(byDefault.map((x) => x.browserName), ['Safari', 'chrome', null, 'Edge']);
    const asIs = (await tools.callJson('get_grouped_test_reports', { groupBy: ['browserName'], sortBy: 'platform' })).data as Array<Record<string, unknown>>;
    assert.deepEqual(asIs.map((x) => x.browserName), ['chrome', null, 'Safari', 'Edge']);
  });

  it('a grouping by day or version only is sorted by value by default', () => {
    assert.equal(defaultGroupOrder(['date']), 'value');
    assert.equal(defaultGroupOrder(['device.version', 'browserVersion']), 'value');
    assert.equal(defaultGroupOrder(['date', 'device.os']), 'count');
    assert.equal(defaultGroupOrder(['project', 'date']), 'count');
    assert.equal(defaultGroupOrder([]), 'count');
  });

  it('says that empty and missing values became one null row', async () => {
    const r = await tools.callJson('get_grouped_test_reports', { groupBy: ['browserName'] });
    assert.deepEqual(r.emptyMerged, { browserName: { empty: 3, missing: 4 } });
    assert.match(String(r.caseNote), /Empty and missing values were merged into one null row \(browserName: 3 run\(s\) with an empty value \+ 4 with none\)/);
    const exact = await tools.callJson('get_grouped_test_reports', { groupBy: ['browserName'], exactCase: true });
    assert.equal(exact.emptyMerged, undefined);
  });
});

describe('get_daily_execution_trend partial bucket', () => {
  it('marks the oldest day as partial when maxRecords stopped the scan inside it', async () => {
    const r = await tools.callJson('get_daily_execution_trend', { lookbackDays: 14, maxRecords: 100 });
    const buckets = r.buckets as Array<{ date: string; partial?: boolean }>;
    assert.equal(buckets[0].partial, true);
    assert.equal(r.partialBucket, buckets[0].date);
    assert.ok(buckets.slice(1).every((b) => !b.partial));
    assert.match((await tools.call('get_daily_execution_trend', { lookbackDays: 14, maxRecords: 100, outputFormat: 'human' })).text, /\(partial\) \d{4}-\d\d-\d\d: the scan stopped at maxRecords inside it/);
    const full = await tools.callJson('get_daily_execution_trend', { lookbackDays: 2, maxRecords: 5000 });
    assert.equal(full.partialBucket, undefined);
    // The window starts 48 h back at this time of day, so its first day holds only the runs after that moment.
    const fullBuckets = full.buckets as Array<{ date: string; partial?: boolean }>;
    assert.equal(full.windowStartBucket, fullBuckets[0].date);
    assert.equal(fullBuckets[0].partial, true);
    assert.ok(fullBuckets.slice(1).every((b) => !b.partial));
    assert.match(String(full.windowStartNote), /is partial: the window starts at \d{4}-\d\d-\d\dT\d\d:\d\dZ, inside that day/);
  });

  it('find_latest_test_for_name says list attachment counts can lag and names the tools with the current ones', async () => {
    const r = await tools.callJson('find_latest_test_for_name', { name: 'with_files' });
    assert.equal(r.attachment_count, 4);
    assert.match(String(r.attachmentNote), /can lag behind the report itself; get_test_report or list_test_attachments give the current numbers/);
    const { text } = await tools.call('find_latest_test_for_name', { name: 'with_files', outputFormat: 'human' });
    assert.match(text, /can lag behind the report itself/);
    const tool = (await tools.client.listTools()).tools.find((t) => t.name === 'list_test_reports')!;
    assert.match(String(tool.description), /attachment_count \/ attachments_size on list records .* can lag/);
  });

  it('utcDayCoverage names the first and last UTC days a range covers in part', () => {
    const now = Date.parse('2026-12-09T17:33:00Z');
    assert.deepEqual(utcDayCoverage(Date.parse('2026-12-02T05:00:00Z'), undefined, now).partialDays, [
      { date: '2026-12-02', covers: 'only runs from 05:00Z' }, { date: '2026-12-09', covers: 'only runs until 17:33Z (the day is not over)' }]);
    assert.deepEqual(utcDayCoverage(Date.parse('2026-12-02T00:00:00Z'), Date.parse('2026-12-05T00:00:00Z'), now).partialDays, []);
    assert.equal(utcDayCoverage(Date.parse('2026-12-02T00:00:00Z'), Date.parse('2026-12-05T00:00:00Z'), now).note, '"date" groups are UTC days.');
  });
});

describe('get_test_report', () => {
  it('has no invented status_code/project_id and counts the attachment files', async () => {
    const r = await tools.callJson('get_test_report', { testId: 742904 });
    assert.equal('status_code' in r, false);
    assert.equal('project_id' in r, false);
    assert.equal(r.projectName, 'Default');
    assert.equal(r.attachment_count, 2);
  });

  it('a lookup by id reads sharingEnabled through the uuid on the record, and a Failed report without a cause points to the logs', async () => {
    const r = await tools.callJson('get_test_report', { testId: 742904 });
    assert.equal(r.sharingEnabled, true);
    assert.equal(r.cause, null);
    assert.match(String(r.causeNote), /get_test_log .*debug_test_failure/);
    const other = await tools.callJson('get_test_report', { testId: 854727 });
    assert.equal(other.sharingEnabled, undefined);
    assert.match(String(other.sharingNote), /unknown on this route/);
  });
});

describe('list_active_test_executions', () => {
  it('ignores Incomplete records older than maxAgeHours', async () => {
    listFixture = 'incomplete';
    try {
      const j = await tools.callJson('list_active_test_executions', {});
      assert.deepEqual((j.executions as Array<{ name: string }>).map((e) => e.name), ['running']);
      assert.equal(j.staleExcluded, 1);
      const wide = await tools.callJson('list_active_test_executions', { maxAgeHours: 168 });
      assert.equal(wide.count, 2);
    } finally {
      listFixture = 'trend';
    }
  });
});

describe('list_test_reports keys', () => {
  const lastListBody = () => api.requests.filter((r) => r.path === '/reporter/api/tests/list').at(-1)!.json;

  it('sends only custom keys — built-in columns are always returned and break searchValue', async () => {
    await tools.call('list_test_reports', { searchValue: 't1', keys: ['name', 'status', 'start_time', 'duration', 'device.name'], limit: 5 });
    assert.deepEqual(lastListBody().keys, ['device.name']);
    await tools.call('list_test_reports', { searchValue: 't1', keys: ['start_time', 'duration'], limit: 5 });
    assert.equal('keys' in lastListBody(), false);
  });

  it('without a sort the request asks for newest first; an explicit sort is sent as given', async () => {
    await tools.call('list_test_reports', { limit: 5 });
    assert.deepEqual(lastListBody().sort, [{ property: 'start_time', descending: true }]);
    await tools.call('list_test_reports', { limit: 5, sort: [{ property: 'duration', descending: false }] });
    assert.deepEqual(lastListBody().sort, [{ property: 'duration', descending: false }]);
    const { tools: list } = await tools.client.listTools();
    assert.match(list.find((t) => t.name === 'list_test_reports')!.description ?? '', /newest first \(start_time descending\) unless you pass sort/);
  });

  it('if the default-sorted request fails, the unsorted request still answers', async () => {
    // The stub's ">" filter answers 400 whatever the sort, so both attempts fail and the error is the platform's.
    const failing = await tools.call('list_test_reports', { limit: 5, filter: [{ property: 'name', operator: '>', value: 'x' }] });
    assert.equal(failing.res.isError, true);
    const bodies = api.requests.filter((r) => r.path === '/reporter/api/tests/list').slice(-2).map((r) => r.json);
    assert.deepEqual(bodies.map((b) => !!b.sort), [true, false], 'sorted first, then the unsorted retry');
  });

  it("an empty result for a project_id filter says the filter cannot reach another project", async () => {
    const other = [{ property: 'project_id', operator: '=', value: 89 }];
    const json = await tools.call('list_test_reports', { filter: other, limit: 1, outputFormat: 'json' });
    const body = JSON.parse(json.text) as { reports: unknown[]; total: number; note?: string };
    assert.equal(body.total, 0);
    assert.match(body.note ?? '', /only matches inside the project this call is scoped to/);
    assert.match(body.note ?? '', /pass projectId \(the reporter project id\) or projectName/);
    assert.match((await tools.call('list_test_reports', { filter: other, limit: 1 })).text, /a project_id filter only matches inside/);
    // the date-range scan path answers the same way
    const ranged = await tools.call('list_test_reports', { filter: other, startDate: new Date(NOW - HOUR).toISOString(), limit: 1, outputFormat: 'json' });
    assert.match((JSON.parse(ranged.text) as { note?: string }).note ?? '', /only matches inside the project/);

    // The same filter with records, and an empty result from another filter, carry no note.
    const own = await tools.call('list_test_reports', { filter: [{ property: 'project_id', operator: '=', value: 1 }], limit: 1, outputFormat: 'json' });
    const ownBody = JSON.parse(own.text) as { reports: unknown[]; note?: string };
    assert.equal(ownBody.reports.length, 1);
    assert.equal(ownBody.note, undefined);
    const noHit = await tools.call('list_test_reports', { filter: [{ property: 'test_id', operator: '=', value: 12345 }], limit: 1, outputFormat: 'json' });
    assert.equal((JSON.parse(noHit.text) as { note?: string }).note, undefined);
    // …and the filter's own description says it before the call is made.
    const { tools: list } = await tools.client.listTools();
    assert.match(JSON.stringify(list.find((t) => t.name === 'list_test_reports')!.inputSchema), /project_id\\" \(number — matches only INSIDE the project the call is scoped to/);
  });

  it('applies the same rule on the startDate scan path', async () => {
    await tools.call('list_test_reports', { searchValue: 't1', keys: ['start_time', 'user'], startDate: new Date(NOW - HOUR).toISOString(), limit: 5 });
    assert.deepEqual(lastListBody().keys, ['user', 'digitalai:user']);
  });

  it('fields: "compact" keeps the six core columns plus requested keys; full stays the default', async () => {
    listFixture = 'incomplete';
    const full = await tools.callJson('list_test_reports', { limit: 5 });
    const fullKeys = Object.keys((full.reports as Array<Record<string, unknown>>)[0]);
    const compact = await tools.callJson('list_test_reports', { limit: 5, fields: 'compact' });
    const rows = compact.reports as Array<Record<string, unknown>>;
    assert.ok(fullKeys.length > Object.keys(rows[0]).length, `default is the full record: ${fullKeys.join(',')}`);
    assert.ok(fullKeys.includes('duration'), 'full keeps null columns');
    assert.equal(rows.length, 2);
    assert.deepEqual(Object.keys(rows[0]).sort(), ['name', 'start_time', 'status', 'test_id', 'uuid']);
    const human = await tools.call('list_test_reports', { limit: 5, fields: 'compact', outputFormat: 'human' });
    assert.match(human.text, /^#1 Incomplete \S+ — running$/m);
    listFixture = 'trend';
  });

  it('compact text never prints "undefined" for a null name or start time', async () => {
    const { formatCompactReportList } = await import('../src/utils/response-formatter.js');
    const text = formatCompactReportList([{ test_id: 7, status: 'Failed', name: null, start_time: null } as never]);
    assert.equal(text, '#7 Failed — (no name)');
  });

  it('the description warns that custom-key filters and searchValue are slow', async () => {
    const { tools: list } = await tools.client.listTools();
    const d = list.find((t) => t.name === 'list_test_reports')!.description ?? '';
    assert.match(d, /CUSTOM key .* 5–40 s/);
  });

  it('explains the opaque 400 a comparison filter produces', async () => {
    const { res, text } = await tools.call('list_test_reports', { filter: [{ property: 'loadSeq', operator: '>', value: 8 }] });
    assert.equal(res.isError, true);
    assert.match(text, /comparison operators .* only work on numeric keys; \[loadSeq\]/);
  });
});

describe('list_active_test_executions — platform live list', () => {
  const RUNNING = {
    totalRunningTestRequest: 7, // counts every running request on the platform — never reported
    runningTestRequests: [
      { id: 1, name: 'checkout', status: 'Running', projectName: 'Default', projectId: 2, username: 'a@b.c', deviceName: 'Pixel 7', deviceOs: 'Android', deviceOsVersion: '14', executionType: 'Appium Server', appiumServerVersion: '3.5.2', searchQuery: "@os='android'", sessionId: 'CLOUD-SID:1', createdAt: NOW - 60_000, startedAt: NOW - 50_000, accessKey: 'aut_1_SHOULD_NOT_LEAK', wifiPassword: 'nope' },
      { id: 2, name: 'login', status: 'Running', projectName: 'POC', projectId: 9, startedAt: NOW - 10_000 },
    ],
  };

  it('lists the running requests with allow-listed fields only', async () => {
    runningFixture = RUNNING;
    try {
      const j = await tools.callJson('list_active_test_executions', {});
      assert.equal(j.source, 'running-test-requests');
      assert.equal(j.count, 2);
      assert.equal(j.total, 2, 'the platform-wide totalRunningTestRequest is not the caller\'s count');
      const first = (j.executions as Array<Record<string, unknown>>)[0];
      assert.equal(first.deviceQuery, "@os='android'");
      assert.equal(first.appiumServerVersion, '3.5.2');
      assert.equal(first.startedAt, new Date(NOW - 50_000).toISOString());
      assert.doesNotMatch(JSON.stringify(j), /SHOULD_NOT_LEAK|wifiPassword|accessKey/);
    } finally {
      runningFixture = undefined;
    }
  });

  it('marks a request that has been "Running" for longer than the test timeout as probably stuck', async () => {
    runningFixture = { totalRunningTestRequest: 2, runningTestRequests: [
      { id: 1, name: 'health_check', status: 'Running', projectName: 'Default', projectId: 2, startedAt: NOW - 48 * 3_600_000 },
      { id: 2, name: 'login', status: 'Running', projectName: 'Default', projectId: 2, startedAt: NOW - 120_000 },
    ] };
    try {
      const j = await tools.callJson('list_active_test_executions', {});
      const [old, fresh] = j.executions as Array<Record<string, unknown>>;
      assert.equal(old.possiblyStale, true);
      assert.ok((old.runningMinutes as number) >= 2879, String(old.runningMinutes));
      assert.equal(fresh.possiblyStale, undefined);
      assert.ok((fresh.runningMinutes as number) <= 3);
      assert.equal(j.staleCount, 1);
      assert.match(String(j.note), /1 of these has been "Running" for more than 4 hours .* probably no longer running/);
      const human = await tools.call('list_active_test_executions', { outputFormat: 'human' });
      assert.match(human.text, /probably no longer running \(over 4 h\)/);
    } finally {
      runningFixture = undefined;
    }
  });

  it('projectName / projectId scope the list', async () => {
    runningFixture = RUNNING;
    try {
      const byName = await tools.callJson('list_active_test_executions', { projectName: 'poc' });
      assert.deepEqual((byName.executions as Array<{ name: string }>).map((e) => e.name), ['login']);
      const byId = await tools.callJson('list_active_test_executions', { projectId: 2 });
      assert.deepEqual((byId.executions as Array<{ name: string }>).map((e) => e.name), ['checkout']);
    } finally {
      runningFixture = undefined;
    }
  });

  it('a 200 without the list (other envelope / HTML) falls back instead of reporting an empty farm', async () => {
    runningFixture = { somethingElse: true };
    listFixture = 'incomplete';
    try {
      const j = await tools.callJson('list_active_test_executions', {});
      assert.equal(j.source, 'reporter-heuristic');
    } finally {
      runningFixture = undefined;
      listFixture = 'trend';
    }
  });

  it('a projectId sent as a string still matches the projectId filter', async () => {
    runningFixture = { runningTestRequests: [{ id: 9, name: 'string-id', status: 'Running', projectId: '9', startedAt: NOW }] };
    try {
      const j = await tools.callJson('list_active_test_executions', { projectId: 9 });
      assert.deepEqual((j.executions as Array<{ name: string }>).map((e) => e.name), ['string-id']);
    } finally {
      runningFixture = undefined;
    }
  });

  it('falls back to the reporter heuristic when the live list is unavailable, and says so', async () => {
    listFixture = 'incomplete';
    try {
      const j = await tools.callJson('list_active_test_executions', {});
      assert.equal(j.source, 'reporter-heuristic');
    } finally {
      listFixture = 'trend';
    }
  });
});

describe('summarize_test_failures', () => {
  const buckets = (j: Record<string, unknown>) => Object.fromEntries((j.buckets as Array<{ key: string; count: number }>).map((b) => [b.key, b.count]));

  it('reads the classification from the list in one request — no per-report fetches', async () => {
    listFixture = 'failures';
    api.requests.length = 0;
    try {
      const j = await tools.callJson('summarize_test_failures', {});
      assert.deepEqual(buckets(j), { element_not_found: 2, application_crash: 1 });
      assert.equal(j.detailsFetched, 0);
      const list = api.requests.filter((r) => r.path === '/reporter/api/tests/list');
      assert.deepEqual(list[0].json.keys, ['errorClassification', 'errorCategory']);
      assert.equal(api.requests.some((r) => /^\/reporter\/api\/tests\/\d+$/.test(r.path)), false);
      assert.deepEqual(buckets(await tools.callJson('summarize_test_failures', { groupBy: 'errorCategory' })), { assertion: 2, application: 1 });
    } finally {
      listFixture = 'trend';
    }
  });

  it('falls back to per-report fetches when the platform ignores the keys', async () => {
    listFixture = 'failures-no-keys';
    api.requests.length = 0;
    try {
      const j = await tools.callJson('summarize_test_failures', {});
      assert.deepEqual(buckets(j), { element_not_found: 2, application_crash: 1 });
      assert.equal(j.detailsFetched, 3);
    } finally {
      listFixture = 'trend';
    }
  });
});

describe('get_test_log by report id', () => {
  it('takes the report id other report tools take, as well as the uuid', async () => {
    const { res, text } = await tools.call('get_test_log', { uuid: '854727' });
    assert.notEqual(res.isError, true, text);
    assert.match(text, /E\/App: crash/);
  });
});

describe('get_test_log when the requested log is missing', () => {
  it('returns the only log a report has and says it fell back', async () => {
    const { res, text } = await tools.call('get_test_log', { uuid: 'only-device' });
    assert.notEqual(res.isError, true, text);
    assert.match(text, /^\[no appium log in this report — showing its only log instead — device\.log/);
    assert.match(text, /E\/App: crash/);
  });

  it('says a report with no logs has none (browser reports) instead of listing nothing', async () => {
    const { res, text } = await tools.call('get_test_log', { uuid: 'no-logs' });
    assert.equal(res.isError, true);
    assert.match(text, /no log files attached/);
  });

  it('with several other logs, names them and the logType values to retry with', async () => {
    const { res, text } = await tools.call('get_test_log', { uuid: 'two-logs' });
    assert.equal(res.isError, true);
    assert.match(text, /No appium log in this report\. It has: device\.log, ws_on_device\.log\. Retry with logType: "device" or "ws"\./);
  });
});

describe('delete_test_reports_by_name preview', () => {
  afterAll(() => { listFixture = 'trend'; });

  it('lists the newest matches first and states the exact total', async () => {
    listFixture = 'delete-preview';
    const { res, text } = await tools.call('delete_test_reports_by_name', { nameContains: 'nightly', maxPreviewResults: 3 });
    assert.notEqual(res.isError, true, text);
    assert.match(text, /Matching records: 7 in total, newest first/);
    assert.match(text, /Showing the newest 3 of 7 matches/);
    const dates = [...text.matchAll(/\((\d{4}-\d{2}-\d{2})\)/g)].map((m) => m[1]);
    assert.equal(dates.length, 3);
    assert.deepEqual(dates, [...dates].sort().reverse());
    assert.ok(!api.requests.some((r) => r.path === '/reporter/api/tests/delete'), 'preview must not delete');
  });
});

// Last in this file on purpose: it points the API client at a stub of its own.
describe('get_grouped_test_reports for a time range (the reporter cannot filter on start time)', () => {
  // 1,000 runs, one every 3 hours, ids 1..1000 with the newest last: the first run of a range is found by its id.
  const startOf = (id: number) => new Date(NOW - (1000 - id) * 3 * HOUR).toISOString();
  type Filter = Array<{ property: string; operator: string; value: unknown }>;
  let stub: StubApi;
  let t: ToolClient;
  const grouped = () => stub.requests.filter((r) => r.path === '/reporter/api/tests/grouped').map((r) => r.json as { groupBy?: string[]; filter?: Filter });

  beforeAll(async () => {
    stub = await startStubApi((req) => {
      if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default');
      if (req.path === '/reporter/api/projects') return [{ id: 1, name: 'Default' }, { id: 2, name: 'Other' }];
      if (req.path === '/reporter/api/tests/list') {
        const f = ((req.json.filter ?? []) as Filter).find((x) => x.property === 'test_id');
        if (!f) return { count: 1, data: [{ test_id: 1000, start_time: startOf(1000) }] };
        const id = Math.max(1, Number(f.value));
        return id > 1000 ? { count: 0, data: [] } : { count: 1, data: [{ test_id: id, start_time: startOf(id) }] };
      }
      if (req.path === '/reporter/api/tests/grouped') {
        // As on the platform: a key no run has comes back as one group with nothing in it.
        if (((req.json.groupBy ?? []) as string[]).includes('automation_type')) return { count: 1, data: [{ automation_type: null, _count_: 40 }] };
        return groupedAnswer([{ 'device.os': 'Android', 'test.framework': 'Appium Server', status: 'Failed', n: 30 }, { 'device.os': 'iOS', 'test.framework': 'Appium Server', status: 'Failed', n: 10 }], req.json as GroupedBody);
      }
      if (req.path === '/reporter/api/tests/distinct') {
        return { count: 4, data: [{ 'device.os': 'Android', 'test.framework': 'Appium Server' }, { 'device.os': 'iOS', 'test.framework': 'Selenium' }, { 'device.os': null, 'test.framework': 'Selenium' }] };
      }
      return undefined;
    });
    t = await connectTools(registerReportingTools);
  });
  afterAll(async () => { await t.close(); await stub.close(); });

  it('days: counts from the first run of the range, bounded by its id as a NUMBER, and says which range it counted', async () => {
    const r = await t.call('get_grouped_test_reports', { groupBy: ['device.os'], days: 5, filter: [{ property: 'test.framework', operator: '=', value: 'Appium Server' }], returnTotalCount: true, outputFormat: 'json' });
    assert.notEqual(r.res.isError, true, r.text);
    const out = JSON.parse(r.text);
    assert.match(out.range, /^runs started from \d{4}-\d\d-\d\dT[\d:]+Z \(the last 5 days, in the server's time zone\)$/);
    assert.equal(out.totalRecords, 40);
    const sent = grouped().at(-1)!.filter!;
    assert.deepEqual(sent.map((f) => [f.property, f.operator]), [['test.framework', 'contains'], ['test_id', '>=']], 'the caller\'s filter is kept (matched whatever its case)');
    const bound = sent[1].value as number;
    assert.equal(typeof bound, 'number', 'a text bound is refused by the platform');
    const cut = new Date(NOW); cut.setHours(0, 0, 0, 0); cut.setDate(cut.getDate() - 4);
    assert.ok(Date.parse(startOf(bound)) >= cut.getTime() && Date.parse(startOf(bound - 1)) < cut.getTime(), 'the bound is the first run of the range');
    const probes = stub.requests.filter((q) => q.path === '/reporter/api/tests/list').length;
    assert.ok(probes <= 14, `a binary search, not a scan: ${probes} lookups for 1,000 ids`);
    const human = await t.call('get_grouped_test_reports', { groupBy: ['device.os'], days: 1, outputFormat: 'human' });
    assert.match(human.text, /Range: runs started from .* \(the last 1 day, in the server's time zone\)\./);
  });

  it('startDate and endDate: a lower and an upper id bound; no upper bound when nothing started after endDate', async () => {
    const from = new Date(NOW - 10 * 24 * HOUR).toISOString(), to = new Date(NOW - 2 * 24 * HOUR).toISOString();
    const r = await t.call('get_grouped_test_reports', { groupBy: ['device.os'], startDate: from, endDate: to, outputFormat: 'json' });
    assert.notEqual(r.res.isError, true, r.text);
    const sent = grouped().at(-1)!.filter!;
    assert.deepEqual(sent.map((f) => f.operator), ['>=', '<']);
    const [lo, hi] = sent.map((f) => f.value as number);
    assert.ok(Date.parse(startOf(lo)) >= Date.parse(from) && Date.parse(startOf(lo - 1)) < Date.parse(from));
    assert.ok(Date.parse(startOf(hi)) >= Date.parse(to) && Date.parse(startOf(hi - 1)) < Date.parse(to), 'the first run at or after endDate is left out');
    assert.match(JSON.parse(r.text).range, /^runs started from .* before .*Z$/);
    await t.call('get_grouped_test_reports', { groupBy: ['device.os'], startDate: from, endDate: new Date(NOW + 24 * HOUR).toISOString() });
    assert.deepEqual(grouped().at(-1)!.filter!.map((f) => f.operator), ['>=']);
  });

  it('a grouping by date says the days are UTC days and names the ones the range covers in part', async () => {
    const r = await t.call('get_grouped_test_reports', { groupBy: ['date'], startDate: '2026-11-01T19:52:00Z', endDate: '2026-11-08T00:00:00Z', outputFormat: 'json' });
    assert.notEqual(r.res.isError, true, r.text);
    const out = JSON.parse(r.text);
    assert.deepEqual(out.partialDays, [{ date: '2026-11-01', covers: 'only runs from 19:52Z' }], 'an end at UTC midnight ends the day before it in full');
    assert.match(out.note, /"date" groups are UTC days\. Partial: 2026-11-01 \(only runs from 19:52Z\)/);
    const other = await t.call('get_grouped_test_reports', { groupBy: ['device.os'], days: 2, outputFormat: 'json' });
    assert.equal(JSON.parse(other.text).partialDays, undefined, 'only a grouping by date');
  });

  it('a range with no run answers with zero and asks the platform for no counts; the other calls are refused with the reason', async () => {
    const before = grouped().length;
    const none = await t.call('get_grouped_test_reports', { groupBy: ['device.os'], startDate: new Date(NOW + 48 * HOUR).toISOString(), outputFormat: 'json' });
    assert.notEqual(none.res.isError, true, none.text);
    assert.deepEqual([JSON.parse(none.text).count, JSON.parse(none.text).totalRecords], [0, 0]);
    assert.equal(grouped().length, before);
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ days: 7, startDate: '2026-11-01' }, /give days or startDate, not both/],
      [{ startDate: 'last week' }, /startDate and endDate take ISO 8601/],
      [{ startDate: '2026-11-10', endDate: '2026-11-01' }, /endDate must be after startDate/],
      [{ groupBy: ['device.os'], filter: [{ property: 'start_time', operator: '>=', value: '2026-11-18' }] }, /For a time range use the tool's own parameters instead: startDate \/ endDate .* or days/],
    ];
    for (const [args, re] of cases) {
      const r = await t.call('get_grouped_test_reports', args);
      assert.equal(r.res.isError, true, JSON.stringify(args));
      assert.match(r.text, re);
    }
    assert.equal(grouped().length, before, 'nothing was asked of the platform for a refused call');
    // Without a range nothing changes: no lookup, no id bound.
    const lookups = stub.requests.filter((q) => q.path === '/reporter/api/tests/list').length;
    await t.call('get_grouped_test_reports', { groupBy: ['device.os'] });
    assert.equal(grouped().at(-1)!.filter, undefined);
    assert.equal(stub.requests.filter((q) => q.path === '/reporter/api/tests/list').length, lookups);
  });

  it('the plain words for a key are read as the platform\'s keys, in the grouping and in the filter, and the answer says so', async () => {
    const r = await t.call('get_grouped_test_reports', { groupBy: ['Platform'], filter: [{ property: 'framework', operator: '=', value: 'Appium Server' }, { property: 'status', operator: '=', value: 'Failed' }], outputFormat: 'json' });
    assert.notEqual(r.res.isError, true, r.text);
    const sent = grouped().at(-1)!;
    assert.deepEqual(sent.groupBy, ['device.os', 'test.framework', 'status'], 'the filtered keys are grouped as well, to read their stored spelling');
    assert.deepEqual(sent.filter!.map((f) => f.property), ['test.framework', 'status']);
    assert.deepEqual((JSON.parse(r.text).data as Array<Record<string, unknown>>).map((x) => [x['device.os'], x._count_]), [['Android', 30], ['iOS', 10]], 'and taken out of the answer again');
    assert.deepEqual(JSON.parse(r.text).keysReadAs, { Platform: 'device.os', framework: 'test.framework' });
    const exact = await t.call('get_grouped_test_reports', { groupBy: ['device.os'], filter: [{ property: 'test.framework', operator: '=', value: 'Appium Server' }], outputFormat: 'json' });
    assert.equal(JSON.parse(exact.text).keysReadAs, undefined, 'nothing to say when the real keys were used');
    assert.deepEqual(grouped().at(-1)!.groupBy, ['device.os', 'test.framework']);
  });

  it('grouping by a key no run has a value for says so and lists the keys; the tool texts list them too', async () => {
    const r = await t.call('get_grouped_test_reports', { groupBy: ['automation_type'], outputFormat: 'json' });
    assert.notEqual(r.res.isError, true, r.text);
    assert.match(JSON.parse(r.text).note, /^No run has a value for "automation_type"\. Keys the platform groups by: device\.os \("platform"\), test\.framework \("framework": Appium Server, Selenium, Playwright …\)/);
    const known = await t.call('get_grouped_test_reports', { groupBy: ['device.os'], outputFormat: 'json' });
    assert.equal(JSON.parse(known.text).note, undefined);
    const tools = (await t.client.listTools()).tools;
    const props = (name: string) => tools.find((x) => x.name === name)!.inputSchema.properties as Record<string, { description?: string }>;
    assert.match(props('get_grouped_test_reports').groupBy.description!, /Keys: device\.os \("platform"\), test\.framework \("framework"/);
    assert.match(props('get_grouped_test_reports').filter.description!, /"property": "test\.framework", "operator": "=", "value": "Appium Server"/);
    assert.match(props('get_distinct_test_key_values').keys.description!, /Omit for the main ones .* Keys: device\.os \("platform"\)/);
  });

  it('get_distinct_test_key_values: no keys answers with the main ones; plain words are read; a key holding nothing is named with the keys that exist', async () => {
    const distinct = () => stub.requests.filter((q) => q.path === '/reporter/api/tests/distinct').at(-1)!.json as { keys: string[] };
    const main = await t.call('get_distinct_test_key_values', { outputFormat: 'json' });
    assert.notEqual(main.res.isError, true, main.text);
    assert.deepEqual(distinct().keys, ['device.os', 'test.framework', 'browserName', 'device.pool.actual']);
    assert.deepEqual(JSON.parse(main.text)['test.framework'], ['Appium Server', 'Selenium']);
    const guessed = await t.call('get_distinct_test_key_values', { keys: ['framework', 'testFramework', 'test.framework'], outputFormat: 'json' });
    assert.deepEqual(distinct().keys, ['test.framework', 'testFramework'], 'a plain word and its key are one key');
    const out = JSON.parse(guessed.text);
    assert.deepEqual(out['test.framework'], ['Appium Server', 'Selenium']);
    assert.match(out.note, /^No value is recorded for "testFramework"\. Keys the platform keeps: device\.os \("platform"\)/);
    const human = await t.call('get_distinct_test_key_values', { keys: ['testFramework'], outputFormat: 'human' });
    assert.match(human.text, /testFramework:\n {2}\(no values recorded\)\n\nNo value is recorded for "testFramework"/);
    const fine = await t.call('get_distinct_test_key_values', { keys: ['framework'], outputFormat: 'json' });
    assert.equal(JSON.parse(fine.text).note, undefined);
  });
});
describe('get_grouped_test_reports: a time range across every project', () => {
  // Three projects with ids of their own: Default ids 1..100 one run an hour, Other ids 1..50 one run every 6 hours,
  // Idle's newest run 60 days ago. The range is found per project by run id; Idle is never asked for counts.
  const startIn: Record<string, (id: number) => number> = {
    Default: (id) => NOW - (100 - id) * HOUR,
    Other: (id) => NOW - (50 - id) * 6 * HOUR,
    Idle: (id) => NOW - (60 * 24 + 10 - id) * HOUR,
  };
  const size: Record<string, number> = { Default: 100, Other: 50, Idle: 10 };
  const runs: Record<string, Array<Record<string, unknown>>> = {
    Default: Array.from({ length: 100 }, (_, i) => ({ test_id: i + 1, 'device.os': 'Android', user: 'ann' })),
    Other: Array.from({ length: 50 }, (_, i) => (i % 2 ? { test_id: i + 1, 'device.os': 'iOS', user: 'ann' } : { test_id: i + 1, 'device.os': null, 'digitalai:user': 'ann' })),
    Idle: Array.from({ length: 10 }, (_, i) => ({ test_id: i + 1, 'device.os': 'iOS', user: 'ann' })),
  };
  type Filter = Array<{ property: string; operator: string; value: unknown }>;
  let stub: StubApi;
  let t: ToolClient;
  let failWebOf: string | undefined;
  const grouped = () => stub.requests.filter((q) => q.path === '/reporter/api/tests/grouped');
  const sentFilter = (q: { json: unknown }) => ((q.json as GroupedBody).filter ?? []) as Filter;
  beforeAll(async () => {
    stub = await startStubApi((req) => {
      const project = req.query.get('projectName') ?? 'Default';
      if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default');
      if (req.path === '/reporter/api/projects') return [{ id: 1, name: 'Default' }, { id: 2, name: 'Other' }, { id: 3, name: 'Idle' }];
      if (req.path === '/reporter/api/tests/list') {
        const at = (id: number) => ({ count: 1, data: [{ test_id: id, start_time: new Date(startIn[project](id)).toISOString() }] });
        const f = ((req.json.filter ?? []) as Filter).find((x) => x.property === 'test_id');
        if (!f) return at(size[project]);
        const id = Math.max(1, Number(f.value));
        return id > size[project] ? { count: 0, data: [] } : at(id);
      }
      if (req.path === '/reporter/api/tests/grouped') {
        const body = req.json as GroupedBody;
        if (failWebOf === project && (body.filter ?? []).some((x) => x.property === 'digitalai:user')) return reply(400, { message: 'timeout of 30000ms exceeded' });
        return groupedAnswer(runs[project], body, []);
      }
      return undefined;
    });
    t = await connectTools(registerReportingTools);
  });
  afterAll(async () => { await t.close(); await stub.close(); });

  it('days with allProjects bounds each project by its own run ids, skips a project with no run in the range, and counts web runs of a user', async () => {
    const before = grouped().length;
    const r = await t.call('get_grouped_test_reports', { groupBy: ['device.os'], allProjects: true, days: 3, filter: [{ property: 'user', operator: '=', value: 'ann' }], returnTotalCount: true, outputFormat: 'json' });
    assert.notEqual(r.res.isError, true, r.text);
    const out = JSON.parse(r.text);
    assert.match(out.range, /^runs started from .*Z \(the last 3 days, in the server's time zone\)$/);
    assert.deepEqual([out.projectsQueried, out.projectsWithRunsInRange], [3, 2]);
    const asked = grouped().slice(before);
    assert.ok(asked.length > 0 && asked.every((q) => q.query.get('projectName') !== 'Idle'), 'a project with no run in the range is not asked for counts');
    const cut = new Date(NOW); cut.setHours(0, 0, 0, 0); cut.setDate(cut.getDate() - 2);
    for (const q of asked) {
      const p = q.query.get('projectName')!;
      const lo = sentFilter(q).find((f) => f.property === 'test_id' && f.operator === '>=')!.value as number;
      assert.equal(typeof lo, 'number');
      assert.ok(startIn[p](lo) >= cut.getTime() && startIn[p](lo - 1) < cut.getTime(), `${p}: the bound is its own first run of the range`);
    }
    const expect = (p: string, pred: (x: Record<string, unknown>) => boolean) => runs[p].filter((x) => startIn[p](x.test_id as number) >= cut.getTime() && pred(x)).length;
    const rows = (out.data as Array<Record<string, unknown>>).map((x) => [x.project, x['device.os'], x._count_]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    assert.deepEqual(rows, [
      ['Default', 'Android', expect('Default', () => true)],
      ['Other', 'iOS', expect('Other', (x) => x['device.os'] === 'iOS')],
      ['Other', null, expect('Other', (x) => x['device.os'] === null)],
    ]);
    assert.ok(!asked.some((q) => ((q.json as GroupedBody).groupBy ?? []).includes('date')), 'no grouping by day');
  });

  it('startDate / endDate with allProjects: a lower and an upper bound per project; a range with no run anywhere asks for no counts', async () => {
    const before = grouped().length;
    const from = new Date(NOW - 50 * HOUR).toISOString(), to = new Date(NOW - 20 * HOUR).toISOString();
    const r = await t.call('get_grouped_test_reports', { groupBy: ['device.os'], allProjects: true, startDate: from, endDate: to, exactCase: true, returnTotalCount: true, outputFormat: 'json' });
    assert.notEqual(r.res.isError, true, r.text);
    const d = grouped().slice(before).find((q) => q.query.get('projectName') === 'Default')!;
    assert.deepEqual(sentFilter(d).map((f) => [f.operator, f.value]), [['>=', 50], ['<', 80]]);
    const none = await t.call('get_grouped_test_reports', { groupBy: ['device.os'], allProjects: true, startDate: new Date(NOW + 48 * HOUR).toISOString(), outputFormat: 'json' });
    assert.deepEqual([JSON.parse(none.text).totalRecords, JSON.parse(none.text).projectsQueried], [0, 3]);
    assert.equal(grouped().length, before + 2, 'only the two projects of the first call were asked');
  });

  it('a project whose web query fails is named with that half only, and the answer says how to fill the gap', async () => {
    failWebOf = 'Other';
    try {
      const r = await t.call('get_grouped_test_reports', { groupBy: ['device.os'], allProjects: true, days: 3, filter: [{ property: 'user', operator: '=', value: 'ann' }], outputFormat: 'json' });
      const out = JSON.parse(r.text);
      assert.deepEqual(out.projectsFailed.map((f: { project: string; part: string }) => [f.project, f.part]), [['Other', 'web (Selenium) runs']]);
      assert.match(out.projectsFailedNote, /^Other \(its web \(Selenium\) runs\) did not answer and is not counted; everything else is\. Ask again for just that project \(projectName\)/);
      assert.ok((out.data as Array<Record<string, unknown>>).some((x) => x.project === 'Other' && x['device.os'] === 'iOS'), 'its mobile runs are counted');
    } finally { failWebOf = undefined; }
  });
});

describe('letter case is ignored in filters and groups unless exactCase', () => {
  // As a tenant stores them: browsers and platforms in the spelling each client sent.
  const RUNS = [
    { browserName: 'chrome', 'test.framework': 'Selenium', 'device.os': null, status: 'Passed', n: 12 },
    { browserName: 'Chrome', 'test.framework': 'Playwright', 'device.os': null, status: 'Passed', n: 8 },
    { browserName: 'Chrome', 'test.framework': 'Playwright', 'device.os': null, status: 'Failed', n: 1 },
    { browserName: 'Chrome Beta', 'test.framework': 'Selenium', 'device.os': null, status: 'Passed', n: 5 },
    { browserName: 'firefox', 'test.framework': 'Selenium', 'device.os': null, status: 'Failed', n: 3 },
    { browserName: null, 'test.framework': 'Appium Server', 'device.os': 'ANDROID', status: 'Passed', n: 40 },
    { browserName: null, 'test.framework': 'Appium Server', 'device.os': 'Android', status: 'Failed', n: 10 },
    { browserName: null, 'test.framework': 'Appium Server', 'device.os': 'iOS', status: 'Passed', n: 20 },
  ];
  let stub: StubApi;
  let t: ToolClient;
  const sent = () => stub.requests.filter((r) => r.path === '/reporter/api/tests/grouped').at(-1)!.json as GroupedBody;

  beforeAll(async () => {
    stub = await startStubApi((req) => {
      if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default');
      if (req.path === '/reporter/api/tests/grouped') return groupedAnswer(RUNS, req.json as GroupedBody);
      if (req.path === '/reporter/api/tests/distinct') {
        return { count: 5, data: [{ browserName: 'Chrome', 'device.os': 'ANDROID' }, { browserName: 'chrome', 'device.os': 'Android' }, { browserName: 'Chrome Beta', 'device.os': 'iOS' }, { browserName: 'firefox', 'device.os': null }] };
      }
      return undefined;
    });
    t = await connectTools(registerReportingTools);
  });
  afterAll(async () => { await t.close(); await stub.close(); });

  it('an "=" filter counts every stored spelling of the value, not what merely contains it, and says what it matched', async () => {
    const j = await t.callJson('get_grouped_test_reports', { groupBy: ['test.framework'], filter: [{ property: 'browserName', operator: '=', value: 'CHROME' }], returnTotalCount: true });
    assert.equal(j.totalRecords, 21, '12 as "chrome" and 9 as "Chrome"; the 5 runs on "Chrome Beta" are another browser');
    assert.deepEqual((j.data as Array<Record<string, unknown>>).map((r) => [r['test.framework'], r._count_]).sort(), [['Playwright', 9], ['Selenium', 12]]);
    assert.ok((j.data as Array<Record<string, unknown>>).every((r) => !('browserName' in r)), 'the answer has the columns that were asked for');
    assert.deepEqual(j.filterMatched, { browserName: ['Chrome', 'chrome'] });
    assert.match(String(j.caseNote), /Letter case was ignored \(exactCase: true counts each stored spelling on its own\)\./);
    assert.deepEqual([sent().groupBy, sent().filter], [['test.framework', 'browserName'], [{ property: 'browserName', operator: 'contains', value: 'chrome' }]]);
    const human = await t.call('get_grouped_test_reports', { groupBy: ['test.framework'], filter: [{ property: 'browserName', operator: '=', value: 'CHROME' }], outputFormat: 'human' });
    assert.match(human.text, /Letter case was ignored \(exactCase: true counts each stored spelling on its own\)\. browserName matched "Chrome", "chrome"\./);
  });

  it('a value written as stored, in its only spelling, adds nothing to the answer', async () => {
    const j = await t.callJson('get_grouped_test_reports', { groupBy: ['status'], filter: [{ property: 'test.framework', operator: '=', value: 'Selenium' }], returnTotalCount: true });
    assert.equal(j.totalRecords, 20);
    assert.deepEqual([j.filterMatched, j.spellingsMerged, j.caseNote], [undefined, undefined, undefined]);
    const lower = await t.callJson('get_grouped_test_reports', { groupBy: ['status'], filter: [{ property: 'test.framework', operator: '=', value: 'selenium' }], returnTotalCount: true });
    assert.equal(lower.totalRecords, 20);
    assert.deepEqual(lower.filterMatched, { 'test.framework': ['Selenium'] }, 'the stored spelling is named when it is not the one written');
  });

  it('with no grouping the answer is one total, also when nothing matched', async () => {
    const one = await t.callJson('get_grouped_test_reports', { filter: [{ property: 'device.os', operator: '=', value: 'android' }], pivotBy: ['status'], returnTotalCount: true });
    assert.deepEqual(one.data, [{ _count_: 50, passedCount: 40, failedCount: 10 }]);
    assert.deepEqual([one.count, one.totalRecords], [1, 50]);
    const none = await t.callJson('get_grouped_test_reports', { filter: [{ property: 'device.os', operator: '=', value: 'Windows' }], returnTotalCount: true });
    assert.deepEqual([none.data, none.totalRecords], [[{ _count_: 0 }], 0]);
  });

  it('group values that differ only in case are one row, in the spelling most runs have, and the answer names them', async () => {
    const j = await t.callJson('get_grouped_test_reports', { groupBy: ['browserName'], pivotBy: ['status'] });
    assert.deepEqual((j.data as Array<Record<string, unknown>>).map((r) => [r.browserName, r._count_, r.passedCount ?? 0, r.failedCount ?? 0]),
      [[null, 70, 60, 10], ['chrome', 21, 20, 1], ['Chrome Beta', 5, 5, 0], ['firefox', 3, 0, 3]]);
    assert.equal(j.count, 4);
    assert.deepEqual(j.spellingsMerged, { browserName: [['Chrome', 'chrome']] });
    const os = await t.callJson('get_grouped_test_reports', { groupBy: ['device.os'] });
    assert.deepEqual((os.data as Array<Record<string, unknown>>).map((r) => [r['device.os'], r._count_]), [['Android', 50], [null, 29], ['iOS', 20]], 'the platform is Android / iOS whichever spelling has more runs');
  });

  it('exactCase: the filter is sent as written and every stored spelling keeps its own row', async () => {
    const j = await t.callJson('get_grouped_test_reports', { groupBy: ['test.framework'], filter: [{ property: 'browserName', operator: '=', value: 'Chrome' }], exactCase: true, returnTotalCount: true });
    assert.equal(j.totalRecords, 9);
    assert.deepEqual([sent().groupBy, sent().filter], [['test.framework'], [{ property: 'browserName', operator: '=', value: 'Chrome' }]]);
    assert.deepEqual([j.filterMatched, j.caseNote], [undefined, undefined]);
    const groups = await t.callJson('get_grouped_test_reports', { groupBy: ['device.os'], exactCase: true });
    assert.deepEqual((groups.data as Array<Record<string, unknown>>).map((r) => [r['device.os'], r._count_]), [['ANDROID', 40], [null, 29], ['iOS', 20], ['Android', 10]]);
    assert.equal(groups.spellingsMerged, undefined);
  });

  it('a value with no letters, and the id bounds of a time range, are sent as written', async () => {
    await t.callJson('get_grouped_test_reports', { groupBy: ['status'], filter: [{ property: 'digitalai:build', operator: '=', value: '412' }, { property: 'test_id', operator: '>=', value: 100 }] });
    assert.deepEqual([sent().groupBy, sent().filter], [['status'], [{ property: 'digitalai:build', operator: '=', value: '412' }, { property: 'test_id', operator: '>=', value: 100 }]]);
  });

  it('get_distinct_test_key_values lists a value once and keeps the stored spellings', async () => {
    const j = await t.callJson('get_distinct_test_key_values', { keys: ['browser', 'platform'] });
    assert.deepEqual(j.browserName, ['Chrome', 'Chrome Beta', 'firefox']);
    assert.deepEqual(j['device.os'], ['Android', 'iOS']);
    const raw = j.rawValues as Record<string, unknown[]>;
    assert.ok(raw.browserName.includes('chrome') && raw.browserName.includes('Chrome'));
    assert.ok(raw['device.os'].includes('ANDROID') && raw['device.os'].includes('Android'));
  });

  it('the tool texts say that case is ignored and how to turn that off', async () => {
    const tool = (await t.client.listTools()).tools.find((x) => x.name === 'get_grouped_test_reports')!;
    assert.match(tool.description!, /LETTER CASE is ignored by default: .* exactCase: true turns both off\./);
    assert.match((tool.inputSchema.properties as Record<string, { description?: string }>).exactCase.description!, /Default false: letter case is ignored\./);
  });
});
describe('get_grouped_test_reports returns the largest groups when there are too many', () => {
  // 700 test names, one run id each: name n has n runs, so the busiest are the last ones the platform lists.
  // Only the three smallest carry the custom build column: the rows returned after a cut have none.
  const RUNS: Array<Record<string, unknown>> = Array.from({ length: 700 }, (_, k) => ({ name: `Checkout run ${String(k + 1).padStart(4, '0')}`, status: k % 7 === 0 ? 'Failed' : 'Passed',
    'digitalai:build': k < 3 ? '412' : null, n: k + 1 }));
  const ALL = (700 * 701) / 2;
  let answerFrom = RUNS;
  let stub: StubApi;
  let t: ToolClient;

  beforeAll(async () => {
    stub = await startStubApi((req) => {
      if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default');
      if (req.path === '/reporter/api/tests/grouped') return groupedAnswer(answerFrom, req.json as GroupedBody);
      return undefined;
    });
    t = await connectTools(registerReportingTools);
  });
  afterEach(() => { answerFrom = RUNS; });
  afterAll(async () => { await t.close(); await stub.close(); });

  it('500 rows by default, the ones with the most runs; the totals cover every group and the answer says what was left out', async () => {
    const j = await t.callJson('get_grouped_test_reports', { groupBy: ['name'], pivotBy: ['status'], returnTotalCount: true });
    const rows = j.data as Array<{ name: string; _count_: number }>;
    assert.equal(rows.length, 500);
    assert.deepEqual([rows[0]._count_, rows[499]._count_], [700, 201], 'largest first');
    assert.deepEqual([j.count, j.totalRecords, j.groupsReturned], [700, ALL, 500], 'count and totalRecords are those of every group');
    const shown = rows.reduce((a, r) => a + r._count_, 0);
    assert.equal(j.groupsCut, `700 groups: the 500 with the most runs are returned (${shown.toLocaleString('en-US')} of ${ALL.toLocaleString('en-US')} runs). ` +
      'To see the rest, narrow the question (days, a filter) or raise maxGroups (up to 5,000). ' +
      'Test names often differ only in run ids or dates: create_test_breakdown_report with groupBy ["test"] counts those as one test.');
    const human = await t.call('get_grouped_test_reports', { groupBy: ['name'], outputFormat: 'human' });
    assert.match(human.text, /700 groups: the 500 with the most runs are returned/);
  });

  it('maxGroups sets the number; an answer that fits is returned whole, most runs first (sortBy platform: as listed)', async () => {
    const few = await t.callJson('get_grouped_test_reports', { groupBy: ['name'], maxGroups: 3, returnTotalCount: true });
    assert.deepEqual((few.data as Array<{ _count_: number }>).map((r) => r._count_), [700, 699, 698]);
    assert.equal(few.totalRecords, ALL);
    const whole = await t.callJson('get_grouped_test_reports', { groupBy: ['name'], maxGroups: 5000 });
    assert.equal((whole.data as unknown[]).length, 700);
    assert.equal((whole.data as Array<{ _count_: number }>)[0]._count_, 700, 'most runs first');
    const listed = await t.callJson('get_grouped_test_reports', { groupBy: ['name'], maxGroups: 5000, sortBy: 'platform' });
    assert.equal((listed.data as Array<{ _count_: number }>)[0]._count_, 1, 'not re-sorted');
    assert.deepEqual([whole.groupsReturned, whole.groupsCut], [undefined, undefined]);
    const status = await t.callJson('get_grouped_test_reports', { groupBy: ['status'] });
    assert.deepEqual([(status.data as unknown[]).length, status.groupsCut], [2, undefined]);
    const refused = await t.call('get_grouped_test_reports', { groupBy: ['name'], maxGroups: 6000 });
    assert.equal(refused.res.isError, true);
  });

  it('a key is judged empty from every group, not from the rows returned', async () => {
    // The 5 largest groups have no build; three smaller ones do. Cut to 5 rows the answer said "No run has a value".
    const j = await t.callJson('get_grouped_test_reports', { groupBy: ['name', 'digitalai:build'], maxGroups: 5 });
    const rows = j.data as Array<Record<string, unknown>>;
    assert.deepEqual([rows.length, rows.every((r) => r['digitalai:build'] == null)], [5, true]);
    assert.equal(j.note, undefined, 'runs outside the rows returned carry a build');
    const none = await t.callJson('get_grouped_test_reports', { groupBy: ['name', 'digitalai:nothing'], maxGroups: 5 });
    assert.match(String(none.note), /^No run has a value for "digitalai:nothing"\./);
  });

  it('the note about left-out groups offers maxGroups only below its limit, and reads right for one row', async () => {
    const one = await t.callJson('get_grouped_test_reports', { groupBy: ['status'], maxGroups: 1 });
    assert.match(String(one.groupsCut), /^2 groups: the one with the most runs is returned \(.* runs\)\. To see the rest, narrow the question \(days, a filter\) or raise maxGroups \(up to 5,000\)\.$/);
    answerFrom = Array.from({ length: 5001 }, (_, k) => ({ name: `Run ${k}`, status: 'Passed', n: 1 }));
    // maxGroups is checked here, not the answer size limit (tests/response-budget.test.ts): raise the limit.
    const savedBudget = process.env.MCP_RESPONSE_BUDGET_CHARS;
    process.env.MCP_RESPONSE_BUDGET_CHARS = '1000000';
    const most = await t.callJson('get_grouped_test_reports', { groupBy: ['name'], maxGroups: 5000 })
      .finally(() => { if (savedBudget === undefined) delete process.env.MCP_RESPONSE_BUDGET_CHARS; else process.env.MCP_RESPONSE_BUDGET_CHARS = savedBudget; });
    assert.equal((most.data as unknown[]).length, 5000);
    assert.match(String(most.groupsCut), /^5,001 groups: the 5,000 with the most runs are returned \(5,000 of 5,001 runs\)\. To see the rest, narrow the question \(days, a filter\)\. Test names/);
    assert.doesNotMatch(String(most.groupsCut), /raise maxGroups/, 'it is already at its limit');
  });

  it('spellingsMerged names only spellings of the rows returned', async () => {
    answerFrom = [{ name: 'Alpha', n: 10 }, { name: 'ALPHA', n: 2 }, { name: 'Beta', n: 9 }, { name: 'gamma', n: 1 }, { name: 'Gamma', n: 1 }];
    const cut = await t.callJson('get_grouped_test_reports', { groupBy: ['name'], maxGroups: 2 });
    assert.deepEqual(cut.data, [{ name: 'Alpha', _count_: 12 }, { name: 'Beta', _count_: 9 }]);
    assert.deepEqual([cut.count, cut.spellingsMerged], [3, { name: [['ALPHA', 'Alpha']] }], 'the Gamma group was left out');
    const whole = await t.callJson('get_grouped_test_reports', { groupBy: ['name'], maxGroups: 3 });
    assert.deepEqual(whole.spellingsMerged, { name: [['ALPHA', 'Alpha'], ['Gamma', 'gamma']] });
  });

  it('the text table is built for any number of rows', () => {
    // Math.max(...rows) over this many rows was "Maximum call stack size exceeded".
    const rows = Array.from({ length: 200_000 }, (_, k) => ({ name: `Test ${k}`, _count_: 1 }));
    const text = formatGroupedTestReports({ count: rows.length, data: rows });
    assert.ok(text.split('\n').length > 200_000);
  });

  it('the text table has every column any row has, not only those of the first row', () => {
    // A pivot row carries a status column only when the group has runs of that status.
    const text = formatGroupedTestReports({ data: [{ name: 'A', _count_: 3, passedCount: 3 }, { name: 'B', _count_: 2, passedCount: 1, failedCount: 1 }] });
    const [header, , a, b] = text.split('\n');
    assert.deepEqual(header.split('│').map((h) => h.trim()), ['name', '_count_', 'passedCount', 'failedCount']);
    assert.deepEqual([a.split('│').map((c) => c.trim()), b.split('│').map((c) => c.trim())], [['A', '3', '3', ''], ['B', '2', '1', '1']]);
  });
});
describe('keysAsWritten: a custom column named like one of the plain words', () => {
  // A tenant whose tests add their own "category" and "platform" columns, next to the built-in ones.
  const RUNS = [
    { category: 'smoke', errorCategory: 'device', platform: 'tablet', 'device.os': 'Android', status: 'Passed', n: 4 },
    { category: 'full', errorCategory: null, platform: 'phone', 'device.os': 'iOS', status: 'Failed', n: 6 },
  ];
  let stub: StubApi;
  let t: ToolClient;
  const sent = () => stub.requests.filter((r) => r.path === '/reporter/api/tests/grouped').at(-1)!.json as GroupedBody;
  const distinctKeys = () => (stub.requests.filter((r) => r.path === '/reporter/api/tests/distinct').at(-1)!.json as { keys: string[] }).keys;

  beforeAll(async () => {
    stub = await startStubApi((req) => {
      if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default');
      if (req.path === '/reporter/api/tests/grouped') return groupedAnswer(RUNS, req.json as GroupedBody);
      if (req.path === '/reporter/api/tests/distinct') return { count: RUNS.length, data: RUNS.map((r) => Object.fromEntries((req.json.keys as string[]).map((k) => [k, (r as Record<string, unknown>)[k] ?? null]))) };
      return undefined;
    });
    t = await connectTools(registerReportingTools);
  });
  afterAll(async () => { await t.close(); await stub.close(); });

  it('by default the plain word is the built-in key, and the answer names the way to the custom column', async () => {
    const j = await t.callJson('get_grouped_test_reports', { groupBy: ['category'] });
    assert.deepEqual(sent().groupBy, ['errorCategory']);
    assert.deepEqual(j.keysReadAs, { category: 'errorCategory' });
    assert.equal(j.keysReadAsNote, 'Plain words were read as the built-in keys. For a custom column with one of these names, add keysAsWritten: true.');
    const d = await t.callJson('get_distinct_test_key_values', { keys: ['category', 'platform'] });
    assert.deepEqual(distinctKeys(), ['errorCategory', 'device.os']);
    assert.deepEqual(d['device.os'], ['Android', 'iOS']);
  });

  it('keysAsWritten sends every key as written: in the grouping, in a filter and in the list of values', async () => {
    const j = await t.callJson('get_grouped_test_reports', { groupBy: ['category'], filter: [{ property: 'platform', operator: '=', value: 'TABLET' }], keysAsWritten: true, returnTotalCount: true });
    assert.deepEqual([sent().groupBy, sent().filter], [['category', 'platform'], [{ property: 'platform', operator: 'contains', value: 'tablet' }]]);
    assert.deepEqual(j.data, [{ category: 'smoke', _count_: 4 }]);
    assert.deepEqual([j.totalRecords, j.keysReadAs, j.keysReadAsNote], [4, undefined, undefined]);
    assert.deepEqual(j.filterMatched, { platform: ['tablet'] }, 'the case is still ignored');
    const d = await t.callJson('get_distinct_test_key_values', { keys: ['category', 'platform'], keysAsWritten: true });
    assert.deepEqual(distinctKeys(), ['category', 'platform']);
    assert.deepEqual([d.category, d.platform], [['full', 'smoke'], ['phone', 'tablet']]);
  });
});
