/**
 * `setup prune …`: the test report clean-up job of a plan (plan_test_report_prune), run in a terminal. Same engine,
 * checkpoint and confirm string as start_test_report_prune; a terminal run survives the AI client closing.
 */
import { resetClient } from '../api/client.js';
import { getProfileCredentials } from '../utils/profile-loader.js';
import {
  auditPath, confirmString, listPlans, progressOf, readJob, readPlan, startJob, startProblem, writeControl, verifyIdPlan, type Verification,
} from '../api/report-prune.js';

export interface PruneIO { out(text: string): void; err(text: string): void }
export interface PruneFlags {
  confirm?: string;
  'max-deletes'?: string;
  projects?: string;
  'chunk-size'?: string;
  'pause-ms'?: string;
  profile?: string;
  'allow-stale'?: boolean;
  'accept-disagreements'?: boolean;
}

export const PRUNE_USAGE = `Test report clean-up (plans are made by the plan_test_report_prune tool):
  setup prune list                      The plans on this machine
  setup prune status <planId>           A plan's job: deleted, skipped, failed, rate
  setup prune run <planId> --confirm "DELETE <n> REPORTS"
        [--max-deletes N] [--projects A,B] [--chunk-size 500] [--pause-ms 250] [--profile NAME] [--allow-stale]
                                        Runs (or resumes) the plan's job here; Ctrl+C stops after the chunk in flight
  setup prune verify <planId>           Id-list plans: compare the reporter now with the snapshot before the job
  setup prune pause|resume|cancel <planId>   Controls a job running anywhere on this machine`;

const num = (v: string | undefined, name: string, min: number, max: number): number | undefined => {
  if (v == null) return undefined;
  const x = Number(v);
  if (!Number.isInteger(x) || x < min || x > max) throw new Error(`--${name} takes a whole number from ${min} to ${max}.`);
  return x;
};

export async function cmdPrune(io: PruneIO, sub: string | undefined, planId: string | undefined, flags: PruneFlags): Promise<number> {
  if (!sub || sub === 'help') { io.out(PRUNE_USAGE); return sub ? 0 : 2; }
  if (sub === 'list') {
    const all = listPlans();
    io.out(all.length ? all.map((p) => `${p.planId}  ${p.createdAt.slice(0, 16).replace('T', ' ')}  ${p.cloud}  ${p.status}  ${p.toDelete} to delete${p.job ? `  job ${p.job}` : ''}`).join('\n') : 'No plans on this machine.');
    return 0;
  }
  if (!planId) { io.err(`Name the plan: setup prune ${sub} <planId>\n\n${PRUNE_USAGE}`); return 2; }
  const plan = readPlan(planId);
  if (!plan) { io.err(`No plan ${planId} on this machine (setup prune list).`); return 1; }

  if (sub === 'pause' || sub === 'resume' || sub === 'cancel') {
    const j = readJob(planId);
    if (!j || (j.status !== 'running' && j.status !== 'paused')) { io.err(`The job of ${planId} is not running (${j?.status ?? 'never started'}).`); return 1; }
    writeControl(planId, sub);
    io.out(`Asked the job to ${sub}; it acts after the chunk in flight.`);
    return 0;
  }
  if (sub === 'status') {
    const j = readJob(planId);
    if (!j) { io.out(`Plan ${planId}: ${plan.status}, ${plan.totals.delete} to delete; no job yet. Confirm string: "${confirmString(plan)}"`); return 0; }
    const pr = progressOf(plan, j);
    io.out([
      `Job ${j.status}${j.stopReason ? ` (${j.stopReason})` : ''}`,
      `deleted ${j.counts.deleted} of ${pr.scopeToDelete}; protected ${j.counts.skippedProtected}, gone ${j.counts.skippedGone}, newer ${j.counts.skippedNew}, transaction ${j.counts.skippedTransaction}, failed ${j.counts.failed}`,
      pr.ratePerMinute != null ? `rate ${pr.ratePerMinute}/min${pr.etaMinutes != null ? `, about ${pr.etaMinutes} min left` : ''}` : '',
      `audit: ${auditPath(planId)}`,
    ].filter(Boolean).join('\n'));
    return 0;
  }
  if (sub === 'verify') {
    const profile = flags.profile ?? plan.profile;
    const cred = getProfileCredentials(profile);
    if (!cred) { io.err(`No profile "${profile}" here (setup list).`); return 1; }
    resetClient(cred.url, cred.key, profile);
    const v = await verifyIdPlan(plan);
    io.out(verificationLines(v).join('\n'));
    return v.ok ? 0 : 1;
  }
  if (sub !== 'run') { io.err(`Unknown prune command: ${sub}\n\n${PRUNE_USAGE}`); return 2; }

  const profile = flags.profile ?? plan.profile;
  const cred = getProfileCredentials(profile);
  if (!cred) { io.err(`No profile "${profile}" here (setup list). Pass --profile with a profile on ${plan.cloud}.`); return 1; }
  resetClient(cred.url, cred.key, profile);
  const projects = flags.projects?.split(',').map((s) => s.trim()).filter(Boolean);
  const problem = await startProblem(plan, { confirm: flags.confirm ?? '', allowStalePlan: flags['allow-stale'], projects, acceptDisagreements: flags['accept-disagreements'] });
  if (problem) {
    io.err(flags.confirm || !problem.startsWith('confirm must be') ? problem : `This deletes ${plan.totals.delete} test reports and cannot be undone. Add --confirm "${confirmString(plan)}".`);
    return 1;
  }
  let stopping = false;
  const onSigint = () => {
    if (stopping) process.exit(130);
    stopping = true;
    io.err('Stopping after the chunk in flight (Ctrl+C again quits at once; the checkpoint is kept)…');
    writeControl(planId, 'cancel');
  };
  process.on('SIGINT', onSigint);
  let last = 0;
  try {
    const job = await startJob(plan, {
      chunkSize: num(flags['chunk-size'], 'chunk-size', 1, 1000) ?? 500,
      pauseMs: num(flags['pause-ms'], 'pause-ms', 0, 60_000) ?? 250,
      maxDeletes: num(flags['max-deletes'], 'max-deletes', 1, Number.MAX_SAFE_INTEGER),
      projects,
    }, {
      runner: 'terminal',
      onProgress: (_j, line) => {
        const now = Date.now();
        if (now - last > 2000 || /^job |paused|resumed/.test(line)) { last = now; io.out(line); }
      },
    });
    io.out(`Deleted ${job.counts.deleted}; failed ${job.counts.failed}. Audit: ${auditPath(planId)}`);
    if (job.verification) io.out(verificationLines(job.verification).join('\n'));
    if (job.verification && !job.verification.ok) return 1;
    return job.status === 'completed' || job.status === 'cancelled' ? 0 : 1;
  } finally {
    process.off('SIGINT', onSigint);
  }
}

function verificationLines(v: Verification): string[] {
  const list = (xs: number[]) => (xs.length ? xs.slice(0, 30).join(', ') + (xs.length > 30 ? ` … (+${xs.length - 30})` : '') : 'none');
  return [
    `Verification: ${v.ok ? 'PASSED' : 'FAILED'}`,
    `  planned ${v.planned}, deleted ${v.deleted}, still present ${v.stillPresent.length}${v.stillPresent.length ? ` (${list(v.stillPresent.map((s) => s.id))})` : ''}`,
    `  gone but not listed: ${list(v.unexpectedlyGone)}`,
    `  controls gone: ${list(v.controlsGone)} (of ${v.controlsChecked} checked)`,
    `  audit disagreements: ${list(v.auditMismatch)}`,
    `  reports in the id ranges: ${v.rangeReportsBefore} before, ${v.rangeReportsAfter} after`,
  ];
}
