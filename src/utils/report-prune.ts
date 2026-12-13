/**
 * Report retention ("prune") rules: which test reports a retention plan keeps and which it deletes. Pure: no network.
 *
 * The same rules are applied two ways that must agree:
 *  - to COUNTS (grouped reporter rows: one row per test name, day, status and the keys the rules read), when a plan is
 *    made: exact totals in seconds without listing a single id (`planCounts`);
 *  - to RECORDS (one per report), when the job deletes a unit (`selectRecords`): the ids it deletes.
 * Sampling keeps a NUMBER per group that depends only on the group's size and its statuses, so both give the same counts.
 *
 * Nothing is protected by default. What must never be deleted is the caller's to say (`protect`: conditions on any report
 * key, e.g. status = Healed, or a Root Cause Analysis result), with `keep` (ids, test-name patterns) and the rules
 * (action keepAll). Reports a rule does not reach are KEPT, and reports newer than the plan are never deleted.
 */
import { testFamily } from './report-recipes.js';

export type CondOp = 'is' | 'isNot' | 'in' | 'notIn' | 'glob' | 'regex' | 'exists' | 'missing';

/** A condition on one report key: status, name, user, project, a column such as rca.status or device.os. */
export interface PruneCond {
  key: string;
  /** Default: `is` when a value is given, else `exists`. */
  op?: CondOp;
  value?: string | string[];
}

export interface PruneRule {
  /** Shown in the plan and the audit log; default "rule <n>". */
  name?: string;
  /** All given parts must match; a rule with no match takes every report (a default at the end). */
  match?: {
    project?: string | string[];
    /** The report's user, or for web runs digitalai:user. Glob (* ?) or /regex/. */
    user?: string | string[];
    /** The test name as stored. Glob (* ?) or /regex/. */
    testName?: string | string[];
    status?: string | string[];
    keys?: PruneCond[];
  };
  /** sample (default): keep samplePerGroup per group of the sampled age band; keepAll; deleteAll (protection still applies). */
  action?: 'sample' | 'keepAll' | 'deleteAll';
  /** Reports at least this many days old (UTC days before the plan's day) are deleted, not sampled. Default 0 = none (an age cut-off only when asked). */
  deleteOlderThanDays?: number;
  /** Reports fewer than this many days old are kept, all of them. Default 0. */
  keepAllNewerThanDays?: number;
  /** Reports kept per group in the sampled band. Default 10. */
  samplePerGroup?: number;
  /** Default ["project","name","month"]. Also day, week, year, status, user, or any report key. */
  groupBy?: string[];
  sampleOrder?: 'newest' | 'oldest' | 'spread';
  /** Keep at least this many of a status in each group (when the group has them), within or above samplePerGroup. */
  keepAtLeast?: Record<string, number>;
}

export interface PruneSpec {
  rules: PruneRule[];
  /** Reports matching ANY of these are never deleted, whatever the rules say. */
  protect?: PruneCond[];
  /** Never deleted either: these ids, and tests whose name matches one of these patterns. */
  keep?: { ids?: number[]; testNames?: string[] };
  /** Group test names with run ids, dates and device serials taken off (default true). */
  normalizeTestNames?: boolean;
}

export const DEFAULTS = { deleteOlderThanDays: 0, keepAllNewerThanDays: 0, samplePerGroup: 10, groupBy: ['project', 'name', 'month'], sampleOrder: 'newest' as const };

/** A report, or a grouped row standing for `count` reports with the same values. */
export interface PruneRow {
  project: string;
  name: string;
  status: string;
  /** UTC day of start_time, YYYY-MM-DD. */
  day: string;
  user?: string | null;
  values: Record<string, unknown>;
  count: number;
  /** Records only. */
  id?: number;
  t?: number;
  bytes?: number;
}

export type Decision = 'protected' | 'keepList' | 'unmatched' | 'recent' | 'keptByRule' | 'keptBySample' | 'delete';
export const DECISIONS: Decision[] = ['protected', 'keepList', 'unmatched', 'recent', 'keptByRule', 'keptBySample', 'delete'];

// ─── Matching ────────────────────────────────────────────────────────────────

const regexCache = new Map<string, RegExp>();
/** A glob (* and ?, whole value, letter case ignored) or a /regex/flags pattern. */
export function patternRegex(p: string): RegExp {
  let re = regexCache.get(p);
  if (re) return re;
  const m = /^\/(.+)\/([a-z]*)$/.exec(p);
  re = m ? new RegExp(m[1], m[2]) : new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  regexCache.set(p, re);
  return re;
}
export const matchesAny = (value: unknown, patterns: string | string[] | undefined): boolean =>
  !patterns || (Array.isArray(patterns) ? patterns : [patterns]).some((p) => value != null && patternRegex(p).test(String(value)));

const list = (v: string | string[] | undefined) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const eq = (a: unknown, b: string) => a != null && String(a).toLowerCase() === b.toLowerCase();

/** A key's value on a row: the built-in fields first, else the row's columns. */
export function valueOf(row: PruneRow, key: string): unknown {
  switch (key) {
    case 'project': return row.project;
    case 'name': case 'testName': return row.name;
    case 'status': return row.status;
    case 'user': return row.user ?? row.values['digitalai:user'] ?? null;
    case 'date': case 'day': return row.day;
    case 'month': return row.day.slice(0, 7);
    case 'year': return row.day.slice(0, 4);
    case 'week': return isoWeek(row.day);
    default: return row.values[key] ?? null;
  }
}

export function condHolds(row: PruneRow, c: PruneCond): boolean {
  const v = valueOf(row, c.key);
  const op: CondOp = c.op ?? (c.value === undefined ? 'exists' : Array.isArray(c.value) ? 'in' : 'is');
  const present = v != null && String(v) !== '';
  switch (op) {
    case 'exists': return present;
    case 'missing': return !present;
    case 'is': return list(c.value).some((x) => eq(v, x));
    case 'in': return list(c.value).some((x) => eq(v, x));
    case 'isNot': return !list(c.value).some((x) => eq(v, x));
    case 'notIn': return !list(c.value).some((x) => eq(v, x));
    case 'glob': case 'regex': return present && matchesAny(v, list(c.value).map((x) => (op === 'regex' && !x.startsWith('/') ? `/${x}/` : x)));
  }
}

/** The index of the first rule whose match holds, or -1 (the report is kept: no rule reaches it). */
export function ruleIndexFor(row: PruneRow, rules: PruneRule[]): number {
  return rules.findIndex((r) => {
    const m = r.match ?? {};
    if (m.project && !matchesAny(row.project, m.project)) return false;
    if (m.user && !matchesAny(valueOf(row, 'user'), m.user)) return false;
    if (m.testName && !matchesAny(row.name, m.testName)) return false;
    if (m.status && !list(m.status).some((s) => eq(row.status, s))) return false;
    if (m.keys && !m.keys.every((c) => condHolds(row, c))) return false;
    return true;
  });
}

/** Every report key the spec reads, beyond name, status, day and user: the grouped query must return them. */
export function keysRead(spec: PruneSpec): string[] {
  const builtin = new Set(['project', 'name', 'testName', 'status', 'user', 'date', 'day', 'month', 'year', 'week']);
  const keys = new Set<string>();
  for (const c of spec.protect ?? []) keys.add(c.key);
  for (const r of spec.rules) {
    for (const c of r.match?.keys ?? []) keys.add(c.key);
    for (const g of r.groupBy ?? []) keys.add(g);
  }
  return [...keys].filter((k) => !builtin.has(k));
}

// ─── Days ────────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
export const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
/** Whole UTC days from `day` to `planDay` (0 = the plan's own day). */
export const ageDays = (day: string, planDay: string) => Math.round((Date.parse(`${planDay}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / DAY_MS);
export function isoWeek(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  const wd = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - wd + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((d.getTime() - firstThursday.getTime()) / DAY_MS - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

// ─── Deciding ────────────────────────────────────────────────────────────────

export interface PruneContext {
  planDay: string;
  keepIds?: Set<number>;
}

/** What happens to a report before sampling: a final decision, or "sample" with the group it is sampled in. */
export function preDecide(row: PruneRow, spec: PruneSpec, ctx: PruneContext): { decision: Decision; rule: number } | { decision: 'sample'; rule: number } {
  if ((spec.protect ?? []).some((c) => condHolds(row, c))) return { decision: 'protected', rule: -1 };
  const keepNames = spec.keep?.testNames ?? [];
  if ((row.id != null && ctx.keepIds?.has(row.id)) || (keepNames.length > 0 && matchesAny(row.name, keepNames))) {
    return { decision: 'keepList', rule: -1 };
  }
  const rule = ruleIndexFor(row, spec.rules);
  if (rule < 0) return { decision: 'unmatched', rule };
  const r = spec.rules[rule];
  const action = r.action ?? 'sample';
  if (action === 'keepAll') return { decision: 'keptByRule', rule };
  const age = ageDays(row.day, ctx.planDay);
  if (age < (r.keepAllNewerThanDays ?? DEFAULTS.keepAllNewerThanDays)) return { decision: 'recent', rule };
  if (action === 'deleteAll') return { decision: 'delete', rule };
  const older = r.deleteOlderThanDays ?? DEFAULTS.deleteOlderThanDays;
  if (older > 0 && age >= older) return { decision: 'delete', rule };
  return { decision: 'sample', rule };
}

/** The group a sampled report belongs to (rule index first: groups never mix rules). */
export function groupKey(row: PruneRow, rule: number, spec: PruneSpec): string {
  const by = spec.rules[rule].groupBy ?? DEFAULTS.groupBy;
  const normalize = spec.normalizeTestNames !== false;
  return [String(rule), ...by.map((g) => (g === 'name' || g === 'testName' ? (normalize ? testFamily(row.name) : row.name) : String(valueOf(row, g) ?? '')))].join('\u0001');
}

/** How many of a group are kept: the status quotas first (as far as the group has them), then up to samplePerGroup. */
export function keptInGroup(byStatus: Map<string, number>, r: PruneRule): number {
  const total = [...byStatus.values()].reduce((a, b) => a + b, 0);
  const quota = quotaPicks(byStatus, r);
  const slots = Math.max(0, (r.samplePerGroup ?? DEFAULTS.samplePerGroup) - quota);
  return quota + Math.min(slots, total - quota);
}
function quotaPicks(byStatus: Map<string, number>, r: PruneRule): number {
  let n = 0;
  for (const [s, q] of Object.entries(r.keepAtLeast ?? {})) {
    const have = [...byStatus].filter(([k]) => eq(k, s)).reduce((a, [, c]) => a + c, 0);
    n += Math.min(Math.max(0, q), have);
  }
  return n;
}

/** Evenly spaced picks from an ordered list (first and last included). */
function spread<T>(items: T[], k: number): T[] {
  if (k >= items.length) return [...items];
  if (k <= 0) return [];
  if (k === 1) return [items[Math.floor((items.length - 1) / 2)]];
  const out: T[] = [];
  const used = new Set<number>();
  for (let i = 0; i < k; i++) {
    let idx = Math.round((i * (items.length - 1)) / (k - 1));
    while (used.has(idx)) idx++;
    used.add(idx); out.push(items[idx]);
  }
  return out;
}

/** The reports of one group that are kept, by the rule's order. Deterministic: ordered by start time, then id. */
export function pickSample(group: PruneRow[], r: PruneRule): Set<PruneRow> {
  const asc = [...group].sort((a, b) => (a.t ?? 0) - (b.t ?? 0) || (a.id ?? 0) - (b.id ?? 0));
  const order = r.sampleOrder ?? DEFAULTS.sampleOrder;
  const take = (items: PruneRow[], k: number) => (order === 'spread' ? spread(items, k) : (order === 'newest' ? [...items].reverse() : items).slice(0, Math.max(0, k)));
  const kept = new Set<PruneRow>();
  for (const [s, q] of Object.entries(r.keepAtLeast ?? {})) {
    for (const x of take(asc.filter((x) => eq(x.status, s) && !kept.has(x)), q)) kept.add(x);
  }
  const slots = Math.max(0, (r.samplePerGroup ?? DEFAULTS.samplePerGroup) - kept.size);
  for (const x of take(asc.filter((x) => !kept.has(x)), slots)) kept.add(x);
  return kept;
}

export interface Tally { counts: Record<Decision, number>; byRule: Record<string, Record<Decision, number>>; bytes: number }
export const emptyCounts = (): Record<Decision, number> => Object.fromEntries(DECISIONS.map((d) => [d, 0])) as Record<Decision, number>;
const ruleName = (spec: PruneSpec, i: number) => (i < 0 ? '(protect, keep list or no rule)' : spec.rules[i].name ?? `rule ${i + 1}`);

/** A sampled group as the plan counts it (names: the raw test names in it, up to 21). */
export interface PlanGroup { rule: number; byStatus: Map<string, number>; kept: number; total: number; names: Set<string> }

/** Counts for grouped rows: what a plan reports. Exact for the rows given. */
export function planCounts(rows: PruneRow[], spec: PruneSpec, ctx: PruneContext): Tally & { groups: Map<string, PlanGroup> } {
  const counts = emptyCounts();
  const byRule: Tally['byRule'] = {};
  const add = (rule: number, d: Decision, n: number) => {
    counts[d] += n;
    (byRule[ruleName(spec, rule)] ??= emptyCounts())[d] += n;
  };
  const groups = new Map<string, PlanGroup>();
  for (const row of rows) {
    const pre = preDecide(row, spec, ctx);
    if (pre.decision !== 'sample') { add(pre.rule, pre.decision, row.count); continue; }
    const k = groupKey(row, pre.rule, spec);
    const g = groups.get(k) ?? { rule: pre.rule, byStatus: new Map(), kept: 0, total: 0, names: new Set<string>() };
    if (g.names.size <= 20) g.names.add(row.name);
    g.byStatus.set(row.status, (g.byStatus.get(row.status) ?? 0) + row.count);
    g.total += row.count;
    groups.set(k, g);
  }
  for (const g of groups.values()) {
    g.kept = keptInGroup(g.byStatus, spec.rules[g.rule]);
    add(g.rule, 'keptBySample', g.kept);
    add(g.rule, 'delete', g.total - g.kept);
  }
  return { counts, byRule, bytes: 0, groups };
}

/** The decision for every record of one unit: what the job deletes. */
export function selectRecords(rows: PruneRow[], spec: PruneSpec, ctx: PruneContext): { decisions: Map<PruneRow, { decision: Decision; rule: number }>; tally: Tally } {
  const decisions = new Map<PruneRow, { decision: Decision; rule: number }>();
  const groups = new Map<string, { rule: number; rows: PruneRow[] }>();
  for (const row of rows) {
    const pre = preDecide(row, spec, ctx);
    if (pre.decision !== 'sample') { decisions.set(row, pre as { decision: Decision; rule: number }); continue; }
    const k = groupKey(row, pre.rule, spec);
    const g = groups.get(k) ?? { rule: pre.rule, rows: [] };
    g.rows.push(row);
    groups.set(k, g);
  }
  for (const g of groups.values()) {
    const kept = pickSample(g.rows, spec.rules[g.rule]);
    for (const row of g.rows) decisions.set(row, { decision: kept.has(row) ? 'keptBySample' : 'delete', rule: g.rule });
  }
  const tally: Tally = { counts: emptyCounts(), byRule: {}, bytes: 0 };
  for (const [row, d] of decisions) {
    tally.counts[d.decision] += row.count;
    (tally.byRule[ruleName(spec, d.rule)] ??= emptyCounts())[d.decision] += row.count;
    if (d.decision === 'delete') tally.bytes += row.bytes ?? 0;
  }
  return { decisions, tally };
}

/** Checks a spec before any call: names the first problem, or undefined. */
export function specProblem(spec: PruneSpec): string | undefined {
  if (!Array.isArray(spec.rules) || spec.rules.length === 0) return 'rules: give at least one rule (a rule without match takes every report).';
  for (const [i, r] of spec.rules.entries()) {
    const at = `rules[${i}]${r.name ? ` ("${r.name}")` : ''}`;
    for (const [k, v] of [['deleteOlderThanDays', r.deleteOlderThanDays], ['keepAllNewerThanDays', r.keepAllNewerThanDays], ['samplePerGroup', r.samplePerGroup]] as const) {
      if (v != null && (!Number.isInteger(v) || v < 0)) return `${at}.${k}: a whole number, 0 or more.`;
    }
    if ((r.deleteOlderThanDays ?? DEFAULTS.deleteOlderThanDays) > 0 && (r.keepAllNewerThanDays ?? 0) > (r.deleteOlderThanDays ?? DEFAULTS.deleteOlderThanDays)) {
      return `${at}: keepAllNewerThanDays (${r.keepAllNewerThanDays}) is more than deleteOlderThanDays (${r.deleteOlderThanDays ?? DEFAULTS.deleteOlderThanDays}).`;
    }
    for (const [s, q] of Object.entries(r.keepAtLeast ?? {})) if (!Number.isInteger(q) || q < 0) return `${at}.keepAtLeast.${s}: a whole number, 0 or more.`;
    for (const p of [...list(r.match?.project), ...list(r.match?.user), ...list(r.match?.testName)]) {
      try { patternRegex(p); } catch (e) { return `${at}: the pattern ${p} is not a valid regular expression (${(e as Error).message}).`; }
    }
  }
  for (const c of spec.protect ?? []) if (!c.key) return 'protect: every condition needs a key (e.g. {"key":"status","value":"Healed"}).';
  return undefined;
}
