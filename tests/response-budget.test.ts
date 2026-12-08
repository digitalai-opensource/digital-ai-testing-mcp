/**
 * Answers that list rows stay under a size limit (src/utils/response-budget.ts): above it they keep as many rows as fit,
 * say how many were left out and how to get them, and outputPath writes every row to a file. Also the runs-only view of
 * app_map_flows ("how did the tests do" without every proposed flow).
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fitRows, rowsToCsv, responseBudget, DEFAULT_RESPONSE_BUDGET } from '../src/utils/response-budget.js';
import { registerReportingTools } from '../src/tools/reporting-tools.js';
import { registerTransactionTools } from '../src/tools/transaction-tools.js';
import { registerExplorationTools } from '../src/tools/exploration-tools.js';
import type { Manifest } from '../src/api/app-crawl.js';
import { startStubApi, connectTools, accountInfo, type StubApi, type ToolClient } from './helpers/offline.js';

describe('fitRows / rowsToCsv (pure)', () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({ i, text: 'x'.repeat(90) }));
  const render = (r: typeof rows) => JSON.stringify(r);

  it('keeps everything that fits, and the longest prefix that fits when not', () => {
    assert.deepEqual(fitRows(rows.slice(0, 10), render, 10_000), { rows: rows.slice(0, 10), cut: false });
    const fit = fitRows(rows, render, 10_000);
    assert.equal(fit.cut, true);
    assert.ok(render(fit.rows).length <= 10_000);
    assert.ok(render(rows.slice(0, fit.rows.length + 1)).length > 10_000, 'one more row would not fit');
  });

  it('keeps the first row even when it alone is larger than the limit', () => {
    const big = [{ t: 'y'.repeat(20_000) }, { t: 'z' }];
    assert.equal(fitRows(big, (r) => JSON.stringify(r), 10_000).rows.length, 1);
    // A single row over the limit is returned whole: nothing was cut, so the answer must not say "1 of 1".
    assert.deepEqual(fitRows(big.slice(0, 1), (r) => JSON.stringify(r), 10_000), { rows: big.slice(0, 1), cut: false });
  });

  it('CSV: one header of every key, quoted cells where needed', () => {
    assert.equal(rowsToCsv([{ a: 1, b: 'x,y' }, { a: 2, c: 'say "hi"' }]), 'a,b,c\r\n1,"x,y",\r\n2,,"say ""hi"""\r\n');
  });

  it('the limit is 100,000 characters, changed by MCP_RESPONSE_BUDGET_CHARS (never below 10,000)', () => {
    const saved = process.env.MCP_RESPONSE_BUDGET_CHARS;
    try {
      delete process.env.MCP_RESPONSE_BUDGET_CHARS;
      assert.equal(responseBudget(), DEFAULT_RESPONSE_BUDGET);
      process.env.MCP_RESPONSE_BUDGET_CHARS = '50000';
      assert.equal(responseBudget(), 50_000);
      process.env.MCP_RESPONSE_BUDGET_CHARS = '500';
      assert.equal(responseBudget(), DEFAULT_RESPONSE_BUDGET);
    } finally { if (saved === undefined) delete process.env.MCP_RESPONSE_BUDGET_CHARS; else process.env.MCP_RESPONSE_BUDGET_CHARS = saved; }
  });
});

describe('get_grouped_test_reports and list_transactions with thousands of rows', () => {
  let api: StubApi;
  let tools: ToolClient;
  const dir = mkdtempSync(join(tmpdir(), 'dai-budget-'));
  // 5,000 groups of about 190 characters each: about 950k characters, like the largest answer seen in real use.
  const GROUPS = Array.from({ length: 5000 }, (_, i) => ({ name: `checkout flow on build ${i} with a long descriptive test name ${'n'.repeat(80)}`, status: 'Passed', _count_: 5000 - i }));
  const TXS = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, name: `Transaction ${i}`, appName: 'com.example.shop', appVersion: '1.0', deviceOs: 'Android', deviceName: 'Pixel 8', networkProfile: 'Monitor', startTime: new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString(), duration: 1000 + i, speedIndex: 900, cpuAvg: 10, memAvg: 100 }));

  beforeAll(async () => {
    api = await startStubApi((req) => {
      if (req.path === '/reporter/api/tests/grouped') return { count: GROUPS.length, data: GROUPS };
      if (req.path === '/reporter/api/transactions/list') return { count: null, data: TXS };
      if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default');
      return undefined;
    });
    tools = await connectTools((s) => { registerReportingTools(s); registerTransactionTools(s); });
  });
  afterAll(async () => { await tools.close(); await api.close(); rmSync(dir, { recursive: true, force: true }); });

  it('5,000 groups: the answer stays under the limit, says how many were left out and how to get them', async () => {
    const r = await tools.call('get_grouped_test_reports', { groupBy: ['name', 'status'], maxGroups: 5000 });
    assert.ok(!r.res.isError, r.text);
    assert.ok(r.text.length <= DEFAULT_RESPONSE_BUDGET, `answer was ${r.text.length} characters`);
    const j = JSON.parse(r.text);
    assert.ok(j.data.length > 100 && j.data.length < 5000, String(j.data.length));
    assert.equal(j.groupsReturned, j.data.length);
    assert.match(j.sizeCut, new RegExp(`${j.data.length.toLocaleString("en-US")} of 5,000 groups`));
    assert.match(j.sizeCut, /pass outputPath to write every one of them to a file/);
    assert.equal(j.count, 5000, 'count still covers every group');
  });

  it('when maxGroups and the size limit both cut, ONE note says how many of all groups are shown, largest first', async () => {
    const j = await tools.callJson('get_grouped_test_reports', { groupBy: ['name', 'status'], maxGroups: 3000 });
    assert.equal('groupsCut' in j, false, 'the maxGroups note would claim 3,000 rows');
    assert.match(String(j.sizeCut), new RegExp(`${(j.data as unknown[]).length.toLocaleString('en-US')} of 5,000 groups \\(the ones with the most runs first\\) are shown`));
    assert.doesNotMatch(String(j.sizeCut), /sortBy/);
    const human = await tools.call('get_grouped_test_reports', { groupBy: ['name', 'status'], maxGroups: 3000, outputFormat: 'human' });
    assert.doesNotMatch(human.text, /the 3,000 with the most runs are returned/);
  });

  it('a file answer is not offered as a report (it holds no rows)', async () => {
    const { holdsData } = await import('../src/utils/report-pointer.js');
    assert.equal(holdsData(JSON.stringify({ writtenTo: '/tmp/x.csv', rowsWritten: 5000, projectsFailed: [1, 2, 3, 4, 5, 6] })), false);
  });

  it('the human form is cut the same way', async () => {
    const r = await tools.call('get_grouped_test_reports', { groupBy: ['name', 'status'], maxGroups: 5000, outputFormat: 'human' });
    assert.ok(r.text.length <= DEFAULT_RESPONSE_BUDGET, `answer was ${r.text.length} characters`);
    assert.match(r.text, /of 5,000 groups/);
  });

  it('outputPath writes all 5,000 groups (maxGroups does not apply) and answers without the rows', async () => {
    const file = join(dir, 'groups.csv');
    const r = await tools.callJson('get_grouped_test_reports', { groupBy: ['name', 'status'], outputPath: file });
    assert.equal(r.rowsWritten, 5000);
    assert.equal(r.writtenTo, file);
    assert.equal('data' in r, false);
    const lines = readFileSync(file, 'utf8').trim().split(/\r\n/);
    assert.equal(lines.length, 5001);
    assert.equal(lines[0], 'name,status,_count_');
    const json = join(dir, 'groups.json');
    await tools.call('get_grouped_test_reports', { groupBy: ['name', 'status'], outputPath: json });
    assert.equal(JSON.parse(readFileSync(json, 'utf8')).rows.length, 5000);
  });

  it('a relative outputPath is refused', async () => {
    const r = await tools.call('get_grouped_test_reports', { groupBy: ['status'], outputPath: 'groups.csv' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /must be an absolute path/);
  });

  it('a small answer is unchanged (no sizeCut)', async () => {
    const r = await tools.callJson('get_grouped_test_reports', { groupBy: ['name', 'status'], maxGroups: 10 });
    assert.equal((r.data as unknown[]).length, 10);
    assert.equal('sizeCut' in r, false);
  });

  it('list_transactions: 500 under a small limit are cut with the note; outputPath writes all of them', async () => {
    const saved = process.env.MCP_RESPONSE_BUDGET_CHARS;
    process.env.MCP_RESPONSE_BUDGET_CHARS = '20000';
    try {
      const r = await tools.call('list_transactions', { maxResults: 500 });
      assert.ok(r.text.length <= 20_000, `answer was ${r.text.length} characters`);
      const j = JSON.parse(r.text);
      assert.equal(j.total, 500);
      assert.equal(j.truncated, true);
      assert.equal(j.returned, j.transactions.length);
      assert.match(j.sizeCut, /of 500 transactions are shown/);
      assert.ok(j.metricSemantics, 'the Speed Index note stays');
      const human = await tools.call('list_transactions', { maxResults: 500, outputFormat: 'human' });
      assert.ok(human.text.length <= 20_000, `human answer was ${human.text.length}`);
      assert.match(human.text, /of 500 transactions are shown/);
    } finally { if (saved === undefined) delete process.env.MCP_RESPONSE_BUDGET_CHARS; else process.env.MCP_RESPONSE_BUDGET_CHARS = saved; }
    const file = join(dir, 'tx.csv');
    const w = await tools.callJson('list_transactions', { outputPath: file });
    assert.equal(w.rowsWritten, 500);
    assert.equal(readFileSync(file, 'utf8').trim().split(/\r\n/).length, 501);
  });
});

describe('app_map_flows view "runs"', () => {
  let tools: ToolClient;
  const dir = mkdtempSync(join(tmpdir(), 'dai-runsview-'));
  const saved = { dir: process.env.MCP_EXPLORATION_DIR, mode: process.env.MCP_DEPLOYMENT_MODE };
  const loc = (v: string) => ({ using: 'xpath' as const, value: `//*[@text='${v}']` });
  const titles = Array.from({ length: 55 }, (_, i) => `Screen ${i + 1}`);
  const screen = (title: string, path: string[], nav: string[]): Manifest['screens'][number] => ({
    signature: title, title, foreground: null, path: path.map((p) => ({ label: p, locator: loc(p) })), elements: 10,
    assertable: [{ label: title, locator: loc(title) }], navigation: nav.map((n) => ({ label: n, locator: loc(n) })), notVisited: [],
  });
  const m: Manifest = {
    app: { platform: 'android', appId: 'com.example.shop', version: '1.0' }, device: { name: 'Pixel 8', os: 'Android', version: '14', serial: 'P8' },
    startedAt: '2026-11-28T10:00:00Z', stoppedBecause: 'finished', taps: 55, notes: [],
    screens: [screen('Home', [], titles), ...titles.map((t) => screen(t, [t], []))],
  };

  beforeAll(async () => {
    process.env.MCP_EXPLORATION_DIR = dir;
    process.env.MCP_DEPLOYMENT_MODE = 'local';
    writeFileSync(join(dir, 'explore-many1.json'), JSON.stringify(m));
    tools = await connectTools(registerExplorationTools);
  });
  afterAll(async () => {
    await tools.close();
    for (const [k, v] of [['MCP_EXPLORATION_DIR', saved.dir], ['MCP_DEPLOYMENT_MODE', saved.mode]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true });
  });

  it('before any flow is accepted it says so and names the full list', async () => {
    const r = await tools.call('app_map_flows', { jobId: 'explore-many1', view: 'runs', outputFormat: 'human' });
    assert.match(r.text, /No flow of explore-many1 is accepted yet/);
  });

  it('with many proposals and one accepted flow, the runs view is small and lists only that flow', async () => {
    const all = await tools.call('app_map_flows', { jobId: 'explore-many1' });
    const flows = JSON.parse(all.text).flows as Array<{ id: string }>;
    assert.ok(flows.length >= 50, String(flows.length));
    await tools.call('app_map_flows', { jobId: 'explore-many1', accept: [flows[1].id] });
    const r = await tools.call('app_map_flows', { jobId: 'explore-many1', view: 'runs' });
    assert.ok(r.text.length < 2_000, `runs view was ${r.text.length} characters`);
    const j = JSON.parse(r.text);
    assert.deepEqual(j.acceptedFlows.map((f: { id: string }) => f.id), [flows[1].id]);
    assert.equal(j.proposedFlows, flows.length);
    assert.equal('flows' in j, false);
    const human = await tools.call('app_map_flows', { jobId: 'explore-many1', view: 'runs', outputFormat: 'human' });
    assert.match(human.text, /1 accepted flow\(s\) of com\.example\.shop 1\.0 \(\d+ proposed; app_map_flows without view lists them all\)/);
  });
});

describe('get_server_info carries its capability maps once, then again after half an hour', () => {
  it('first answer full; later answers one line instead; detail "full" repeats them; so does half an hour', async () => {
    const { registerMetaTools, resetConnectivityExamplesForTests, ageServerInfoForTests, FULL_INFO_AGAIN_MS } = await import('../src/tools/meta-tools.js');
    resetConnectivityExamplesForTests();
    const api = await startStubApi((req) => (req.path === '/api/v1/users/my-account-info' ? accountInfo('Admin', 'Default') : undefined));
    const tools = await connectTools(registerMetaTools);
    try {
      const first = (await tools.call('get_server_info', {})).text;
      assert.match(first, /Capability domains:/);
      assert.match(first, /High-value analytics/);
      const again = (await tools.call('get_server_info', {})).text;
      assert.doesNotMatch(again, /Capability domains:/);
      assert.match(again, /were in the get_server_info answer less than a minute ago \(unchanged since\); detail: "full" repeats them/);
      assert.match(again, /Server: +digital-ai-testing-mcp v/, 'the version and profile lines stay');
      assert.ok(again.length < first.length / 2, `${again.length} vs ${first.length}`);
      assert.match((await tools.call('get_server_info', { detail: 'full' })).text, /Capability domains:/);
      // A conversation that starts later in the same server run has never been given the table: after half an hour
      // without a full answer the next call carries it again, and the calls after that are short again.
      ageServerInfoForTests(FULL_INFO_AGAIN_MS - 5 * 60_000);
      const soon = (await tools.call('get_server_info', {})).text;
      assert.doesNotMatch(soon, /Capability domains:/);
      assert.match(soon, /answer 25 minutes ago \(unchanged since\)/);
      ageServerInfoForTests(6 * 60_000);
      const later = (await tools.call('get_server_info', {})).text;
      assert.match(later, /Capability domains:/);
      assert.match(later, /High-value analytics/);
      assert.doesNotMatch((await tools.call('get_server_info', {})).text, /Capability domains:/);
    } finally { await tools.close(); await api.close(); resetConnectivityExamplesForTests(); }
  });
});
