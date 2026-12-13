import { describe, it, beforeEach, afterEach, assert } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { analyseFiles, analyseProject, decideFramework, setFrameworkContext, choiceStorePath, existingFrameworkFits, formMemoryPath, formUnansweredSince, rememberFormUnanswered, clearFormUnanswered, clearFormMemoryForTests, FORM_SKIP_MS, MOBILE_LANGUAGES, WEB_LANGUAGES, type FrameworkLanguage } from '../src/utils/framework-choice.js';

// The user chooses the framework, once per project. vitest runs with
// MCP_FRAMEWORK_CHOICE=trust-caller for every other suite; these tests turn it off.

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'fw-proj-'));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

describe('analyseFiles / analyseProject: what the workspace already holds', () => {
  it('a Maven project with JUnit 5 tests recommends adding to that framework', () => {
    const root = project({ 'pom.xml': '<dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId></dependency>', 'src/test/java/LoginTest.java': 'class X {}' });
    const a = analyseProject([pathToFileURL(root).href]);
    assert.equal(a.root, root);
    assert.deepEqual(a.stacks, ['Java/Kotlin']);
    assert.deepEqual(a.testFrameworks.map((f) => f.language), ['java-junit5']);
    assert.equal(a.recommendation, 'java-junit5');
    assert.match(a.reason, /already has Java \+ JUnit 5 tests \(pom\.xml\)/);
    rmSync(root, { recursive: true, force: true });
  });

  it('WebdriverIO, pytest, Robot and Playwright are recognised; node_modules is never read', () => {
    const root = project({
      'package.json': '{"devDependencies":{"@wdio/cli":"9.0.0","@playwright/test":"1.65.0"}}',
      'requirements.txt': 'Appium-Python-Client==6.0\nrobotframework==7.5',
      'node_modules/x/package.json': '{"dependencies":{"testng":"1"}}',
      'suite/login.robot': '*** Test Cases ***',
    });
    const langs = analyseProject([pathToFileURL(root).href]).testFrameworks.map((f) => f.language).sort();
    assert.deepEqual(langs, ['nodejs', 'playwright', 'python', 'robot']);
    rmSync(root, { recursive: true, force: true });
  });

  it('a project with no test framework gets a recommendation from its build language, or none', () => {
    assert.equal(analyseFiles('/p', ['/p/build.gradle'], () => 'implementation "androidx.core:core:1.0"').recommendation, 'java-junit5');
    assert.equal(analyseFiles('/p', ['/p/pyproject.toml'], () => '[project]').recommendation, 'python');
    const swift = analyseFiles('/p', ['/p/Package.swift'], () => '');
    assert.equal(swift.recommendation, undefined);
    assert.match(swift.reason, /no template exists here: the user should pick/);
  });

  it('the Appium mode of the existing tests is read from their pinned client; a Grid test never joins a Server build', () => {
    const server = analyseFiles('/p', ['/p/daibank-tests/pom.xml'], () => '<artifactId>junit-jupiter</artifactId><dependency><groupId>io.appium</groupId><artifactId>java-client</artifactId><version>11.0.0</version></dependency>');
    assert.deepEqual(server.testFrameworks[0].appiumModes, ['oss']);
    const grid = analyseFiles('/p', ['/p/build.gradle'], () => "testImplementation 'org.junit.jupiter:junit-jupiter:5.10.0'\ntestImplementation 'io.appium:java-client:7.6.0'");
    assert.deepEqual(grid.testFrameworks[0].appiumModes, ['grid']);
    const groupForm = analyseFiles('/p', ['/p/build.gradle'], () => "testImplementation 'org.junit.jupiter:junit-jupiter:5.10.0'\ntestImplementation group: 'io.appium', name: 'java-client', version: '11.0.0'");
    assert.deepEqual(groupForm.testFrameworks[0].appiumModes, ['oss']);
    const py = analyseFiles('/p', ['/p/requirements.txt'], () => 'Appium-Python-Client==2.2.0\nselenium==4.9.0');
    assert.deepEqual(py.testFrameworks[0].appiumModes, ['grid']);
    const wdio = analyseFiles('/p', ['/p/package.json'], () => '{"devDependencies":{"@wdio/cli":"^9.33.0"}}');
    assert.deepEqual(wdio.testFrameworks[0].appiumModes, ['oss']);
    const misfit = existingFrameworkFits(server, 'java-junit5', 'grid');
    assert.equal(misfit.fits, false);
    assert.match(misfit.note ?? '', /built for Appium Server, and this project runs on Appium Grid.*full separate project/);
    assert.equal(existingFrameworkFits(server, 'java-junit5', 'oss').fits, true);
    // No pinned client found: nothing says the modes differ.
    assert.equal(existingFrameworkFits(analyseFiles('/p', ['/p/pom.xml'], () => 'junit-jupiter'), 'java-junit5', 'grid').fits, true);
  });

  it('no readable workspace (Claude Desktop, Docker): nothing is read and the reason says to ask', () => {
    const a = analyseProject([]);
    assert.equal(a.root, undefined);
    assert.match(a.reason, /ask the user what the project is built with/);
  });
});

describe('decideFramework: the user decides, once per project', () => {
  let store: string;
  let saved: string | undefined;
  let asked: Array<{ message: string; options: FrameworkLanguage[]; recommended?: FrameworkLanguage }>;
  let answer: FrameworkLanguage | 'declined' | 'unanswered' | undefined;
  let canAsk: boolean;
  let roots: string[];
  let clientName: string | undefined;
  beforeEach(() => {
    saved = process.env.MCP_FRAMEWORK_CHOICE;
    delete process.env.MCP_FRAMEWORK_CHOICE;
    store = mkdtempSync(join(tmpdir(), 'fw-store-'));
    process.env.MCP_FRAMEWORK_CHOICE_DIR = store;
    asked = []; answer = undefined; canAsk = false; roots = []; clientName = undefined;
    setFrameworkContext({
      roots: async () => roots,
      canAsk: () => canAsk,
      ask: async (message, options, recommended) => { asked.push({ message, options, recommended }); return answer; },
      formTimeoutMs: () => 1500,
      client: () => clientName,
      cloudProject: async () => 'cloud.example/Team A',
    });
  });
  afterEach(() => {
    setFrameworkContext(null);
    if (saved === undefined) delete process.env.MCP_FRAMEWORK_CHOICE; else process.env.MCP_FRAMEWORK_CHOICE = saved;
    delete process.env.MCP_FRAMEWORK_CHOICE_DIR;
    rmSync(store, { recursive: true, force: true });
  });
  const decide = (a: Partial<Parameters<typeof decideFramework>[0]> = {}) =>
    decideFramework({ kind: 'mobile', options: MOBILE_LANGUAGES, tool: 'get_test_boilerplate', ...a });

  it('a language the agent picked is not enough: no code, the analysis, and "ask the user"', async () => {
    const d = await decide({ requested: 'python' });
    assert.equal(d.ok, false);
    if (d.ok) return;
    assert.equal(d.answer.status, 'choose_framework');
    assert.match(d.text, /ASK THE USER which one to use \(do not choose for them\)/);
    assert.match(d.text, /confirmedByUser: true/);
    // The JSON answer says it too: agents that read only howToProceed chose a framework themselves.
    assert.match(String(d.answer.howToProceed), /Ask the user which one to use \(do not choose for them\)/);
    assert.equal(d.answer.formNotAnswered, undefined);
    assert.equal(existsSync(choiceStorePath()), false, 'nothing is saved');
  });

  it('a form nobody answered in time: the answer says so and names the two settings for runs with no user', async () => {
    canAsk = true; answer = 'unanswered';
    const d = await decide({ requested: 'python' });
    assert.equal(d.ok, false);
    if (d.ok) return;
    assert.equal(d.answer.status, 'choose_framework');
    const note = String(d.answer.formNotAnswered);
    assert.match(note, /nobody answered it within 1\.5 s/);
    assert.match(note, /MCP_FORM_TIMEOUT_MS \(milliseconds\)/);
    assert.match(note, /MCP_FRAMEWORK_CHOICE=trust-caller/);
    assert.match(d.text, /MCP_FORM_TIMEOUT_MS[\s\S]*MCP_FRAMEWORK_CHOICE=trust-caller/);
    assert.equal(existsSync(choiceStorePath()), false);
  });

  it('a client that left the form unanswered is remembered: later calls do not show it and say why', async () => {
    canAsk = true; answer = 'unanswered';
    // No client name: nothing is remembered, the form is shown each time.
    await decide({}); await decide({});
    assert.equal(asked.length, 2);
    assert.equal(existsSync(formMemoryPath()!), false);
    clientName = 'agent-x 1.2.0';
    const first = await decide({});
    assert.equal(asked.length, 3, 'shown once');
    assert.match(String(!first.ok && first.answer.formNotAnswered), /nobody answered it within 1\.5 s/);
    assert.equal(Object.keys(JSON.parse(readFileSync(formMemoryPath()!, 'utf-8')).clients).join(), 'agent-x 1.2.0');
    const later = await decide({ requested: 'python' });
    assert.equal(asked.length, 3, 'not shown again');
    assert.equal(later.ok, false);
    if (!later.ok) {
      assert.equal(later.answer.status, 'choose_framework');
      assert.match(String(later.answer.formNotAnswered), /^The choice form was not shown: this client \(agent-x 1\.2\.0\) did not answer it on \d{4}-\d{2}-\d{2}\. Ask the user in chat\..*MCP_FRAMEWORK_CHOICE=trust-caller/);
      assert.match(later.text, /form was not shown/);
    }
    // A new version of the client gets the form again.
    clientName = 'agent-x 1.3.0';
    await decide({});
    assert.equal(asked.length, 4);
    // After a week the form is tried once more.
    clientName = 'agent-x 1.2.0';
    writeFileSync(formMemoryPath()!, JSON.stringify({ version: 1, clients: { 'agent-x 1.2.0': { at: new Date(Date.now() - FORM_SKIP_MS - 60_000).toISOString() } } }));
    await decide({});
    assert.equal(asked.length, 5, 'an expired entry shows the form again');
  });

  it('an answered form (declined or accepted) clears the memory of the unanswered one', async () => {
    const name = 'agent-y 2.0';
    clientName = name;
    for (const reply of ['declined', 'python'] as const) {
      rememberFormUnanswered(name, Date.now() - FORM_SKIP_MS - 1000); // expired: the form is tried once more
      assert.equal(Object.keys(JSON.parse(readFileSync(formMemoryPath()!, 'utf-8')).clients).join(), name);
      canAsk = true; answer = reply;
      await decide({});
      assert.deepEqual(JSON.parse(readFileSync(formMemoryPath()!, 'utf-8')).clients, {}, `${reply}: entry removed`);
    }
  });

  it('with no folder that may be written, the unanswered form is remembered for this server run only', () => {
    const env = { MCP_CREDENTIAL_STORE: 'off' } as NodeJS.ProcessEnv;
    assert.equal(formMemoryPath(env), undefined);
    clearFormMemoryForTests();
    const now = Date.now();
    rememberFormUnanswered('agent-m 1', now, env);
    assert.ok(formUnansweredSince('agent-m 1', now, env));
    assert.equal(formUnansweredSince('agent-m 1', now + FORM_SKIP_MS + 1, env), undefined, 'expires there too');
    clearFormUnanswered('agent-m 1', now, env);
    assert.equal(formUnansweredSince('agent-m 1', now, env), undefined);
  });

  it('a confirmed choice is saved by commit(), which the tool calls only when it returns files', async () => {
    const d = await decide({ requested: 'python', confirmedByUser: true });
    assert.equal(d.ok && d.language, 'python');
    assert.equal(existsSync(choiceStorePath()), false, 'a call that then ends in an error has saved nothing');
    assert.match(d.ok ? d.commit() : '', /confirmed by the user/);
    assert.equal(JSON.parse(readFileSync(choiceStorePath(), 'utf-8')).projects['cloud:cloud.example/Team A'].mobile.language, 'python');
  });

  it('the user\'s confirmed choice is saved for the project and reused without asking', async () => {
    const first = await decide({ requested: 'java-testng', confirmedByUser: true });
    assert.equal(first.ok && first.language, 'java-testng');
    if (first.ok) first.commit();
    const stored = JSON.parse(readFileSync(choiceStorePath(), 'utf-8'));
    assert.equal(stored.projects['cloud:cloud.example/Team A'].mobile.language, 'java-testng');
    const later = await decide({});
    assert.equal(later.ok && later.language, 'java-testng');
    assert.match(later.ok ? later.note : '', /the user chose it for cloud project cloud\.example\/Team A/);
    const other = await decide({ requested: 'python' });
    assert.equal(other.ok, false, 'another language needs the user again');
    // Confirmed over a saved choice: used for this call only (an agent comparing languages replaced it with each).
    const once = await decide({ requested: 'python', confirmedByUser: true });
    assert.equal(once.ok && once.language, 'python');
    assert.match(once.ok ? once.note : '', /used for this call only\. .* keeps its saved choice, .*TestNG.*replaceChoice: true/);
    if (once.ok) once.commit();
    assert.equal(JSON.parse(readFileSync(choiceStorePath(), 'utf-8')).projects['cloud:cloud.example/Team A'].mobile.language, 'java-testng');
    // replaceChoice: it replaces the earlier choice, and says so.
    const replaced = await decide({ requested: 'python', confirmedByUser: true, replaceChoice: true });
    assert.match(replaced.ok ? replaced.note : '', /It replaces the earlier choice, .*TestNG.* \(\d{4}-\d{2}-\d{2}\): tell the user\./);
    if (replaced.ok) replaced.commit();
    assert.equal(JSON.parse(readFileSync(choiceStorePath(), 'utf-8')).projects['cloud:cloud.example/Team A'].mobile.language, 'python');
    const web = await decideFramework({ kind: 'web', options: WEB_LANGUAGES, tool: 'get_web_test_boilerplate' });
    assert.equal(web.ok, false, 'web tests are chosen separately');
  });

  it('a client that supports it asks the USER directly (elicitation); a decline generates nothing', async () => {
    const root = project({ 'pom.xml': 'junit-jupiter' });
    roots = [pathToFileURL(root).href];
    canAsk = true; answer = 'java-junit5';
    const d = await decide({ requested: 'python' });
    assert.equal(d.ok && d.language, 'java-junit5', 'the user\'s answer wins over what the agent asked for');
    assert.equal(asked.length, 1);
    assert.equal(asked[0].recommended, 'python');
    assert.match(asked[0].message, /already has Java \+ JUnit 5 tests/);
    assert.equal(d.ok && d.addToExisting, true, 'the project has that framework: add to it');
    rmSync(join(store, 'test-frameworks.json'));
    answer = 'declined';
    const no = await decide({});
    assert.equal(no.ok, false);
    if (!no.ok) {
      assert.equal(no.answer.status, 'framework_not_chosen');
      // A client can decline a form it cannot show: never worded as the user's refusal, and every option is listed.
      assert.notMatch(no.text, /user did not choose/i);
      assert.match(no.text, /declined or could not be shown by this client.*ask the user in chat/);
      for (const l of MOBILE_LANGUAGES) assert.match(no.text, new RegExp(`- ${l}: `));
      assert.match(no.text, /at most 4 options, offer Robot Framework .*through "Other"/);
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('never a second framework next to an existing one unless the user asks for it', async () => {
    const root = project({ 'package.json': '{"devDependencies":{"webdriverio":"9"}}', 'wdio.conf.js': '' });
    roots = [pathToFileURL(root).href];
    const d = await decide({ requested: 'python', confirmedByUser: true });
    assert.equal(d.ok, false);
    if (!d.ok) {
      assert.equal(d.answer.status, 'second_framework');
      assert.match(d.text, /would add a SECOND test framework/);
      assert.match(String(d.answer.message), /Ask the user \(do not choose for them\)/);
    }
    assert.equal(existsSync(choiceStorePath()), false, 'a refused choice is not saved');
    const yes = await decide({ requested: 'python', confirmedByUser: true, newFramework: true });
    assert.equal(yes.ok && yes.language, 'python');
    assert.equal(yes.ok && yes.addToExisting, false);
    rmSync(root, { recursive: true, force: true });
  });

  it('trust-caller (CI, no user present) uses the language passed and still never picks one', async () => {
    process.env.MCP_FRAMEWORK_CHOICE = 'trust-caller';
    const d = await decide({ requested: 'robot' });
    assert.equal(d.ok && d.language, 'robot');
    const none = await decide({});
    assert.equal(none.ok, false);
  });
});
