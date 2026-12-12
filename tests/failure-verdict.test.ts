/**
 * Diagnosis rules (src/utils/failure-verdict.ts): one fixture per verdict of the design's table, the
 * platform's heals read as evidence, and a run without enough evidence.
 */
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { judgeFailure, parseHealedLocators, judgeHeal, type VerdictInput, type HistoryRun } from '../src/utils/failure-verdict.js';
import type { StepFailure } from '../src/utils/report-steps.js';

const notFound = (over: Partial<StepFailure> = {}): StepFailure => ({ kind: 'not-found', command: 'Find Element', line: "Find Element [ xpath=//*[@text='Pay'] ]", tries: 20, earlierFailures: 0, ...over });
const run = (testId: number, status: string, serial: string, build = '2.0/7', extra: Partial<HistoryRun> = {}): HistoryRun => ({ testId, status, serial, build, ...extra });
const base = (over: Partial<VerdictInput>): VerdictInput => ({ status: 'Failed', build: '2.0/7', serial: 'ser-a', history: [], healed: [], ...over });

describe('judgeFailure', () => {
  it('device or environment: the same build passes on other phones, this phone fails it again and fails other tests', () => {
    const v = judgeFailure(base({
      failure: notFound(),
      history: [run(9, 'Passed', 'ser-b'), run(8, 'Passed', 'ser-c'), run(7, 'Failed', 'ser-a')],
      sameDevice: { total: 5, failed: 4 },
    }));
    assert.equal(v.verdict, 'device-or-environment');
    assert.equal(v.confidence, 'likely');
    assert.match(v.next, /Do not edit the test/);
  });

  it('device or environment: the platform\'s classification and a lost session', () => {
    assert.equal(judgeFailure(base({ errorCategory: 'device', failure: { kind: 'session-lost', tries: 1, earlierFailures: 0 } })).verdict, 'device-or-environment');
    assert.equal(judgeFailure(base({ causeKind: 'no-device' })).verdict, 'device-or-environment');
  });

  it('a phone the lab monitor flagged counts as evidence for the device', () => {
    const v = judgeFailure(base({ deviceNow: { status: 'Available', labFlagged: true } }));
    assert.ok(v.evidence.some((e) => /monitor has flagged this phone/.test(e)));
  });

  it('app state: broke on the first command of the login phase while the same build passes elsewhere', () => {
    const v = judgeFailure(base({
      failure: notFound({ phase: 'Log in', phaseIndex: 1, phaseCount: 3, firstInPhase: true }),
      history: [run(9, 'Passed', 'ser-b'), run(8, 'Passed', 'ser-c')],
    }));
    assert.equal(v.verdict, 'app-state-or-test-data');
    assert.ok(v.evidence.some((e) => /login screen was not shown/.test(e)));
    assert.match(v.next, /Do not edit the test yet/);
  });

  it('app changed: a new build, the same failure on two phones, heals', () => {
    const v = judgeFailure(base({
      build: '2.1/9', causeKey: 'k',
      failure: notFound({ phase: 'Go to Bill Pay', firstInPhase: false }),
      history: [run(9, 'Failed', 'ser-b', '2.1/9', { causeKey: 'k' }), run(8, 'Passed', 'ser-b', '2.0/7'), run(7, 'Passed', 'ser-a', '2.0/7')],
      healed: [{ from: 'com.example:id/pay', to: "//*[@text='Pay now']", confidence: 0.97 }],
    }));
    assert.equal(v.verdict, 'app-changed');
    assert.ok(v.evidence.some((e) => /last pass was on 2\.0\/7, this run on 2\.1\/9/.test(e)));
    assert.match(v.next, /Reproduce on a device/);
  });

  it('possible app defect: the check failed (never weakened)', () => {
    const v = judgeFailure(base({ failure: { kind: 'assertion', tries: 0, earlierFailures: 0, clientError: 'AssertionError: total is wrong' }, history: [run(9, 'Passed', 'ser-b')] }));
    assert.equal(v.verdict, 'possible-app-defect');
    assert.match(v.next, /Never weaken or remove the check/);
  });

  it('test logic: an invalid locator, never passed', () => {
    const v = judgeFailure(base({ failure: { kind: 'invalid-locator', tries: 2, earlierFailures: 0 }, history: [run(9, 'Failed', 'ser-b'), run(8, 'Failed', 'ser-c')] }));
    assert.equal(v.verdict, 'test-logic');
    assert.equal(v.confidence, 'likely');
  });

  it('unknown: one failure, no history, nothing else', () => {
    const v = judgeFailure(base({ failure: notFound() }));
    assert.equal(v.verdict, 'unknown');
    assert.ok(v.missing!.some((m) => /earlier runs/.test(m)));
    assert.match(v.next, /reproduce/i);
  });

  it('a passed run with a heal that contradicts the step: flagged, never advice against healing', () => {
    const heal = judgeHeal({ from: 'com.example:id/makePayment', to: "//*[@text='Close']", confidence: 0.852 }, 'Make Payment');
    const v = judgeFailure(base({ status: 'Healed', healed: [heal] }));
    assert.equal(v.verdict, 'not-failed');
    assert.ok(v.evidence.some((e) => /Heal to check/.test(e) && /Make Payment/.test(e) && /Close/.test(e)));
    assert.doesNotMatch(JSON.stringify(v), /turn (it )?off|disable|do not (use|enable)/i);
  });
});

describe('Healed Locators', () => {
  it('parses the reporter\'s text', () => {
    const h = parseHealedLocators("com.example:id/a healed to //*[@text='One'] with confidence: 0.988, com.example:id/b healed to //*[@text='Two, three'] with confidence: 0.97");
    assert.equal(h.length, 2);
    assert.deepEqual(h[0], { from: 'com.example:id/a', to: "//*[@text='One']", confidence: 0.988 });
    assert.equal(h[1].to, "//*[@text='Two, three']");
    assert.deepEqual(parseHealedLocators(undefined), []);
  });
  it('judges a heal against the step\'s intent, else against the old locator', () => {
    assert.equal(judgeHeal({ from: 'x', to: "//*[@text='Pay bill']" }, 'Pay').contradicts, undefined);
    assert.match(judgeHeal({ from: 'com.example:id/amountField', to: "//*[@text='Jane Doe']" }).contradicts!, /shares no word/);
    assert.equal(judgeHeal({ from: 'com.example:id/payButton', to: "//*[@text='Pay']" }).contradicts, undefined);
  });
});

describe('evidence found by the seeded faults on real runs', () => {
  it('failures on this phone at ANOTHER step do not make it a phone problem', () => {
    // A shared phone that failed other faults of this test earlier: different causes, so no evidence against the phone.
    const v = judgeFailure(base({
      causeKey: 'invalid xpath', failure: { kind: 'invalid-locator', command: 'Find Element', line: "Find Element [ xpath=//*[@text='Library' ]", tries: 1, earlierFailures: 0 },
      history: [run(9, 'Passed', 'ser-b'), run(8, 'Failed', 'ser-a', '2.0/7', { causeKey: 'cannot start the app' }), run(7, 'Failed', 'ser-a', '2.0/7', { causeKey: 'no such element get_started' })],
    }));
    assert.equal(v.verdict, 'test-logic');
    assert.ok(!v.evidence.some((e) => /This phone failed it/.test(e)), v.evidence.join(' | '));
  });

  it('the same step failing again on this phone still counts against the phone', () => {
    const v = judgeFailure(base({
      causeKey: 'no such element pay', failure: notFound(),
      history: [run(9, 'Passed', 'ser-b'), run(8, 'Failed', 'ser-a', '2.0/7', { causeKey: 'no such element pay' })],
    }));
    assert.ok(v.evidence.some((e) => /This phone failed it 2 times/.test(e)), v.evidence.join(' | '));
  });

  it('an error in the test’s own code is test logic, never a failed check', () => {
    assert.equal(judgeFailure(base({ failure: { kind: 'test-code', tries: 0, earlierFailures: 0, clientError: "TypeError: 'NoneType' object is not subscriptable" } })).verdict, 'test-logic');
  });
});

describe('app state: a run that kept the app’s data', () => {
  it('a locator failure in a run with noReset points at app state, and failures on another build never count against the phone', () => {
    const v = judgeFailure(base({
      keptAppData: true, causeKey: 'no such element button2', failure: notFound({ firstInPhase: false }),
      history: [run(9, 'Passed', 'ser-b'), run(8, 'Passed', 'ser-c'), run(7, 'Failed', 'ser-a', '4.0/9', { causeKey: 'no such element button2' })],
    }));
    assert.equal(v.verdict, 'app-state-or-test-data');
    assert.ok(v.evidence.some((e) => /kept the app's data/.test(e)));
    assert.ok(!v.evidence.some((e) => /This phone failed it/.test(e)), 'a failure on build 4.0/9 says nothing about this phone on 2.0/7');
  });
});

describe('the OS version as evidence', () => {
  it('passes only on other OS versions and failures on this one: the OS version is named, with what to do', () => {
    const v = judgeFailure(base({
      osVersion: '9.0', causeKey: 'no such element alertTitle', failure: notFound(),
      history: [run(9, 'Passed', 'ser-b', '2.0/7', { osVersion: '12.0' }), run(8, 'Passed', 'ser-c', '2.0/7', { osVersion: '13' }), run(7, 'Failed', 'ser-a', '2.0/7', { osVersion: '9.0', causeKey: 'no such element alertTitle' })],
    }));
    const line = v.evidence.find((e) => /OS version/.test(e));
    assert.ok(line, v.evidence.join(' | '));
    assert.match(line!, /passed only on other OS versions \(12, 13\); this run used 9, where it failed 2 times/);
    assert.equal(v.verdict, 'device-or-environment');
  });

  it('says nothing about the OS when it also passed on this version', () => {
    const v = judgeFailure(base({ osVersion: '12.0', failure: notFound(), history: [run(9, 'Passed', 'ser-b', '2.0/7', { osVersion: '12.1' })] }));
    assert.ok(!v.evidence.some((e) => /OS version/.test(e)));
  });
});

describe('"passed before" means before this run', () => {
  it('a pass after the failure (the repaired test) is not evidence about why it failed', () => {
    const v = judgeFailure(base({
      build: '4.0/9', startTime: '2030-01-01T10:00:00Z', failure: notFound(),
      history: [run(12, 'Passed', 'ser-a', '4.0/9', { startTime: '2030-01-01T11:00:00Z' }), run(9, 'Passed', 'ser-b', '3.14/1', { startTime: '2030-01-01T09:00:00Z' })],
    }));
    assert.equal(v.verdict, 'app-changed');
    assert.ok(v.evidence.some((e) => /the last pass was on 3\.14\/1/.test(e)), v.evidence.join(' | '));
  });
});

describe('passes on other phones count when they ran around the same time', () => {
  it('a pass of the same build hours after the failure (a repaired test) is not "passes elsewhere"', () => {
    const v = judgeFailure(base({
      build: '4.0/9', startTime: '2030-01-01T10:00:00Z', failure: notFound({ firstInPhase: true, phase: 'Go to Library' }),
      history: [run(12, 'Passed', 'ser-b', '4.0/9', { startTime: '2030-01-01T12:00:00Z' }), run(9, 'Passed', 'ser-b', '3.14/1', { startTime: '2030-01-01T09:00:00Z' })],
    }));
    assert.equal(v.verdict, 'app-changed', v.evidence.join(' | '));
  });
  it('a pass on another phone ten minutes later (another shard) still counts', () => {
    const v = judgeFailure(base({
      build: '4.0/9', startTime: '2030-01-01T10:00:00Z', failure: notFound(),
      history: [run(12, 'Passed', 'ser-b', '4.0/9', { startTime: '2030-01-01T10:10:00Z' })],
    }));
    assert.ok(v.evidence.some((e) => /passed 1 time on 1 other phone/.test(e)), v.evidence.join(' | '));
  });
});
