/**
 * Test debugging: evidence about one failed run → a verdict with the evidence
 * behind it. Pure: no network, unit-tested with fixtures. The verdict decides what the debugger may do next — a device or
 * an app-state verdict never edits the test, a possible app defect is never "fixed" by weakening the check.
 */
import type { StepFailure, FailureKind } from './report-steps.js';

export type Verdict = 'device-or-environment' | 'app-state-or-test-data' | 'app-changed' | 'possible-app-defect' | 'test-logic' | 'unknown' | 'not-failed';

export const VERDICT_LABEL: Record<Verdict, string> = {
  'device-or-environment': 'DEVICE OR ENVIRONMENT',
  'app-state-or-test-data': 'APP STATE OR TEST DATA',
  'app-changed': 'APP CHANGED',
  'possible-app-defect': 'POSSIBLE APP DEFECT',
  'test-logic': 'TEST LOGIC',
  unknown: 'UNKNOWN',
  'not-failed': 'NOT A FAILURE',
};

/** One earlier run of the same test (or the same map flow), newest first. */
export interface HistoryRun {
  testId: number;
  status: string;
  startTime?: string;
  build?: string;
  serial?: string;
  device?: string;
  model?: string;
  os?: string;
  osVersion?: string;
  /** causeGroupKey of its cause: equal keys = the same failure. */
  causeKey?: string;
}

export interface HealedLocator { from: string; to: string; confidence?: number; contradicts?: string }

export interface VerdictInput {
  status: string;
  errorCategory?: string;
  causeKey?: string;
  appCrashed?: boolean;
  failure?: StepFailure;
  /** The kind read from the cause when the run has no step tree. */
  causeKind?: FailureKind;
  build?: string;
  serial?: string;
  device?: string;
  history: HistoryRun[];
  /** Other tests on the same device around this run. */
  sameDevice?: { total: number; failed: number };
  /** The device's state now: status and whether a team set it aside. */
  deviceNow?: { status?: string; setAside?: boolean; labFlagged?: boolean };
  /** The run kept the app's data from earlier sessions (noReset): what an earlier run left can be on screen. */
  keptAppData?: boolean;
  /** When the failing run started (ISO): evidence about passing "before" uses only runs that started earlier. */
  startTime?: string;
  /** The OS version of the failing run's phone (e.g. "9.0"). */
  osVersion?: string;
  healed: HealedLocator[];
}

export interface VerdictResult {
  verdict: Verdict;
  confidence: 'likely' | 'possible';
  evidence: string[];
  /** A second verdict the evidence also supports. */
  alsoPossible?: Verdict;
  /** What would settle it when the evidence is thin. */
  missing?: string[];
  next: string;
}

const passed = (s: string) => /^(passed|healed|success)$/i.test(s);
const failed = (s: string) => /^(failed|error)$/i.test(s);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** "Healed Locators" as the reporter stores it: "<old> healed to <new> with confidence: <c>, …". */
export function parseHealedLocators(text: string | undefined | null): HealedLocator[] {
  if (!text) return [];
  const out: HealedLocator[] = [];
  const re = /([\s\S]+?)\s+healed to\s+([\s\S]+?)\s+with confidence:\s*([\d.]+)\s*(?:,\s*|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push({ from: m[1].trim().replace(/^,\s*/, ''), to: m[2].trim(), confidence: Number(m[3]) });
  return out;
}

const words = (s: string) => new Set(s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !/^(com|android|id|xpath|text|label|name|button|view|widget|true|false)$/.test(w)));
/** The text a locator names (an xpath text/label literal), else null. */
const namedText = (loc: string) => /@(?:text|label|name|content-desc)\s*=\s*['"]([^'"]+)['"]/.exec(loc)?.[1] ?? null;

/**
 * A heal that contradicts what the step was meant to do: the step's intent names a control ("Make Payment") and the
 * platform healed its locator to an element named otherwise ("Close"). Without an intent label, a heal to a text that
 * shares no word with the old locator is flagged as unconfirmed.
 */
export function judgeHeal(h: HealedLocator, intendedLabel?: string): HealedLocator {
  const target = namedText(h.to) ?? h.to;
  if (intendedLabel) {
    const a = words(intendedLabel), b = words(target);
    const shared = [...a].some((w) => b.has(w)) || target.toLowerCase().includes(intendedLabel.toLowerCase());
    if (!shared) return { ...h, contradicts: `the step means "${intendedLabel}", the heal found "${target}"` };
    return h;
  }
  const a = words(h.from), b = words(target);
  if (a.size && b.size && ![...a].some((w) => b.has(w))) return { ...h, contradicts: `"${target}" shares no word with the original locator: check that the run did what the step means` };
  return h;
}

/** The verdict and the evidence behind it. */
export function judgeFailure(i: VerdictInput): VerdictResult {
  if (passed(i.status)) {
    const bad = i.healed.filter((h) => h.contradicts);
    return {
      verdict: 'not-failed', confidence: 'likely',
      evidence: [
        `The run's status is ${i.status}.`,
        ...(i.healed.length ? [`The platform healed ${plural(i.healed.length, 'locator')}: the app's controls changed at those steps.`] : []),
        ...bad.map((h) => `Heal to check: ${h.from} → ${h.to}${h.confidence != null ? ` (${h.confidence})` : ''}: ${h.contradicts}.`),
      ],
      next: bad.length ? 'Check the run\'s video at the healed steps: it may have passed doing something else than the test means.' : 'Nothing to debug in this run. Name a failed run.',
    };
  }

  const score: Record<Exclude<Verdict, 'unknown' | 'not-failed'>, number> = { 'device-or-environment': 0, 'app-state-or-test-data': 0, 'app-changed': 0, 'possible-app-defect': 0, 'test-logic': 0 };
  const ev: Record<keyof typeof score, string[]> = { 'device-or-environment': [], 'app-state-or-test-data': [], 'app-changed': [], 'possible-app-defect': [], 'test-logic': [] };
  const add = (v: keyof typeof score, n: number, line: string) => { score[v] += n; ev[v].push(line); };
  const kind = i.failure?.kind ?? i.causeKind ?? 'other';
  const locatorKind = kind === 'not-found' || kind === 'stale-element' || kind === 'not-interactable';

  // The platform's classification
  const cat = (i.errorCategory ?? '').toLowerCase();
  if (/^(device|environment|network)$/.test(cat)) add('device-or-environment', 2, `The platform classified the failure as "${cat}".`);
  if (cat === 'application' && !locatorKind) add('possible-app-defect', 1, 'The platform classified the failure as "application".');

  // What the failure itself says
  if (kind === 'session-lost') add('device-or-environment', 2, 'The session ended under the test (session lost / not found).');
  if (kind === 'no-device') add('device-or-environment', 3, 'No device matched the test\'s device query.');
  if (kind === 'app-install') add('device-or-environment', 2, 'The app could not be installed for the run.');
  if (kind === 'server-error') add('device-or-environment', 1, 'The device agent answered with a server-side error.');
  if (kind === 'assertion') add('possible-app-defect', 3, 'The test reached its check and the check failed (an assertion, not a missing control).');
  if (kind === 'app-crashed' || i.appCrashed) add('possible-app-defect', 2, 'The app crashed during the run.');
  if (kind === 'test-code') add('test-logic', 3, 'The test\'s own code raised the error (a code error, not a missing control or a failed check).');
  if (kind === 'invalid-locator') add('test-logic', 3, 'The locator itself is invalid for this session (wrong strategy or syntax): no app or device changes that.');

  // History of the same test / flow
  const h = i.history;
  // Runs of the same build that tell about THIS failure: before it, or at most 30 minutes after (the other shards of the
  // same CI run). A run hours later can be the repaired test, which passes for another reason.
  const contemporary = (r: HistoryRun) => !i.startTime || !r.startTime || Date.parse(r.startTime) <= Date.parse(i.startTime) + 30 * 60_000;
  const sameBuild = h.filter((r) => i.build && r.build === i.build && contemporary(r));
  const passesElsewhere = sameBuild.filter((r) => passed(r.status) && r.serial && i.serial && r.serial !== i.serial);
  const otherPhones = new Set(passesElsewhere.map((r) => r.serial));
  // Earlier failures on THIS phone count against the phone only when they broke at the same place (same cause): other
  // tests' or other faults' failures on a shared phone say nothing about this one.
  const failsHere = h.filter((r) => failed(r.status) && r.serial && r.serial === i.serial && (!i.causeKey || !r.causeKey || r.causeKey === i.causeKey) && (!i.build || !r.build || r.build === i.build));
  // "Passed before" means BEFORE this run: a pass after it (a repaired test, a later build) says nothing about why this
  // run failed. History is newest first.
  const lastPass = h.find((r) => passed(r.status) && (!i.startTime || !r.startTime || r.startTime < i.startTime));
  const failuresSameBuildOtherPhones = new Set(sameBuild.filter((r) => failed(r.status) && (!i.causeKey || r.causeKey === i.causeKey) && r.serial && r.serial !== i.serial).map((r) => r.serial));

  if (passesElsewhere.length) {
    const line = `The same build (${i.build}) passed ${plural(passesElsewhere.length, 'time')} on ${plural(otherPhones.size, 'other phone')} in the history.`;
    if (failsHere.length) add('device-or-environment', 2, `${line} This phone failed it ${plural(failsHere.length + 1, 'time')} (this run included).`);
    else if (locatorKind && i.failure?.firstInPhase) add('app-state-or-test-data', 2, `${line} This run broke on the first command of the phase "${i.failure.phase}": the screen the phase starts on was not shown.`);
    else add('app-state-or-test-data', 1, line);
  }
  // The OS version: an app can show a screen only on some OS versions (a permission dialog that exists from Android 11 on,
  // say). Passes on other versions and failures only on this one point at the OS version, not at this one phone.
  const major = (v?: string) => (v ? v.split('.')[0] : undefined);
  const mine = major(i.osVersion);
  const passMajors = new Set(sameBuild.filter((r) => passed(r.status) && r.osVersion).map((r) => major(r.osVersion)!));
  const failMajors = sameBuild.filter((r) => failed(r.status) && r.osVersion && (!i.causeKey || !r.causeKey || r.causeKey === i.causeKey)).map((r) => major(r.osVersion));
  if (mine && passMajors.size && !passMajors.has(mine) && locatorKind) {
    const others = [...passMajors].sort((a, b) => Number(a) - Number(b)).join(', ');
    add('device-or-environment', 1, `It passed only on other OS versions (${others}); this run used ${mine}${failMajors.filter((m) => m === mine).length ? `, where it failed ${plural(failMajors.filter((m) => m === mine).length + 1, 'time')} (this run included)` : ''}: the app may show this screen differently, or not at all, on this OS version. Try a phone with one of the passing versions, and narrow the test's device query.`);
  }
  if (i.keptAppData && locatorKind) {
    add('app-state-or-test-data', 2, 'This run kept the app\'s data from earlier sessions (noReset): a screen an earlier run already passed (a welcome, a permission answer, a login) may not be shown again.');
  }
  if (i.failure?.firstInPhase && locatorKind && /log ?in|sign ?in/i.test(i.failure.phase ?? '')) {
    add('app-state-or-test-data', 1, 'The login screen was not shown when the test began (already logged in, or another screen in front).');
  }
  if (lastPass && i.build && lastPass.build && lastPass.build !== i.build && locatorKind) {
    add('app-changed', 2, `The build changed: the last pass was on ${lastPass.build}, this run on ${i.build}.`);
  }
  if (failuresSameBuildOtherPhones.size >= 1 && locatorKind && !passesElsewhere.length) {
    add('app-changed', 1, `The same failure on ${plural(failuresSameBuildOtherPhones.size + 1, 'phone')} with this build.`);
  }
  if (lastPass && locatorKind && (!lastPass.build || lastPass.build === i.build) && !passesElsewhere.length && !failsHere.length) {
    add('app-state-or-test-data', 1, `The test passed before (#${lastPass.testId}${lastPass.startTime ? `, ${lastPass.startTime.slice(0, 16).replace('T', ' ')}` : ''}) on the same build.`);
  }
  if (h.length >= 2 && !h.some((r) => passed(r.status))) {
    add('test-logic', 2, `It never passed in the ${plural(h.length, 'earlier run')} read (${h.filter((r) => failed(r.status)).length} failed).`);
  }

  // The phone
  if (i.sameDevice && i.sameDevice.total >= 3 && i.sameDevice.failed / i.sameDevice.total >= 0.5) {
    add('device-or-environment', 2, `This phone failed ${i.sameDevice.failed} of ${i.sameDevice.total} other tests around the same time, for a phone or environment reason.`);
  }
  if (i.deviceNow?.setAside) add('device-or-environment', 1, 'A team has set this phone aside (its name or tags say do not use).');
  if (i.deviceNow?.labFlagged) add('device-or-environment', 1, 'The lab\'s monitor has flagged this phone as possibly faulty (its name starts with "acknowledged").');
  if (i.deviceNow?.status && /offline|error|unavailable|cleanup failed/i.test(i.deviceNow.status)) add('device-or-environment', 1, `The phone is ${i.deviceNow.status} now.`);

  // Heals: evidence that the app changed at those steps (evidence only, never advice against healing).
  if (i.healed.length) add('app-changed', 1, `The platform healed ${plural(i.healed.length, 'locator')} in this run: the app's controls changed at those steps.`);

  const ranked = (Object.keys(score) as Array<keyof typeof score>).sort((a, b) => score[b] - score[a]);
  const top = ranked[0], second = ranked[1];
  const missing: string[] = [];
  if (!i.failure) missing.push('the step tree (the run has none: the failure point comes from its cause only)');
  if (!h.length) missing.push('earlier runs of this test (none in the history read)');
  if (score[top] < 2) {
    if (!i.build) missing.push('the build of the run');
    return {
      verdict: 'unknown', confidence: 'possible',
      evidence: Object.values(ev).flat(),
      missing: [...missing, 'a look at the screen at the failing step (the video, or a reproduction on a device)'],
      next: 'Not enough evidence for a verdict. Watch the video at the failure, or reproduce it on a device (one session, read-only route replay; needs the user\'s yes).',
    };
  }
  const nextBy: Record<keyof typeof score, string> = {
    'device-or-environment': 'Do not edit the test. Offer a re-run on another phone (the user\'s yes); check the phone with find_unhealthy_devices.',
    'app-state-or-test-data': 'Do not edit the test yet. A reproduction on a device (one session, read-only route replay; needs the user\'s yes) shows what was on screen. Repair only if the user decides the test must handle that state.',
    'app-changed': 'Reproduce on a device with this build (one session, read-only route replay; needs the user\'s yes), then repair the step from its intent, not from the old locator.',
    'possible-app-defect': 'Report it as a possible app defect with this evidence. Never weaken or remove the check.',
    'test-logic': 'Repair the test with the user; the test\'s stated intent is the specification.',
  };
  return {
    verdict: top,
    confidence: score[top] >= 3 && score[top] - score[second] >= 2 ? 'likely' : 'possible',
    evidence: ev[top],
    ...(score[second] >= 2 && score[second] >= score[top] - 1 ? { alsoPossible: second } : {}),
    ...(missing.length ? { missing } : {}),
    next: nextBy[top],
  };
}
