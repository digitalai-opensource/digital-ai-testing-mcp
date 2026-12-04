/**
 * The step-tree reader (src/utils/report-steps.ts): both formats, phases, retries, the client's failure, and the
 * masking of typed values. Fixtures: tests/helpers/step-fixtures.ts (live shapes, made-up values).
 */
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { summarizeSteps, maskStepLine, parseStepLocator, classifyFailure, sameLocator, parseSteps } from '../src/utils/report-steps.js';
import { serverGeneratedFailure, gridHandWrittenFailure, serverAssertionFailure, serverInvalidLocator, serverTypingForms, PASSWORD, USER, TYPED } from './helpers/step-fixtures.js';

describe('maskStepLine', () => {
  it('replaces a typed value by its length, keeping the locator', () => {
    assert.equal(maskStepLine("Send Keys To Element [ xpath=//*[@id='p'] ] [ text=hunter2 ]"), "Send Keys To Element [ xpath=//*[@id='p'] ] [ ‹7 chars› ]");
    assert.equal(maskStepLine('Set Value [ id=a ] [ value=a ] b ] [ x ]').includes('a ] b'), false, 'a value holding brackets is masked whole');
    assert.equal(maskStepLine('Type [ secret words ]'), 'Type [ ‹12 chars› ]');
    assert.equal(maskStepLine('Set Clipboard [ content=top secret ]'), 'Set Clipboard [ ‹10 chars› ]');
  });
  it('leaves other commands and Grid typing lines (no value) as they are', () => {
    assert.equal(maskStepLine("Find Element [ xpath=//*[@text='Pay'] ]"), "Find Element [ xpath=//*[@text='Pay'] ]");
    assert.equal(maskStepLine("Send Keys [((//*[contains(@class,'EditText')])[2])[1]]"), "Send Keys [((//*[contains(@class,'EditText')])[2])[1]]");
  });
  it('masks a text= argument on any command', () => {
    assert.equal(maskStepLine('Execute Script [ mobile: x ] [ text=abc ]'), 'Execute Script [ mobile: x ] [ text=‹3 chars› ]');
  });
});

describe('every recorded typing form', () => {
  const b64 = Buffer.from(TYPED).toString('base64');
  it('masks the whole argument: send keys (also as characters), replaceElementValue, mobile: type, shell input, key actions, clipboard, sendText', () => {
    const raw = serverTypingForms();
    const { steps } = parseSteps(raw);
    const lines = steps.map((x) => x.line);
    for (const l of lines) {
      assert.ok(!l.includes(TYPED) && !l.includes(b64) && !l.includes('Zq9'), l);
      assert.doesNotMatch(l, /value=Z\b|, q, 9/, l);
    }
    assert.equal(lines[1], "Send Keys To Element [ xpath=//*[@id='pw'] ] [ ‹14 chars› ]");
    assert.equal(lines[2], 'Execute Script: mobile: replaceElementValue [ ‹14 chars› ]');
    assert.equal(lines[3], 'Execute Script: mobile: type [ ‹14 chars› ]');
    assert.equal(lines[4], 'Execute Script: mobile: shell [ ‹14 chars› ]');
    assert.equal(lines[5], 'Actions [ ‹14 keys typed› ]');
    assert.match(lines[6], /^Execute Script: mobile: setClipboard \[ ‹\d+ chars› \]$/);
    assert.equal(lines[7], 'sendText [ ‹14 chars› ]');
  });
  it('a failing sendText whose message repeats the value: the summary holds no trace of it', () => {
    const s = summarizeSteps(serverTypingForms());
    const out = JSON.stringify(s);
    assert.ok(!out.includes(TYPED) && !out.includes(b64), out);
    assert.equal(s.failure!.line, 'sendText [ ‹14 chars› ]');
    assert.match(s.failure!.message!, /Failed to send text '‹14 chars›' to the device/);
    assert.equal(s.failure!.locator?.value.includes('Zq9') ?? false, false);
  });
});

describe('parseStepLocator / sameLocator', () => {
  it('reads both formats', () => {
    assert.deepEqual(parseStepLocator("Find Element [ xpath=(//*[contains(@class,'EditText')])[1] ]", 'server'), { using: 'xpath', value: "(//*[contains(@class,'EditText')])[1]" });
    assert.deepEqual(parseStepLocator('Click Element [ accessibility id=loginButton ]', 'server'), { using: 'accessibility id', value: 'loginButton' });
    assert.deepEqual(parseStepLocator('Find Element [loginButton,accessibility id]', 'grid'), { using: 'accessibility id', value: 'loginButton' });
    assert.deepEqual(parseStepLocator("Click [(//*[@name='a'])[1]]", 'grid'), { using: 'xpath', value: "//*[@name='a']" });
  });
  it('compares across the Grid wrapper and quoting', () => {
    assert.ok(sameLocator("(//*[@name='a'])[1]", '//*[@name="a"]'));
    assert.ok(!sameLocator('//a', '//b'));
  });
});

describe('summarizeSteps', () => {
  it('Appium Server, generated test: phase, retries, client failure, last command that worked', () => {
    const s = summarizeSteps(serverGeneratedFailure());
    assert.equal(s.format, 'server');
    assert.deepEqual(s.phases.map((p) => [p.name, p.outcome]), [['Log in', 'passed'], ['Go to Bill Pay', 'failed']]);
    assert.equal(s.phases[0].commands, 5);
    const f = s.failure!;
    assert.equal(f.kind, 'not-found');
    assert.equal(f.line, "Find Element [ xpath=//*[@text='Bill Pay'] ]");
    assert.deepEqual(f.locator, { using: 'xpath', value: "//*[@text='Bill Pay']" });
    assert.equal(f.tries, 3);
    assert.equal(f.lookedMs, 1_900);
    assert.equal(f.phase, 'Go to Bill Pay');
    assert.equal(f.phaseIndex, 2);
    assert.equal(f.phaseCount, 2);
    assert.equal(f.firstInPhase, true);
    assert.equal(f.atMs, 6_100);
    assert.equal(f.lastPassed, 'Click Element [ id=com.example.bank:id/login ]');
    assert.equal(f.message, 'An element could not be located on the page using the given search parameters.');
    assert.equal(f.clientError, 'NoSuchElementError: An element could not be located on the page using the given search parameters.');
    assert.equal(f.earlierFailures, 0);
    assert.deepEqual(s.properties, { explorationFlow: 'open-bill-pay' });
  });

  it('never lets a typed value out', () => {
    const raw = serverGeneratedFailure();
    const s = JSON.stringify(summarizeSteps(raw));
    assert.doesNotMatch(s, new RegExp(PASSWORD.replace(/[!.]/g, '\\$&')));
    assert.ok(!s.includes(USER));
    const lines = parseSteps(raw).steps.map((x) => x.line).join('\n');
    assert.ok(!lines.includes(PASSWORD) && !lines.includes(USER));
    assert.match(lines, /‹14 chars›/);
  });

  it('Appium Grid: logLine format, the platform\'s session group, a failed find', () => {
    const s = summarizeSteps(gridHandWrittenFailure());
    assert.equal(s.format, 'grid');
    assert.deepEqual(s.phases.map((p) => [p.name, p.outcome, p.platform]), [['New Session [iOS]', 'passed', true]]);
    const f = s.failure!;
    assert.equal(f.kind, 'not-found');
    assert.deepEqual(f.locator, { using: 'accessibility id', value: 'logoutButton' });
    assert.equal(f.tries, 1);
    assert.equal(f.phase, undefined, 'not inside the platform\'s session group');
    assert.equal(f.lastPassed, "Click [(//*[@name='loginButton'])[1]]");
    assert.match(f.message!, /ACCESSIBILITY_ID='logoutButton'/);
  });

  it('an assertion: the check\'s finds are kept as context, the kind is the assertion', () => {
    const f = summarizeSteps(serverAssertionFailure()).failure!;
    assert.equal(f.kind, 'assertion');
    assert.equal(f.tries, 2);
    assert.match(f.clientError!, /^AssertionError: Valid credentials did not lead to the home screen/);
    assert.doesNotMatch(JSON.stringify(f), /Some screen text/, 'the page source after the failure never leaves');
  });

  it('an invalid locator', () => {
    const f = summarizeSteps(serverInvalidLocator()).failure!;
    assert.equal(f.kind, 'invalid-locator');
    assert.equal(f.tries, 2);
  });

  it('an empty tree (older runs) and garbage', () => {
    assert.equal(summarizeSteps([]).format, 'empty');
    assert.equal(summarizeSteps(null).failure, undefined);
    assert.equal(summarizeSteps({ detail: 'x' }).steps, 0);
  });
});

describe('classifyFailure', () => {
  it('reads the messages seen live', () => {
    assert.equal(classifyFailure('No available device matching the query'), 'no-device');
    assert.equal(classifyFailure('Cannot lock device for execution. No reservation is available'), 'no-device');
    assert.equal(classifyFailure("Locator Strategy '-ios predicate string' is not supported for this session"), 'invalid-locator');
    assert.equal(classifyFailure('Failed to install cloud application: Application with name=x was not found on Cloud Server'), 'app-install');
    assert.equal(classifyFailure('invalid session id'), 'session-lost');
    assert.equal(classifyFailure('org.opentest4j.AssertionFailedError: expected: <a> but was: <b>'), 'assertion');
    assert.equal(classifyFailure('Expected condition failed: waiting for presence of element located by: By.xpath'), 'not-found');
    assert.equal(classifyFailure('An unknown server-side error occurred. Failed to complete internal method'), 'server-error');
  });
});

describe('a step node that appears twice (a group, at its start and at its end)', () => {
  const node = (id: number, parentId: number, title: string, status: string, at: number) => ({ data: { id, parentId, title, logLine: title, text: null, status, timestamp: 1_790_000_000_000 + at, endTimestamp: 1_790_000_000_000 + at + 100 } });

  it('stays successful when its second appearance says SUCCESS, true or Passed', () => {
    for (const status of ['SUCCESS', 'true', 'Passed', 'OK']) {
      const { steps } = parseSteps([node(1, 0, 'New Session', 'OK', 0), node(2, 0, 'Click Element [ id=com.example.app:id/next ]', 'OK', 100), node(2, 0, 'Click Element [ id=com.example.app:id/next ]', status, 300)]);
      const step = steps.find((s) => s.id === 2)!;
      assert.equal(step.ok, true, status);
      assert.equal(summarizeSteps([node(1, 0, 'New Session', 'OK', 0), node(2, 0, 'Click Element [ id=com.example.app:id/next ]', 'OK', 100), node(2, 0, 'Click Element [ id=com.example.app:id/next ]', status, 300)]).failure, undefined, status);
    }
  });

  it('is failed when its second appearance says so', () => {
    const { steps } = parseSteps([node(2, 0, 'Click Element [ id=com.example.app:id/next ]', 'OK', 100), node(2, 0, 'Click Element [ id=com.example.app:id/next ]', 'Failed', 300)]);
    assert.equal(steps[0].ok, false);
    assert.equal(steps[0].status, 'Failed');
  });
});

describe('failure kinds seen on real runs', () => {
  const node = (id: number, parentId: number, title: string, status: string, at: number, text: string | null = null) => ({ data: { id, parentId, title, logLine: title, text, status, timestamp: 1_790_000_000_000 + at, endTimestamp: 1_790_000_000_000 + at + 100 } });
  const group = (name: string, at: number) => node(at, 0, `Start steps group '${name}'`, 'OK', at);

  it('an XPath the driver cannot parse is an invalid locator', () => {
    assert.equal(classifyFailure('org.eclipse.wst.xml.xpath2.processor.XPathParserException: CUP parser error: Parser error: line 1 col 20:'), 'invalid-locator');
    assert.equal(classifyFailure('invalid selector: Unable to locate an element with the xpath expression //a[ because of the following error'), 'invalid-locator');
    assert.equal(classifyFailure('InvalidSelectorException: invalid selector'), 'invalid-locator');
  });

  it('every command passed and the test’s own code failed: a failed check, unless the error is a bug in the code', () => {
    const tree = (clientText: string) => [
      node(1, 0, 'New Session', 'OK', 0), group('Check the result', 10),
      node(11, 10, "Find Element [ xpath=//*[@text='Library'] ]", 'OK', 20),
      node(12, 10, "Get Element Text [ xpath=//*[@text='Library'] ]", 'OK', 30),
      node(13, 0, 'Client Side Failure', 'Failed', 40, clientText),
    ];
    assert.equal(summarizeSteps(tree('the library title should read Bibliothek')).failure?.kind, 'assertion');
    assert.equal(summarizeSteps(tree("AssertionError: the library title should read Bibliothek")).failure?.kind, 'assertion');
    assert.equal(summarizeSteps(tree("TypeError: 'NoneType' object is not subscriptable")).failure?.kind, 'test-code');
    assert.equal(summarizeSteps(tree('NullPointerException at LibraryTest.java:42')).failure?.kind, 'test-code');
  });
});

describe('a retry that worked is not a failure', () => {
  const node = (id: number, parentId: number, title: string, status: string, at: number) => ({ data: { id, parentId, title, logLine: title, text: null, status, timestamp: 1_790_000_000_000 + at, endTimestamp: 1_790_000_000_000 + at + 100 } });
  it('finds that fail while a wait polls, then succeed, leave a passing run with no failure point', () => {
    const tree = [
      node(1, 0, 'New Session', 'OK', 0), node(2, 0, "Start steps group 'Go to Library'", 'OK', 10),
      node(3, 2, "Find Element [ xpath=//*[@text='NO'] ]", 'Failed', 20), node(4, 2, "Find Element [ xpath=//*[@text='NO'] ]", 'Failed', 900),
      node(5, 2, "Find Element [ xpath=//*[@text='NO'] ]", 'OK', 1800), node(6, 2, 'Click Element [ id=1 ]', 'OK', 1900),
    ];
    const s = summarizeSteps(tree);
    assert.equal(s.failure, undefined);
    assert.ok(s.phases.every((p) => p.outcome !== 'failed'));
  });

  it('a later, different failure is still found after an earlier retry that worked', () => {
    const tree = [
      node(1, 0, 'New Session', 'OK', 0),
      node(3, 0, "Find Element [ xpath=//*[@text='NO'] ]", 'Failed', 20), node(5, 0, "Find Element [ xpath=//*[@text='NO'] ]", 'OK', 900),
      node(7, 0, "Find Element [ xpath=//*[@text='Library'] ]", 'Failed', 2000),
    ];
    assert.equal(summarizeSteps(tree).failure?.locator?.value, "//*[@text='Library']");
  });
});
