/**
 * Tests written from the flows accepted in an app map. renderFlowTests on every Appium Server template, and
 * get_test_boilerplate with mapId through a real MCP client/server pair (getMyAccountInfo mocked, the
 * exploration read from a temp folder, nothing touching the network).
 */
import { describe, it, beforeAll, afterAll, vi } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const account = vi.hoisted(() => ({ isAppiumOss: true }));
vi.mock('../src/api/users.js', () => ({
  getMyAccountInfo: async () => ({ username: 'h', firstName: 'H', lastName: 'H', role: 'Admin', project: { id: 1, name: 'Default', isAppiumOss: account.isAppiumOss, created: 0, notes: null } }),
}));

import { renderFlowTests, dataEnv, envVarsFor, optionalEnvVarsFor, optionHintsFor, type CodegenFlow, type CodegenLanguage } from '../src/utils/flow-codegen.js';
import { envExampleFor } from '../src/utils/credential-env.js';
import { proposeFlows, codegenInput } from '../src/utils/exploration-flows.js';
import { registerBoilerplateTools, detectFabricationIssues } from '../src/tools/boilerplate-tools.js';
import { resetClient } from '../src/api/client.js';
import { rememberMinSdk } from '../src/utils/app-min-sdk.js';

const B = join(__dirname, '..', 'resources', 'boilerplate');
const TEMPLATES: Array<[CodegenLanguage, 'android' | 'ios', string]> = [
  ['java-junit5', 'android', 'Android-Native/Java JUnit5/AndroidNative-oss.java'],
  ['java-testng', 'android', 'Android-Native/java TestNG/AndroidNative-oss.java'],
  ['python', 'android', 'Android-Native/Python/AndroidNative-oss.py'],
  ['nodejs', 'android', 'Android-Native/NodeJS (WebDriver)/AndroidNative.js'],
  ['robot', 'android', 'Android-Native/Robot Framework/AndroidNative-oss.robot'],
  ['java-junit5', 'ios', 'iOS-Native/java-JUnit5/iOSNative-oss.java'],
  ['java-testng', 'ios', 'iOS-Native/java-TestNG/iOSNative-oss.java'],
  ['python', 'ios', 'iOS-Native/Python/iOSNative-oss.py'],
  ['nodejs', 'ios', 'iOS-Native/NodeJS (WebDriver)/iOSNative.js'],
  ['robot', 'ios', 'iOS-Native/Robot Framework/iOSNative-oss.robot'],
];
const id = (v: string) => ({ using: 'id' as const, value: v });
const flows: CodegenFlow[] = [
  { id: 'open-transfer', title: 'Open Transfer Funds', kind: 'navigate', screen: 'Transfer Funds', purpose: 'Let a customer move money between their own accounts', steps: [{ label: 'Transfer', locator: { using: 'xpath' as const, value: "//*[@text='Transfer']" } }], check: { label: 'Amount', locator: id('com.acme.bank:id/amount') } },
  { id: 'submit-transfer', title: 'Fill and submit Transfer Funds', kind: 'form', screen: 'Transfer Funds', steps: [{ label: 'Transfer', locator: { using: 'xpath' as const, value: "//*[@text='Transfer']" } }], fields: [{ label: 'Amount', locator: id('com.acme.bank:id/amount') }], choices: [{ label: 'Payee', locator: { using: 'xpath' as const, value: "(//*[contains(@class,'EditText')])[1]" } }], action: { label: 'Send', locator: { using: 'accessibility id' as const, value: 'Send money' } } },
];
const login = { user: id('com.acme.bank:id/user'), password: id('com.acme.bank:id/pass'), submit: id('com.acme.bank:id/signin') };

describe('renderFlowTests: one test per flow in every Appium Server template', () => {
  for (const [lang, platform, file] of TEMPLATES) {
    it(`${lang} ${platform}`, () => {
      const raw = readFileSync(join(B, file), 'utf8').replace(/\r\n/g, '\n');
      const out = renderFlowTests(raw, { language: lang, flows, login });
      assert.ok(out, 'the template has a test the flows can replace');
      assert.doesNotMatch(out!, /\[TEST_METHOD\]|\[testNameHere\]|BEGIN_DEMO_STEPS|ExperiBank|experitest/i, 'no placeholder or demo left');
      assert.match(out!, /com\.acme\.bank:id\/user/);
      assert.match(out!, /APP_TEST_PASSWORD/);
      assert.match(out!, /TEST_DATA_AMOUNT/);
      // A form flow checks its result only against a text the USER named (TEST_EXPECT_<FLOW>), else says it is not checked.
      assert.match(out!, /TEST_EXPECT_SUBMIT_TRANSFER/);
      assert.match(out!, /No result check: set TEST_EXPECT_SUBMIT_TRANSFER/);
      assert.match(out!, lang === 'robot' ? /IF {4}os\.environ\.get\('TEST_EXPECT_SUBMIT_TRANSFER'\)\n[\s\S]*?\n {4}ELSE\n {8}Log {4}No result check[\s\S]*? {4}WARN\n {4}END/ : /contains\(@text,/);
      assert.doesNotMatch(out!, /activateApp|activate_app|Activate Application/, 'no app activation (it sent the app away on one phone)');
      if (lang === 'nodejs') assert.match(out!, /async function freshSession\(\)[\s\S]*?require\('\.\.\/\.\.\/wdio\.conf\.js'\)[\s\S]*?await freshSession\(\)/, 'a new session goes through the hub, not the device agent');
      // A drop-down: its option is picked only when TEST_DATA_PAYEE is set, by the option's text; otherwise it stays.
      assert.match(out!, /TEST_DATA_PAYEE/);
      assert.match(out!, lang === 'robot' ? /IF {4}os\.environ\.get\('TEST_DATA_PAYEE'\)\n[\s\S]*?starts-with\(@text,"%\{TEST_DATA_PAYEE\}"\)[\s\S]*?\n {4}END/ : lang === 'python' ? /if os\.environ\.get\("TEST_DATA_PAYEE"\):/ : lang === 'nodejs' ? /if \(process\.env\['TEST_DATA_PAYEE'\]\)[\s\S]*?replaceAll\('%s'/ : /if \(System\.getenv\("TEST_DATA_PAYEE"\) != null\)/);
      assert.match(out!, /not\(contains\(@class,\\?"EditText\\?"\)\)\]\[starts-with\(@text,/, 'an option is picked by the start of its text, never the field itself');
      const tests = lang === 'python' ? out!.match(/def test_/g) : lang === 'nodejs' ? out!.match(/it\('/g) : lang === 'robot' ? out!.match(/^\S.*\n {4}\[Documentation\]/gm) : out!.match(/@Test/g);
      assert.equal(tests?.length, 2, 'one test per flow');
      // Intent: every test states its use case, start and expected outcome in the language's own documentation place,
      // and every step says what it does and what should happen.
      assert.equal(out!.match(/Use case: /g)?.length, 2, 'a use case per test');
      assert.equal(out!.match(/Expected outcome: /g)?.length, 2, 'an expected outcome per test');
      if (lang === 'python') assert.match(out!, /def test_\w+\(self\):\n {8}"""Use case: /, 'a docstring opens the test');
      else if (lang === 'robot') assert.match(out!, /\n {4}\[Documentation\] {4}Use case: [^\n]+\n {4}\.\.\. {4}Starts: /);
      else assert.match(out!, /\/\*\*\n\s+\* Use case: [\s\S]*?\*\/\n\s*(@Test|async function flow1)/, 'a doc comment above the test');
      assert.match(out!, /Tap "Transfer" -> expect: the Transfer Funds screen/);
      assert.match(out!, /Log in -> expect: the app's start screen/);
      assert.match(out!, /Enter "Amount" \(TEST_DATA_AMOUNT\) -> expect: the field holds it/);
      // Robot always reports a steps group per phase; the others only when the reporting wrapper is on (phaseGroups).
      if (lang === 'robot') assert.match(out!, /Start Steps Group {4}Log in\n[\s\S]*?Stop Steps Group\n {4}Start Steps Group {4}Go to Transfer Funds/);
      else assert.match(out!, /(\/\/|#) Go to Transfer Funds\n/);
      assert.ok(out!.split('\n').filter((l) => /Use case|-> expect|Expected outcome|Starts: |Exploration flow: /.test(l)).every((l) => !/[^\x00-\x7f]/.test(l)), 'the generated comments are ASCII (a Grid Maven project compiles with the platform encoding)');
      if (lang.startsWith('java')) assert.match(out!, /import io\.appium\.java_client\.AppiumBy;/);
      if (lang === 'python') { assert.match(out!, /^import os$/m); assert.match(out!, /AppiumBy/); }
      if (lang === 'nodejs') assert.match(out!, /reloadSession\(\)/, 'every flow after the first starts a fresh session');
      if (lang === 'robot') { assert.match(out!, /Input Password {4}id=com\.acme\.bank:id\/pass {4}%\{APP_TEST_PASSWORD\}/, 'the password is never logged'); }
      // The raw template still holds its fill-in tokens ([Enter Instance here] …); substitute() fills them later.
      const high = detectFabricationIssues(out!).filter((i) => i.severity === 'high' && i.label !== 'placeholder credentials');
      assert.equal(high.length, 0, JSON.stringify(high));
      // The generator's own tests pass its intent checks.
      for (const groups of [false, true]) {
        const g = renderFlowTests(raw, { language: lang, flows, login, phaseGroups: groups })!;
        const intent = detectFabricationIssues(g).filter((i) => /intent/.test(i.label));
        assert.equal(intent.length, 0, JSON.stringify(intent));
      }
    });
  }
  it('the user\'s purpose is the use case; phases are report steps groups when reporting is on (Grid: inline stop)', () => {
    const raw = readFileSync(join(B, 'Android-Native/Python/AndroidNative-oss.py'), 'utf8').replace(/\r\n/g, '\n');
    const out = renderFlowTests(raw, { language: 'python', flows, login, phaseGroups: true })!;
    assert.match(out, /"""Use case: Let a customer move money between their own accounts\n/);
    assert.match(out, /"""Use case: Fill in and submit the form on the Transfer Funds screen\.\n/, 'derived when the user gave none');
    const groups = out.match(/startStepsGroup", "([^"]+)"/g)!.map((g) => g.replace(/.*", "|"$/g, ''));
    assert.deepEqual(groups.slice(0, 4), ['Log in', 'Go to Transfer Funds', 'Check the result', 'Log in']);
    assert.equal(out.match(/startStepsGroup"/g)!.length, out.match(/stopStepsGroup"\)/g)!.length, 'every group is closed');
    const grid = renderFlowTests(readFileSync(join(B, 'Android-Native/Python/AndroidNative.py'), 'utf8').replace(/\r\n/g, '\n'), { language: 'python', flows, login, phaseGroups: true, grid: true })!;
    assert.match(grid, /stopStepsGroup\(\)"\)/);
    // A purpose cannot break out of the docstring or a Javadoc.
    const evil = [{ ...flows[0], purpose: 'a """ b */ c ${x}' }];
    assert.doesNotMatch(renderFlowTests(raw, { language: 'python', flows: evil, login })!, /a """ b/);
    const java = renderFlowTests(readFileSync(join(B, 'Android-Native/Java JUnit5/AndroidNative-oss.java'), 'utf8').replace(/\r\n/g, '\n'), { language: 'java-junit5', flows: evil, login })!;
    assert.doesNotMatch(java, /b \*\/ c/);
    const robot = renderFlowTests(readFileSync(join(B, 'Android-Native/Robot Framework/AndroidNative-oss.robot'), 'utf8').replace(/\r\n/g, '\n'), { language: 'robot', flows: evil, login })!;
    assert.match(robot, /c \\\$\{x\}/, 'a Robot variable in the purpose is escaped');
  });

  it('a step found below the fold scrolls to it first, with a helper written for each client', () => {
    const deep: CodegenFlow[] = [{ id: 'open-about', title: 'Open About', kind: 'navigate', screen: 'About', steps: [{ label: 'About', locator: id('com.acme.bank:id/about'), scrollPage: 2 }], check: { label: 'Version', locator: id('com.acme.bank:id/version') } }];
    const cases: Array<[CodegenLanguage, string, boolean, RegExp, RegExp]> = [
      ['java-junit5', 'Android-Native/Java JUnit5/AndroidNative-oss.java', false, /private void scrollTo\(By by, int pages\)[\s\S]*?PointerInput/, /scrollTo\(By\.id\("com\.acme\.bank:id\/about"\), 4\); \/\/ below the fold/],
      ['java-junit5', 'Android-Native/Java JUnit5/AndroidNative.java', true, /private void scrollTo\(By by, int pages\)[\s\S]*?TouchAction/, /scrollTo\(By\.id\("com\.acme\.bank:id\/about"\), 4\);/],
      ['python', 'Android-Native/Python/AndroidNative-oss.py', false, /def scroll_to\(self, by, value, pages\):[\s\S]*?self\.driver\.swipe\(/, /self\.scroll_to\(By\.ID, "com\.acme\.bank:id\/about", 4\)/],
      ['nodejs', 'Android-Native/NodeJS (WebDriver)/AndroidNative.js', false, /async function scrollTo\(selector, pages\)[\s\S]*?driver\.swipe\(\{ from:/, /await scrollTo\('id=com\.acme\.bank:id\/about', 4\);/],
      ['nodejs', 'Android-Native/NodeJS (WebDriver)/AndroidNative.js', true, /async function scrollTo\(selector, pages\)[\s\S]*?driver\.touchAction\(/, /await scrollTo\(/],
      ['robot', 'Android-Native/Robot Framework/AndroidNative-oss.robot', false, /\*\*\* Keywords \*\*\*\nScroll Until Visible\n {4}\[Arguments\]/, /Scroll Until Visible {4}id=com\.acme\.bank:id\/about {4}4\n {4}# Tap "About"/],
    ];
    for (const [lang, file, grid, helper, call] of cases) {
      const raw = readFileSync(join(B, file), 'utf8').replace(/\r\n/g, '\n');
      const out = renderFlowTests(raw, { language: lang, flows: deep, login, grid })!;
      assert.match(out, helper, `${lang} ${file} helper`);
      assert.match(out, call, `${lang} ${file} call`);
      assert.equal(detectFabricationIssues(out).filter((i) => /intent/.test(i.label)).length, 0, `${lang} intent`);
      // No helper when nothing needs scrolling.
      assert.doesNotMatch(renderFlowTests(raw, { language: lang, flows, login, grid })!, /scrollTo|scroll_to|Scroll Until Visible/);
    }
  });

  it('a first-launch step is tapped only when it is shown, with a helper written for each client', () => {
    const welcome: CodegenFlow[] = [{ id: 'open-library', title: 'Open Library', kind: 'navigate', screen: 'Library',
      steps: [{ label: 'Skip', locator: id('com.acme.reader:id/skip'), once: true, leadsTo: 'Home' }, { label: 'Library', locator: id('com.acme.reader:id/library') }],
      check: { label: 'Library', locator: id('com.acme.reader:id/library_title') } }];
    const cases: Array<[CodegenLanguage, string, boolean, RegExp, RegExp]> = [
      ['java-junit5', 'Android-Native/Java JUnit5/AndroidNative-oss.java', false, /private void tapIfShown\(By by\)[\s\S]*?Duration\.ofSeconds\(5\)[\s\S]*?catch \(org\.openqa\.selenium\.TimeoutException e\)/, /tapIfShown\(By\.id\("com\.acme\.reader:id\/skip"\)\); \/\/ Tap "Skip" if it is shown/],
      ['java-testng', 'Android-Native/java TestNG/AndroidNative.java', true, /private void tapIfShown\(By by\)[\s\S]*?new WebDriverWait\(driver, 5\)\.until\(ExpectedConditions\.presenceOfElementLocated/, /tapIfShown\(By\.id\("com\.acme\.reader:id\/skip"\)\);/],
      ['python', 'Android-Native/Python/AndroidNative-oss.py', false, /def tap_if_shown\(self, by, value, timeout=5\):[\s\S]*?element = self\.find\(by, value, timeout\)\n[\s\S]*?except TimeoutException:/, /self\.tap_if_shown\(By\.ID, "com\.acme\.reader:id\/skip"\)  # Tap "Skip" if it is shown/],
      ['python', 'Android-Native/Python/AndroidNative.py', true, /element = self\._wait\(by, value, timeout\)/, /self\.tap_if_shown\(/],
      ['nodejs', 'Android-Native/NodeJS (WebDriver)/AndroidNative.js', false, /async function tapIfShown\(selector\)[\s\S]*?waitForDisplayed\(\{ timeout: 5000 \}\)/, /await tapIfShown\('id=com\.acme\.reader:id\/skip'\);/],
      ['nodejs', 'Android-Native/NodeJS (WebDriver)/AndroidNative.js', true, /waitForExist\(\{ timeout: 5000 \}\)/, /await tapIfShown\(/],
      ['robot', 'Android-Native/Robot Framework/AndroidNative-oss.robot', false, /\*\*\* Keywords \*\*\*\nTap If Shown\n {4}\[Arguments\] {4}\$\{locator\}[\s\S]*?Wait Until Element Is Visible {4}\$\{locator\} {4}5s/, /Tap If Shown {4}id=com\.acme\.reader:id\/skip/],
    ];
    for (const [lang, file, grid, helper, call] of cases) {
      const raw = readFileSync(join(B, file), 'utf8').replace(/\r\n/g, '\n');
      const out = renderFlowTests(raw, { language: lang, flows: welcome, grid })!;
      assert.match(out, helper, `${lang} ${file} helper`);
      assert.match(out, call, `${lang} ${file} call`);
      // The next step is an ordinary tap: only the first-launch step is optional.
      assert.match(out, /com\.acme\.reader:id\/library"?'?\)?\)?\.click\(\)|Wait And Click {4}id=com\.acme\.reader:id\/library/, `${lang} ${file}: the next step still waits`);
      if (lang === 'python') {
        assert.match(out, /^from selenium\.common\.exceptions import TimeoutException$/m, 'the exception is imported');
        assert.equal(out.match(/import TimeoutException/g)!.length, 1, 'imported once');
      }
      // The raw template still holds its connection placeholders (filled in by get_test_boilerplate): those are not this test's.
      const high = detectFabricationIssues(out).filter((i) => i.severity === 'high' && i.label !== 'placeholder credentials');
      assert.equal(high.length, 0, `${lang} ${file}: nothing high: ${JSON.stringify(high)}`);
      // No helper when no step is a first-launch step.
      assert.doesNotMatch(renderFlowTests(raw, { language: lang, flows, login, grid })!, /tapIfShown|tap_if_shown|Tap If Shown/);
    }
  });

  it('Android: every step looks past a first-use sheet (Back closes it); iOS tests have no such helper', () => {
    const cases: Array<[CodegenLanguage, string, boolean, RegExp, RegExp]> = [
      ['java-junit5', 'Android-Native/Java JUnit5/AndroidNative-oss.java', false, /private WebElement findPastSheet\(By by\)[\s\S]*?catch \(org\.openqa\.selenium\.TimeoutException e\)[\s\S]*?driver\.navigate\(\)\.back\(\);\n\s*return find\(by\);/, /findPastSheet\(By\.id\("com\.acme\.bank:id\/amount"\)\); \/\/ Check/],
      ['java-testng', 'Android-Native/java TestNG/AndroidNative.java', true, /private WebElement findPastSheet/, /findPastSheet\(By\.id\("com\.acme\.bank:id\/user"\)\)\.sendKeys\(/],
      ['python', 'Android-Native/Python/AndroidNative-oss.py', false, /def find_past_sheet\(self, by, value, timeout=20\):[\s\S]*?return self\.find\(by, value, timeout\)\n[\s\S]*?self\.driver\.back\(\)/, /self\.find_past_sheet\(By\.XPATH, "\/\/\*\[@text='Transfer'\]"\)\.click\(\)/],
      ['python', 'Android-Native/Python/AndroidNative.py', true, /return self\._wait\(by, value, timeout\)/, /self\.find_past_sheet\(/],
      ['nodejs', 'Android-Native/NodeJS (WebDriver)/AndroidNative.js', false, /async function findPastSheet\(selector\)[\s\S]*?await driver\.back\(\);/, /await \(await findPastSheet\('[^\n]*Transfer[^\n]*'\)\)\.click\(\);/],
      ['robot', 'Android-Native/Robot Framework/AndroidNative-oss.robot', false, /\nFind Past Sheet\n {4}\[Arguments\] {4}\$\{locator\}[\s\S]*?Go Back/, /Find Past Sheet {4}xpath=\/\/\*\[@text='Transfer'\]\n {4}Wait And Click {4}xpath=\/\/\*\[@text='Transfer'\]/],
    ];
    for (const [lang, file, grid, helper, call] of cases) {
      const raw = readFileSync(join(B, file), 'utf8').replace(/\r\n/g, '\n');
      const out = renderFlowTests(raw, { language: lang, flows, login, grid, platform: 'android' })!;
      assert.match(out, helper, `${lang} ${file} helper`);
      assert.match(out, call, `${lang} ${file} call`);
      assert.match(out, /design_bottom_sheet/, `${lang} ${file}: the sheet is Android's modal bottom sheet`);
      if (lang === 'python') assert.equal(out.match(/^from selenium\.common\.exceptions import TimeoutException$/gm)?.length, 1, 'imported once');
      const high = detectFabricationIssues(out).filter((i) => i.severity === 'high' && i.label !== 'placeholder credentials');
      assert.equal(high.length, 0, `${lang} ${file}: nothing high: ${JSON.stringify(high)}`);
    }
    for (const [lang, , file] of TEMPLATES.filter(([, p]) => p === 'ios').map(([l, p, f]) => [l, p, f] as const)) {
      const out = renderFlowTests(readFileSync(join(B, file), 'utf8').replace(/\r\n/g, '\n'), { language: lang, flows, login, platform: 'ios' })!;
      assert.doesNotMatch(out, /findPastSheet|find_past_sheet|Find Past Sheet/, `${lang} iOS`);
    }
  });

  // Appium Grid projects: the same tests from the Grid templates, with the Grid's client API.
  const GRID: Array<[CodegenLanguage, 'android' | 'ios', string]> = [
    ['java-junit5', 'android', 'Android-Native/Java JUnit5/AndroidNative.java'],
    ['java-testng', 'android', 'Android-Native/java TestNG/AndroidNative.java'],
    ['python', 'android', 'Android-Native/Python/AndroidNative.py'],
    ['nodejs', 'android', 'Android-Native/NodeJS (WebDriver)/AndroidNative.js'],
    ['java-junit5', 'ios', 'iOS-Native/java-JUnit5/iOSNative.java'],
    ['java-testng', 'ios', 'iOS-Native/java-TestNG/iOSNative.java'],
    ['python', 'ios', 'iOS-Native/Python/iOSNative.py'],
    ['nodejs', 'ios', 'iOS-Native/NodeJS (WebDriver)/iOSNative.js'],
  ];
  for (const [lang, platform, file] of GRID) {
    it(`Grid: ${lang} ${platform}`, () => {
      const raw = readFileSync(join(B, file), 'utf8').replace(/\r\n/g, '\n');
      const out = renderFlowTests(raw, { language: lang, flows, login, grid: true });
      assert.ok(out, 'the Grid template has a test the flows can replace');
      // (The Python Grid templates' header comment names the framework's vendor; only demo content counts here.)
      assert.doesNotMatch(out!, /\[TEST_METHOD\]|\[testNameHere\]|BEGIN_DEMO_STEPS|ExperiBank|com\.experitest/i, 'no placeholder or demo left');
      const tests = lang === 'python' ? out!.match(/def test_/g) : lang === 'nodejs' ? out!.match(/it\('/g) : out!.match(/@Test/g);
      assert.equal(tests?.length, 2, 'one test per flow');
      if (lang.startsWith('java')) {
        assert.match(out!, /MobileBy\.AccessibilityId\("Send money"\)/, 'java-client 7.6 has MobileBy, not AppiumBy');
        assert.doesNotMatch(out!, /AppiumBy/);
        assert.match(out!, /import io\.appium\.java_client\.MobileBy;/);
        // Every import is used: the demo's ScreenOrientation import stayed behind and the IDE flagged it.
        for (const [, name] of out!.matchAll(/^import (?!static)[\w.]+\.([A-Z]\w*);$/gm)) {
          assert.ok(new RegExp(`\\b${name}\\b`).test(out!.replace(/^import .*$/gm, '')), `unused import ${name}`);
        }
      }
      if (lang === 'python') {
        assert.match(out!, /self\._wait\(By\.ID, "com\.acme\.bank:id\/user"\)/, 'the Grid template\'s wait helper (wraps JWP element dicts)');
        assert.doesNotMatch(out!, /self\.find\(/);
      }
      assert.match(out!, /TEST_EXPECT_SUBMIT_TRANSFER/);
    });
  }

  it('names test data variables from field labels', () => {
    assert.equal(dataEnv('Checking ($1,000.00)'), 'TEST_DATA_CHECKING');
    assert.equal(dataEnv('Check Amount'), 'TEST_DATA_CHECK_AMOUNT');
  });
});

describe('get_test_boilerplate with mapId', () => {
  let client: Client;
  const dir = mkdtempSync(join(tmpdir(), 'dai-stage3-'));
  const saved = process.env.MCP_EXPLORATION_DIR;
  const loc = (v: string) => ({ using: 'xpath' as const, value: `//*[@text='${v}']` });
  const manifest = (accepted: string[]) => ({
    app: { platform: 'android', appId: 'com.acme.bank', activity: '.Main', version: '3.1' }, device: { name: 'Pixel', os: 'Android', version: '14' },
    startedAt: '', stoppedBecause: 'finished', taps: 5, notes: [],
    screens: [
      { signature: 'a', title: 'Sign in', foreground: null, path: [], elements: 5, assertable: [], navigation: [], notVisited: [], login: 'done', loginLocators: login },
      { signature: 'b', title: 'Home', foreground: null, path: [], elements: 20, assertable: [{ label: 'Balance', locator: loc('Balance') }], navigation: [], notVisited: [] },
      { signature: 'c', title: 'Transfer', foreground: null, path: [{ label: 'Transfer', locator: loc('Transfer') }], elements: 9, assertable: [{ label: 'Amount', locator: loc('Amount') }], navigation: [],
        notVisited: [{ label: 'Amount', kind: 'input', reason: '', locator: id('com.acme.bank:id/amount') }, { label: 'Send money', kind: 'action', reason: '', locator: loc('Send money') }] },
    ],
    acceptedFlows: accepted.map((a) => ({ id: a, title: a, acceptedAt: '' })),
  });
  beforeAll(async () => {
    process.env.MCP_EXPLORATION_DIR = dir;
    writeFileSync(join(dir, 'explore-bank1.json'), JSON.stringify(manifest(['login', 'open-transfer', 'submit-transfer'])));
    writeFileSync(join(dir, 'explore-none1.json'), JSON.stringify(manifest([])));
    // An app the exploration found on the phone (installedApp): no activity known, the start screen's activity seen.
    const inst = manifest(['open-transfer']);
    inst.app = { platform: 'android', appId: 'com.acme.bank', source: 'installed' } as never;
    inst.screens = inst.screens.filter((x) => !x.login).map((x) => (x.path.length ? x : { ...x, foreground: '.HomeActivity' })) as never;
    writeFileSync(join(dir, 'explore-inst1.json'), JSON.stringify(inst));
    resetClient('https://unreachable.invalid', 'aut_1_harness_key', 'harness');
    const server = new McpServer({ name: 'h', version: '0' });
    registerBoilerplateTools(server);
    client = new Client({ name: 'hc', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
  });
  afterAll(() => { if (saved === undefined) delete process.env.MCP_EXPLORATION_DIR; else process.env.MCP_EXPLORATION_DIR = saved; rmSync(dir, { recursive: true, force: true }); });
  const call = async (args: Record<string, unknown>) => (await client.callTool({ name: 'get_test_boilerplate', arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };

  it('an app explored as installed on the phone: tests launch it (no app capability, noReset, the start activity seen)', async () => {
    const r = await call({ platform: 'android', language: 'python', mapId: 'explore-inst1', outputFormat: 'json' });
    assert.notEqual(r.isError, true, r.content[0].text);
    const j = JSON.parse(r.content[0].text);
    const test = j.files.find((f: { filename: string; content: string }) => /def test_/.test(f.content)).content as string;
    assert.doesNotMatch(test, /set_capability\('app'/, 'no cloud install of an app that is not in the repository');
    assert.match(test, /'appActivity', '\.HomeActivity'/);
    assert.match(test, /'appium:noReset', True/);
    assert.match(JSON.stringify(j), /explored as it is installed on the phones/);
  });

  it('writes one runnable test per accepted flow, with the report key and the test data named', async () => {
    const r = await call({ platform: 'android', language: 'python', mapId: 'explore-bank1', outputFormat: 'json' });
    assert.notEqual(r.isError, true, r.content[0].text);
    const j = JSON.parse(r.content[0].text);
    assert.equal(j.runnable, true);
    assert.equal(j.requiresVerifiedSelectors, false);
    assert.equal(j.placeholderWarning, undefined);
    assert.doesNotMatch(j.appNote, /PLACEHOLDER/, 'the app note does not call real steps a placeholder');
    assert.match(j.appNote, /explore-bank1/);
    assert.deepEqual(j.exploration.tests.map((t: { flow: string }) => t.flow), ['login', 'open-transfer', 'submit-transfer']);
    assert.deepEqual(j.exploration.testData, ['APP_TEST_USER', 'APP_TEST_PASSWORD', 'TEST_DATA_AMOUNT']);
    const test = j.files.find((f: { filename: string; content: string }) => f.filename.endsWith('.py') && /def test_/.test(f.content)).content as string;
    assert.match(test, /digitalai:explorationRun/);
    assert.match(test, /explore-bank1/);
    assert.match(test, /com\.acme\.bank/, 'the app comes from the exploration');
    assert.equal((test.match(/def test_/g) ?? []).length, 3);
    assert.doesNotMatch(test, /ExperiBank|PLACEHOLDER TEST BODY/);
    assert.deepEqual(detectFabricationIssues(test).filter((i) => i.severity === 'high'), [], 'the finished file passes validate_test_script');
    const env = j.files.find((f: { filename: string }) => f.filename === '.env.example').content as string;
    for (const v of ['DIGITAL_AI_ACCESS_KEY=', 'APP_TEST_USER=', 'APP_TEST_PASSWORD=', 'TEST_DATA_AMOUNT=']) assert.match(env, new RegExp(`^${v}$`, 'm'), `${v} listed, empty`);
    assert.match(j.exploration.next, /already set in your shell[\s\S]*never choose test data/);
    // The server's saved key is not the test run's: two agents stopped with the variable unset and nothing to tell the user.
    assert.match(j.exploration.next, /server's own key \(its saved profile, kept in the OS keychain\) is NOT passed to tests run in a terminal[\s\S]*Digital\.ai Testing web portal/);
    // The map is not sent back by default (it made the answer 63 KB, over a client's tool-result limit).
    assert.equal(j.files.some((f: { filename: string }) => f.filename.startsWith('exploration/')), false);
    assert.match(j.exploration.map, /mapOutputDir: <the project folder>: the server writes the map there itself/);
    assert.match(j.exploration.map, /explorationFile also accepts a map file outside the project/);
  });

  it('mapOutputDir: the server writes the map into the project itself; a bad path is refused; a container says it cannot', async () => {
    const project = mkdtempSync(join(tmpdir(), 'dai-map-project-'));
    try {
      const j = JSON.parse((await call({ platform: 'android', language: 'python', mapId: 'explore-bank1', mapOutputDir: project, outputFormat: 'json' })).content[0].text);
      const file = join(project, 'exploration', 'explore-bank1.json');
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).jobId, 'explore-bank1', 'written under exploration/, named after the map');
      assert.ok(j.exploration.map.startsWith(`Written to ${file}`), j.exploration.map);
      assert.match(j.exploration.map, /nothing needs copying/);
      assert.ok(!j.files.some((f: { filename: string }) => f.filename.startsWith('exploration/')), 'not inside the answer');
      // The plain-text answer names the same place (it used to leave it out).
      const human = (await call({ platform: 'android', language: 'python', mapId: 'explore-bank1', mapOutputDir: project, outputFormat: 'human' })).content[0].text;
      assert.ok(human.includes(`> **Map:** Written to ${file}`), human.slice(0, 600));
      assert.match(human, /> \*\*Next:\*\* /);
      // A path that is not absolute is refused before anything is generated or written.
      const bad = await call({ platform: 'android', language: 'python', mapId: 'explore-bank1', mapOutputDir: 'my-tests' });
      assert.equal(bad.isError, true);
      assert.match(bad.content[0].text, /mapOutputDir: Invalid path: "my-tests" must be an absolute path.*Nothing was generated/);
      // A call that is refused later leaves nothing in the project.
      const other = mkdtempSync(join(tmpdir(), 'dai-map-project-'));
      const refused = await call({ platform: 'android', language: 'python', mapId: 'explore-none1', mapOutputDir: other });
      assert.equal(refused.isError, true);
      assert.equal(existsSync(join(other, 'exploration')), false);
      rmSync(other, { recursive: true, force: true });
      // Docker: the project folder is not on the server's disk, so the map travels in the answer and the answer says why.
      const mode = process.env.MCP_DEPLOYMENT_MODE;
      process.env.MCP_DEPLOYMENT_MODE = 'docker';
      try {
        rmSync(join(project, 'exploration'), { recursive: true, force: true });
        const d = JSON.parse((await call({ platform: 'android', language: 'python', mapId: 'explore-bank1', mapOutputDir: project, outputFormat: 'json' })).content[0].text);
        assert.match(d.exploration.map, /^mapOutputDir was not used: the server runs in a container and cannot reach the project folder\. Included as exploration\/explore-bank1\.json/);
        assert.ok(d.files.some((f: { filename: string }) => f.filename === 'exploration/explore-bank1.json'));
        assert.equal(existsSync(join(project, 'exploration')), false);
      } finally {
        if (mode === undefined) delete process.env.MCP_DEPLOYMENT_MODE; else process.env.MCP_DEPLOYMENT_MODE = mode;
      }
    } finally { rmSync(project, { recursive: true, force: true }); }
  });

  it('a map whose build is known to need a newer Android: the device query asks for it, unless a version is passed', async () => {
    const data = mkdtempSync(join(tmpdir(), 'dai-minsdk-'));
    const savedData = process.env.MCP_DATA_DIR;
    process.env.MCP_DATA_DIR = data;
    try {
      const withBuild = manifest(['open-transfer']);
      (withBuild.app as Record<string, unknown>).repositoryId = 4711;
      writeFileSync(join(dir, 'explore-sdk1.json'), JSON.stringify(withBuild));
      const gen = async (extra: Record<string, unknown> = {}) => {
        const j = JSON.parse((await call({ platform: 'android', language: 'python', mapId: 'explore-sdk1', outputFormat: 'json', ...extra })).content[0].text);
        return { j, test: j.files.find((f: { content: string }) => /def test_/.test(f.content)).content as string };
      };
      // Nothing known: no version clause.
      assert.doesNotMatch((await gen()).test, /@version/);
      rememberMinSdk('https://unreachable.invalid', 4711, 35, { packageName: 'com.acme.bank' });
      const known = await gen();
      assert.match(known.test, /@category='PHONE' and @version>='15\.0'"/);
      assert.doesNotMatch(known.test, /@version</, 'no upper bound');
      assert.match(known.j.deviceQueryNote, /deviceQuery asks for @version>='15\.0': this build needs Android 15 \(SDK 35\) or newer \(learned from a failed install on \d{4}-\d{2}-\d{2}\)/);
      // A version the caller passes wins.
      const pinned = await gen({ osVersion: '16' });
      assert.match(pinned.test, /@version>='16\.0' and @version<'17\.0'/);
      assert.doesNotMatch(pinned.j.deviceQueryNote, /learned from a failed install/);
    } finally {
      if (savedData === undefined) delete process.env.MCP_DATA_DIR; else process.env.MCP_DATA_DIR = savedData;
      rmSync(data, { recursive: true, force: true });
    }
  });

  it('returns the map only on request', async () => {
    const r = await call({ platform: 'android', language: 'python', mapId: 'explore-bank1', includeMap: true, outputFormat: 'json' });
    const j = JSON.parse(r.content[0].text);
    // Local: the server writes the project copy and names it, so the answer stays small.
    assert.ok(!j.files.some((f: { filename: string }) => f.filename === 'exploration/explore-bank1.json'), 'not inside the answer');
    const written = /^Written to (.+\.json): copy that file into the project as exploration\/explore-bank1\.json/.exec(j.exploration.map);
    assert.ok(written, j.exploration.map);
    assert.equal(JSON.parse(readFileSync(written[1], 'utf8')).jobId, 'explore-bank1');
    // Docker: the server's file system is not the user's, so the map travels in the answer.
    const mode = process.env.MCP_DEPLOYMENT_MODE;
    process.env.MCP_DEPLOYMENT_MODE = 'docker';
    try {
      const d = JSON.parse((await call({ platform: 'android', language: 'python', mapId: 'explore-bank1', includeMap: true, outputFormat: 'json' })).content[0].text);
      const map = d.files.find((f: { filename: string }) => f.filename === 'exploration/explore-bank1.json');
      assert.ok(map, 'map file included');
      assert.equal(JSON.parse(map.content).jobId, 'explore-bank1');
      assert.match(d.exploration.map, /^Included as exploration\/explore-bank1\.json/);
    } finally {
      if (mode === undefined) delete process.env.MCP_DEPLOYMENT_MODE; else process.env.MCP_DEPLOYMENT_MODE = mode;
    }
  });

  it('names the reports after the app, pins the explored build, and names the result-check variables', async () => {
    const r = await call({ platform: 'android', language: 'java-junit5', mapId: 'explore-bank1', outputFormat: 'json' });
    const j = JSON.parse(r.content[0].text);
    const test = j.files.find((f: { filename: string; content: string }) => /@Test/.test(f.content)).content as string;
    assert.match(test, /digitalai:testName", "com\.acme\.bank - explored flows"/);
    assert.doesNotMatch(test, /My First Mobile Test/);
    assert.match(test, /digitalai:appReleaseVersion", "3\.1"/, 'the build the exploration mapped');
    assert.match(j.exploration.optionalTestData.join(' '), /TEST_EXPECT_SUBMIT_TRANSFER/);
    assert.match(j.exploration.optionalTestDataNote, /Never a value that changes per run or per user/);
    const env = j.files.find((f: { filename: string }) => f.filename === '.env.example').content as string;
    assert.match(env, /^# TEST_EXPECT_SUBMIT_TRANSFER=$/m);
  });

  it('generates for an Appium Grid project too', async () => {
    account.isAppiumOss = false;
    try {
      const r = await call({ platform: 'android', language: 'java-junit5', mapId: 'explore-bank1', outputFormat: 'json' });
      assert.notEqual(r.isError, true, r.content[0].text);
      const j = JSON.parse(r.content[0].text);
      assert.equal(j.serverMode, 'grid');
      const test = j.files.find((f: { filename: string; content: string }) => /@Test/.test(f.content)).content as string;
      assert.equal((test.match(/@Test/g) ?? []).length, 3);
      assert.doesNotMatch(test, /AppiumBy/);
    } finally { account.isAppiumOss = true; }
  });

  it('an installed app on an Appium Grid project: no app capability there either, in every Grid language', async () => {
    account.isAppiumOss = false;
    try {
      for (const language of ['java-junit5', 'java-testng', 'python', 'nodejs']) {
        const r = await call({ platform: 'android', language, mapId: 'explore-inst1', outputFormat: 'json' });
        assert.notEqual(r.isError, true, `${language}: ${r.content[0].text.slice(0, 300)}`);
        const j = JSON.parse(r.content[0].text);
        assert.equal(j.serverMode, 'grid');
        const all = (j.files as Array<{ content: string }>).map((f) => f.content).join('\n');
        assert.doesNotMatch(all, /cloud:com\.acme\.bank/, `${language}: the cloud is not asked to install an app the repository does not hold`);
        assert.match(all, /com\.acme\.bank/, `${language}: the package still names the app to launch`);
        assert.match(all, /\.HomeActivity/, `${language}: with the start activity the exploration saw`);
        // Java and Python send it under its plain name; wdio 7's validator rejects an unprefixed capability.
        if (language === 'nodejs') { assert.match(all, /'appium:noReset': true/); assert.doesNotMatch(all, /^\s*'noReset'/m); }
        else assert.match(all, /["']noReset["']\s*[,:\]]\s*(true|True)|\['noReset'\] = True/, `${language}: noReset under its plain name`);
        assert.doesNotMatch(JSON.stringify(j), /appReset ignored/, `${language}: no note about an option the caller never passed`);
        assert.match(JSON.stringify(j), /explored as it is installed on the phones/);
      }
    } finally { account.isAppiumOss = true; }
  });

  it('refuses flows nobody accepted, another app, and a run with no accepted flow', async () => {
    let r = await call({ platform: 'android', language: 'python', mapId: 'explore-none1' });
    assert.match(r.content[0].text, /no flow of explore-none1 has been accepted/);
    r = await call({ platform: 'android', language: 'python', mapId: 'explore-bank1', flows: ['open-home'] });
    assert.match(r.content[0].text, /only flows the user accepted/);
    r = await call({ platform: 'android', language: 'python', mapId: 'explore-bank1', packageName: 'com.other.app' });
    assert.match(r.content[0].text, /the exploration is of com\.acme\.bank/);
    r = await call({ platform: 'ios', language: 'python', mapId: 'explore-bank1' });
    assert.match(r.content[0].text, /android app, not ios/);
  });
});

describe('a locator that holds a line break (a two-line label, an iOS name read from its label)', () => {
  const twoLines: CodegenFlow[] = [{ id: 'open-offers', title: 'Open Offers', kind: 'navigate', screen: 'Offers', steps: [{ label: 'Offers\nfor you', locator: { using: 'accessibility id', value: 'Offers\nfor you' } }] }];
  for (const [lang, platform, file] of TEMPLATES.filter(([, p]) => p === 'ios')) {
    it(`${lang} ${platform}: the line break is written as an escape, never raw inside the literal`, () => {
      const out = renderFlowTests(readFileSync(join(B, file), 'utf8').replace(/\r\n/g, '\n'), { language: lang, flows: twoLines })!;
      assert.ok(out);
      assert.doesNotMatch(out, /Offers\nfor you/, 'a raw line break would end the string (or the Robot row) in the middle');
      assert.match(out, /Offers\\nfor you/);
    });
  }
});

describe('a drop-down value that matches no option names the field, the value and the options', () => {
  const withOptions = (options?: string[]): CodegenFlow[] => [{
    id: 'submit-bill-pay', title: 'Fill and submit Bill Pay', kind: 'form', screen: 'Bill Pay', steps: [],
    fields: [{ label: 'Amount', locator: id('com.acme.bank:id/amount') }],
    choices: [{ label: 'Payee', locator: id('com.acme.bank:id/payee'), ...(options ? { options } : {}) }],
    action: { label: 'Pay', locator: id('com.acme.bank:id/pay') },
  }];
  const files: Array<[CodegenLanguage, string, boolean]> = [
    ['java-junit5', 'Android-Native/Java JUnit5/AndroidNative-oss.java', false],
    ['java-junit5', 'Android-Native/Java JUnit5/AndroidNative.java', true],
    ['python', 'Android-Native/Python/AndroidNative-oss.py', false],
    ['python', 'Android-Native/Python/AndroidNative.py', true],
    ['nodejs', 'Android-Native/NodeJS (WebDriver)/AndroidNative.js', false],
    ['robot', 'Android-Native/Robot Framework/AndroidNative-oss.robot', false],
  ];
  for (const [lang, file, grid] of files) {
    it(`${lang}${grid ? ' (Grid)' : ''}`, () => {
      const raw = readFileSync(join(B, file), 'utf8').replace(/\r\n/g, '\n');
      const out = renderFlowTests(raw, { language: lang, flows: withOptions(['Alpha Power', 'Beta Water', 'Café Gas']), login, grid })!;
      assert.match(out, /Payee: no option starts with /, `${lang}: the failure names the field`);
      assert.match(out, /the exploration saw: Alpha Power, Beta Water, Caf(\\u00e9|é) Gas/, `${lang}: the failure names the options`);
      assert.match(out, /Set TEST_DATA_PAYEE to the start of one of them/);
      if (lang === 'robot') {
        assert.match(out, /\$\{picked\}= {4}Run Keyword And Return Status {4}Wait Until Element Is Visible {4}xpath=[^\n]*TEST_DATA_PAYEE[^\n]* {4}20s\n {8}IF {4}not \$\{picked\} {4}Fail {4}Payee: no option starts with "%\{TEST_DATA_PAYEE\}"/);
      } else {
        // The value comes from the environment at run time, between the two literal parts.
        assert.match(out, lang === 'python' ? /except TimeoutException:\n\s+raise AssertionError\("Payee[^\n]*" \+ os\.environ\["TEST_DATA_PAYEE"\] \+ "[^\n]*"\) from None/
          : lang === 'nodejs' ? /throw new Error\('Payee[^\n]*' \+ process\.env\['TEST_DATA_PAYEE'\] \+ '[^\n]*', \{ cause: e \}\)/
            : /catch \(org\.openqa\.selenium\.TimeoutException e\) \{\n\s+throw new AssertionError\("Payee[^\n]*" \+ System\.getenv\("TEST_DATA_PAYEE"\) \+ "[^\n]*", e\);/);
        assert.doesNotMatch(out, /é/, `${lang}: generated code stays ASCII (Grid Maven compiles with the platform encoding)`);
      }
      if (lang === 'python') assert.match(out, /^from selenium\.common\.exceptions import .*TimeoutException/m, 'the exception it catches is imported');
      const none = renderFlowTests(raw, { language: lang, flows: withOptions(), login, grid })!;
      assert.match(none, /Payee: no option starts with /, `${lang}: still named without options`);
      assert.doesNotMatch(none, /the exploration saw/);
    });
  }

  it('long option lists are clipped', () => {
    const raw = readFileSync(join(B, 'Android-Native/Python/AndroidNative-oss.py'), 'utf8').replace(/\r\n/g, '\n');
    const out = renderFlowTests(raw, { language: 'python', flows: withOptions(Array.from({ length: 14 }, (_, i) => `Payee ${i + 1}`)), login })!;
    assert.match(out, /Payee 10, \.\.\./);
    assert.doesNotMatch(out, /Payee 11/);
  });

  it('.env.example lists the options next to the drop-down variable', () => {
    const f = withOptions(['Alpha Power', 'Beta Water']);
    const env = envExampleFor(envVarsFor(f), optionalEnvVarsFor(f), optionHintsFor(f)).content;
    assert.match(env, /^# TEST_DATA_PAYEE= {3}\(options seen: Alpha Power \| Beta Water\)$/m);
    assert.match(envExampleFor(envVarsFor(withOptions()), optionalEnvVarsFor(withOptions()), optionHintsFor(withOptions())).content, /^# TEST_DATA_PAYEE=$/m);
  });

  it('the options read by the exploration reach the generated flow', () => {
    const m = {
      app: { id: 'com.acme.bank', platform: 'android' }, screens: [
        { title: 'Home', path: [], assertable: [], navigation: [{ label: 'Bill Pay', locator: id('com.acme.bank:id/billpay') }], notVisited: [] },
        { title: 'Bill Pay', path: [{ label: 'Bill Pay', locator: id('com.acme.bank:id/billpay') }], assertable: [], navigation: [], notVisited: [
          { label: 'Select payee', field: 'Payee', kind: 'choice', locator: id('com.acme.bank:id/payee'), options: ['Alpha Power', 'Beta Water'] },
          { label: 'Pay', kind: 'action', locator: id('com.acme.bank:id/pay') },
        ] },
      ],
    } as unknown as Parameters<typeof proposeFlows>[0];
    const proposed = proposeFlows(m).find((f) => f.kind === 'form')!;
    const { flows: out } = codegenInput(m, [proposed.id]);
    assert.deepEqual(out[0].choices?.[0].options, ['Alpha Power', 'Beta Water']);
  });
});

describe('every test first checks that its session is in the kind of project it was written for', () => {
  const files: Array<[CodegenLanguage, string, boolean, 'android' | 'ios']> = [
    ['java-junit5', 'Android-Native/Java JUnit5/AndroidNative-oss.java', false, 'android'],
    ['java-junit5', 'Android-Native/Java JUnit5/AndroidNative.java', true, 'android'],
    ['java-testng', 'iOS-Native/java-TestNG/iOSNative-oss.java', false, 'ios'],
    ['python', 'Android-Native/Python/AndroidNative-oss.py', false, 'android'],
    ['python', 'iOS-Native/Python/iOSNative.py', true, 'ios'],
    ['nodejs', 'Android-Native/NodeJS (WebDriver)/AndroidNative.js', false, 'android'],
    ['nodejs', 'Android-Native/NodeJS (WebDriver)/AndroidNative.js', true, 'android'],
  ];
  for (const [lang, file, grid, platform] of files) {
    it(`${lang} ${platform}${grid ? ' (Grid)' : ''}`, () => {
      const raw = readFileSync(join(B, file), 'utf8').replace(/\r\n/g, '\n');
      const out = renderFlowTests(raw, { language: lang, flows, login, grid, platform })!;
      const want = grid ? 'an Appium Grid' : 'an Appium Server';
      assert.match(out, new RegExp(`written for ${want} project, but the session started in ${grid ? 'an Appium Server' : 'an Appium Grid'} project: DIGITAL_AI_ACCESS_KEY holds the key of another project`));
      // One helper, one call per test, the call before any step.
      const call = lang === 'python' ? 'self.check_project_mode()' : lang === 'nodejs' ? 'await checkProjectMode();' : 'checkProjectMode();';
      assert.equal(out.split(call).length - 1, flows.length, `${lang}: one call per test`);
      if (lang === 'python') {
        assert.match(out, /def check_project_mode\(self\):/);
        assert.match(out, new RegExp(`if grid != ${grid ? 'True' : 'False'}:`));
        assert.match(out, /any\(key in caps for key in \("reportFormat", "test\.type", "device\.os"\)\)/);
        assert.match(out, /def test_open_transfer_funds\(self\):\n(?:\s+(?:"""|#|[A-Z][^\n]*$)[^\n]*\n)*?\s+self\.check_project_mode\(\)/m);
      } else if (lang === 'nodejs') {
        assert.match(out, new RegExp(`if \\(grid !== ${grid}\\) throw new Error`));
        assert.match(out, /async function flow2\(\) \{\n\s+await freshSession\(\);[^\n]*\n\s+await checkProjectMode\(\);/, 'after the fresh session, before any step');
      } else {
        assert.match(out, new RegExp(`if \\(grid != ${grid}\\) throw new IllegalStateException`));
        assert.match(out, /caps\.getCapability\("reportFormat"\) != null \|\| caps\.getCapability\("test\.type"\) != null \|\| caps\.getCapability\("device\.os"\) != null/);
        assert.match(out, /public void openTransferFunds\(\) \{\n\s+checkProjectMode\(\);/);
      }
    });
  }

  it('a Robot test has no such check (its client cannot start an Appium Grid session)', () => {
    const raw = readFileSync(join(B, 'Android-Native/Robot Framework/AndroidNative-oss.robot'), 'utf8').replace(/\r\n/g, '\n');
    const out = renderFlowTests(raw, { language: 'robot', flows, login, platform: 'android' })!;
    assert.doesNotMatch(out, /project_mode|ProjectMode|another project/);
  });
});

describe('a field whose caption says optional is typed only when its variable is set', () => {
  const memo: CodegenFlow[] = [{
    id: 'submit-transfer', title: 'Fill and submit Transfer', kind: 'form', screen: 'Transfer', steps: [],
    fields: [{ label: 'Amount', locator: id('com.acme.bank:id/amount') }, { label: 'Memo (optional)', locator: id('com.acme.bank:id/memo') }],
    action: { label: 'Send', locator: id('com.acme.bank:id/send') },
  }];
  const files: Array<[CodegenLanguage, string, boolean, RegExp, RegExp]> = [
    ['java-junit5', 'Android-Native/Java JUnit5/AndroidNative-oss.java', false,
      /if \(System\.getenv\("TEST_DATA_MEMO_OPTIONAL"\) != null\) \w+\(By\.id\("com\.acme\.bank:id\/memo"\)\)\.sendKeys\(System\.getenv\("TEST_DATA_MEMO_OPTIONAL"\)\);/,
      /requireNonNull\(System\.getenv\("TEST_DATA_AMOUNT"\)/],
    ['java-junit5', 'Android-Native/Java JUnit5/AndroidNative.java', true,
      /if \(System\.getenv\("TEST_DATA_MEMO_OPTIONAL"\) != null\) \w+\(By\.id\("com\.acme\.bank:id\/memo"\)\)\.sendKeys\(System\.getenv\("TEST_DATA_MEMO_OPTIONAL"\)\);/,
      /requireNonNull\(System\.getenv\("TEST_DATA_AMOUNT"\)/],
    ['python', 'Android-Native/Python/AndroidNative-oss.py', false,
      /if os\.environ\.get\("TEST_DATA_MEMO_OPTIONAL"\):[^\n]*\n\s+[^\n]*\.send_keys\(os\.environ\["TEST_DATA_MEMO_OPTIONAL"\]\)/,
      /\.send_keys\(os\.environ\["TEST_DATA_AMOUNT"\]\)/],
    ['python', 'Android-Native/Python/AndroidNative.py', true,
      /if os\.environ\.get\("TEST_DATA_MEMO_OPTIONAL"\):[^\n]*\n\s+self\.\w+\([^\n]*\.send_keys\(os\.environ\["TEST_DATA_MEMO_OPTIONAL"\]\)/,
      /\.send_keys\(os\.environ\["TEST_DATA_AMOUNT"\]\)/],
    ['nodejs', 'Android-Native/NodeJS (WebDriver)/AndroidNative.js', false,
      /if \(process\.env\['TEST_DATA_MEMO_OPTIONAL'\]\) await \(await \w+\([^\n]*\)\)\.setValue\(process\.env\['TEST_DATA_MEMO_OPTIONAL'\]\);/,
      /setValue\(testData\('TEST_DATA_AMOUNT'\)\)/],
    ['robot', 'Android-Native/Robot Framework/AndroidNative-oss.robot', false,
      /IF {4}os\.environ\.get\('TEST_DATA_MEMO_OPTIONAL'\)\n(?: {8}Find Past Sheet[^\n]*\n)? {8}Wait And Input {4}[^\n]* {4}%\{TEST_DATA_MEMO_OPTIONAL\}\n {4}END/,
      /Wait And Input {4}[^\n]* {4}%\{TEST_DATA_AMOUNT\}/],
  ];
  for (const [lang, file, grid, optional, required] of files) {
    it(`${lang}${grid ? ' (Grid)' : ''}`, async () => {
      const raw = readFileSync(join(B, file), 'utf8').replace(/\r\n/g, '\n');
      const out = renderFlowTests(raw, { language: lang, flows: memo, login, grid, platform: 'android' })!;
      assert.match(out, optional, `${lang}: the optional field is typed only when its variable is set`);
      assert.match(out, required, `${lang}: a field without the word stays required`);
      assert.match(out, /optional: typed only when it is set/, `${lang}: the step says so`);
      const { intentIssues } = await import('../src/tools/boilerplate-tools.js');
      assert.deepEqual(intentIssues(out.split('\n')).map((i) => i.label), [], `${lang}: every step, the optional one too, carries its comment`);
    });
  }

  it('the variable is listed as optional, never as required', () => {
    assert.deepEqual(envVarsFor(memo), ['TEST_DATA_AMOUNT']);
    assert.deepEqual(optionalEnvVarsFor(memo), ['TEST_DATA_MEMO_OPTIONAL']);
    const env = envExampleFor(envVarsFor(memo), optionalEnvVarsFor(memo), optionHintsFor(memo)).content;
    assert.match(env, /^TEST_DATA_AMOUNT=$/m);
    assert.match(env, /^# TEST_DATA_MEMO_OPTIONAL=$/m);
  });

  it('other captions that say a field may be left empty count too; a word that only contains it does not', () => {
    for (const label of ['Note - optional', 'Reference (opt.)', 'Promo code, if any', 'Middle name (not required)']) {
      assert.deepEqual(envVarsFor([{ ...memo[0], fields: [{ label, locator: id('x') }] }]), [], label);
    }
    assert.deepEqual(envVarsFor([{ ...memo[0], fields: [{ label: 'Optionality score', locator: id('x') }] }]), ['TEST_DATA_OPTIONALITY_SCORE']);
  });
});

describe('a form taller than the screen: fields, drop-downs and the submit below the fold', () => {
  const tall: CodegenFlow[] = [{
    id: 'submit-transfer', title: 'Fill and submit Transfer Funds', kind: 'form', screen: 'Transfer Funds', steps: [],
    fields: [{ label: 'Amount', locator: id('com.acme.bank:id/amount') }, { label: 'Memo', locator: id('com.acme.bank:id/memo'), scrollPage: 1 }],
    choices: [{ label: 'Payee', locator: id('com.acme.bank:id/payee'), scrollPage: 1 }],
    action: { label: 'Send', locator: id('com.acme.bank:id/send'), scrollPage: 2 },
  }];
  // The scroll call of each client for an id locator, and the step that must come after it.
  const cases: Array<[CodegenLanguage, string, (name: string, pages: number) => string, string]> = [
    ['java-junit5', 'Android-Native/Java JUnit5/AndroidNative-oss.java', (n, p) => `scrollTo(By.id("com.acme.bank:id/${n}"), ${p});`, 'find(By.id("com.acme.bank:id/memo")).sendKeys('],
    ['python', 'Android-Native/Python/AndroidNative-oss.py', (n, p) => `self.scroll_to(By.ID, "com.acme.bank:id/${n}", ${p})`, '.send_keys(os.environ["TEST_DATA_MEMO"])'],
    ['nodejs', 'Android-Native/NodeJS (WebDriver)/AndroidNative.js', (n, p) => `await scrollTo('id=com.acme.bank:id/${n}', ${p});`, "setValue(testData('TEST_DATA_MEMO'))"],
    ['robot', 'Android-Native/Robot Framework/AndroidNative-oss.robot', (n, p) => `Scroll Until Visible    id=com.acme.bank:id/${n}    ${p}`, 'Wait And Input    id=com.acme.bank:id/memo'],
  ];

  it('each is scrolled to before its step, in every language, and the helper is written', () => {
    for (const [lang, file, call, typeStep] of cases) {
      const raw = readFileSync(join(B, file), 'utf8').replace(/\r\n/g, '\n');
      const out = renderFlowTests(raw, { language: lang, flows: tall, login })!;
      const at = (text: string, from = 0) => out.indexOf(text, from);
      const memo = at(call('memo', 3));
      assert.ok(memo >= 0, `${lang}: no scroll to the field\n${out.slice(out.indexOf('submit-transfer') - 200, out.indexOf('submit-transfer') + 2500)}`);
      assert.ok(at(typeStep, memo) > memo, `${lang}: the field is typed into after the scroll`);
      const payee = at(call('payee', 3), memo);
      assert.ok(payee > memo, `${lang}: no scroll to the drop-down`);
      assert.ok(at(call('send', 4), payee) > payee, `${lang}: no scroll to the submit control`);
      assert.equal(at(call('amount', 2)), -1, `${lang}: a field on the first screenful needs no scroll`);
      assert.match(out, /private void scrollTo|def scroll_to|async function scrollTo|\nScroll Until Visible\n/, `${lang}: the scroll helper`);
    }
  });

  it('Robot keeps each scroll right above its own step (a drop-down has no comment line of its own)', () => {
    const raw = readFileSync(join(B, 'Android-Native/Robot Framework/AndroidNative-oss.robot'), 'utf8').replace(/\r\n/g, '\n');
    const out = renderFlowTests(raw, { language: 'robot', flows: tall, login })!;
    assert.match(out, /Scroll Until Visible {4}id=com\.acme\.bank:id\/memo {4}3\n\s+# Enter "Memo"[^\n]*\n\s+Wait And Input {4}id=com\.acme\.bank:id\/memo/);
    assert.match(out, /Scroll Until Visible {4}id=com\.acme\.bank:id\/payee {4}3\n\s+# Payee \(drop-down\)/);
    assert.match(out, /Scroll Until Visible {4}id=com\.acme\.bank:id\/send {4}4\n\s+# Tap "Send"[^\n]*\n\s+Wait And Click {4}id=com\.acme\.bank:id\/send/);
  });
});
