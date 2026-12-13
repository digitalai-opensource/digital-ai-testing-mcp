/**
 * Report retention tools: plan which test reports a set of rules deletes, then run that plan as a background job
 * (also from a terminal: `setup prune run`). Nothing is protected by default: the caller states what must never be
 * deleted in `protect` (a status, a report column that is set, …), and rules say what is sampled or deleted.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  auditPath, confirmString, isLive, listPlans, planDir, progressOf, readJob, readPlan, startJob, startPlan, startProblem,
  waitForPlan, writeControl, readIdListFile, verifyIdPlan, type PruneJob, type PrunePlan, type Verification,
} from '../api/report-prune.js';
import { validateInputPath } from '../utils/path-guard.js';
import type { PruneSpec } from '../utils/report-prune.js';

const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError: true } : {}) });
const n = (x: number) => x.toLocaleString('en-US');

const patterns = z.union([z.string(), z.array(z.string())]);
const cond = z.strictObject({
  key: z.string().min(1).describe('A report column: status, name, user, project, or any key such as rca.status, device.os, a custom digitalai:<key> column'),
  op: z.enum(['is', 'isNot', 'in', 'notIn', 'glob', 'regex', 'exists', 'missing']).optional().describe('Default: is (in for a list; exists without a value). Letter case is ignored.'),
  value: z.union([z.string(), z.array(z.string())]).optional(),
});
const rule = z.strictObject({
  name: z.string().optional().describe('Shown in the plan and the audit file'),
  match: z.strictObject({
    project: patterns.optional(),
    user: patterns.optional(),
    testName: patterns.optional(),
    status: z.union([z.string(), z.array(z.string())]).optional(),
    keys: z.array(cond).optional(),
  }).optional().describe('Every part must hold. Patterns: glob (* ?, whole value, case ignored) or /regex/flags. No match = every report.'),
  action: z.enum(['sample', 'keepAll', 'deleteAll']).optional().describe('Default sample'),
  deleteOlderThanDays: z.number().int().min(0).optional().describe('Delete every report at least this old (default 0 = never by age)'),
  keepAllNewerThanDays: z.number().int().min(0).optional().describe('Keep every report newer than this (default 0)'),
  samplePerGroup: z.number().int().min(0).optional().describe('Reports kept per group in between (default 10)'),
  groupBy: z.array(z.string()).optional().describe('Default ["project","name","month"]; also day, week, year, user, status or any column'),
  sampleOrder: z.enum(['newest', 'oldest', 'spread']).optional().describe('Which reports of a group are kept (default newest)'),
  keepAtLeast: z.record(z.string(), z.number().int().min(0)).optional().describe('Per status, kept first: {"Failed": 3}'),
});

export const PLAN_DESCRIPTION =
  'Plans a clean-up of TEST REPORTS by rules, and saves the plan; deletes nothing. Step 1 of 2: start_test_report_prune runs a plan.\n' +
  'Counts are exact (reporter counts per project and month) and come back in seconds to a few minutes; a large plan keeps ' +
  'running in the background: poll get_test_report_prune_status with the planId.\n' +
  'Each report: protect → keep (ids, test names) → the FIRST rule that matches (no rule = kept) → that rule: keepAllNewerThanDays, ' +
  'deleteOlderThanDays, else keep samplePerGroup per group (project + test name + month by default; run ids, dates and serials are ' +
  'taken off names) and delete the rest. NOTHING is protected unless you say so: ask the user what must never be deleted and put it ' +
  'in protect, e.g. [{"key":"status","value":"Healed"},{"key":"rca.status","op":"exists"}]. Reports created after the plan are never deleted.\n' +
  'Show the user the totals per project and rule and the examples, and agree the rules before step 2.';

export const START_DESCRIPTION =
  'DELETES the test reports a plan selects (plan_test_report_prune), as a background job; cannot be undone. confirm must be exactly ' +
  '"DELETE <the plan\'s delete total> REPORTS" (the plan gives it); call without confirm to see it. Before each chunk the job reads its ' +
  'reports again and skips any that are now protected or gone; a unit that now selects more than the plan counted is left untouched. ' +
  'Every report is written to an audit file. Retries with backoff, smaller chunks when the platform struggles; a report holding a ' +
  'performance transaction cannot be deleted and is skipped. Calling it again with the same planId resumes from the checkpoint. Start ' +
  'small: maxDeletes 1000 on one project, check get_test_report_prune_status, then the rest. chunkSize 500 (max 1000), pauseMs 250 ' +
  'between chunks. One job per cloud. A long run can also go in a terminal: `setup prune run <planId>`.';

function planSummary(p: PrunePlan, full: boolean): string {
  if (p.status === 'planning') {
    return `Plan ${p.planId}: still counting (${p.progress?.step ?? ''} ${p.progress ? `${p.progress.done} of ${p.progress.total}` : ''}). ` +
      'Call get_test_report_prune_status with this planId in a minute.';
  }
  if (p.status === 'failed') return `Plan ${p.planId} failed: ${p.error ?? 'unknown error'}${p.failedProjects?.length ? `\nProjects that failed: ${p.failedProjects.map((f) => `${f.project} (${f.error})`).join('; ')}` : ''}`;
  if (p.mode === 'ids') return idPlanSummary(p);
  const t = p.totals;
  const lines = [
    `Plan ${p.planId} (${p.cloud}, made ${p.createdAt.slice(0, 16).replace('T', ' ')} UTC; deletes nothing yet)`,
    `${n(t.total)} reports in ${p.projects.length} project(s): DELETE ${n(t.delete)}, keep ${n(t.total - t.delete)} ` +
      `(protected ${n(t.protected)}, keep list ${n(t.keepList)}, no rule ${n(t.unmatched)}, recent ${n(t.recent)}, kept by rule ${n(t.keptByRule)}, sampled ${n(t.keptBySample)}).`,
    '',
    'Per project (delete / total; storage now; estimated freed):',
    ...Object.entries(p.perProject).sort((a, b) => b[1].delete - a[1].delete).slice(0, full ? 200 : 15).map(([name, c]) =>
      `- ${name}: ${n(c.delete)} / ${n(c.total)}${c.storageMB != null ? `; ${n(c.storageMB)} MB of ${n(c.quotaMB ?? 0)} MB` : ''}${c.estimatedFreedMB != null ? `; about ${n(c.estimatedFreedMB)} MB` : ''}`),
    ...(Object.keys(p.perProject).length > 15 && !full ? [`… ${Object.keys(p.perProject).length - 15} more (detail: "full")`] : []),
    '',
    'Per rule (delete / kept by sampling):',
    ...Object.entries(p.perRule).map(([r, c]) => `- ${r}: ${n(c.delete)} / ${n(c.keptBySample)}${c.keptByRule ? `; kept by rule ${n(c.keptByRule)}` : ''}${c.recent ? `; recent ${n(c.recent)}` : ''}`),
  ];
  if (p.examples.length) {
    lines.push('', 'Examples (report ids, chosen by the same code the job runs):');
    for (const e of p.examples) lines.push(`- ${e.project} ${e.month}, ${e.rule}, "${e.group}": keeps ${e.kept.join(', ') || 'none'}; deletes ${e.deleted.slice(0, 12).join(', ')}${e.deleted.length > 12 ? ' …' : ''}`);
  }
  if (p.keepIds.length) lines.push('', `${n(p.keepIds.length)} report id(s) on the keep list are applied when the job reads the reports: the delete count can be up to that much lower.`);
  if (p.failedProjects?.length) lines.push('', `Not counted (the plan leaves them alone): ${p.failedProjects.map((f) => `${f.project} (${f.error})`).join('; ')}`);
  lines.push('', `Files: ${planDir(p.planId)}`,
    `To run it: start_test_report_prune planId "${p.planId}" confirm "${confirmString(p)}" — first with maxDeletes 1000 and one project. Only after the user agrees.`);
  return lines.join('\n');
}

const ids = (xs: number[], max = 20) => (xs.length ? `${xs.slice(0, max).join(', ')}${xs.length > max ? ` … (+${xs.length - max})` : ''}` : 'none');

function idPlanSummary(p: PrunePlan): string {
  const l = p.idList!;
  const c = p.check;
  const lines = [
    `Plan ${p.planId}: an id list for project ${p.projects[0]} (${p.cloud}; deletes nothing yet). Source: ${l.source}`,
    ...(l.cloudNote ? [`WARNING: ${l.cloudNote}.`] : []),
    `Listed: ${n(l.deleteListed)} to delete, ${n(l.keepListed)} to keep (controls). Found in the project: ${n(l.found)}; not found: ${n(l.missing.length)} (${ids(l.missing)}).`,
    `To delete: ${n(p.totals.delete)}. Listed for deletion but protected (never deleted): ${n(l.protectedIds.length)} (${ids(l.protectedIds)}). Months: ${l.months.join(', ')}.`,
  ];
  if (!c?.checked) lines.push(`Check: not run (${c?.note ?? 'no rules'}).`);
  else {
    lines.push(`Check against the rules (every report of ${c.months.length} month(s) decided): ${n(c.agree)} of ${n(c.compared)} agree; ${n(c.disagree.length)} differ.`);
    for (const d of c.disagree.slice(0, 15)) lines.push(`- ${d.id}: the list says ${d.theirs}${d.theirRule ? ` (${d.theirRule})` : ''}; the rules say ${d.ours} (${d.ourRule})`);
    if (c.disagree.length > 15) lines.push(`… ${c.disagree.length - 15} more`);
  }
  lines.push('', `Files: ${planDir(p.planId)}`,
    c?.disagree.length
      ? 'The list and the rules differ: resolve that with the list\'s owner before deleting (start_test_report_prune refuses unless acceptDisagreements: true).'
      : `To run it: start_test_report_prune planId "${p.planId}" confirm "${confirmString(p)}". The job snapshots the id ranges first and proves the result at the end. Only after the user agrees.`);
  return lines.join('\n');
}

function verificationText(v: Verification): string[] {
  return [
    `VERIFICATION (${v.at.slice(0, 19).replace('T', ' ')} UTC): ${v.ok ? 'PASSED: every listed report is gone, nothing else in the job\'s id ranges is gone, every control is still there' : 'FAILED'}`,
    `- planned ${n(v.planned)}; deleted ${n(v.deleted)}; still present ${n(v.stillPresent.length)}${v.stillPresent.length ? ` (${v.stillPresent.slice(0, 20).map((s) => `${s.id}${s.audit ? ` ${s.audit}` : ''}`).join(', ')})` : ''}`,
    `- gone but not listed (must be none): ${ids(v.unexpectedlyGone)}`,
    `- controls checked ${n(v.controlsChecked)}; gone (must be none): ${ids(v.controlsGone)}`,
    `- audit rows that disagree with the reporter: ${ids(v.auditMismatch)}`,
    ...(v.goneBeforeJob.length ? [`- already gone before the job began: ${ids(v.goneBeforeJob)}`] : []),
    `- reports in the job's id ranges: ${n(v.rangeReportsBefore)} before, ${n(v.rangeReportsAfter)} after`,
  ];
}

function jobSummary(p: PrunePlan, j: PruneJob): string {
  const c = j.counts;
  const prog = progressOf(p, j);
  const lines = [
    `Job of plan ${p.planId}: ${j.status.toUpperCase()}${j.stopReason ? ` (${j.stopReason})` : ''}; run by the ${j.runner === 'server' ? 'MCP server' : 'terminal'}`,
    `Deleted ${n(c.deleted)} of ${n(prog.scopeToDelete)} selected${j.options.maxDeletes != null ? ` (maxDeletes ${n(j.options.maxDeletes)})` : ''}; ` +
      `skipped: protected ${n(c.skippedProtected)}, gone ${n(c.skippedGone)}, newer than the plan ${n(c.skippedNew)}, holding a performance transaction ${n(c.skippedTransaction)}; failed ${n(c.failed)}.`,
    `Attachments freed about ${n(Math.round(c.bytesFreed / 1_048_576))} MB. ${prog.ratePerMinute != null ? `Rate ${n(prog.ratePerMinute)}/min` : ''}${prog.etaMinutes != null && (j.status === 'running' || j.status === 'paused') ? `, about ${n(prog.etaMinutes)} min left` : ''}`,
    `Units done ${j.doneUnits.length} of ${p.units.filter((u) => u.counts.delete > 0 && (!j.options.projects?.length || j.options.projects.includes(u.project))).length}${j.currentUnit ? `; now ${j.currentUnit.replace('__', ' ')}` : ''}.`,
  ];
  const per = Object.entries(j.perProject);
  if (per.length > 1) lines.push(...per.map(([name, x]) => `- ${name}: deleted ${n(x.deleted)}${x.failed ? `, failed ${n(x.failed)}` : ''}`));
  if (j.storageBefore) {
    lines.push('Storage (MB) before → after: ' + Object.entries(j.storageBefore).map(([k, v]) => `${k} ${n(v)}${j.storageAfter?.[k] != null ? ` → ${n(j.storageAfter[k])}` : ''}`).join('; ') +
      (j.storageAfter ? ' (the platform may take a while to report freed storage)' : ''));
  }
  if (j.errors.length) lines.push('Recent errors:', ...j.errors.slice(-5).map((e) => `- ${e.at.slice(11, 19)} ${e.unit ? `${e.unit.replace('__', ' ')}: ` : ''}${e.message}`));
  if (j.verification) lines.push(...verificationText(j.verification));
  lines.push(`Audit file: ${auditPath(p.planId)}`);
  if (j.status === 'interrupted' || j.status === 'cancelled' || j.status === 'failed') lines.push(`To go on: start_test_report_prune planId "${p.planId}" confirm "${confirmString(p)}" (resumes from the checkpoint).`);
  return lines.join('\n');
}

export function registerReportPruneTools(server: McpServer): void {
  server.tool('plan_test_report_prune', PLAN_DESCRIPTION, {
    projects: z.array(z.union([z.string(), z.number()])).optional().describe('Reporter project names (or reporter ids)'),
    allProjects: z.boolean().optional().describe('Every reporter project the key sees (Cloud Admin)'),
    rules: z.array(rule).optional().describe('First match wins; a report no rule matches is kept. Required unless idsFile is given'),
    idsFile: z.string().optional().describe('A JSON list of report ids from another tool ({project, rules?: [rule…] or {rules, protect}, protect?, reports: [{reportId, decision: delete|keep, rule?}]}): the job deletes exactly those (never a protected one), checks the list against its rules, and proves the result'),
    protect: z.array(cond).optional().describe('Reports that are never deleted, whatever the rules. Ask the user.'),
    keep: z.strictObject({ ids: z.array(z.number().int()).optional(), testNames: z.array(z.string()).optional() }).optional()
      .describe('Reports kept by id, tests kept by name pattern'),
    decisionsFile: z.string().optional().describe('A JSON file {"keep": {"ids": [...], "testNames": [...]}} on the server\'s machine'),
    normalizeTestNames: z.boolean().optional().describe('Take run ids, dates and serials off names when grouping (default true)'),
    examples: z.number().int().min(0).max(10).optional().describe('Example groups to show (default 3)'),
    waitSeconds: z.number().int().min(0).max(110).optional().describe('How long to wait for the counts before answering with the planId (default 40)'),
  }, async (a) => {
    try {
      for (const p of [a.decisionsFile, a.idsFile]) {
        const bad = p ? validateInputPath(p) : null;
        if (bad) return text(bad, true);
      }
      if (!a.idsFile && !a.rules?.length) return text('rules: give at least one rule (or an idsFile).', true);
      const spec: PruneSpec = { rules: a.rules ?? [], protect: a.protect, keep: a.keep, normalizeTestNames: a.normalizeTestNames };
      const idList = a.idsFile ? readIdListFile(a.idsFile) : undefined;
      const { planId } = startPlan({ projects: a.projects, allProjects: a.allProjects, spec, decisionsFile: a.decisionsFile, examples: a.examples, idList });
      const p = await waitForPlan(planId, (a.waitSeconds ?? 40) * 1000);
      return text(p ? planSummary(p, false) : `Plan ${planId} started; poll get_test_report_prune_status.`, p?.status === 'failed');
    } catch (e) {
      return text(`Error: ${(e as Error).message}`, true);
    }
  });

  server.tool('start_test_report_prune', START_DESCRIPTION, {
    planId: z.string().describe('From plan_test_report_prune'),
    confirm: z.string().optional().describe('Exactly "DELETE <total> REPORTS" as the plan states; leave out to see it'),
    maxDeletes: z.number().int().min(1).optional().describe('Stop after this many deletions in this run (a pilot: 1000)'),
    projects: z.array(z.string()).optional().describe('Only these projects of the plan'),
    chunkSize: z.number().int().min(1).max(1000).optional().describe('Reports per delete call (default 500)'),
    pauseMs: z.number().int().min(0).max(60_000).optional().describe('Pause between chunks (default 250)'),
    allowStalePlan: z.boolean().optional().describe('Run a plan older than 72 hours'),
    acceptDisagreements: z.boolean().optional().describe('Id-list plans: delete the list although its decisions and the rules differ on some reports'),
  }, async (a) => {
    try {
      const plan = readPlan(a.planId);
      if (!plan) return text(`No plan ${a.planId} on this machine (get_test_report_prune_status lists them).`, true);
      if (!a.confirm) {
        return text(`Safety guard triggered: this deletes ${n(plan.totals.delete)} test reports${a.maxDeletes ? ` (this run stops after ${n(a.maxDeletes)})` : ''} and cannot be undone.\n` +
          `Confirm with the user, then call again with confirm "${confirmString(plan)}".\n\n${planSummary(plan, false)}`);
      }
      if (isLive(plan.planId)) return text(`The job of plan ${plan.planId} is already running in this server: get_test_report_prune_status.`);
      const problem = await startProblem(plan, { confirm: a.confirm, allowStalePlan: a.allowStalePlan, projects: a.projects, acceptDisagreements: a.acceptDisagreements });
      if (problem) return text(problem, true);
      const prior = readJob(plan.planId);
      void startJob(plan, { chunkSize: a.chunkSize ?? 500, pauseMs: a.pauseMs ?? 250, maxDeletes: a.maxDeletes, projects: a.projects }, { runner: 'server' })
        .catch(() => undefined);
      await new Promise((r) => setTimeout(r, 3000));
      const j = readJob(plan.planId);
      return text(`${prior ? 'Resumed' : 'Started'} in the background. Poll get_test_report_prune_status planId "${plan.planId}" every minute or two; ` +
        'pause or cancel with control_test_report_prune. The job stops if this MCP server stops (closing the client): then call this again to resume.\n\n' +
        (j ? jobSummary(plan, j) : ''));
    } catch (e) {
      return text(`Error: ${(e as Error).message}`, true);
    }
  });

  server.tool('get_test_report_prune_status',
    'Shows a test report clean-up plan (counts, examples) and its job (deleted, skipped, failed, rate, time left, errors, storage before and after). Without planId: the plans on this machine.',
    {
      planId: z.string().optional(),
      detail: z.enum(['short', 'full']).optional().describe('full: every project'),
      verify: z.boolean().optional().describe('Id-list plans: compare the reporter now with the snapshot taken before the job (runs again on every call)'),
    }, async (a) => {
      try {
        if (!a.planId) {
          const all = listPlans();
          if (!all.length) return text('No clean-up plans on this machine. plan_test_report_prune makes one.');
          return text(all.slice(0, 30).map((p) => `- ${p.planId} ${p.createdAt.slice(0, 16).replace('T', ' ')} ${p.cloud}: ${p.status}, ${n(p.toDelete)} to delete${p.job ? `; job ${p.job}` : ''}`).join('\n'));
        }
        const p = readPlan(a.planId);
        if (!p) return text(`No plan ${a.planId} on this machine.`, true);
        let j = readJob(a.planId);
        if (a.verify && j) {
          j = { ...j, verification: await verifyIdPlan(p) };
        }
        return text(j ? `${jobSummary(p, j)}\n\n${planSummary(p, a.detail === 'full')}` : planSummary(p, a.detail === 'full'));
      } catch (e) {
        return text(`Error: ${(e as Error).message}`, true);
      }
    });

  server.tool('control_test_report_prune',
    'Pauses, resumes or cancels a running test report clean-up job (also one running in a terminal). It stops after the chunk in flight; the checkpoint is kept, so a cancelled job can be started again.',
    {
      planId: z.string(),
      action: z.enum(['pause', 'resume', 'cancel']),
    }, async (a) => {
      try {
        const p = readPlan(a.planId);
        const j = readJob(a.planId);
        if (!p || !j) return text(`No job for plan ${a.planId}.`, true);
        if (j.status !== 'running' && j.status !== 'paused') return text(`The job is ${j.status}; nothing to ${a.action}.${j.status !== 'completed' ? ' start_test_report_prune resumes it.' : ''}`);
        writeControl(a.planId, a.action);
        return text(`Asked the job to ${a.action}; it acts after the chunk in flight (a few seconds).`);
      } catch (e) {
        return text(`Error: ${(e as Error).message}`, true);
      }
    });
}
