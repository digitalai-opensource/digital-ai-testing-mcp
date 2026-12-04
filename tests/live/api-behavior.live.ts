import { describe, it, beforeAll } from 'vitest';
import assert from 'node:assert/strict';
import { resolveAgentSource, loadAgentBytes, sha256Hex } from '../../src/api/test-orchestrator.js';
import { getGroupedTests, getTestByUuid, getRootCauseAnalysis, getScopedTest, listTests as listReporterTests, getReportSteps } from '../../src/api/reporting.js';
import { summarizeSteps } from '../../src/utils/report-steps.js';
import { firstTestIdSince, breakdownCounts } from '../../src/api/report-recipes.js';
import { getReporterProjects, resolveReporterProjectName } from '../../src/api/reporter-projects.js';
import { getTestRunStatus } from '../../src/api/test-runs.js';
import { getAllTestViews, getTestViewSummary } from '../../src/api/test-views.js';
import { getMaxQueuedTests, getMaxAutomationMemory, getWebhookCleanup } from '../../src/api/projects.js';
import { getMyAccountInfo } from '../../src/api/users.js';
import {
  getTestById,
  listTests,
  getApplications,
} from '../helpers/test-client.js';

// ─────────────────────────────────────────────────────────────────────────────
// LIVE API-BEHAVIOR PROBES
//
// Each assertion here locks in a backend behavior that was discovered ONLY by
// probing the live API during the v47 audit — the kind of thing a static code
// review and the mocked handler tests in tests/tools.test.ts cannot see.
//
// A failure here is not necessarily a bug in THIS repo — it may mean the
// Digital.ai backend behavior changed. When one fails, re-read the linked
// finding and decide whether a tool/description needs to change.
//
// Run with: npm run test:live   (requires a populated .env)
// ─────────────────────────────────────────────────────────────────────────────

const HAS_CREDS = !!process.env.DIGITAL_AI_ACCESS_KEY;

describe.skipIf(!HAS_CREDS)('Live API behavior probes', () => {
  let sampleTestId: number | undefined;
  let failedListRecord: Record<string, unknown> | undefined;

  beforeAll(async () => {
    const list = await listTests({ limit: 20, page: 1 });
    sampleTestId = list.data[0]?.test_id;
    failedListRecord = (list.data.find((r) => r.status === 'Failed') ?? list.data[0]) as unknown as Record<string, unknown> | undefined;
  });

  // FINDING 1 (barrier #1): the numeric-id endpoint silently ignores includeSteps.
  // get_test_report removed the param on this basis. If this assertion ever fails,
  // the backend started returning steps by numeric id — revisit that removal.
  it('get_test_report (numeric id) does not return a steps array', async () => {
    assert.ok(sampleTestId != null, 'precondition: at least one test must exist');
    const report = await getTestById(sampleTestId!);
    assert.equal(
      report.steps,
      undefined,
      'numeric-id endpoint unexpectedly returned steps — re-evaluate get_test_report includeSteps removal'
    );
  });

  // FINDING 2 (barrier #3): the LIST endpoint does not carry per-record failure
  // diagnostics. This is why they can only be surfaced via get_test_report, and
  // why list_test_reports documents that. If the list starts carrying these,
  // we could surface diagnostics in the list view directly.
  it('list endpoint records do not carry cause / keyValuePairs', async () => {
    assert.ok(failedListRecord != null, 'precondition: at least one test must exist');
    assert.ok(!('keyValuePairs' in failedListRecord!), 'list record unexpectedly carries keyValuePairs');
    assert.ok(!('cause' in failedListRecord!), 'list record unexpectedly carries cause');
  });

  // FINDING 2 (companion): the single-record endpoint DOES expose the diagnostic
  // fields (they are normalized onto every TestReport, populated when the backend
  // classified the failure). Asserts the detail path carries the contract.
  it('get_test_report (single record) exposes the diagnostic field contract', async () => {
    assert.ok(sampleTestId != null, 'precondition: at least one test must exist');
    const report = await getTestById(sampleTestId!);
    // These keys are part of the normalized TestReport shape regardless of value.
    assert.ok('cause' in report, 'detail record missing cause field');
    assert.ok('errorCategory' in report, 'detail record missing errorCategory field');
    assert.ok('errorDetail' in report, 'detail record missing errorDetail field');
  });

  // FINDING 6: server-side start_time sort is honored for EVERY role (validated for Cloud Admin,
  // ProjectAdmin and User keys — results identical to a full scan). Older notes said project roles were
  // refused for some keys; listTests now attempts sort for all roles and only falls back if the platform refuses.
  // sortApplied:false here means the platform started refusing sort for this credential — the fallback
  // still keeps results correct, but revisit the fast path.
  it('server-side start_time sort is applied and returns newest first', async () => {
    const res = await listTests({ limit: 10, page: 1, sort: [{ property: 'start_time', descending: true }] });
    assert.equal(res.sortApplied, true, 'platform refused sort for this credential — listTests fell back to unsorted');
    const ts = res.data.map((r) => r.start_time);
    assert.ok(ts.every((t, i) => i === 0 || ts[i - 1] >= t), 'results are not newest-first');
  });

  // FINDING 7: the reporter has SIX statuses. A grouped call with pivotBy ["status"] and NO groupBy
  // returns one aggregate row carrying all of them — get_project_test_summary relies on that. If a NEW column appears,
  // add it to src/utils/test-status.ts (countsFromPivotRow already keeps it in `total` via _count_).
  it('grouped pivotBy status returns one row with all six status columns', async () => {
    const res = await getGroupedTests({ pivotBy: ['status'] }) as { data?: Array<Record<string, unknown>> };
    const row = res.data?.[0];
    assert.ok(row, 'no aggregate row — get_project_test_summary would report zeros');
    for (const k of ['passedCount', 'failedCount', 'errorCount', 'incompleteCount', 'skippedCount', 'healedCount', '_count_']) {
      assert.ok(k in row!, `pivot row missing ${k}`);
    }
    const known = ['passedCount', 'failedCount', 'errorCount', 'incompleteCount', 'skippedCount', 'healedCount']
      .reduce((n, k) => n + Number(row![k]), 0);
    assert.equal(known, Number(row!['_count_']), 'a status column exists that test-status.ts does not know');
  });

  // the reporter cannot filter on start_time, so the count recipes (test-trend, test-breakdown,
  // test-reliability, release-readiness, device-coverage) and get_grouped_test_reports days / startDate / endDate bound a
  // time window by test id. They rely on three things: a list sorted by test_id ascending with a NUMERIC "test_id >="
  // filter (firstTestIdSince), grouped counts under that numeric bound, and the "date" group key (a UTC day,
  // ""). If one stops holding, every report that says its counts are exact is wrong: revisit firstTestIdSince.
  it('a time window is bounded by test id: its first id starts inside it, and counts by date and by platform agree', async (ctx) => {
    const since = Date.now() - 7 * 86_400_000;
    const firstId = await firstTestIdSince(since);
    if (firstId == null) return ctx.skip(); // no run in the last 7 days on this tenant
    const first = await listReporterTests({ limit: 1, page: 1, returnTotalCount: false, sort: [{ property: 'test_id', descending: false }],
      filter: [{ property: 'test_id', operator: '>=', value: firstId as unknown as string }] });
    assert.notEqual(first.sortApplied, false, 'the reporter refused the test_id sort');
    const record = first.data[0] as unknown as { test_id: number; start_time: string } | undefined;
    assert.ok(record, 'no record at or after the first id of the window');
    assert.ok(Date.parse(record!.start_time) >= since, `the first record of the window (${record!.test_id}) started before it: ids no longer grow with time`);
    const [byDate, byOs] = await Promise.all([breakdownCounts(['date'], firstId), breakdownCounts(['device.os'], firstId)]);
    assert.ok(byDate.length > 0, 'grouping by date returned no row');
    for (const r of byDate) assert.match(String(r.values[0]), /^(\d{4}-\d{2}-\d{2}|null)$/, 'the date key is no longer a day');
    const total = (rows: typeof byDate) => rows.reduce((n, r) => n + r.counts.total, 0);
    // Runs keep arriving between the two calls: allow a small difference.
    assert.ok(Math.abs(total(byDate) - total(byOs)) <= Math.max(10, total(byDate) * 0.01), `counts by date (${total(byDate)}) and by platform (${total(byOs)}) differ`);
  }, 60_000);

  // letter case. get_grouped_test_reports and the count reports (where) match an "=" filter whatever its
  // case: the filter is sent as "contains" with the key grouped as well, and only the groups whose value equals the
  // wanted one are kept (src/utils/report-case.ts). That rests on the platform's "contains" ignoring case while its "="
  // matches one stored spelling. If "contains" stops ignoring case, a value written in another case counts nothing and
  // says nothing: revisit loosePlan. If "=" starts ignoring case, the widening is no longer needed.
  it('a filter value in another letter case counts every stored spelling: "contains" ignores case, "=" does not', async (ctx) => {
    const firstId = await firstTestIdSince(Date.now() - 7 * 86_400_000);
    if (firstId == null) return ctx.skip(); // no run in the last 7 days on this tenant
    // An upper id bound as well, so runs that arrive between the calls do not change the counts.
    const newest = await listReporterTests({ limit: 1, page: 1, returnTotalCount: false, sort: [{ property: 'test_id', descending: true }] });
    const lastId = (newest.data[0] as unknown as { test_id: number } | undefined)?.test_id;
    if (newest.sortApplied === false || lastId == null || lastId <= firstId) return ctx.skip();
    const total = (rows: Array<{ counts: { total: number } }>) => rows.reduce((n, r) => n + r.counts.total, 0);
    const res = await getGroupedTests({ groupBy: ['device.os'], filter: [
      { property: 'test_id', operator: '>=', value: firstId }, { property: 'test_id', operator: '<', value: lastId }] }) as { data?: Array<Record<string, unknown>> };
    const stored = (res.data ?? []).map((r) => r['device.os']).filter((v): v is string => typeof v === 'string' && v.toLowerCase() !== v.toUpperCase());
    if (!stored.length) return ctx.skip(); // only web runs in the window: no platform value to match
    const spellings = stored.filter((v) => v.toLowerCase() === stored[0].toLowerCase());
    // A spelling no run has: every letter in the other case.
    const written = [...stored[0]].map((ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase())).join('');
    const exact = (value: string) => breakdownCounts(['device.os'], firstId, undefined, lastId, { 'device.os': value }, true).then(total);
    const perSpelling = await Promise.all(spellings.map(exact));
    const expected = perSpelling.reduce((a, b) => a + b, 0);
    assert.ok(expected > 0, `"=" with a stored spelling (${spellings.join(', ')}) counted nothing`);
    const loose = total(await breakdownCounts(['device.os'], firstId, undefined, lastId, { 'device.os': written }));
    assert.equal(loose, expected, `"${written}" matched whatever its case counted ${loose}; the stored spellings ${spellings.join(', ')} hold ${expected}: "contains" no longer ignores case, or no longer combines with the id bounds`);
    if (!spellings.includes(written)) assert.equal(await exact(written), 0, `"=" matched "${written}", a spelling no run has: the platform's "=" now ignores case`);
  }, 60_000);

  // FINDING 8: the test-view summary path is /{id}/summary. `{id}:summary` is parsed as the id → 400.
  it('test view summary is served at /testView/{id}/summary', async () => {
    const views = await getAllTestViews();
    if (views.length === 0) return; // nothing to probe on this tenant
    const s = await getTestViewSummary(views[0].id);
    assert.equal(typeof s._count_, 'number');
    assert.equal(typeof s.errorCount, 'number', 'view summary stopped returning errorCount');
  });

  // FINDING 9: reports resolve by UUID (global) at /reporter/api/reports/{uuid}; get_test_report and
  // list_test_attachments prefer it because numeric test_ids collide across reporter scopes.
  it('GET /reporter/api/reports/{uuid} returns the same report as the numeric id', async () => {
    const list = await listTests({ limit: 1, page: 1 });
    const t = list.data[0];
    assert.ok(t, 'precondition: at least one test must exist');
    const byUuid = await getTestByUuid(t.uuid);
    assert.equal(byUuid.test_id, t.test_id);
    assert.equal(byUuid.uuid, t.uuid);
  });

  // A reporter projectId is mapped to its project name through /reporter/api/projects, and the
  // delete_test_reports preview reads each record through the project-scoped list filtered by test_id (GET /tests/{id}
  // has no project parameter). If the filter stops being honoured the preview blocks every scoped delete (fail-safe);
  // if the id → name mapping breaks, every projectId call errors — revisit getScopedTest / resolveReporterProjectName.
  it('a reporter project id maps to its name, and a test_id filter inside that project returns exactly that record', async (ctx) => {
    const list = await listTests({ limit: 1, page: 1 });
    const t = list.data[0];
    assert.ok(t, 'precondition: at least one test must exist');
    const project = (await getReporterProjects()).find((p) => Number(p.id) === Number(t.project_id));
    if (!project) return ctx.skip(); // a Project User key gets an empty project list — nothing to map
    assert.equal(await resolveReporterProjectName(Number(t.project_id)), project.name);
    const scoped = await getScopedTest(t.test_id, project.name);
    assert.equal(scoped.test_id, t.test_id);
    assert.equal(scoped.uuid, t.uuid, 'the project-scoped lookup returned a different record for the same test_id');
  });

  // FINDING 10: v1 project setting GETTERS wrap the value in a one-key object of strings, and setters take
  // QUERY params (a JSON body 400s — never probe writes here). If a getter starts returning a bare value, revisit
  // settingValue() in src/api/projects.ts.
  it('v1 project setting getters return typed values via the one-key string wrapper', async () => {
    const me = await getMyAccountInfo();
    const id = me.project.id;
    assert.equal(typeof await getMaxQueuedTests(id), 'number');
    const mem = await getMaxAutomationMemory(id);
    assert.ok(mem != null && mem >= 256 && mem <= 1024, `automation memory out of range: ${mem}`);
    assert.equal(typeof await getWebhookCleanup(id), 'boolean');
  });

  // FINDING 11: the Test Run status endpoint exists and answers an unknown id with a 404 domain error;
  // RCA info is readable. Read-only — never submits or cancels a run here.
  it('test-run status endpoint answers an unknown id with a 404; rca/info is readable', async () => {
    await assert.rejects(() => getTestRunStatus('1'), /404|does not exist/);
    const rca = await getRootCauseAnalysis({ kind: 'uuid', uuid: (await listTests({ limit: 1, page: 1 })).data[0].uuid });
    assert.ok(['string'].includes(typeof rca.status));
  });

  // FINDING 3 (Cat-1 cleared): /api/v1/applications filters server-side. A bundle
  // that cannot exist must return zero apps; if it returns the full list, the
  // server is ignoring the filter and our filter params are decorative.
  it('applications filter is honored server-side (fake bundle returns none)', async () => {
    const all = await getApplications();
    const filtered = await getApplications({ bundleIdentifier: 'com.nonexistent.zzz999.audit' });
    assert.ok(Array.isArray(all), 'unfiltered applications should be an array');
    assert.equal(filtered.length, 0, 'server ignored bundleIdentifier filter — it returned apps that do not match');
  });

  // FINDING 12: searchValue + a non-text built-in column (start_time, duration, test_id…) in keys makes
  // the reporter answer 400 "Failed to retrieve data". Built-in columns are always returned, so listTests drops them
  // from keys. The raw request is sent here to see whether the platform still fails; the MCP call must succeed.
  it('reporter 400s on searchValue + keys:[start_time]; listTests strips built-in keys so the call works', async () => {
    const { apiPost } = await import('../../src/api/client.js');
    await assert.rejects(
      apiPost('/reporter/api/tests/list', { limit: 1, searchValue: 'Test', keys: ['start_time'] }),
      /\[400\]/,
      'platform no longer 400s on searchValue + built-in keys — the keys sanitiser may be unnecessary'
    );
    const res = await listTests({ limit: 1, searchValue: 'Test', keys: ['start_time', 'device.name'] });
    assert.ok(Array.isArray(res.data));
  });

  // FINDING 13: idle emulator/simulator templates are only listed by the portal's
  // /api/v2/virtual-devices/load (Bearer; any role). list_virtual_device_templates depends on it and on the record
  // carrying os + deviceModel (the name field differs between platform versions).
  it('virtual-device templates are listable and carry os + deviceModel', async () => {
    const { listVirtualDeviceTemplates } = await import('../../src/api/virtual-devices.js');
    const templates = await listVirtualDeviceTemplates();
    assert.ok(Array.isArray(templates));
    for (const t of templates.slice(0, 20)) {
      assert.ok(t.os === 'iOS' || t.os === 'Android', `unexpected os ${t.os}`);
      assert.ok(t.templateName || t.model, 'template has neither a name nor a model — deviceQuery cannot target it');
    }
  });

  // FINDING 14: foldables are their own category. find_available_device / get_test_boilerplate
  // offer FOLDABLE and the query help says @category='PHONE' never matches one. If a FOLDABLE record also comes back
  // for PHONE, that guidance is wrong. Passes vacuously on a tenant with no foldable.
  it('a FOLDABLE device reports deviceCategory FOLDABLE and is not matched by PHONE', async () => {
    const { getDevicesByQuery } = await import('../../src/api/devices.js');
    const foldables = await getDevicesByQuery("@category='FOLDABLE'");
    for (const d of foldables) assert.equal(String(d.deviceCategory).toUpperCase(), 'FOLDABLE', d.deviceName);
    if (foldables.length === 0) return;
    const phones = await getDevicesByQuery(`@category='PHONE' and @model='${foldables[0].model}'`);
    assert.ok(!phones.some((p) => String(p.id) === String(foldables[0].id)), 'a foldable was returned for PHONE');
  });

  // FINDING 15: Device Reservations' per-reservation section carries User Tag, Device Tag and
  // Device Group, and summarize_usage_report splits their comma lists. Cloud Admin only — skipped for project keys.
  it('Device Reservations has the User Tag / Device Tag / Device Group columns (Cloud Admin)', async (ctx) => {
    const { getAccessInfo } = await import('../../src/api/access-level.js');
    if ((await getAccessInfo()).level !== 'cloud-admin') return ctx.skip();
    const { summarizeUsageReport } = await import('../../src/api/usage-reports.js');
    const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    const s = await summarizeUsageReport('Device Reservations', { startDate: day, endDate: day }, { groupBy: 'Device Group', topN: 5 });
    for (const col of ['User Tag', 'Device Tag', 'Device Group']) assert.ok(s.availableColumns.includes(col), `missing ${col}`);
    assert.equal(s.valuesSplit, true);
  }, 120_000);

  // FINDING 16: an unknown digitalai:appiumVersion is refused at once with the configured list (no session,
  // no report). The default (3.5.2) and 3.8.1 must be in it. Logs a note when 3.9.0 (26.10 notes, not deployed on
  //) appears — then probe it on Android, iOS < 17 and iOS 17+ and add it to the appiumVersion docs (B11).
  it('the platform lists its Appium Server versions; default and 3.8.1 are present', async () => {
    const axios = (await import('axios')).default;
    const { getActiveUrl, getActiveAccessKey } = await import('../../src/api/client.js');
    const r = await axios.post(`${getActiveUrl().replace(/\/$/, '')}/wd/hub/session`, {
      capabilities: { alwaysMatch: { platformName: 'Android', 'appium:automationName': 'UiAutomator2',
        'digitalai:accessKey': getActiveAccessKey(), 'digitalai:appiumVersion': '0.0.0-probe',
        'digitalai:deviceQuery': "@os='android'", 'digitalai:testName': 'appium version list probe' } },
    }, { validateStatus: () => true, timeout: 60_000 });
    const msg = String(r.data?.value?.message ?? '');
    const list = (msg.match(/configured appium versions are (.+)$/)?.[1] ?? '').split(/,\s*/).filter(Boolean);
    assert.ok(list.length > 0, `no version list in the refusal: ${msg.slice(0, 200)}`);
    for (const v of ['3.5.2', '3.8.1']) assert.ok(list.includes(v), `Appium ${v} is no longer offered`);
    const newer = list.filter((v) => /^3\.(9|\d{2,})\./.test(v) || /^[4-9]\./.test(v));
    if (newer.length) console.warn(`[B11] new Appium Server version(s) offered: ${newer.join(', ')} — probe and document them`);
  }, 90_000);

  // debug_test_failure reads the Reporter UI's own step-tree call.
  // If this fails, the format changed: re-check src/utils/report-steps.ts (and its masking of typed values).
  it('report step trees: /testdata/steps is an array of {data:{id,parentId,title,logLine,status,timestamp}}; unknown uuid → 404', async () => {
    const r = await listReporterTests({ limit: 20, page: 1, filter: [{ property: 'test.framework', operator: '=', value: 'Appium Server' }], sort: [{ property: 'start_time', descending: true }] });
    const withSteps: unknown[][] = [];
    for (const t of (r.data ?? []).slice(0, 10)) {
      const steps = await getReportSteps(t.uuid);
      if (steps.length) withSteps.push(steps);
      if (withSteps.length >= 2) break;
    }
    assert.ok(withSteps.length > 0, 'no recent Appium Server report has a step tree');
    for (const steps of withSteps) {
      const d = (steps[0] as { data?: Record<string, unknown> }).data ?? {};
      for (const k of ['id', 'parentId', 'title', 'logLine', 'status', 'timestamp']) assert.ok(k in d, `step node has no ${k}`);
      assert.ok(summarizeSteps(steps).steps > 0);
    }
    await assert.rejects(getReportSteps('00000000-0000-4000-8000-000000000000'), /\[404\]/);
  }, 90_000);
});

// The Test Orchestrator agent is NOT shipped with the package — install_test_orchestrator_agent downloads it on
// demand from the location pinned in resources/test-orchestrator/agent.json. If this fails, the pinned file moved or
// changed upstream: update downloadUrl + sha256 in agent.json (never relax the checksum).
describe('Test Orchestrator pinned download location', () => {
  it('serves exactly the pinned file (size + SHA-256)', async () => {
    const source = resolveAgentSource({});
    const bytes = await loadAgentBytes(source);
    assert.equal(sha256Hex(bytes), source.sha256);
  }, 120000);
});
