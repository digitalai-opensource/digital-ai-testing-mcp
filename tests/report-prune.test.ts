import { describe, it, beforeEach, afterAll, beforeAll } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { planCounts, selectRecords, specProblem, utcDay, type PruneRow, type PruneSpec } from '../src/utils/report-prune.js';
import { startPlan, startJob, readJob, writeControl, auditPath, confirmString, readIdListFile, verifyIdPlan, startProblem, type PrunePlan } from '../src/api/report-prune.js';
import { writeFileSync } from 'node:fs';
import { registerReportPruneTools } from '../src/tools/report-prune-tools.js';
import { accountInfo, connectTools, groupedAnswer, reply, startStubApi, type StubApi, type StubRequest } from './helpers/offline.js';

const DAY = 86_400_000;
const planDay = '2026-06-15';
const row = (id: number, name: string, status: string, day: string, values: Record<string, unknown> = {}): PruneRow =>
  ({ project: 'P', name, status, day, values, count: 1, id, t: Date.parse(`${day}T12:00:00Z`) + id });

describe('report retention rules (pure)', () => {
  const rows = [
    row(1, 'Login', 'Passed', '2026-05-01'), row(2, 'Login', 'Passed', '2026-05-02'), row(3, 'Login', 'Failed', '2026-05-03'),
    row(4, 'Login', 'Passed', '2026-05-04'), row(5, 'Login', 'Healed', '2026-05-05'),
    row(6, 'Login', 'Passed', '2024-01-01'),
    row(7, 'Checkout', 'Passed', '2026-05-06', { 'rca.status': 'COMPLETED' }),
    row(8, 'Checkout', 'Passed', '2026-05-07'), row(9, 'Checkout', 'Passed', '2026-05-08'),
  ];
  const base: PruneSpec = { rules: [{ name: 'all', samplePerGroup: 1, deleteOlderThanDays: 365 }] };

  it('protects nothing unless the caller says so: Healed and RCA reports follow the rules like any other', () => {
    const { decisions } = selectRecords(rows, base, { planDay });
    assert.equal([...decisions].filter(([, d]) => d.decision === 'protected').length, 0);
    const of = (id: number) => [...decisions].find(([r]) => r.id === id)![1].decision;
    assert.equal(of(5), 'keptBySample', 'a Healed report is sampled like any other (here the newest Login)');
    assert.equal(of(7), 'delete', 'an RCA report is not special by default');
  });

  it('has no age cut-off unless a rule sets one, and takes one status as text', () => {
    const spec: PruneSpec = { rules: [{ name: 'errors', match: { status: 'Error' }, samplePerGroup: 0 }, { name: 'rest', samplePerGroup: 1 }] };
    const old: PruneRow[] = [
      { project: 'P', name: 'Old', status: 'Passed', day: '2020-01-10', values: {}, count: 1, id: 101, t: Date.parse('2020-01-10T10:00:00Z') },
      { project: 'P', name: 'Old', status: 'Passed', day: '2020-01-11', values: {}, count: 1, id: 102, t: Date.parse('2020-01-11T10:00:00Z') },
      { project: 'P', name: 'Old', status: 'Error', day: '2020-01-12', values: {}, count: 1, id: 103, t: Date.parse('2020-01-12T10:00:00Z') },
    ];
    const { decisions } = selectRecords(old, spec, { planDay });
    const of = (id: number) => [...decisions].find(([r]) => r.id === id)![1].decision;
    assert.equal(of(102), 'keptBySample', 'six years old, still sampled: no rule set deleteOlderThanDays');
    assert.equal(of(101), 'delete');
    assert.equal(of(103), 'delete', 'status given as one string matches');
  });

  it('protect conditions keep what one team needs (a status, a column that is set)', () => {
    const spec: PruneSpec = { ...base, protect: [{ key: 'status', value: 'healed' }, { key: 'rca.status', op: 'exists' }] };
    const { decisions } = selectRecords(rows, spec, { planDay });
    const of = (id: number) => [...decisions].find(([r]) => r.id === id)![1].decision;
    assert.equal(of(5), 'protected');
    assert.equal(of(7), 'protected');
    assert.equal(of(6), 'delete', 'older than deleteOlderThanDays (365 here)');
    // Login (Mar–May, not protected): 1 kept per group, the newest.
    assert.equal(of(4), 'keptBySample');
    assert.deepEqual([1, 2, 3].map(of), ['delete', 'delete', 'delete']);
  });

  it('keepAtLeast keeps a failure before the newest pass; no rule = kept; keep list wins', () => {
    const spec: PruneSpec = {
      rules: [{ match: { testName: 'Log*' }, samplePerGroup: 2, keepAtLeast: { Failed: 1 }, deleteOlderThanDays: 365 }],
      keep: { testNames: ['/^checkout$/i'], ids: [] },
    };
    const { decisions } = selectRecords(rows, spec, { planDay, keepIds: new Set([1]) });
    const of = (id: number) => [...decisions].find(([r]) => r.id === id)![1].decision;
    assert.equal(of(3), 'keptBySample');
    assert.equal(of(5), 'keptBySample', 'the newest after the failure quota');
    assert.equal(of(1), 'keepList');
    assert.equal(of(8), 'keepList');
    assert.equal(of(4), 'delete');
  });

  it('a plan from grouped rows counts what the job selects from the reports themselves', () => {
    const spec: PruneSpec = { rules: [{ samplePerGroup: 2, keepAtLeast: { Failed: 1 }, deleteOlderThanDays: 400 }], protect: [{ key: 'status', value: 'Healed' }] };
    const grouped = new Map<string, PruneRow>();
    for (const r of rows) {
      const k = [r.name, r.status, r.day, JSON.stringify(r.values)].join('|');
      const g = grouped.get(k) ?? { ...r, id: undefined, t: undefined, count: 0 };
      g.count++; grouped.set(k, g);
    }
    assert.deepEqual(planCounts([...grouped.values()], spec, { planDay }).counts, selectRecords(rows, spec, { planDay }).tally.counts);
  });

  it('names a bad spec before any call', () => {
    assert.match(specProblem({ rules: [] })!, /at least one rule/);
    assert.match(specProblem({ rules: [{ keepAllNewerThanDays: 400, deleteOlderThanDays: 30 }] })!, /keepAllNewerThanDays/);
    assert.match(specProblem({ rules: [{ match: { testName: '/[/' } }] })!, /not a valid regular expression/);
  });
});

// ─── Engine against a stub reporter ──────────────────────────────────────────

interface Run { test_id: number; name: string; status: string; start_time: string; date: string; project: string; user: string | null; 'rca.status': string | null; attachments_size: number }
let runs: Run[] = [];
let deleteCalls: number[][] = [];
let onDelete: (ids: number[]) => unknown = () => undefined;
let api: StubApi;
let dir: string;

const now = Date.now();
function seed(): void {
  runs = [];
  let id = 100;
  // Two months, each well inside its own calendar month: a group never straddles a month boundary.
  const d = new Date(now);
  const old = Date.UTC(d.getUTCFullYear() - 2, d.getUTCMonth(), 10, 12);
  const recent = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 2, 10, 12);
  const add = (at: number, name: string, status: string, rca: string | null = null) => {
    runs.push({ test_id: id++, name, status, start_time: new Date(at).toISOString(), date: utcDay(at), project: 'Alpha', user: 'qa', 'rca.status': rca, attachments_size: 1_048_576 });
  };
  for (let i = 0; i < 6; i++) add(old + i * 3_600_000, 'Old suite', 'Passed');     // older than 365 days: all deleted
  add(old + 7 * 3_600_000, 'Old suite', 'Healed');                                   // protected
  for (let i = 0; i < 8; i++) add(recent + i * 3_600_000, 'Login 1234567', 'Passed'); // one group: 2 kept, 6 deleted
  add(recent + 9 * 3_600_000, 'Login 7654321', 'Failed', 'COMPLETED');               // protected (RCA)
}

function listAnswer(req: StubRequest) {
  const b = req.json as { filter?: Array<{ property: string; operator: string; value: unknown }>; sort?: Array<{ property: string; descending: boolean }>; limit?: number; page?: number };
  let rs = runs.filter((r) => (b.filter ?? []).every((f) => {
    const v = (r as unknown as Record<string, unknown>)[f.property];
    if (f.operator === '>=') return Number(v) >= Number(f.value);
    if (f.operator === '<') return Number(v) < Number(f.value);
    if (f.operator === '=') return v === f.value;
    throw new Error(`stub: operator ${f.operator}`);
  }));
  const s = b.sort?.[0];
  if (s) rs = [...rs].sort((x, y) => {
    const a = s.property === 'start_time' ? Date.parse(x.start_time) : x.test_id;
    const c = s.property === 'start_time' ? Date.parse(y.start_time) : y.test_id;
    return s.descending ? c - a : a - c;
  });
  const limit = b.limit ?? 50, page = b.page ?? 1;
  return { count: rs.length, data: rs.slice((page - 1) * limit, page * limit) };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'prune-test-'));
  process.env.MCP_PRUNE_DIR = dir;
  api = await startStubApi((req) => {
    if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Alpha');
    if (req.path === '/reporter/api/projects') return [{ id: 1, name: 'Alpha', currentDiskStorageInMB: 100, diskStorageThresholdInMB: 200 }];
    if (req.path === '/reporter/api/tests/grouped') return groupedAnswer(runs as unknown as Array<Record<string, unknown>>, req.json, []);
    if (req.path === '/reporter/api/tests/list') return listAnswer(req);
    if (req.path === '/reporter/api/tests/delete') {
      const ids = JSON.parse(req.raw) as number[];
      deleteCalls.push(ids);
      const out = onDelete(ids);
      if (out !== undefined) return out;
      runs = runs.filter((r) => !ids.includes(r.test_id));
      return {};
    }
    return undefined;
  });
});
afterAll(async () => { await api.close(); rmSync(dir, { recursive: true, force: true }); delete process.env.MCP_PRUNE_DIR; });
beforeEach(() => { seed(); deleteCalls = []; onDelete = () => undefined; });

const SPEC: PruneSpec = {
  rules: [{ name: 'keep a sample', samplePerGroup: 2, deleteOlderThanDays: 365 }],
  protect: [{ key: 'status', value: 'Healed' }, { key: 'rca.status', op: 'exists' }],
};
const noWait = { runner: 'server' as const, sleep: async () => {} };
const opts = { chunkSize: 4, pauseMs: 0 };
async function plan(spec = SPEC): Promise<PrunePlan> {
  return startPlan({ projects: ['Alpha'], spec }).done;
}

describe('report retention job (stub reporter)', () => {
  it('plans exact counts, then deletes exactly those, leaving protected reports and an audit row for each', async () => {
    const p = await plan();
    assert.equal(p.status, 'ready', p.error);
    assert.equal(p.totals.total, 16);
    assert.equal(p.totals.delete, 12, '6 old + 6 of the Login group');
    assert.equal(p.totals.protected, 2);
    assert.equal(confirmString(p), 'DELETE 12 REPORTS');
    const job = await startJob(p, opts, noWait);
    assert.equal(job.status, 'completed', job.stopReason);
    assert.equal(job.counts.deleted, 12);
    assert.deepEqual(runs.map((r) => r.status).sort(), ['Failed', 'Healed', 'Passed', 'Passed']);
    assert.ok(deleteCalls.every((c) => c.length <= 4));
    const audit = readFileSync(auditPath(p.planId), 'utf8').trim().split('\n');
    assert.equal(audit.length, 13);
    assert.equal(audit.filter((l) => l.includes(',deleted,')).length, 12);
    assert.equal(job.storageBefore?.Alpha, 100);
  });

  it('retries a transient failure, then deletes; a timeout that did delete is not sent again', async () => {
    const p = await plan();
    let fails = 2;
    onDelete = () => (fails-- > 0 ? reply(503, { message: 'busy' }) : undefined);
    const job = await startJob(p, opts, noWait);
    assert.equal(job.status, 'completed');
    assert.equal(job.counts.deleted, 12);
    assert.equal(job.counts.failed, 0);
  });

  it('a report holding a performance transaction is found by halving and skipped; the rest of its chunk is deleted', async () => {
    const p = await plan();
    const stuck = runs.find((r) => r.name === 'Old suite' && r.status === 'Passed')!.test_id;
    onDelete = (ids) => (ids.includes(stuck) ? reply(400, { message: 'TransientPropertyValueException: TestTransactionServer' }) : undefined);
    const job = await startJob(p, opts, noWait);
    assert.equal(job.status, 'completed');
    assert.equal(job.counts.skippedTransaction, 1);
    assert.equal(job.counts.deleted, 11);
    assert.ok(runs.some((r) => r.test_id === stuck));
  });

  it('a permission refusal stops the job (failed), nothing retried', async () => {
    const p = await plan();
    onDelete = () => reply(403, { message: 'You have no permission to delete tests' });
    const job = await startJob(p, opts, noWait);
    assert.equal(job.status, 'failed');
    assert.match(job.stopReason!, /refused a delete/);
    assert.equal(deleteCalls.length, 1);
  });

  it('a report that became protected after the plan is not deleted', async () => {
    const p = await plan();
    const victim = runs.find((r) => r.name === 'Old suite' && r.status === 'Passed')!;
    victim.status = 'Healed';
    const job = await startJob(p, opts, noWait);
    assert.equal(job.status, 'completed');
    assert.ok(runs.includes(victim));
    assert.equal(job.counts.deleted, 11);
  });

  it('stops at maxDeletes and resumes from the checkpoint to the end', async () => {
    const p = await plan();
    const first = await startJob(p, { ...opts, maxDeletes: 5 }, noWait);
    assert.equal(first.status, 'interrupted');
    assert.match(first.stopReason!, /maxDeletes/);
    assert.ok(first.counts.deleted >= 4 && first.counts.deleted <= 5);
    const second = await startJob(p, opts, noWait);
    assert.equal(second.status, 'completed');
    assert.equal(second.counts.deleted, 12);
    assert.equal(second.runs, 2);
  });

  it('cancel (from the tools or another process) stops after the chunk in flight; starting again resumes', async () => {
    const p = await plan();
    onDelete = () => { writeControl(p.planId, 'cancel'); return undefined; };
    const first = await startJob(p, opts, noWait);
    assert.equal(first.status, 'cancelled');
    assert.equal(first.counts.deleted, 4);
    onDelete = () => undefined;
    const second = await startJob(p, opts, noWait);
    assert.equal(second.status, 'completed');
    assert.equal(second.counts.deleted, 12);
  });

  it('reports made after the plan are never deleted', async () => {
    const p = await plan();
    runs.push({ ...runs[0], test_id: 999, start_time: new Date(now - 600 * DAY).toISOString(), date: utcDay(now - 600 * DAY) });
    const job = await startJob(p, opts, noWait);
    assert.equal(job.status, 'completed');
    assert.ok(runs.some((r) => r.test_id === 999));
  });

  it('the start tool shows the confirm string first, refuses a wrong one, then runs in the background', async () => {
    const p = await plan();
    const tools = await connectTools(registerReportPruneTools);
    try {
      const preview = await tools.call('start_test_report_prune', { planId: p.planId });
      assert.notEqual(preview.res.isError, true);
      assert.match(preview.text, /Safety guard triggered.*12 test reports/s);
      assert.match(preview.text, /DELETE 12 REPORTS/);
      const wrong = await tools.call('start_test_report_prune', { planId: p.planId, confirm: 'DELETE 10 REPORTS' });
      assert.equal(wrong.res.isError, true);
      assert.match(wrong.text, /must be exactly "DELETE 12 REPORTS"/);
      assert.equal(deleteCalls.length, 0);
      const ok = await tools.call('start_test_report_prune', { planId: p.planId, confirm: 'DELETE 12 REPORTS', pauseMs: 0 });
      assert.match(ok.text, /Started in the background/);
      for (let i = 0; i < 50 && readJob(p.planId)?.status === 'running'; i++) await new Promise((r) => setTimeout(r, 100));
      assert.equal(readJob(p.planId)?.status, 'completed');
      const status = await tools.call('get_test_report_prune_status', { planId: p.planId });
      assert.match(status.text, /COMPLETED/);
      assert.match(status.text, /Deleted 12 of 12/);
    } finally {
      await tools.close();
    }
  });

  it('the plan tool answers with totals per project and rule and the confirm step', async () => {
    const tools = await connectTools(registerReportPruneTools);
    try {
      const r = await tools.call('plan_test_report_prune', { projects: ['Alpha'], rules: SPEC.rules, protect: SPEC.protect });
      assert.notEqual(r.res.isError, true, r.text);
      assert.match(r.text, /16 reports in 1 project\(s\): DELETE 12, keep 4 \(protected 2/);
      assert.match(r.text, /- Alpha: 12 \/ 16; 100 MB of 200 MB/);
      assert.match(r.text, /keep a sample: 12 \/ 2/);
      assert.match(r.text, /confirm "DELETE 12 REPORTS"/);
      const typo = await tools.call('plan_test_report_prune', { projects: ['Alpha'], rules: [{ samplePerGrup: 2 }] });
      assert.equal(typo.res.isError, true, 'a misspelt rule field must not become a rule that matches everything');
    } finally {
      await tools.close();
    }
  });
});

describe('id-list plans: check a list from another tool, delete exactly it, prove it', () => {
  const old = () => runs.filter((r) => r.name === 'Old suite' && r.status === 'Passed').map((r) => r.test_id);
  const login = () => runs.filter((r) => r.name.startsWith('Login 1')).map((r) => r.test_id); // oldest first
  const listFile = (reports: Array<{ reportId: number; decision: 'delete' | 'keep'; rule?: string }>) => {
    const path = join(dir, `list-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(path, JSON.stringify({
      generatedAt: new Date().toISOString(), cloud: '127.0.0.1', project: 'Alpha',
      rules: { protect: SPEC.protect, rules: SPEC.rules }, counts: {}, reports,
    }));
    return path;
  };
  const idPlan = async (path: string) => startPlan({ spec: { rules: [] }, idList: readIdListFile(path) }).done;

  it('a list the rules agree with: exactly the listed reports are deleted, and the verification proves it', async () => {
    const [o1, o2, o3] = old();
    const l = login();
    const path = listFile([
      { reportId: o1, decision: 'delete' }, { reportId: o3, decision: 'delete' }, { reportId: l[0], decision: 'delete' },
      { reportId: l[7], decision: 'keep', rule: 'newest 2 of the group' }, { reportId: 99_999, decision: 'delete' },
    ]);
    const p = await idPlan(path);
    assert.equal(p.status, 'ready', p.error);
    assert.equal(p.mode, 'ids');
    assert.deepEqual(p.idList!.missing, [99_999]);
    assert.equal(p.totals.delete, 3);
    assert.equal(p.check!.checked, true);
    assert.equal(p.check!.disagree.length, 0, JSON.stringify(p.check!.disagree));
    assert.equal(p.check!.agree, 4);
    const before = runs.length;
    const job = await startJob(p, opts, noWait);
    assert.equal(job.status, 'completed', job.stopReason);
    assert.equal(runs.length, before - 3);
    assert.ok(runs.some((r) => r.test_id === o2), 'an unlisted report between listed ones stays');
    const v = job.verification!;
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.equal(v.deleted, 3);
    assert.deepEqual(v.unexpectedlyGone, []);
    assert.deepEqual(v.controlsGone, []);
    assert.equal(v.rangeReportsBefore - v.rangeReportsAfter, 3);
  });

  it('a protected report on the list is a disagreement: the start is refused until the owner settles it', async () => {
    const healed = runs.find((r) => r.status === 'Healed')!.test_id;
    const p = await idPlan(listFile([{ reportId: old()[0], decision: 'delete' }, { reportId: healed, decision: 'delete', rule: 'older than a year' }]));
    assert.deepEqual(p.idList!.protectedIds, [healed]);
    assert.equal(p.totals.delete, 1);
    assert.equal(p.check!.disagree.length, 1);
    assert.equal(p.check!.disagree[0].ours, 'protected');
    const refused = await startProblem(p, { confirm: confirmString(p) });
    assert.match(refused!, /disagree on 1 report/);
    const job = await startJob(p, opts, noWait); // what acceptDisagreements would run
    assert.equal(job.verification?.ok, true);
    assert.ok(runs.some((r) => r.test_id === healed), 'a protected report is never deleted, listed or not');
  });

  it('the verification fails when a report that was not listed disappears from the job\'s id range', async () => {
    const [o1, o2, o3] = old();
    const p = await idPlan(listFile([{ reportId: o1, decision: 'delete' }, { reportId: o3, decision: 'delete' }]));
    onDelete = (idsSent) => { runs = runs.filter((r) => r.test_id !== o2 && !idsSent.includes(r.test_id)); return {}; };
    const job = await startJob(p, opts, noWait);
    assert.equal(job.status, 'completed');
    const v = job.verification!;
    assert.equal(v.ok, false);
    assert.deepEqual(v.unexpectedlyGone, [o2]);
    assert.equal((await verifyIdPlan(p)).ok, false, 'verifying again gives the same answer');
  });

  it('a control that disappears fails the verification; a list without a project or with a bad entry is refused', async () => {
    const [o1] = old();
    const control = login()[7];
    const p = await idPlan(listFile([{ reportId: o1, decision: 'delete' }, { reportId: control, decision: 'keep' }]));
    const job = await startJob(p, opts, noWait);
    assert.equal(job.verification?.ok, true);
    runs = runs.filter((r) => r.test_id !== control);
    const v = await verifyIdPlan(p);
    assert.equal(v.ok, false);
    assert.deepEqual(v.controlsGone, [control]);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ reports: [{ reportId: 1, decision: 'delete' }] }));
    assert.throws(() => readIdListFile(bad), /"project"/);
    writeFileSync(bad, JSON.stringify({ project: 'Alpha', reports: [{ reportId: 1, decision: 'purge' }] }));
    assert.throws(() => readIdListFile(bad), /decision must be/);
    writeFileSync(bad, JSON.stringify({ project: 'Alpha', rules: 'keep everything', reports: [{ reportId: 1, decision: 'delete' }] }));
    assert.throws(() => readIdListFile(bad), /"rules" must be a list/);
  });

  it('rules written as a plain list (protect beside them) are read and checked, not skipped', async () => {
    const [o1] = old();
    const path = join(dir, `plain-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(path, JSON.stringify({
      project: 'Alpha', rules: [{ name: 'keep everything', action: 'keepAll' }], protect: [{ key: 'status', value: 'Failed' }],
      reports: [{ reportId: o1, decision: 'delete' }],
    }));
    const list = readIdListFile(path);
    assert.equal(list.rules?.length, 1);
    assert.equal(list.protect?.length, 1);
    const p = await idPlan(path);
    assert.equal(p.check!.checked, true, p.check!.note);
    assert.equal(p.check!.disagree.length, 1, 'the rule keeps everything, the list deletes one');
    const refused = await startProblem(p, { confirm: 'DELETE 999999 REPORTS' });
    assert.match(String(refused), /disagree/);
  });
});
