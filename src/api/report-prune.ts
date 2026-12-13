/**
 * Report retention: plans (exact counts from grouped reporter rows) and the job that deletes what a plan selects.
 *
 * Unit of work = one project and one UTC month, bounded by test ids (ids grow with time; start_time cannot be filtered).
 * A plan records each unit's id range and the newest id of each project when it was made: reports created later are
 * never deleted. The job lists a unit's reports, applies the same rules (src/utils/report-prune.ts), refuses a unit
 * whose delete count is above the plan's, and deletes in chunks: before each chunk it reads the chunk's reports again and
 * leaves out any that are now protected, gone, or newer than the plan.
 *
 * Files: <data folder>/prune/<planId>/ plan.json, job.json, control.json (pause / resume / cancel, also from another
 * process), audit.csv, units/<project>__<month>.csv. One job per cloud at a time (a lock file in prune/).
 * The engine runs in the MCP server (start_test_report_prune) or in a terminal (`setup prune run`), the same code.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { deleteTests, getGroupedTests, listTests, reporterProjectNames } from './reporting.js';
import { firstTestIdsSince } from './report-recipes.js';
import { getReporterProjects, resolveReporterProjectName } from './reporter-projects.js';
import { getActiveProfileName, getActiveUrl } from './client.js';
import { checkDeleteAllowed } from './access-level.js';
import { dataDir } from '../utils/data-dir.js';
import { isStoreEnabled, storeDir } from '../utils/credential-store.js';
import { isDebugMode, saveNote } from '../utils/remediation.js';
import {
  DECISIONS, condHolds, emptyCounts, keysRead, planCounts, selectRecords, specProblem, utcDay,
  type Decision, type PruneRow, type PruneSpec,
} from '../utils/report-prune.js';

// ─── Files ───────────────────────────────────────────────────────────────────

/** <data folder>/prune, else beside the saved profiles, else the temp folder (credential store off: tests, CI). */
export function pruneRoot(env: NodeJS.ProcessEnv = process.env): string {
  const set = env.MCP_PRUNE_DIR?.trim();
  if (set) return set;
  const base = dataDir(env) ?? (isStoreEnabled(env) ? storeDir(env) : join(tmpdir(), 'digital-ai-testing'));
  return join(base, 'prune');
}
const ID_RE = /^prune-[a-z0-9]+-[a-f0-9]{4}$/;
export const planDir = (planId: string) => {
  if (!ID_RE.test(planId)) throw new Error(`"${planId}" is not a prune plan id (they look like prune-mx1abc23-1f2e).`);
  return join(pruneRoot(), planId);
};
const writeJson = (path: string, data: unknown) => {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 1));
  // Windows refuses a rename onto a file another process has open for a moment (a status read, a virus scanner).
  for (let attempt = 0; ; attempt++) {
    try { renameSync(tmp, path); return; } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if ((code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') || attempt >= 20) {
        if (attempt >= 20) { writeFileSync(path, readFileSync(tmp)); rmSync(tmp, { force: true }); return; }
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
};
const readJson = <T>(path: string): T | undefined => {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return undefined; }
};
const hostOf = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();

// ─── Plans ───────────────────────────────────────────────────────────────────

export interface PlanUnit {
  project: string;
  month: string;
  /** First test id of the unit, and the first id after it (exclusive). */
  loId: number;
  hiId: number;
  total: number;
  counts: Record<Decision, number>;
}
export interface PlanExample { project: string; month: string; rule: string; group: string; kept: number[]; deleted: number[] }
export interface PrunePlan {
  planId: string;
  status: 'planning' | 'ready' | 'failed';
  createdAt: string;
  planDay: string;
  cloud: string;
  profile: string;
  spec: PruneSpec;
  projects: string[];
  keepIds: number[];
  maxTestId: Record<string, number>;
  units: PlanUnit[];
  totals: Record<Decision, number> & { total: number };
  perProject: Record<string, Record<Decision, number> & { total: number; storageMB?: number; quotaMB?: number; estimatedFreedMB?: number }>;
  perRule: Record<string, Record<Decision, number>>;
  examples: PlanExample[];
  progress?: { done: number; total: number; step: string };
  error?: string;
  failedProjects?: Array<{ project: string; error: string }>;
  finishedAt?: string;
  /** An id-list plan: the job deletes exactly these ids (found, not protected), nothing else. */
  mode?: 'rules' | 'ids';
  onlyIds?: number[];
  idList?: IdListSummary;
  /** The list's own decisions compared with the plan's rules run over every report of the months concerned. */
  check?: IdCheck;
}

export interface PlanInput {
  projects?: Array<string | number>;
  allProjects?: boolean;
  spec: PruneSpec;
  decisionsFile?: string;
  examples?: number;
  idList?: IdList;
}

/** A list of report ids from another tool: which to delete, and controls that must stay. */
export interface IdList {
  source: string;
  project: string;
  cloud?: string;
  deleteIds: number[];
  keepIds: number[];
  /** The list's own decision per id, and its stated reason. */
  theirs: Map<number, { decision: 'delete' | 'keep'; rule?: string }>;
  /** The list's rules, when it states them in the prune format. */
  rules?: PruneSpec['rules'];
  protect?: PruneSpec['protect'];
}
export interface IdListSummary {
  source: string;
  deleteListed: number;
  keepListed: number;
  found: number;
  /** Listed ids the project does not hold (nothing to delete). */
  missing: number[];
  protectedIds: number[];
  months: string[];
  cloudNote?: string;
}
export interface IdCheck {
  checked: boolean;
  note?: string;
  months: string[];
  compared: number;
  agree: number;
  disagree: Array<{ id: number; theirs: 'delete' | 'keep'; ours: Decision; ourRule: string; theirRule?: string }>;
}

const plans = new Map<string, Promise<PrunePlan>>();

export function newPlanId(now = Date.now()): string {
  return `prune-${now.toString(36)}-${randomBytes(2).toString('hex')}`;
}

/** A decisions file: {"keep": {"ids": [...], "testNames": [...]}} or {"keepIds": [...], "keepTestNames": [...]}. */
export function readDecisionsFile(path: string): { ids: number[]; testNames: string[] } {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { throw new Error(`decisionsFile ${path} could not be read as JSON: ${(e as Error).message}`); }
  const o = (raw ?? {}) as { keep?: { ids?: unknown[]; testNames?: unknown[] }; keepIds?: unknown[]; keepTestNames?: unknown[] };
  const ids = [...(o.keep?.ids ?? []), ...(o.keepIds ?? [])].map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const testNames = [...(o.keep?.testNames ?? []), ...(o.keepTestNames ?? [])].map(String).filter(Boolean);
  if (!ids.length && !testNames.length) throw new Error(`decisionsFile ${path} holds no keep entries ({"keep": {"ids": [...], "testNames": [...]}}).`);
  return { ids, testNames };
}

/** Starts a plan in the background; the promise settles with the finished plan (also saved as plan.json). */
export function startPlan(input: PlanInput): { planId: string; done: Promise<PrunePlan> } {
  if (input.idList) {
    if (input.spec.rules.length) { const problem = specProblem(input.spec); if (problem) throw new Error(problem); }
    for (const c of input.spec.protect ?? []) if (!c.key) throw new Error('protect: every condition needs a key.');
  } else {
    const problem = specProblem(input.spec);
    if (problem) throw new Error(problem);
    if (!input.allProjects && !(input.projects?.length)) throw new Error('Name the projects (projects: ["Default", …]) or pass allProjects: true.');
  }
  const extra = input.decisionsFile ? readDecisionsFile(input.decisionsFile) : { ids: [], testNames: [] };
  const spec: PruneSpec = {
    ...input.spec,
    keep: { ids: [...(input.spec.keep?.ids ?? []), ...extra.ids], testNames: [...(input.spec.keep?.testNames ?? []), ...extra.testNames] },
  };
  const now = new Date();
  const planId = newPlanId(now.getTime());
  const plan: PrunePlan = {
    planId, status: 'planning', createdAt: now.toISOString(), planDay: utcDay(now.getTime()), cloud: hostOf(getActiveUrl()), profile: getActiveProfileName(),
    spec, projects: [], keepIds: spec.keep?.ids ?? [], maxTestId: {}, units: [], totals: { ...emptyCounts(), total: 0 }, perProject: {}, perRule: {}, examples: [],
    progress: { done: 0, total: 0, step: 'finding the projects' },
  };
  const dir = planDir(planId);
  mkdirSync(join(dir, 'units'), { recursive: true });
  writeJson(join(dir, 'plan.json'), plan);
  const done = (input.idList ? buildIdPlan(plan, input.idList) : buildPlan(plan, input)).catch((e) => {
    plan.status = 'failed';
    plan.error = (e as Error).message;
    plan.progress = undefined;
    writeJson(join(dir, 'plan.json'), plan);
    return plan;
  });
  plans.set(planId, done);
  return { planId, done };
}

export function readPlan(planId: string): PrunePlan | undefined {
  const p = readJson<PrunePlan>(join(planDir(planId), 'plan.json'));
  // A plan the server was still making when it stopped.
  if (p && p.status === 'planning' && !plans.has(planId)) {
    const age = Date.now() - Date.parse(p.createdAt);
    if (age > 10 * 60_000) return { ...p, status: 'failed', error: 'the server stopped while the plan was being made: make it again' };
  }
  return p;
}

export async function waitForPlan(planId: string, ms: number): Promise<PrunePlan | undefined> {
  const p = plans.get(planId);
  if (!p) return readPlan(planId);
  const timer = new Promise<undefined>((r) => { const t = setTimeout(r, ms); (t as { unref?: () => void }).unref?.(); });
  const done = await Promise.race([p, timer]);
  return done ?? readPlan(planId);
}

const MONTH_RE = /^\d{4}-\d{2}$/;
const monthStart = (m: string) => Date.parse(`${m}-01T00:00:00Z`);

/** The newest test id of a project (the plan never deletes anything above it). */
async function newestTestId(project: string): Promise<number | null> {
  const page = await listTests({ limit: 1, page: 1, sort: [{ property: 'test_id', descending: true }], returnTotalCount: false }, undefined, project);
  if (!page.sortApplied) throw new Error(`The reporter refused a sorted list for project ${project} with this access key, so its reports cannot be bounded by id.`);
  const rec = (page.data ?? [])[0] as { test_id?: number } | undefined;
  return rec?.test_id != null ? Number(rec.test_id) : null;
}

/** A grouped reporter row → a PruneRow standing for its count. */
function groupedRow(project: string, r: Record<string, unknown>): PruneRow {
  return {
    project, name: String(r.name ?? ''), status: String(r.status ?? ''), day: String(r.date ?? ''), user: (r.user as string | null) ?? null,
    values: r, count: Number(r._count_ ?? r.count ?? 0),
  };
}

const UNIT_CONCURRENCY = 4;

async function buildPlan(plan: PrunePlan, input: PlanInput): Promise<PrunePlan> {
  const dir = planDir(plan.planId);
  const save = () => writeJson(join(dir, 'plan.json'), plan);
  const spec = plan.spec;
  const projects = input.allProjects
    ? await reporterProjectNames()
    : await Promise.all((input.projects ?? []).map(async (p) => (typeof p === 'number' || /^\d+$/.test(String(p)) ? (await resolveReporterProjectName(Number(p))) ?? String(p) : String(p))));
  plan.projects = [...new Set(projects)];
  const extraKeys = keysRead(spec);
  const groupBy = ['name', 'date', 'status', 'user', 'digitalai:user', ...extraKeys.filter((k) => k !== 'digitalai:user')];
  plan.failedProjects = [];

  // 1. Per project: its months (from the per-day counts), the id bounds of each month, the newest id.
  type UnitJob = { project: string; month: string; loId: number; hiId: number };
  const unitJobs: UnitJob[] = [];
  plan.progress = { done: 0, total: plan.projects.length, step: 'finding each project\'s months' };
  save();
  const queue = [...plan.projects];
  await Promise.all(Array.from({ length: Math.min(UNIT_CONCURRENCY, queue.length) }, async () => {
    for (let project = queue.shift(); project !== undefined; project = queue.shift()) {
      try {
        const res = (await getGroupedTests({ groupBy: ['date'] }, undefined, project)) as { data?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
        const days = (Array.isArray(res) ? res : res.data ?? []).map((r) => String(r.date ?? '')).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
        const months = [...new Set(days.map((d) => d.slice(0, 7)))].filter((m) => MONTH_RE.test(m)).sort();
        const maxId = await newestTestId(project);
        if (maxId == null || !months.length) { plan.maxTestId[project] = maxId ?? 0; continue; }
        plan.maxTestId[project] = maxId;
        const bounds = await firstTestIdsSince(months.map(monthStart), project);
        months.forEach((m, i) => {
          const lo = bounds[i];
          if (lo == null || lo > maxId) return;
          // A later month with the same first id: no id of this month comes before it, so this month's range would be
          // the later month's again and its reports would be counted (and listed) twice.
          if (bounds.slice(i + 1).some((b) => b === lo)) return;
          const later = bounds.slice(i + 1).find((b): b is number => b != null && b > lo);
          unitJobs.push({ project, month: m, loId: lo, hiId: Math.min(later ?? maxId + 1, maxId + 1) });
        });
      } catch (e) {
        plan.failedProjects!.push({ project, error: (e as Error).message.slice(0, 300) });
      }
      plan.progress!.done++;
      save();
    }
  }));

  // 2. Per unit: grouped counts → decisions.
  unitJobs.sort((a, b) => a.project.localeCompare(b.project) || a.month.localeCompare(b.month));
  plan.progress = { done: 0, total: unitJobs.length, step: 'counting each project-month' };
  save();
  const ctx = { planDay: plan.planDay, keepIds: new Set(plan.keepIds) };
  const exampleCandidates: Array<{ unit: UnitJob; rule: number; names: string[]; kept: number; total: number }> = [];
  const units: PlanUnit[] = [];
  const uq = [...unitJobs];
  await Promise.all(Array.from({ length: Math.min(UNIT_CONCURRENCY, uq.length) }, async () => {
    for (let u = uq.shift(); u !== undefined; u = uq.shift()) {
      try {
        const res = (await getGroupedTests({
          groupBy,
          filter: [{ property: 'test_id', operator: '>=', value: u.loId as unknown as string }, { property: 'test_id', operator: '<', value: u.hiId as unknown as string }],
        }, undefined, u.project)) as { data?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
        const rows = (Array.isArray(res) ? res : res.data ?? []).map((r) => groupedRow(u.project, r));
        const tally = planCounts(rows, spec, ctx);
        const total = rows.reduce((s, r) => s + r.count, 0);
        units.push({ ...u, total, counts: tally.counts });
        for (const [rule, c] of Object.entries(tally.byRule)) {
          const into = (plan.perRule[rule] ??= emptyCounts());
          for (const d of DECISIONS) into[d] += c[d];
        }
        // Example groups: some kept and some deleted, few enough test names to list them.
        if (exampleCandidates.length < 40) {
          for (const g of tally.groups.values()) {
            if (g.kept > 0 && g.total > g.kept && g.names.size <= 5) { exampleCandidates.push({ unit: u, rule: g.rule, names: [...g.names], kept: g.kept, total: g.total }); break; }
          }
        }
      } catch (e) {
        plan.failedProjects!.push({ project: `${u.project} ${u.month}`, error: (e as Error).message.slice(0, 300) });
      }
      plan.progress!.done++;
      if (plan.progress!.done % 10 === 0) save();
    }
  }));
  units.sort((a, b) => a.project.localeCompare(b.project) || a.month.localeCompare(b.month));
  plan.units = units;

  // 3. Totals, per project, storage.
  for (const u of units) {
    const p = (plan.perProject[u.project] ??= { ...emptyCounts(), total: 0 });
    p.total += u.total;
    plan.totals.total += u.total;
    for (const d of DECISIONS) { p[d] += u.counts[d]; plan.totals[d] += u.counts[d]; }
  }
  try {
    const storage = await getReporterProjects();
    for (const [name, p] of Object.entries(plan.perProject)) {
      const s = storage.find((x) => x.name === name);
      if (!s) continue;
      p.storageMB = Math.round(s.currentDiskStorageInMB);
      p.quotaMB = Math.round(s.diskStorageThresholdInMB);
      if (p.total > 0) p.estimatedFreedMB = Math.round((s.currentDiskStorageInMB * p.delete) / p.total);
    }
  } catch { /* storage is optional: a project key may not read it */ }

  // 4. Examples: the reports of a few groups, kept and deleted, chosen by the same code the job runs.
  plan.progress = { done: 0, total: Math.min(input.examples ?? 3, exampleCandidates.length), step: 'reading example groups' };
  save();
  for (const c of exampleCandidates.slice(0, Math.max(0, input.examples ?? 3))) {
    try {
      const rows: PruneRow[] = [];
      for (const name of c.names) rows.push(...(await listUnitRecords(c.unit, extraKeys, [{ property: 'name', operator: '=', value: name }])));
      const { decisions } = selectRecords(rows, spec, ctx);
      const group = [...decisions].filter(([, d]) => d.rule === c.rule && (d.decision === 'delete' || d.decision === 'keptBySample'));
      plan.examples.push({
        project: c.unit.project, month: c.unit.month, rule: spec.rules[c.rule]?.name ?? `rule ${c.rule + 1}`, group: c.names.join(' | ').slice(0, 200),
        kept: group.filter(([, d]) => d.decision === 'keptBySample').map(([r]) => r.id!).slice(0, 50),
        deleted: group.filter(([, d]) => d.decision === 'delete').map(([r]) => r.id!).slice(0, 50),
      });
    } catch { /* an example is optional */ }
    plan.progress.done++;
  }
  plan.status = plan.units.length || !plan.failedProjects.length ? 'ready' : 'failed';
  if (plan.status === 'failed') plan.error = 'no project could be counted';
  plan.progress = undefined;
  plan.finishedAt = new Date().toISOString();
  save();
  return plan;
}

// ─── Id-list plans ───────────────────────────────────────────────────────────

/**
 * Reads a report-id list: {"project", "cloud"?, "rules"?: {protect, rules}, "reports": [{reportId, decision, rule?}]},
 * or the short form {"project", "ids": [...]} (all to delete). Ids must be whole numbers; an id may appear once.
 */
export function readIdListFile(path: string): IdList {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8').trimStart()); } catch (e) { throw new Error(`idsFile ${path} could not be read as JSON: ${(e as Error).message}`); }
  const o = (raw ?? {}) as {
    project?: unknown; cloud?: unknown; ids?: unknown[];
    rules?: { protect?: PruneSpec['protect']; rules?: PruneSpec['rules'] } | PruneSpec['rules'];
    protect?: PruneSpec['protect'];
    reports?: Array<{ reportId?: unknown; decision?: unknown; rule?: unknown }>;
  };
  if (typeof o.project !== 'string' || !o.project.trim()) throw new Error(`idsFile ${path}: "project" (the reporter project name) is required: ids are only unique within one project.`);
  const theirs = new Map<number, { decision: 'delete' | 'keep'; rule?: string }>();
  const entries = o.reports ?? (o.ids ?? []).map((id) => ({ reportId: id, decision: 'delete' as unknown, rule: undefined as unknown }));
  for (const [i, e] of entries.entries()) {
    const id = Number(e.reportId);
    if (!Number.isInteger(id) || id <= 0) throw new Error(`idsFile ${path}: entry ${i + 1} has no whole-number reportId.`);
    if (e.decision !== 'delete' && e.decision !== 'keep') throw new Error(`idsFile ${path}: entry ${i + 1} (${id}): decision must be "delete" or "keep".`);
    if (theirs.has(id)) throw new Error(`idsFile ${path}: report ${id} is listed twice.`);
    theirs.set(id, { decision: e.decision, ...(typeof e.rule === 'string' ? { rule: e.rule } : {}) });
  }
  const deleteIds = [...theirs].filter(([, d]) => d.decision === 'delete').map(([id]) => id);
  if (!deleteIds.length) throw new Error(`idsFile ${path} lists no report to delete.`);
  // "rules" is either the prune format's own {rules, protect} or a plain list of rules (with "protect" beside it).
  // A list written as a plain array was once read as "no rules", so the check was skipped without a word.
  const ruleList = Array.isArray(o.rules) ? o.rules : o.rules?.rules;
  const protect = Array.isArray(o.rules) ? o.protect : o.rules?.protect ?? o.protect;
  if (o.rules !== undefined && !Array.isArray(ruleList)) {
    throw new Error(`idsFile ${path}: "rules" must be a list of rules, or {"rules": [...], "protect": [...]}.`);
  }
  if (ruleList?.some((r) => !r || typeof r !== 'object')) throw new Error(`idsFile ${path}: every entry of "rules" must be a rule object.`);
  return {
    source: path, project: o.project.trim(), ...(typeof o.cloud === 'string' ? { cloud: o.cloud } : {}),
    deleteIds, keepIds: [...theirs].filter(([, d]) => d.decision === 'keep').map(([id]) => id), theirs,
    ...(ruleList?.length ? { rules: ruleList } : {}),
    ...(Array.isArray(protect) ? { protect } : {}),
  };
}

/** The reports with these ids, read in narrow id windows (a window never spans more than `span` ids). */
export async function readReportsById(project: string, ids: number[], extraKeys: string[], span = 2000): Promise<Map<number, PruneRow>> {
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  const windows: Array<[number, number]> = [];
  for (const id of sorted) {
    const w = windows[windows.length - 1];
    if (w && id - w[0] <= span) w[1] = id; else windows.push([id, id]);
  }
  const want = new Set(sorted);
  const out = new Map<number, PruneRow>();
  const q = [...windows];
  await Promise.all(Array.from({ length: Math.min(UNIT_CONCURRENCY, q.length) }, async () => {
    for (let w = q.shift(); w; w = q.shift()) {
      for (const r of await listUnitRecords({ project, loId: w[0], hiId: w[1] + 1 }, extraKeys)) if (want.has(r.id!)) out.set(r.id!, r);
    }
  }));
  return out;
}

/** Every report id in [lo, hi) of a project, as it is now. */
async function idsInRange(project: string, lo: number, hi: number): Promise<number[]> {
  return (await listUnitRecords({ project, loId: lo, hiId: hi }, [])).map((r) => r.id!);
}

const nextMonthOf = (m: string) => { const [y, mo] = m.split('-').map(Number); return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`; };

async function buildIdPlan(plan: PrunePlan, list: IdList): Promise<PrunePlan> {
  const dir = planDir(plan.planId);
  const save = () => writeJson(join(dir, 'plan.json'), plan);
  const project = list.project;
  plan.mode = 'ids';
  plan.projects = [project];
  plan.spec = { ...plan.spec, rules: plan.spec.rules.length ? plan.spec.rules : list.rules ?? [], protect: [...(plan.spec.protect ?? []), ...(list.protect ?? [])] };
  plan.keepIds = [...new Set([...plan.keepIds, ...list.keepIds])];
  const spec = plan.spec;
  const extraKeys = keysRead(spec);
  plan.progress = { done: 0, total: 3, step: 'reading the listed reports' };
  save();
  const maxId = await newestTestId(project);
  plan.maxTestId[project] = maxId ?? 0;
  const found = await readReportsById(project, [...list.deleteIds, ...list.keepIds], extraKeys);
  const month = (r: PruneRow) => r.day.slice(0, 7);
  const isProtected = (r: PruneRow) => (spec.protect ?? []).some((c) => condHolds(r, c));
  const missing = [...list.deleteIds, ...list.keepIds].filter((id) => !found.has(id));
  const protectedIds = list.deleteIds.filter((id) => found.has(id) && isProtected(found.get(id)!));
  const keepSet = new Set(plan.keepIds);
  const toDelete = list.deleteIds.filter((id) => found.has(id) && !protectedIds.includes(id) && !keepSet.has(id));
  plan.onlyIds = toDelete;
  const months = [...new Set([...found.values()].map(month))].filter((m) => MONTH_RE.test(m)).sort();
  plan.idList = {
    source: list.source, deleteListed: list.deleteIds.length, keepListed: list.keepIds.length, found: found.size, missing, protectedIds, months,
    ...(list.cloud && hostOf(list.cloud) !== plan.cloud ? { cloudNote: `the list says ${list.cloud}; this plan is on ${plan.cloud}` } : {}),
  };

  // The check: the rules over EVERY report of each month the list touches (a sample needs its whole group).
  plan.progress = { done: 1, total: 3, step: 'checking the list against the rules' };
  save();
  if (!spec.rules.length) {
    plan.check = { checked: false, note: 'the list states no rules in the prune format, so its decisions could not be checked', months, compared: 0, agree: 0, disagree: [] };
  } else {
    const bounds = await firstTestIdsSince(months.flatMap((m) => [monthStart(m), monthStart(nextMonthOf(m))]), project);
    const ours = new Map<number, { decision: Decision; rule: number }>();
    for (const [i, m] of months.entries()) {
      const lo = bounds[i * 2] ?? 1;
      const hi = bounds[i * 2 + 1] ?? (maxId ?? 0) + 1;
      const rows = (await listUnitRecords({ project, loId: lo, hiId: hi }, extraKeys)).filter((r) => month(r) === m);
      // The list's own controls must not decide the check: only the stated rules and protections do.
      const { decisions } = selectRecords(rows, { ...spec, keep: { ids: [], testNames: spec.keep?.testNames ?? [] } }, { planDay: plan.planDay });
      for (const [r, d] of decisions) if (list.theirs.has(r.id!)) ours.set(r.id!, d);
    }
    const disagree: IdCheck['disagree'] = [];
    let agree = 0;
    for (const [id, t] of list.theirs) {
      const o = ours.get(id);
      if (!o) continue;
      if ((t.decision === 'delete') === (o.decision === 'delete')) { agree++; continue; }
      disagree.push({ id, theirs: t.decision, ours: o.decision, ourRule: o.rule < 0 ? '(protect, keep list or no rule)' : spec.rules[o.rule]?.name ?? `rule ${o.rule + 1}`, ...(t.rule ? { theirRule: t.rule } : {}) });
    }
    plan.check = { checked: true, months, compared: ours.size, agree, disagree };
  }

  // Units: one per month, bounded by the listed ids of that month.
  plan.progress = { done: 2, total: 3, step: 'saving the plan' };
  const byMonth = new Map<string, number[]>();
  for (const id of toDelete) { const m = month(found.get(id)!); byMonth.set(m, [...(byMonth.get(m) ?? []), id]); }
  for (const [m, ids] of [...byMonth].sort()) {
    const counts = emptyCounts();
    counts.delete = ids.length;
    plan.units.push({ project, month: m, loId: Math.min(...ids), hiId: Math.max(...ids) + 1, total: ids.length, counts });
  }
  plan.totals = { ...emptyCounts(), total: list.deleteIds.length + list.keepIds.length };
  plan.totals.delete = toDelete.length;
  plan.totals.protected = protectedIds.length;
  plan.totals.keepList = list.keepIds.filter((id) => found.has(id)).length;
  plan.perProject[project] = { ...plan.totals };
  try {
    const s = (await getReporterProjects()).find((x) => x.name === project);
    if (s) Object.assign(plan.perProject[project], { storageMB: Math.round(s.currentDiskStorageInMB), quotaMB: Math.round(s.diskStorageThresholdInMB) });
  } catch { /* optional */ }
  plan.status = 'ready';
  plan.progress = undefined;
  plan.finishedAt = new Date().toISOString();
  save();
  return plan;
}

// ─── Verification of an id-list job ──────────────────────────────────────────

export interface Verification {
  at: string;
  ok: boolean;
  planned: number;
  /** Planned, there when the job began, gone now. */
  deleted: number;
  /** Planned and still there (with the audit's result when it has one). */
  stillPresent: Array<{ id: number; audit?: string }>;
  /** Planned, but already gone when the job began (someone else deleted them). */
  goneBeforeJob: number[];
  /** Gone now, not planned, inside the id ranges the job worked in: must be empty. */
  unexpectedlyGone: number[];
  /** Listed controls (keep) that are gone: must be empty. */
  controlsGone: number[];
  controlsChecked: number;
  /** Planned ids whose audit row ("deleted" or not) does not match what is gone. */
  auditMismatch: number[];
  rangeReportsBefore: number;
  rangeReportsAfter: number;
}

const snapshotPath = (planId: string) => join(planDir(planId), 'snapshot-before.json');

/** Every report id in the job's ranges, before the first deletion (kept across resumes). */
async function takeSnapshot(plan: PrunePlan): Promise<void> {
  if (existsSync(snapshotPath(plan.planId))) return;
  const ranges: Record<string, number[]> = {};
  for (const u of plan.units) ranges[unitKey(u)] = await idsInRange(u.project, u.loId, u.hiId);
  writeJson(snapshotPath(plan.planId), { at: new Date().toISOString(), ranges });
}

function auditResults(planId: string): Map<number, string> {
  const out = new Map<number, string>();
  let text = '';
  try { text = readFileSync(auditPath(planId), 'utf8'); } catch { return out; }
  // Records, not lines: a quoted test name can hold a line break.
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let first = true;
  const endRow = () => {
    row.push(field);
    field = '';
    if (!first && row.length >= 8) {
      const id = Number(row[0]);
      if (Number.isInteger(id) && row[0] !== '') out.set(id, row[row.length - 2]);
    }
    first = false;
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') endRow();
    else if (ch !== '\r') field += ch;
  }
  if (field || row.length) endRow();
  return out;
}

/** Proves what an id-list job did: every planned report gone, nothing else in its ranges gone, every control still there. */
export async function verifyIdPlan(plan: PrunePlan): Promise<Verification> {
  if (plan.mode !== 'ids' || !plan.onlyIds) throw new Error(`plan ${plan.planId} is not an id-list plan: verification compares a list with the reporter.`);
  const snap = readJson<{ ranges: Record<string, number[]> }>(snapshotPath(plan.planId));
  if (!snap) throw new Error(`plan ${plan.planId} has no snapshot yet: its job has not started.`);
  const planned = new Set(plan.onlyIds);
  const project = plan.projects[0];
  const before = new Set(Object.values(snap.ranges).flat());
  const after = new Set<number>();
  for (const u of plan.units) for (const id of await idsInRange(u.project, u.loId, u.hiId)) after.add(id);
  const gone = new Set([...before].filter((id) => !after.has(id)));
  const audit = auditResults(plan.planId);
  const controls = plan.keepIds;
  const controlsNow = controls.length ? await readReportsById(project, controls, []) : new Map<number, PruneRow>();
  const v: Verification = {
    at: new Date().toISOString(),
    ok: false,
    planned: planned.size,
    deleted: [...planned].filter((id) => gone.has(id)).length,
    stillPresent: [...planned].filter((id) => after.has(id)).map((id) => ({ id, ...(audit.get(id) ? { audit: audit.get(id) } : {}) })),
    goneBeforeJob: [...planned].filter((id) => !before.has(id)),
    unexpectedlyGone: [...gone].filter((id) => !planned.has(id)),
    controlsGone: controls.filter((id) => !controlsNow.has(id)),
    controlsChecked: controls.length,
    auditMismatch: [...planned].filter((id) => before.has(id) && (audit.get(id) === 'deleted') !== gone.has(id)),
    rangeReportsBefore: before.size,
    rangeReportsAfter: after.size,
  };
  // A listed report someone else deleted before the job began is gone as asked: it is named, not a failure.
  v.ok = v.deleted + v.goneBeforeJob.length === v.planned && !v.stillPresent.length && !v.unexpectedlyGone.length && !v.controlsGone.length && !v.auditMismatch.length;
  return v;
}

/** Every report of a unit (paged, oldest id first), as PruneRows with the keys the spec reads. */
export async function listUnitRecords(
  u: { project: string; loId: number; hiId: number },
  extraKeys: string[],
  extraFilter: Array<{ property: string; operator: string; value: string }> = [],
): Promise<PruneRow[]> {
  const keys = [...new Set(['user', 'digitalai:user', ...extraKeys])];
  const rows: PruneRow[] = [];
  for (let page = 1; ; page++) {
    const res = await listTests({
      limit: 500, page, returnTotalCount: false, keys,
      sort: [{ property: 'test_id', descending: false }],
      filter: [
        { property: 'test_id', operator: '>=', value: u.loId as unknown as string },
        { property: 'test_id', operator: '<', value: u.hiId as unknown as string },
        ...extraFilter,
      ],
    } as Parameters<typeof listTests>[0], undefined, u.project);
    const data = (res.data ?? []) as unknown as Array<Record<string, unknown>>;
    for (const r of data) rows.push(recordRow(u.project, r));
    if (data.length < 500) break;
  }
  return rows;
}

export function recordRow(project: string, r: Record<string, unknown>): PruneRow {
  const t = Date.parse(String(r.start_time ?? ''));
  return {
    project, name: String(r.name ?? ''), status: String(r.status ?? ''), day: Number.isFinite(t) ? utcDay(t) : '', user: (r.user as string | null) ?? null,
    values: r, count: 1, id: Number(r.test_id), t: Number.isFinite(t) ? t : 0, bytes: Number(r.attachments_size ?? 0) || 0,
  };
}

// ─── Jobs ────────────────────────────────────────────────────────────────────

export type JobStatus = 'running' | 'paused' | 'completed' | 'interrupted' | 'cancelled' | 'failed';
export interface JobCounts { deleted: number; skippedProtected: number; skippedNew: number; skippedGone: number; skippedTransaction: number; failed: number; bytesFreed: number }
const emptyJobCounts = (): JobCounts => ({ deleted: 0, skippedProtected: 0, skippedNew: 0, skippedGone: 0, skippedTransaction: 0, failed: 0, bytesFreed: 0 });

export interface JobOptions { chunkSize: number; pauseMs: number; maxDeletes?: number; projects?: string[]; requestTimeoutMs?: number }
export interface PruneJob {
  planId: string;
  status: JobStatus;
  runner: 'server' | 'terminal';
  pid: number;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  options: JobOptions;
  doneUnits: string[];
  currentUnit?: string;
  counts: JobCounts;
  perProject: Record<string, JobCounts>;
  /** Milliseconds spent running (not paused), for the rate. */
  activeMs: number;
  errors: Array<{ at: string; unit?: string; message: string }>;
  stopReason?: string;
  storageBefore?: Record<string, number>;
  storageAfter?: Record<string, number>;
  runs: number;
  /** counts.deleted when this run began: maxDeletes counts this run's deletions. */
  deletedAtRunStart?: number;
  /** Id-list plans: what the reporter shows after the job. */
  verification?: Verification;
}

export const unitKey = (u: { project: string; month: string }) => `${u.project}__${u.month}`;
const safeFile = (s: string) => s.replace(/[^\w.-]+/g, '_');
const jobPath = (planId: string) => join(planDir(planId), 'job.json');
const controlPath = (planId: string) => join(planDir(planId), 'control.json');
export const auditPath = (planId: string) => join(planDir(planId), 'audit.csv');

const live = new Map<string, Promise<PruneJob>>();

const pidAlive = (pid: number) => {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};

/** The job of a plan as saved; a running job whose process is gone is reported (and saved) as interrupted. */
export function readJob(planId: string): PruneJob | undefined {
  const j = readJson<PruneJob>(jobPath(planId));
  if (!j) return undefined;
  if ((j.status === 'running' || j.status === 'paused') && (!pidAlive(j.pid) || (j.pid === process.pid && !live.has(planId)))) {
    j.status = 'interrupted';
    j.stopReason = j.stopReason ?? 'the process running it stopped (the client closed, or the server restarted): start it again with the same planId and confirm to resume from its checkpoint';
    try { writeJson(jobPath(planId), j); } catch { /* read-only is fine */ }
  }
  return j;
}

export function writeControl(planId: string, action: 'pause' | 'resume' | 'cancel'): void {
  writeJson(controlPath(planId), { action, at: new Date().toISOString() });
}

export const confirmString = (plan: PrunePlan) => `DELETE ${plan.totals.delete} REPORTS`;
export const PLAN_MAX_AGE_HOURS = () => Number(process.env.MCP_PRUNE_PLAN_MAX_AGE_HOURS ?? 72);

const lockPath = (cloud: string) => join(pruneRoot(), `lock-${createHash('sha1').update(cloud).digest('hex').slice(0, 12)}.json`);

/** Why this plan cannot run now, or undefined. */
export async function startProblem(plan: PrunePlan, a: { confirm: string; allowStalePlan?: boolean; projects?: string[]; acceptDisagreements?: boolean }): Promise<string | undefined> {
  if (plan.status !== 'ready') return `plan ${plan.planId} is ${plan.status}${plan.error ? `: ${plan.error}` : ''}.`;
  if (plan.check?.disagree.length && !a.acceptDisagreements) {
    return `the list and the rules disagree on ${plan.check.disagree.length} report(s) (get_test_report_prune_status shows them): resolve that first, or pass acceptDisagreements: true to delete the list as it is. Nothing was deleted.`;
  }
  if (plan.mode === 'ids' && !plan.totals.delete) return 'the list leaves nothing to delete (every id is missing, protected or kept).';
  if (a.confirm !== confirmString(plan)) return `confirm must be exactly "${confirmString(plan)}" (the plan's total). Nothing was deleted.`;
  const ageH = (Date.now() - Date.parse(plan.createdAt)) / 3_600_000;
  if (ageH > PLAN_MAX_AGE_HOURS() && !a.allowStalePlan) {
    return `plan ${plan.planId} is ${Math.round(ageH)} hours old (more than ${PLAN_MAX_AGE_HOURS()}): make a new plan, or pass allowStalePlan: true. Nothing was deleted.`;
  }
  if (hostOf(getActiveUrl()) !== plan.cloud) return `the plan was made on ${plan.cloud}; the active profile is on ${hostOf(getActiveUrl())}. Switch to a profile on ${plan.cloud}. Nothing was deleted.`;
  const unknown = (a.projects ?? []).filter((p) => !plan.projects.includes(p));
  if (unknown.length) return `projects ${unknown.join(', ')} are not in the plan (it covers ${plan.projects.join(', ')}).`;
  for (const p of a.projects?.length ? a.projects : plan.projects) {
    if (!(plan.perProject[p]?.delete)) continue;
    const refused = await checkDeleteAllowed(p);
    if (refused) return `${p}: ${refused}`;
  }
  const lock = readJson<{ pid: number; planId: string }>(lockPath(plan.cloud));
  if (lock && pidAlive(lock.pid) && (lock.planId !== plan.planId || live.has(lock.planId) || lock.pid !== process.pid)) {
    const other = readJob(lock.planId);
    if (other && (other.status === 'running' || other.status === 'paused')) {
      return `a prune job is already running on ${plan.cloud} (plan ${lock.planId}, ${other.runner}, process ${lock.pid}): one job per cloud at a time. Pause or cancel it first.`;
    }
  }
  const job = readJob(plan.planId);
  if (job?.status === 'completed') return `plan ${plan.planId} has already been run to the end. Make a new plan to delete more.`;
  return undefined;
}

export interface EngineHooks {
  runner: 'server' | 'terminal';
  onProgress?: (job: PruneJob, line: string) => void;
  /** Tests: a clock and a sleep that do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

/** Starts (or resumes) the job of a plan. The promise settles when it stops for any reason. */
export function startJob(plan: PrunePlan, options: JobOptions, hooks: EngineHooks): Promise<PruneJob> {
  const prior = readJob(plan.planId);
  const now = new Date().toISOString();
  const job: PruneJob = prior && prior.status !== 'completed'
    ? { ...prior, status: 'running', runner: hooks.runner, pid: process.pid, updatedAt: now, options, stopReason: undefined, finishedAt: undefined, runs: (prior.runs ?? 1) + 1, deletedAtRunStart: prior.counts.deleted }
    : { planId: plan.planId, status: 'running', runner: hooks.runner, pid: process.pid, startedAt: now, updatedAt: now, options, doneUnits: [], counts: emptyJobCounts(), perProject: {}, activeMs: 0, errors: [], runs: 1, deletedAtRunStart: 0 };
  mkdirSync(join(planDir(plan.planId), 'units'), { recursive: true });
  writeJson(lockPath(plan.cloud), { pid: process.pid, planId: plan.planId, at: now });
  try { rmSync(controlPath(plan.planId), { force: true }); } catch { /* none */ }
  writeJson(jobPath(plan.planId), job);
  if (!existsSync(auditPath(plan.planId))) writeFileSync(auditPath(plan.planId), 'reportId,project,testName,month,status,ruleSet,result,timestamp\n');
  const run = runJob(plan, job, hooks).finally(() => {
    live.delete(plan.planId);
    const lock = readJson<{ pid: number; planId: string }>(lockPath(plan.cloud));
    if (lock?.pid === process.pid && lock.planId === plan.planId) rmSync(lockPath(plan.cloud), { force: true });
  });
  live.set(plan.planId, run);
  return run;
}

/** A failure that stops the whole job (a permission refusal): retrying or moving on cannot help. */
class BlockingError extends Error {}
const TRANSIENT = /\[(429|5\d\d|unknown)\]|timeout|ECONNRESET|ETIMEDOUT|socket hang up|EAI_AGAIN|ENOTFOUND/i;
const TRANSACTION = /TransientPropertyValueException|TestTransactionServer/;
const csv = (v: unknown) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

async function runJob(plan: PrunePlan, job: PruneJob, hooks: EngineHooks): Promise<PruneJob> {
  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const spec = plan.spec;
  const extraKeys = keysRead(spec);
  const ctx = { planDay: plan.planDay, keepIds: new Set(plan.keepIds) };
  const save = () => { job.updatedAt = new Date().toISOString(); writeJson(jobPath(plan.planId), job); };
  let activeSince = Date.now();
  const tickActive = () => { job.activeMs += Date.now() - activeSince; activeSince = Date.now(); };
  const note = (line: string) => hooks.onProgress?.(job, line);
  const error = (message: string, unit?: string) => {
    job.errors.push({ at: new Date().toISOString(), ...(unit ? { unit } : {}), message: message.slice(0, 400) });
    if (job.errors.length > 30) job.errors.splice(0, job.errors.length - 30);
  };
  const audit = (rows: Array<{ row: PruneRow; month: string; rule: string; result: string }>) => {
    if (!rows.length) return;
    const at = new Date().toISOString();
    appendFileSync(auditPath(plan.planId), rows.map(({ row, month, rule, result }) => [row.id, row.project, row.name, month, row.status, rule, result, at].map(csv).join(',')).join('\n') + '\n');
  };
  const bump = (project: string, k: keyof JobCounts, n: number) => {
    job.counts[k] += n;
    (job.perProject[project] ??= emptyJobCounts())[k] += n;
  };
  const ruleLabel = (i: number) => (i < 0 ? '' : spec.rules[i]?.name ?? `rule ${i + 1}`);
  const timeoutMs = job.options.requestTimeoutMs ?? 60_000;
  // maxDeletes counts this run's deletions, not the job's.
  const deletedBefore = job.deletedAtRunStart ?? job.counts.deleted;

  /** pause / cancel from the tools or another process; true = stop now. */
  const checkControl = async (): Promise<boolean> => {
    for (;;) {
      const c = readJson<{ action: string }>(controlPath(plan.planId));
      if (c?.action === 'cancel') { job.status = 'cancelled'; job.stopReason = 'cancelled: stopped after the chunk in flight; the checkpoint is kept, and starting the plan again resumes it'; return true; }
      if (c?.action !== 'pause') {
        if (job.status === 'paused') { job.status = 'running'; activeSince = Date.now(); save(); note('resumed'); }
        return false;
      }
      if (job.status !== 'paused') { tickActive(); job.status = 'paused'; save(); note('paused'); }
      await sleep(1000);
    }
  };

  /** The chunk's reports as they are now: the ids that still exist, with their current values. */
  const current = async (project: string, ids: number[]): Promise<Map<number, PruneRow>> => {
    const lo = Math.min(...ids), hi = Math.max(...ids) + 1;
    const rows = await listUnitRecords({ project, loId: lo, hiId: hi }, extraKeys);
    const want = new Set(ids);
    return new Map(rows.filter((r) => want.has(r.id!)).map((r) => [r.id!, r]));
  };

  /** Deletes ids: retries, then halves; a report holding a performance transaction is found by halving and kept. */
  const deleteIds = async (project: string, ids: number[]): Promise<{ deleted: number[]; transaction: number[]; failed: number[] }> => {
    const out = { deleted: [] as number[], transaction: [] as number[], failed: [] as number[] };
    let pending = ids;
    for (let attempt = 0; pending.length; attempt++) {
      try {
        await deleteTests(pending, undefined, project, { timeoutMs });
        out.deleted.push(...pending);
        return out;
      } catch (e) {
        const msg = (e as Error).message;
        if (TRANSACTION.test(msg)) {
          if (pending.length === 1) { out.transaction.push(...pending); return out; }
          const half = Math.ceil(pending.length / 2);
          for (const part of [pending.slice(0, half), pending.slice(half)]) {
            const r = await deleteIds(project, part);
            out.deleted.push(...r.deleted); out.transaction.push(...r.transaction); out.failed.push(...r.failed);
          }
          return out;
        }
        if (!TRANSIENT.test(msg)) throw new BlockingError(msg);
        // A request that timed out may have deleted some or all: retry only what is still there.
        try {
          const still = await current(project, pending);
          const gone = pending.filter((id) => !still.has(id));
          out.deleted.push(...gone);
          pending = pending.filter((id) => still.has(id));
          if (!pending.length) return out;
        } catch { /* the read failed too: retry as it was */ }
        if (attempt < 5) {
          const backoff = Math.min(30_000, 1000 * 2 ** attempt);
          await sleep(backoff + Math.floor(Math.random() * backoff * 0.5));
          continue;
        }
        if (pending.length > 25) {
          error(`a chunk of ${pending.length} failed 6 times (${msg.slice(0, 120)}): trying it in halves`);
          const half = Math.ceil(pending.length / 2);
          for (const part of [pending.slice(0, half), pending.slice(half)]) {
            const r = await deleteIds(project, part);
            out.deleted.push(...r.deleted); out.transaction.push(...r.transaction); out.failed.push(...r.failed);
          }
          return out;
        }
        error(`${pending.length} report(s) could not be deleted after retries: ${msg.slice(0, 160)}`);
        out.failed.push(...pending);
        return out;
      }
    }
    return out;
  };

  try {
    if (!job.storageBefore) {
      try {
        const st = await getReporterProjects();
        job.storageBefore = Object.fromEntries(plan.projects.map((p) => [p, Math.round(st.find((s) => s.name === p)?.currentDiskStorageInMB ?? -1)]).filter(([, v]) => (v as number) >= 0));
      } catch { /* optional */ }
    }
    if (plan.mode === 'ids') await takeSnapshot(plan);
    save();
    const scope = job.options.projects?.length ? new Set(job.options.projects) : undefined;
    const units = plan.units.filter((u) => (!scope || scope.has(u.project)) && u.counts.delete > 0 && !job.doneUnits.includes(unitKey(u)));
    for (const u of units) {
      if (await checkControl()) break;
      const key = unitKey(u);
      job.currentUnit = key;
      save();
      note(`${u.project} ${u.month}: reading its ${u.total} reports`);
      const rows = await listUnitRecords(u, extraKeys);
      const maxId = plan.maxTestId[u.project] ?? Infinity;
      const inPlan = rows.filter((r) => r.id! <= maxId);
      const only = plan.mode === 'ids' ? new Set(plan.onlyIds ?? []) : undefined;
      const toDelete: Array<[PruneRow, { decision: Decision; rule: number }]> = only
        // An id-list plan deletes listed reports only, and never a protected or kept one.
        ? inPlan.filter((r) => only.has(r.id!) && !ctx.keepIds.has(r.id!) && !(spec.protect ?? []).some((cnd) => condHolds(r, cnd))).map((r) => [r, { decision: 'delete', rule: -1 }])
        : [...selectRecords(inPlan, spec, ctx).decisions].filter(([, d]) => d.decision === 'delete');
      if (toDelete.length > u.counts.delete) {
        error(`the unit now selects ${toDelete.length} reports to delete where the plan counted ${u.counts.delete}: left untouched (make a new plan)`, key);
        job.doneUnits.push(key);
        save();
        continue;
      }
      writeFileSync(join(planDir(plan.planId), 'units', `${safeFile(key)}.csv`), 'reportId,testName,status,ruleSet\n' + toDelete.map(([r, d]) => [r.id, r.name, r.status, ruleLabel(d.rule)].map(csv).join(',')).join('\n') + '\n');
      const byId = new Map(toDelete.map(([r, d]) => [r.id!, { row: r, rule: ruleLabel(d.rule) }]));
      // Id order: each chunk then covers a narrow id range, which is what the re-read before it lists.
      const ids = [...byId.keys()].sort((a, b) => a - b);
      let stopped = false;
      for (let i = 0; i < ids.length;) {
        if (await checkControl()) { stopped = true; break; }
        const cap = job.options.maxDeletes != null ? job.options.maxDeletes - (job.counts.deleted - deletedBefore) : Infinity;
        if (cap <= 0) { job.stopReason = `stopped at maxDeletes (${job.options.maxDeletes}): start the plan again without it (or with a higher one) to go on`; stopped = true; break; }
        const chunk = ids.slice(i, i + Math.min(job.options.chunkSize, cap));
        i += chunk.length;
        // Re-check every report of the chunk as it is now.
        const now = await current(u.project, chunk);
        const go: number[] = [];
        const skipped: Array<{ row: PruneRow; month: string; rule: string; result: string }> = [];
        for (const id of chunk) {
          const was = byId.get(id)!;
          const cur = now.get(id);
          if (!cur) { skipped.push({ ...was, month: u.month, result: 'skippedGone' }); bump(u.project, 'skippedGone', 1); continue; }
          if (id > maxId) { skipped.push({ row: cur, month: u.month, rule: was.rule, result: 'skippedNew' }); bump(u.project, 'skippedNew', 1); continue; }
          if ((spec.protect ?? []).some((c) => condHolds(cur, c))) { skipped.push({ row: cur, month: u.month, rule: was.rule, result: 'skippedProtected' }); bump(u.project, 'skippedProtected', 1); continue; }
          go.push(id);
        }
        audit(skipped);
        if (go.length) {
          const r = await deleteIds(u.project, go);
          const rowOf = (id: number) => ({ row: now.get(id)!, month: u.month, rule: byId.get(id)!.rule });
          audit([...r.deleted.map((id) => ({ ...rowOf(id), result: 'deleted' })), ...r.transaction.map((id) => ({ ...rowOf(id), result: 'skippedTransaction' })), ...r.failed.map((id) => ({ ...rowOf(id), result: 'failed' }))]);
          bump(u.project, 'deleted', r.deleted.length);
          bump(u.project, 'skippedTransaction', r.transaction.length);
          bump(u.project, 'failed', r.failed.length);
          bump(u.project, 'bytesFreed', r.deleted.reduce((s, id) => s + (now.get(id)?.bytes ?? 0), 0));
        }
        tickActive();
        save();
        note(`${u.project} ${u.month}: ${Math.min(i, ids.length)} of ${ids.length} done (${job.counts.deleted} deleted in all)`);
        if (job.options.pauseMs > 0 && i < ids.length) await sleep(job.options.pauseMs);
      }
      if (stopped) break;
      job.doneUnits.push(key);
      job.currentUnit = undefined;
      save();
    }
    tickActive();
    if (job.status === 'running') {
      const left = units.filter((u) => !job.doneUnits.includes(unitKey(u))).length;
      job.status = left ? 'interrupted' : 'completed';
      if (left && !job.stopReason) job.stopReason = `${left} unit(s) left`;
    }
  } catch (e) {
    tickActive();
    const msg = (e as Error).message;
    job.status = 'failed';
    job.stopReason = e instanceof BlockingError ? `the platform refused a delete: ${msg.slice(0, 300)}` : `stopped by an error: ${msg.slice(0, 300)}`;
    error(job.stopReason, job.currentUnit);
    if (isDebugMode()) {
      try {
        saveNote({ category: 'error', title: 'Report prune job stopped', intent: `Run retention plan ${plan.planId}`, whatHappened: job.stopReason, resolved: false, tools: ['start_test_report_prune'] });
      } catch { /* a note is best effort */ }
    }
  }
  if (plan.mode === 'ids' && job.status === 'completed') {
    try { job.verification = await verifyIdPlan(plan); } catch (e) { error(`verification failed to run: ${(e as Error).message}`); }
  }
  if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'failed' || job.status === 'interrupted') {
    try {
      const st = await getReporterProjects();
      job.storageAfter = Object.fromEntries(plan.projects.map((p) => [p, Math.round(st.find((s) => s.name === p)?.currentDiskStorageInMB ?? -1)]).filter(([, v]) => (v as number) >= 0));
    } catch { /* optional */ }
    job.finishedAt = new Date().toISOString();
  }
  save();
  note(`job ${job.status}${job.stopReason ? `: ${job.stopReason}` : ''}`);
  return job;
}

export const isLive = (planId: string) => live.has(planId);

/** Plans saved on this machine, newest first (for the status tool and `setup prune list`). */
export function listPlans(): Array<{ planId: string; createdAt: string; status: string; cloud: string; toDelete: number; job?: JobStatus }> {
  let names: string[] = [];
  try { names = readdirSync(pruneRoot()).filter((n) => ID_RE.test(n)); } catch { return []; }
  return names.map((id) => {
    const p = readPlan(id);
    const j = readJob(id);
    return p ? { planId: id, createdAt: p.createdAt, status: p.status, cloud: p.cloud, toDelete: p.totals.delete, ...(j ? { job: j.status } : {}) } : undefined;
  }).filter((x): x is NonNullable<typeof x> => !!x).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Progress for the status tool: rate, what is left, time left. */
export function progressOf(plan: PrunePlan, job: PruneJob): { scopeToDelete: number; handled: number; ratePerMinute: number | null; etaMinutes: number | null } {
  const scope = job.options.projects?.length ? new Set(job.options.projects) : undefined;
  const scopeToDelete = plan.units.filter((u) => !scope || scope.has(u.project)).reduce((s, u) => s + u.counts.delete, 0);
  const c = job.counts;
  const handled = c.deleted + c.skippedProtected + c.skippedNew + c.skippedGone + c.skippedTransaction + c.failed;
  const minutes = job.activeMs / 60_000;
  const ratePerMinute = minutes > 0.05 ? Math.round(c.deleted / minutes) : null;
  const cap = job.options.maxDeletes != null ? Math.max(0, job.options.maxDeletes - (c.deleted - (job.deletedAtRunStart ?? 0))) : Infinity;
  const left = Math.min(cap, Math.max(0, scopeToDelete - handled));
  return { scopeToDelete, handled, ratePerMinute, etaMinutes: ratePerMinute ? Math.round(left / ratePerMinute) : null };
}
