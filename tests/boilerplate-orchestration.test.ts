/**
 * get_test_boilerplate orchestration defaults + install_test_orchestrator_agent, driven through a real MCP
 * client/server pair. getMyAccountInfo is mocked so the project can be Appium Server, Grid, or "lookup failed"
 * without a live API; the client points at an unreachable host so nothing else can touch the network.
 */
import { describe, it, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const account = vi.hoisted(() => ({ isAppiumOss: true, fail: false }));
vi.mock('../src/api/users.js', () => ({
  getMyAccountInfo: async () => {
    if (account.fail) throw new Error('simulated 503 from my-account-info');
    return {
      username: 'harness', firstName: 'H', lastName: 'H', role: 'Admin',
      project: { id: 1, name: 'Harness', isAppiumOss: account.isAppiumOss, created: 0, notes: null },
    };
  },
}));

// The app repository: unreadable by default (a lookup that fails changes nothing), so the template sweeps below see the
// classic output. Cases that need records set `repo.apps` / `repo.info`.
const repo = vi.hoisted(() => ({
  apps: undefined as Array<Record<string, unknown>> | undefined,
  info: undefined as Record<string, unknown> | undefined,
  infoError: 'Digital.ai API Error [403]: The application does not exist',
}));
vi.mock('../src/api/applications.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getApplications: async () => { if (!repo.apps) throw new Error('getApplications failed: simulated network error'); return repo.apps; },
  getApplicationInfo: async () => { if (!repo.info) throw new Error(`getApplicationInfo failed: ${repo.infoError}`); return repo.info; },
}));

import { registerBoilerplateTools, detectFabricationIssues } from '../src/tools/boilerplate-tools.js';
import { setAccessLevelOverrideForTests } from '../src/utils/access-level.js';
import { resetClient } from '../src/api/client.js';
import { setFrameworkContext } from '../src/utils/framework-choice.js';
import { pathToFileURL } from 'node:url';

interface ToolResult { content: Array<{ type: string; text?: string }>; isError?: boolean }
interface Gen {
  serverMode: string;
  files: Array<{ filename: string; content: string }>;
  orchestration: { enabled: boolean; mode: string; reason: string; maxRetryAttempts?: number; agent?: { projectPath: string; source: string } };
}

let client: Client;
let jarServer: http.Server;
const ORIGINAL_MODE = process.env.MCP_DEPLOYMENT_MODE;
const ORIGINAL_URL = process.env.TEST_ORCHESTRATOR_JAR_URL;
const ORIGINAL_SHA = process.env.TEST_ORCHESTRATOR_JAR_SHA256;
const FAKE_JAR = Buffer.from('fake-agent-jar-for-handler-tests');

beforeAll(async () => {
  process.env.MCP_DEPLOYMENT_MODE = 'local'; // install tool writes directly (read at registration time)
  // The agent is downloaded on demand — serve it locally so these tests never touch the network.
  jarServer = http.createServer((_req, res) => res.end(FAKE_JAR));
  await new Promise<void>((r) => jarServer.listen(0, '127.0.0.1', r));
  process.env.TEST_ORCHESTRATOR_JAR_URL = `http://127.0.0.1:${(jarServer.address() as AddressInfo).port}/agent.jar`;
  process.env.TEST_ORCHESTRATOR_JAR_SHA256 = createHash('sha256').update(FAKE_JAR).digest('hex');
  resetClient('https://unreachable.invalid', 'aut_1_harness_key', 'harness');
  const server = new McpServer({ name: 'h', version: '0' });
  registerBoilerplateTools(server);
  client = new Client({ name: 'hc', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
});
afterAll(async () => {
  for (const [k, v] of [['MCP_DEPLOYMENT_MODE', ORIGINAL_MODE], ['TEST_ORCHESTRATOR_JAR_URL', ORIGINAL_URL], ['TEST_ORCHESTRATOR_JAR_SHA256', ORIGINAL_SHA]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await new Promise<void>((r) => jarServer.close(() => r()));
});

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as unknown as ToolResult;
}
// Most cases here check the template structure through the ExperiBank demo (its steps are real): the demo has to be
// asked for since 2.6.0. A call that names an app, or says demo: false, gets the customer form.
const withDemo = (args: Record<string, unknown>) =>
  args.demo !== undefined || args.appId !== undefined || args.packageName || args.bundleIdentifier ? args : { ...args, demo: true };
async function gen(rawArgs: Record<string, unknown>): Promise<{ json: Gen; human: string; res: ToolResult }> {
  const args = withDemo(rawArgs);
  const res = await call('get_test_boilerplate', { ...args, outputFormat: 'json' });
  const text = res.content.map((c) => c.text ?? '').join('');
  const json = JSON.parse(text) as Gen;
  const human = (await call('get_test_boilerplate', { ...args, outputFormat: 'human' })).content.map((c) => c.text ?? '').join('');
  return { json, human, res };
}
const file = (g: Gen, name: string) => g.files.find((f) => f.filename === name);

describe('get_test_boilerplate — orchestration defaults', () => {
  it('Appium Server + Java (auto): orchestrated by default', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const language of ['java-junit5', 'java-testng']) {
      const { json, human } = await gen({ platform: 'android', language });
      assert.equal(json.serverMode, 'oss');
      assert.equal(json.orchestration.enabled, true, language);
      assert.equal(json.orchestration.maxRetryAttempts, 2);
      assert.match(file(json, 'build.gradle')!.content, /-javaagent:/);
      assert.match(file(json, 'pom.xml')!.content, /digitalai-test-orchestrator/);
      assert.match(file(json, 'orchestrator/config.template.yml')!.content, /accessKey: @DIGITAL_AI_ACCESS_KEY@/);
      assert.ok(file(json, 'orchestrator/.gitignore'));
      assert.ok(file(json, 'lib/.gitignore'));
      assert.equal(file(json, '.gitignore'), undefined, 'must never emit a root .gitignore (it would overwrite the user\'s)');
      assert.match(json.orchestration.agent!.source, /^configured URL \(http:\/\/127\.0\.0\.1:/);
      assert.match(human, /Test Orchestrator: ON/);
    }
  });

  it('the generated agent config never contains the real access key', async () => {
    account.isAppiumOss = true; account.fail = false;
    const { json } = await gen({ platform: 'ios', language: 'java-junit5' });
    assert.doesNotMatch(file(json, 'orchestrator/config.template.yml')!.content, /aut_1_harness_key/);
  });

  it('orchestration: "off" returns the classic boilerplate unchanged', async () => {
    account.isAppiumOss = true; account.fail = false;
    const { json } = await gen({ platform: 'android', language: 'java-testng', orchestration: 'off' });
    assert.equal(json.orchestration.enabled, false);
    assert.doesNotMatch(file(json, 'build.gradle')!.content, /javaagent/);
    assert.doesNotMatch(file(json, 'pom.xml')!.content, /orchestrator/);
    assert.equal(file(json, 'orchestrator/config.template.yml'), undefined);
    assert.equal(json.files.length, 5, 'build files, test, .mvn/jvm.config, .env.example');
  });

  it('every Maven build comes with .mvn/jvm.config (UTF-8 test output on a Windows console)', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const language of ['java-junit5', 'java-testng'] as const) {
      const { json } = await gen({ platform: 'ios', language, orchestration: 'off', projectType: 'standalone-maven' });
      assert.equal(file(json, '.mvn/jvm.config')?.content.trim(), '-Dstdout.encoding=UTF-8 -Dstderr.encoding=UTF-8');
    }
    const { json: node } = await gen({ platform: 'android', language: 'nodejs' });
    assert.equal(file(node, '.mvn/jvm.config'), undefined);
  });

  it('Appium Grid (auto): classic output, no warning', async () => {
    account.isAppiumOss = false; account.fail = false;
    const { json, human } = await gen({ platform: 'android', language: 'java-junit5' });
    assert.equal(json.serverMode, 'grid');
    assert.equal(json.orchestration.enabled, false);
    assert.match(json.orchestration.reason, /Appium Grid/);
    assert.doesNotMatch(human, /requested but not applied/);
  });

  it('Appium Grid + orchestration: "on": classic output WITH an explicit explanation', async () => {
    account.isAppiumOss = false; account.fail = false;
    const { json, human } = await gen({ platform: 'ios', language: 'java-testng', orchestration: 'on' });
    assert.equal(json.orchestration.enabled, false);
    assert.match(human, /requested but not applied/);
  });

  it('account lookup failure: reports "could not be determined", never claims the project is Grid', async () => {
    account.fail = true;
    try {
      const { json, human } = await gen({ platform: 'android', language: 'java-testng', orchestration: 'on' });
      assert.equal(json.orchestration.enabled, false);
      assert.match(json.orchestration.reason, /could not be determined/);
      assert.doesNotMatch(json.orchestration.reason, /runs on Appium Grid/);
      assert.match(human, /requested but not applied/);
    } finally {
      account.fail = false;
    }
  });

  it('Python and NodeJS are never orchestrated', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const language of ['python', 'nodejs']) {
      const { json } = await gen({ platform: 'android', language });
      assert.equal(json.orchestration.enabled, false, language);
    }
  });

  it('android-gradle-submodule scopes the generated files under e2e-tests/', async () => {
    account.isAppiumOss = true; account.fail = false;
    const { json } = await gen({ platform: 'android', language: 'java-junit5', projectType: 'android-gradle-submodule' });
    assert.ok(file(json, 'e2e-tests/orchestrator/config.template.yml'));
    assert.ok(file(json, 'e2e-tests/orchestrator/.gitignore'));
    assert.ok(file(json, 'e2e-tests/lib/.gitignore'));
    assert.equal(json.orchestration.agent?.projectPath, 'e2e-tests/lib/smart-agent.jar');
  });

  it('performance transactions default retries to 0; an explicit value wins', async () => {
    account.isAppiumOss = true; account.fail = false;
    const perf = await gen({ platform: 'android', language: 'java-testng', includePerformanceTransactions: true });
    assert.equal(perf.json.orchestration.maxRetryAttempts, 0);
    assert.match(file(perf.json, 'orchestrator/config.template.yml')!.content, /maxRetryAttempts: 0/);
    const explicit = await gen({ platform: 'android', language: 'java-testng', orchestrationMaxRetries: 3 });
    assert.equal(explicit.json.orchestration.maxRetryAttempts, 3);
  });
});

describe('install_test_orchestrator_agent (local mode)', () => {
  it('writes lib/smart-agent.jar into an existing project and flags a missing build file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orch-tool-'));
    try {
      const bare = await call('install_test_orchestrator_agent', { projectDir: dir, outputFormat: 'json' });
      assert.notEqual(bare.isError, true, bare.content.map((c) => c.text).join(''));
      const bareJson = JSON.parse(bare.content.map((c) => c.text ?? '').join(''));
      assert.equal(bareJson.buildFileFound, false);
      assert.match(bareJson.warning, /No build\.gradle/);
      assert.ok(existsSync(join(dir, 'lib', 'smart-agent.jar')));

      writeFileSync(join(dir, 'build.gradle'), "apply plugin: 'java'");
      const withBuild = await call('install_test_orchestrator_agent', { projectDir: dir, outputFormat: 'json' });
      const j = JSON.parse(withBuild.content.map((c) => c.text ?? '').join(''));
      assert.equal(j.buildFileFound, true);
      assert.equal(j.warning, undefined);
      assert.equal(j.replacedExisting, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a projectDir that does not exist', async () => {
    const res = await call('install_test_orchestrator_agent', { projectDir: join(tmpdir(), 'definitely-missing-orch-dir-xyz') });
    assert.equal(res.isError, true);
    assert.match(res.content.map((c) => c.text).join(''), /does not exist/);
  });

  it('rejects a relative or traversal path before writing anything', async () => {
    // Build the traversal path by string — path.join would normalise the '..' away before the tool sees it.
    for (const projectDir of ['relative/dir', `${tmpdir()}/../x`]) {
      const res = await call('install_test_orchestrator_agent', { projectDir });
      assert.equal(res.isError, true, projectDir);
    }
  });

  it('requires projectDir', async () => {
    const res = await call('install_test_orchestrator_agent', {});
    assert.equal(res.isError, true);
  });
});

describe('get_test_boilerplate — automotiveProjection (Android Auto / CarPlay)', () => {
  const sources = (g: Gen) => g.files.filter((f) => /\.(java|py|js)$/.test(f.filename));
  const all = (g: Gen) => g.files.map((f) => f.content).join('\n');

  it('Appium Server: every language sets the capability and appends the head-unit screenshot step', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const language of ['java-junit5', 'java-testng', 'python', 'nodejs']) {
      const { json, human } = await gen({ platform: 'android', language, automotiveProjection: '1280x720', orchestration: 'off' });
      const text = all(json);
      assert.match(text, /digitalai:automotiveProjection['"][,):]? ?['"]?1280x720/, `${language}: capability missing`);
      assert.match(text, /digitalai:automotive\.getScreenshot/, `${language}: screenshot step missing`);
      assert.match(text, /\/\/ .*digitalai:automotive\.tap|# .*digitalai:automotive\.tap/, `${language}: tap must stay a commented template`);
      assert.ok(sources(json).length > 0);
      assert.match(human, /Automotive projection: ON/);
      assert.equal((json as unknown as { automotive: { applied: boolean } }).automotive.applied, true);
    }
  });

  it('Appium Grid: classic boilerplate with an explicit "not applied" note', async () => {
    account.isAppiumOss = false; account.fail = false;
    const { json, human } = await gen({ platform: 'android', language: 'java-junit5', automotiveProjection: '800x480' });
    assert.doesNotMatch(all(json), /digitalai:automotive/);
    assert.match(human, /Automotive projection requested but not applied/);
    account.isAppiumOss = true;
  });

  it('CarPlay (iOS) accepts 800x480 only', async () => {
    account.isAppiumOss = true; account.fail = false;
    const bad = await call('get_test_boilerplate', { platform: 'ios', language: 'python', automotiveProjection: '1920x1080' });
    assert.equal(bad.isError, true);
    const ok = await gen({ platform: 'ios', language: 'python', automotiveProjection: '800x480' });
    assert.match(all(ok.json), /digitalai:automotiveProjection', '800x480'/);
  });
});

describe('get_test_boilerplate — reportStatus (report the real outcome)', () => {
  // The report status reflects the session unless the test writes its own; with the wrapper a failed assertion makes
  // the report Failed with the assertion message as the cause (Grid and Appium Server).
  // The Grid runs 0-argument seetest commands in the inline form ("seetest:client.stopStepsGroup()").
  const test = (g: Gen) => g.files.find((f) => /\.(java|py)$|Native\.js$/.test(f.filename) && !/conf/.test(f.filename))!.content;

  it('Appium Server: every language wraps the steps in a steps group and sets Passed/Failed', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const language of ['java-junit5', 'java-testng', 'python', 'nodejs']) {
      for (const platform of ['android', 'ios']) {
        const t = test((await gen({ platform, language, orchestration: 'off' })).json);
        assert.match(t, /seetest:client\.startStepsGroup['"], ['"]Test steps/, `${platform}/${language}: group start`);
        assert.match(t, /seetest:client\.stopStepsGroup/, `${platform}/${language}: group stop`);
        assert.match(t, /seetest:client\.setReportStatus['"], ['"]Passed/, `${platform}/${language}: Passed`);
        assert.match(t, /seetest:client\.setReportStatus['"], (?:skipped \? 'Skipped' : )?['"]Failed/, `${platform}/${language}: Failed`);
        // A skipped test reports Skipped, not Failed.
        const skipRe = {
          'java-junit5': /catch \(org\.opentest4j\.TestAbortedException e\) \{\n.*setReportStatus", "Skipped"/,
          'java-testng': /catch \(org\.testng\.SkipException e\) \{\n.*setReportStatus", "Skipped"/,
          python: /except unittest\.SkipTest as e:\n(?:.*\n){1,2}.*setReportStatus", "Skipped"/,
          nodejs: /e\.constructor\.name === 'Pending'/,
        }[language]!;
        assert.match(t, skipRe, `${platform}/${language}: Skipped`);
        // Arguments are passed separately — the inline form fails silently.
        assert.doesNotMatch(t, /seetest:client\.\w+\(/, `${platform}/${language}: inline arguments`);
      }
    }
  });

  it('Appium Grid: steps group with the inline 0-arg stop, plus the status', async () => {
    account.isAppiumOss = false; account.fail = false;
    for (const language of ['java-junit5', 'python', 'nodejs']) {
      const t = test((await gen({ platform: 'android', language })).json);
      assert.match(t, /seetest:client\.setReportStatus/, language);
      assert.match(t, /seetest:client\.startStepsGroup/, `${language}: group start`);
      assert.match(t, /seetest:client\.stopStepsGroup\(\)/, `${language}: inline 0-arg group stop`);
      assert.doesNotMatch(t, /stopStepsGroup"\)|stopStepsGroup'\)/, `${language}: the bare form is Appium Server only`);
    }
    account.isAppiumOss = true;
  });

  it('wraps the custom-app placeholder too, so an unfilled scaffold reports Failed', async () => {
    account.isAppiumOss = true; account.fail = false;
    const t = test((await gen({ platform: 'android', language: 'python', confirmSelectorsVerified: true, packageName: 'com.acme.app', mainActivity: '.Main' })).json);
    assert.ok(t.indexOf('setReportStatus", "Failed"') > t.indexOf('PLACEHOLDER TEST BODY'), 'the catch follows the placeholder body');
    assert.match(t, /try:\n[\s\S]*raise NotImplementedError[\s\S]*except Exception as e:/);
  });

  it('is the outermost layer: performance transaction and Axe scan sit inside it', async () => {
    account.isAppiumOss = true; account.fail = false;
    const t = test((await gen({ platform: 'android', language: 'java-junit5', includePerformanceTransactions: true, includeAxeScan: true, orchestration: 'off' })).json);
    // Match the calls, not the explanatory comments above them.
    const at = (s: string) => t.indexOf(s);
    const start = at('executeScript("seetest:client.startPerformanceTransaction"');
    const end = at('executeScript("seetest:client.endPerformanceTransaction"');
    assert.ok(at('try {') < start && start < end && end < at('"Passed"'));
    assert.ok(start < at('executeScript("mobile: axeScan"') && at('executeScript("mobile: axeScan"') < end);
  });

  it('reportStatus: false leaves the bare steps', async () => {
    account.isAppiumOss = true; account.fail = false;
    const t = test((await gen({ platform: 'android', language: 'python', reportStatus: false })).json);
    assert.doesNotMatch(t, /setReportStatus|StepsGroup/);
  });
});

describe('get_test_boilerplate — appiumVersion and reportKeys', () => {
  // digitalai:appiumVersion picks the Appium Server version (an unavailable one fails the
  // session with the platform's list); a digitalai:<key> capability lands on the report and filters list_test_reports
  // on Appium Server AND Grid.
  const test = (g: Gen) => g.files.map((f) => f.content).join('\n');

  it('Appium Server: both are injected in every language', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const language of ['java-junit5', 'java-testng', 'python', 'nodejs']) {
      const { json, human } = await gen({ platform: 'android', language, appiumVersion: '2.18.0', reportKeys: { runId: 'nightly-42' }, orchestration: 'off' });
      const t = test(json);
      assert.match(t, /digitalai:appiumVersion['"],? ?:? ?['"]2\.18\.0/, language);
      assert.match(t, /digitalai:runId['"],? ?:? ?['"]nightly-42/, language);
      assert.match(human, /"property":"runId","operator":"=","value":"nightly-42"/, language);
    }
  });

  it('newSessionWaitTimeout is a number capability in every language and both modes', async () => {
    for (const oss of [true, false]) {
      account.isAppiumOss = oss; account.fail = false;
      for (const language of ['java-junit5', 'python', 'nodejs']) {
        const t = test((await gen({ platform: 'android', language, newSessionWaitTimeout: 300, orchestration: 'off' })).json);
        assert.match(t, /digitalai:newSessionWaitTimeout['"](?:, |\] = |: )300\b/, `${oss ? 'oss' : 'grid'}/${language}`);
      }
    }
    account.isAppiumOss = true;
  });

  it('Appium Grid: report keys are injected; appiumVersion is ignored with a note', async () => {
    account.isAppiumOss = false; account.fail = false;
    for (const language of ['java-junit5', 'python', 'nodejs']) {
      const { json } = await gen({ platform: 'android', language, appiumVersion: '2.18.0', reportKeys: { runId: 'r1' } });
      const t = test(json);
      assert.match(t, /digitalai:runId/, language);
      assert.doesNotMatch(t, /digitalai:appiumVersion/, language);
      assert.match(String((json as unknown as { capabilityNotes: string[] }).capabilityNotes), /appiumVersion ignored/);
    }
    account.isAppiumOss = true;
  });

  it('rejects unsafe report keys and appiumVersion with includeAxeScan', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const bad of [{ 'bad key': 'x' }, { ok: 'x"); System.exit(1); //' }, { ok: '' }]) {
      const r = await call('get_test_boilerplate', { platform: 'android', language: 'python', reportKeys: bad });
      assert.equal(r.isError, true, JSON.stringify(bad));
    }
    for (const bad of [{ build: 'rc  1' }, { build: ' rc' }]) {
      const r = await call('get_test_boilerplate', { platform: 'android', language: 'robot', reportKeys: bad });
      assert.equal(r.isError, true, `double/leading space must be refused: ${JSON.stringify(bad)}`);
    }
    for (const reserved of ['deviceQuery', 'accessKey', 'AppiumVersion', 'testName']) {
      const r = await call('get_test_boilerplate', { platform: 'android', language: 'python', reportKeys: { [reserved]: 'x' } });
      assert.equal(r.isError, true, reserved);
      assert.match(r.content[0].text ?? '', /reserved capability name/, reserved);
    }
    const r = await call('get_test_boilerplate', { platform: 'android', language: 'python', appiumVersion: '2.18.0', includeAxeScan: true });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text ?? '', /cannot be combined with includeAxeScan/);
  });

  it('Axe on Appium Server pins the version with the digitalai: name (a bare name breaks wdio 9)', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const language of ['java-junit5', 'python', 'nodejs']) {
      const t = test((await gen({ platform: 'android', language, includeAxeScan: true, orchestration: 'off' })).json);
      assert.match(t, /digitalai:appiumVersion['"],? ?:? ?['"]2\.16\.2/, language);
      assert.doesNotMatch(t, /['"]appiumVersion['"]/, language);
    }
  });
});

describe('get_test_boilerplate — appReset, deviceLanguage, autoAcceptAlerts, platformOptions', () => {
  // (Appium Server): app: cloud:… reinstalls the app at every session start; package-only +
  // noReset launches the installed app; appium:language/locale localise the iOS app (Android: whole device, persists);
  // autoAcceptAlerts accepted a Safari JS alert on its own.
  const test = (g: Gen) => g.files.map((f) => f.content).join('\n');
  const notes = (g: Gen) => String((g as unknown as { capabilityNotes?: string[] }).capabilityNotes);
  const LANGS = ['java-junit5', 'java-testng', 'python', 'nodejs', 'robot'];

  it('keep-data drops the app capability and sets noReset in every language (Android and iOS)', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const platform of ['android', 'ios']) {
      for (const language of LANGS) {
        const plain = test((await gen({ platform, language, orchestration: 'off' })).json);
        assert.match(plain, /cloud:com\.experitest\.ExperiBank/, `${platform}/${language} baseline has the app`);
        const t = test((await gen({ platform, language, appReset: 'keep-data', orchestration: 'off' })).json);
        assert.doesNotMatch(t, /cloud:com\.experitest/, `${platform}/${language}`);
        assert.match(t, /appium:noReset['"]?(?:, |\] = |: |=)(?:true|True|\$\{True\})/, `${platform}/${language}`);
        if (platform === 'ios') assert.match(t, /bundleId|BundleId/, `${platform}/${language} still names the app`);
        else assert.match(t, /appPackage|AppPackage/, `${platform}/${language} still names the app`);
      }
    }
  });

  it('deviceCategory FOLDABLE (26.10) reaches the device query and keeps the region suffix', async () => {
    // a foldable reports deviceCategory FOLDABLE and is NOT matched by @category='PHONE'.
    account.isAppiumOss = true; account.fail = false;
    for (const language of LANGS) {
      const t = test((await gen({ platform: 'android', language, deviceCategory: 'FOLDABLE', region: 'UK1', orchestration: 'off' })).json);
      assert.match(t, /@category='FOLDABLE' and @region='UK1'/, language);
    }
  });

  it('deviceLanguage maps to language + locale per platform; Android gets the persistence note', async () => {
    account.isAppiumOss = true; account.fail = false;
    const a = await gen({ platform: 'android', language: 'python', deviceLanguage: 'fr_FR', orchestration: 'off' });
    assert.match(test(a.json), /'appium:language', 'fr'/);
    assert.match(test(a.json), /'appium:locale', 'FR'/);
    assert.match(notes(a.json), /whole device/);
    const i = test((await gen({ platform: 'ios', language: 'nodejs', deviceLanguage: 'de-DE', orchestration: 'off' })).json);
    assert.match(i, /'appium:language': 'de'/);
    assert.match(i, /'appium:locale': 'de_DE'/);
    const bad = await call('get_test_boilerplate', { platform: 'ios', language: 'python', deviceLanguage: 'french' });
    assert.equal(bad.isError, true);
  });

  it('appLanguage: Android sets the app\'s own language, restores it in a finally and asks for Android 13+; iOS uses the session caps', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const language of ['java-junit5', 'java-testng', 'python', 'nodejs']) {
      const g = await gen({ platform: 'android', language, appLanguage: 'fr_FR', orchestration: 'off' });
      const t = test(g.json);
      assert.match(t, /cmd locale set-app-locales com\.experitest\.ExperiBank --locales fr-FR; am force-stop com\.experitest\.ExperiBank; cmd locale get-app-locales/, language);
      assert.match(t, /mobile: activateApp/, language);
      assert.match(t, /finally/, language);
      assert.match(t, /--locales \\?"\\?"/, `${language}: the app's language is cleared at the end`);
      assert.match(t, /digitalai:appLanguage['"]?(?:, |\] = |: |=)['"]fr-FR/, language);
      assert.match(t, /@version>='13\.0'/, `${language}: per-app languages need Android 13`);
      assert.doesNotMatch(t, /appium:language/, `${language}: the device language is left alone`);
      assert.match(notes(g.json), /Android 13 or later/);
      for (const f of g.json.files.filter((f) => /\.(py|java|js)$/.test(f.filename) && !/Report\.py$|wdio\.conf\.js$/.test(f.filename))) {
        const v = await call('validate_test_script', { scriptContent: f.content, fileName: f.filename, outputFormat: 'json' });
        const j = JSON.parse(v.content.map((c) => c.text ?? '').join('')) as { verdict: string; issues: Array<{ severity: string; label: string; detail: string }> };
        assert.equal(j.verdict, 'pass', f.filename);
        assert.deepEqual(j.issues.filter((i) => i.severity === 'warn').map((w) => `${w.label}: ${w.detail}`), [], f.filename);
      }
    }
    const pinned = test((await gen({ platform: 'android', language: 'python', appLanguage: 'fr_FR', osVersion: '15', orchestration: 'off' })).json);
    assert.match(pinned, /@version>='15\.0' and @version<'16\.0'/, 'an OS version the caller gave wins');
    const iGen = await gen({ platform: 'ios', language: 'nodejs', appLanguage: 'ja_JP', orchestration: 'off' });
    const i = test(iGen.json);
    assert.match(notes(iGen.json), /on iOS the language \(appium:language \/ appium:locale\) applies to the app only, for that session/);
    assert.match(i, /'appium:language': 'ja'/);
    assert.match(i, /'digitalai:appLanguage': 'ja-JP'/);
    assert.doesNotMatch(i, /set-app-locales/);
    assert.equal((await call('get_test_boilerplate', { platform: 'ios', language: 'python', appLanguage: 'fr_FR', deviceLanguage: 'en_US', confirmedByUser: true })).isError, true);
    assert.equal((await call('get_test_boilerplate', { platform: 'android', language: 'robot', appLanguage: 'fr_FR', confirmedByUser: true, demo: true })).isError, true);
    account.isAppiumOss = false;
    const grid = await gen({ platform: 'android', language: 'python', appLanguage: 'fr_FR' });
    assert.doesNotMatch(test(grid.json), /set-app-locales|appLanguage/);
    assert.match(notes(grid.json), /appLanguage ignored/);
    account.isAppiumOss = true;
  });

  it('autoAcceptAlerts is iOS only; booleans are typed per language', async () => {
    account.isAppiumOss = true; account.fail = false;
    const expect: Record<string, RegExp> = {
      'java-junit5': /setCapability\("appium:autoAcceptAlerts", true\)/,
      python: /set_capability\('appium:autoAcceptAlerts', True\)/,
      nodejs: /'appium:autoAcceptAlerts': true,/,
      robot: /appium:autoAcceptAlerts=\$\{True\}/,
    };
    for (const [language, re] of Object.entries(expect)) {
      assert.match(test((await gen({ platform: 'ios', language, autoAcceptAlerts: true, orchestration: 'off' })).json), re, language);
    }
    const a = await gen({ platform: 'android', language: 'python', autoAcceptAlerts: true, orchestration: 'off' });
    assert.doesNotMatch(test(a.json), /autoAcceptAlerts/);
    assert.match(notes(a.json), /autoAcceptAlerts ignored on Android/);
  });

  it('platformOptions become digitalai:* capabilities; unknown names are refused', async () => {
    account.isAppiumOss = true; account.fail = false;
    const g = await gen({ platform: 'android', language: 'java-junit5', platformOptions: { releaseDevice: false, reservationDuration: 30, devicePool: 'any', commandScreenshot: true }, orchestration: 'off' });
    const t = test(g.json);
    assert.match(t, /"digitalai:releaseDevice", false/);
    assert.match(t, /"digitalai:reservationDuration", 30/);
    assert.match(t, /"digitalai:devicePool", "any"/);
    assert.match(t, /"digitalai:commandScreenshot", true/);
    assert.match(notes(g.json), /stays reserved/);
    const bad = await call('get_test_boilerplate', { platform: 'android', language: 'python', platformOptions: { releaseDevices: false } });
    assert.equal(bad.isError, true);
    const reserved = await call('get_test_boilerplate', { platform: 'android', language: 'python', reportKeys: { devicePool: 'x' } });
    assert.equal(reserved.isError, true);
  });

  it('Appium Grid: the session options are ignored with a note, the template is unchanged', async () => {
    account.isAppiumOss = false; account.fail = false;
    const plain = test((await gen({ platform: 'android', language: 'python' })).json);
    const g = await gen({ platform: 'android', language: 'python', appReset: 'keep-data', deviceLanguage: 'en_US', platformOptions: { releaseDevice: false } });
    assert.equal(test(g.json), plain);
    assert.match(notes(g.json), /appReset, deviceLanguage, platformOptions ignored/);
    account.isAppiumOss = true;
  });

  it('iOS Java gets injected capabilities too (the anchor once matched only "iOSDriver", never the real IOSDriver)', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const language of ['java-junit5', 'java-testng']) {
      const t = test((await gen({ platform: 'ios', language, appiumVersion: '3.8.0', reportKeys: { runId: 'r1' }, orchestration: 'off' })).json);
      assert.match(t, /setCapability\("digitalai:appiumVersion", "3\.8\.0"\)/, language);
      assert.match(t, /setCapability\("digitalai:runId", "r1"\)/, language);
    }
  });
});

describe('get_test_boilerplate — template line endings never disable the step markers', () => {
  // Regression: on a Windows checkout (core.autocrlf) the NodeJS templates are CRLF and the "\n"-only marker patterns
  // never matched — a custom-app NodeJS boilerplate shipped ExperiBank's demo steps with the package swapped in.
  it('NodeJS custom app (android + ios): placeholder fail-guard, no demo steps, no leftover markers', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const [platform, appArg] of [['android', { packageName: 'com.acme.app', mainActivity: '.Main' }], ['ios', { bundleIdentifier: 'com.acme.app' }]] as const) {
      const { json } = await gen({ platform, language: 'nodejs', confirmSelectorsVerified: true, ...appArg });
      const test = json.files.find((f) => /Native\.js$/.test(f.filename))!.content;
      assert.match(test, /PLACEHOLDER TEST BODY/, platform);
      assert.doesNotMatch(test, /usernameTextField|BEGIN_DEMO_STEPS|END_DEMO_STEPS/, platform);
      assert.doesNotMatch(test, /\r/, `${platform}: generated file must be LF`);
    }
  });
});

describe('get_web_test_boilerplate — file naming', () => {
  it('does not double the Test suffix', async () => {
    const res = await call('get_web_test_boilerplate', { language: 'java-junit5', testName: 'ExampleWebTest', outputFormat: 'json' });
    const j = JSON.parse(res.content.map((c) => c.text ?? '').join('')) as { files: Array<{ filename: string }> };
    const names = j.files.map((f) => f.filename);
    assert.ok(names.some((n) => /ExampleWebTest.java$/.test(n)), names.join(', '));
    assert.ok(!names.some((n) => /TestTest/.test(n)), names.join(', '));
  });

  it('the Maven pom sets the source encoding, as the mobile Appium Server poms do', async () => {
    for (const language of ['java-junit5', 'java-testng']) {
      const res = await call('get_web_test_boilerplate', { language, outputFormat: 'json' });
      const j = JSON.parse(res.content.map((c) => c.text ?? '').join('')) as { files: Array<{ filename: string; content: string }> };
      const pom = j.files.find((f) => /pom\.xml$/.test(f.filename));
      assert.ok(pom, j.files.map((f) => f.filename).join(', '));
      assert.match(pom!.content, /<properties>\s*<project\.build\.sourceEncoding>UTF-8<\/project\.build\.sourceEncoding>\s*<\/properties>/);
    }
  });
});

describe('get_test_boilerplate — Robot Framework (Appium Server only)', () => {
  // (robotframework 7.5 + AppiumLibrary 3.2.1): Android and iOS demo suites passed; a suite with
  // a failing step reported Failed with Robot's message as the cause; report keys / newSessionWaitTimeout were honoured.
  const suite = (g: Gen) => g.files.find((f) => f.filename.endsWith('.robot'))!.content;

  it('Android and iOS: suite + reporting library + pinned requirements, outcome reported from the teardown', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const platform of ['android', 'ios']) {
      const { json, human } = await gen({ platform, language: 'robot' });
      assert.deepEqual(json.files.map((f) => f.filename).sort(), ['.env.example', 'requirements.txt', `tests/${platform === 'android' ? 'AndroidNative' : 'iOSNative'}.robot`, 'tests/DigitalAiReport.py'].sort());
      const s = suite(json);
      assert.match(s, /Library\s+AppiumLibrary/);
      assert.match(s, /Test Teardown\s+Close Cloud Session/);
      assert.match(s, /Report Test Outcome\s+\$\{TEST STATUS\}\s+\$\{TEST MESSAGE\}/);
      assert.match(s, /Start Steps Group\s+Test steps/);
      assert.match(s, /\$\{ACCESS_KEY\}\s+%\{DIGITAL_AI_ACCESS_KEY\}\n/, 'read from the environment, no fallback key');
      assert.doesNotMatch(s, /\[Enter |BEGIN_DEMO_STEPS/);
      assert.match(json.files.find((f) => f.filename === 'requirements.txt')!.content, /robotframework==7\.5\nrobotframework-appiumlibrary==3\.2\.1/);
      assert.match(json.files.find((f) => f.filename === 'tests/DigitalAiReport.py')!.content, /execute_script\('seetest:client\.setReportStatus', mapped,/);
      assert.match(human, /robot --outputdir results tests\//);
    }
  });

  it('refuses Appium Grid projects and the options that have no Robot form', async () => {
    account.isAppiumOss = false; account.fail = false;
    const grid = await call('get_test_boilerplate', { platform: 'android', language: 'robot' });
    assert.equal(grid.isError, true);
    assert.match(grid.content[0].text ?? '', /Appium Server projects only — this project runs on Appium Grid/);
    account.isAppiumOss = true;
    for (const opt of [{ includeAxeScan: true }, { includePerformanceTransactions: true }, { automotiveProjection: '800x480' }]) {
      const r = await call('get_test_boilerplate', { platform: 'android', language: 'robot', ...opt });
      assert.equal(r.isError, true, JSON.stringify(opt));
      assert.match(r.content[0].text ?? '', /not available for Robot Framework yet/);
    }
  });

  it('injects extra capabilities as dictionary rows (numbers as ${n})', async () => {
    account.isAppiumOss = true; account.fail = false;
    const s = suite((await gen({ platform: 'android', language: 'robot', newSessionWaitTimeout: 300, appiumVersion: '2.18.0', reportKeys: { runId: 'r1' } })).json);
    assert.match(s, /\n\.\.\. +digitalai:deviceQuery=[^\n]*\n\.\.\. +digitalai:appiumVersion=2\.18\.0\n\.\.\. +digitalai:newSessionWaitTimeout=\$\{300\}\n\.\.\. +digitalai:runId=r1\n/);
  });

  it('a custom app gets the Robot placeholder with a Fail guard that validate_test_script flags', async () => {
    account.isAppiumOss = true; account.fail = false;
    const s = suite((await gen({ platform: 'android', language: 'robot', confirmSelectorsVerified: true, packageName: 'com.acme.app', mainActivity: '.Main' })).json);
    assert.match(s, /^    Fail    Replace this placeholder body/m);
    assert.match(s, /#   Wait And Click    id=<resource-id from get_element_tree>/);
    assert.doesNotMatch(s, /usernameTextField/);
    const v = await call('validate_test_script', { scriptContent: s, fileName: 'AndroidNative.robot', outputFormat: 'json' });
    assert.equal(v.isError, true);
    assert.match(v.content.map((c) => c.text ?? '').join(''), /scaffold guard present/);
  });
});

describe('generated demo tests pass their own validator with no warnings (release 1)', () => {
  for (const isAppiumOss of [true, false]) {
    for (const platform of ['android', 'ios'] as const) {
      for (const language of ['python', 'java-junit5', 'java-testng', 'nodejs', 'robot'] as const) {
        if (language === 'robot' && !isAppiumOss) continue;
        it(`${isAppiumOss ? 'Appium Server' : 'Appium Grid'} ${platform} ${language}`, async () => {
          account.isAppiumOss = isAppiumOss; account.fail = false;
          const g = (await gen({ platform, language, orchestration: 'off' })).json;
          for (const f of g.files.filter((f) => /\.(py|java|js|robot)$/.test(f.filename) && !/Report\.py$|wdio\.conf\.js$/.test(f.filename))) {
            const v = await call('validate_test_script', { scriptContent: f.content, fileName: f.filename, outputFormat: 'json' });
            const j = JSON.parse(v.content.map((c) => c.text ?? '').join('')) as { verdict: string; issues: Array<{ severity: string; label: string; detail: string }> };
            assert.equal(j.verdict, 'pass', f.filename);
            const warn = j.issues.filter((i) => i.severity === 'warn');
            assert.equal(warn.length, 0, `${f.filename}: ${warn.map((w) => `${w.label}: ${w.detail}`).join(' | ')}`);
          }
        });
      }
    }
  }
});

describe('no ExperiBank code in any output the user did not ask the demo for', () => {
  // ExperiBank is the sample app every environment starts with: its code is delivered ONLY when the user asks to build
  // against it. Every template, mode, platform, layout and app form is swept here, so a template change that lets a demo
  // id, activity, credential or test name leak into a customer project fails CI.
  const DEMO_TEXT = /experibank|LoginActivity|usernameTextField|passwordTextField|makePayment|Switzerland|quickStart\w*Demo|Quick Start \w+ Native Demo|["']company["']/i;
  const forms = (platform: 'android' | 'ios') => platform === 'android'
    ? [{}, { packageName: 'com.acme.shop', mainActivity: '.MainActivity' }, { packageName: 'com.acme.shop' }]
    : [{}, { bundleIdentifier: 'com.acme.shop' }];
  for (const isAppiumOss of [true, false]) {
    for (const platform of ['android', 'ios'] as const) {
      for (const language of ['python', 'java-junit5', 'java-testng', 'nodejs', 'robot'] as const) {
        if (language === 'robot' && !isAppiumOss) continue;
        it(`${isAppiumOss ? 'Appium Server' : 'Appium Grid'} ${platform} ${language}`, async () => {
          account.isAppiumOss = isAppiumOss; account.fail = false;
          for (const app of forms(platform)) {
            for (const structure of ['flat', 'page-objects'] as const) {
              const g = (await gen({ platform, language, structure, orchestration: 'off', demo: false, ...app })).json as Gen & { appUnderTest: { kind: string }; runnable: boolean };
              assert.equal(g.runnable, false);
              assert.equal(g.appUnderTest.kind, Object.keys(app).length ? 'customer' : 'unspecified');
              for (const f of g.files) {
                const m = f.content.match(DEMO_TEXT);
                assert.equal(m, null, `${JSON.stringify(app)} ${structure} ${f.filename}: "${m?.[0]}"`);
              }
              const all = g.files.map((f) => f.content).join(String.fromCharCode(10));
              if ('packageName' in app) assert.ok(all.includes('com.acme.shop'), 'the customer package is in the capabilities');
              if ('bundleIdentifier' in app) assert.ok(all.includes('com.acme.shop'), 'the customer bundle id is in the capabilities');
              if (Object.keys(app).length === 0) assert.match(all, /<your (app package|bundle id) from get_application_info>/);
              if ('packageName' in app && !('mainActivity' in app)) assert.match(all, /<your main activity from get_application_info>/);
              assert.match(all, /PLACEHOLDER TEST BODY/);
              // The example lines are copied by agents: every quote they open is closed (Python By.ID once had none).
              for (const line of all.split(String.fromCharCode(10)).filter((l) => /Example shape only|^\s*(#|\/\/)\s{3}\S/.test(l) && /<[^>]+>/.test(l))) {
                assert.equal((line.match(/"/g) ?? []).length % 2, 0, `unbalanced quotes in an example line: ${line.trim()}`);
              }
              if (language === 'robot') assert.doesNotMatch(all, /goes through the find\(\) helper/, 'Robot has keywords, not find()');
              // The scaffold carries its intent lines (flat and page objects alike), so the server's own check does not say they are missing.
              for (const f of g.files.filter((x) => /PLACEHOLDER TEST BODY/.test(x.content))) {
                assert.ok(!detectFabricationIssues(f.content).some((i) => i.label === 'test intent missing'), `${structure} ${f.filename}: test intent missing`);
              }
            }
          }
        });
      }
    }
  }
});

describe('a scaffold whose fail-guard was stripped is still refused ("scaffold with no steps")', () => {
  // The validator skips <…> tokens in comment lines (so a filled-in test that kept the example comments passes). Without
  // this backstop, deleting the guard line and banner from ANY scaffold left a step-less test that validated clean.
  const stripGuard = (s: string) => s.split('\n').filter((l) => !/PLACEHOLDER TEST BODY|Replace this placeholder|raise NotImplementedError/.test(l)).join('\n');
  const labelsOf = async (content: string, filename: string) => {
    const v = await call('validate_test_script', { scriptContent: content, fileName: filename, outputFormat: 'json' });
    return (JSON.parse(v.content.map((c) => c.text ?? '').join('')) as { issues: Array<{ severity: string; label: string }> }).issues.filter((i) => i.severity === 'high').map((i) => i.label);
  };
  const scaffoldFiles = (files: Array<{ filename: string; content: string }>) => files.filter((f) => /PLACEHOLDER TEST BODY/.test(f.content) && /\.(py|java|js|ts|robot)$/.test(f.filename));

  for (const isAppiumOss of [true, false]) {
    for (const platform of ['android', 'ios'] as const) {
      for (const language of ['python', 'java-junit5', 'java-testng', 'nodejs', 'robot'] as const) {
        if (language === 'robot' && !isAppiumOss) continue;
        it(`mobile ${isAppiumOss ? 'Appium Server' : 'Appium Grid'} ${platform} ${language}`, async () => {
          account.isAppiumOss = isAppiumOss; account.fail = false;
          const app = platform === 'android' ? { packageName: 'com.acme.app', mainActivity: '.Main' } : { bundleIdentifier: 'com.acme.app' };
          const g = (await gen({ platform, language, orchestration: 'off', confirmSelectorsVerified: true, ...app })).json;
          const files = scaffoldFiles(g.files);
          assert.ok(files.length > 0, 'a scaffold file was generated');
          for (const f of files) {
            assert.deepEqual(await labelsOf(f.content, f.filename), ['scaffold guard present'], `${f.filename} unmodified`);
            assert.deepEqual(await labelsOf(stripGuard(f.content), f.filename), ['scaffold with no steps'], `${f.filename} guard stripped`);
          }
        });
      }
    }
  }

  for (const language of ['java-junit5', 'java-testng', 'python', 'nodejs', 'robot', 'playwright']) {
    it(`web ${language}`, async () => {
      const r = await call('get_web_test_boilerplate', { language, outputFormat: 'json' });
      const files = scaffoldFiles((JSON.parse(r.content.map((c) => c.text ?? '').join('')) as { files: Array<{ filename: string; content: string }> }).files);
      assert.ok(files.length > 0, 'a scaffold file was generated');
      for (const f of files) {
        assert.deepEqual(await labelsOf(f.content, f.filename), ['scaffold guard present'], `${f.filename} unmodified`);
        assert.deepEqual(await labelsOf(stripGuard(f.content), f.filename), ['scaffold with no steps'], `${f.filename} guard stripped`);
        // Like the mobile scaffolds, the web ones carry their intent lines, so the server's own check does not call them missing.
        assert.ok(!detectFabricationIssues(f.content).some((i) => i.label === 'test intent missing'), `${f.filename}: test intent missing`);
        assert.match(f.content, /Use case: <what the user said this test is for>/);
      }
    });
  }
});

describe('get_test_boilerplate — structure: "page-objects" (release 4)', () => {
  it('Java on Appium Server: screens + a test that reads as the flow, clean in validate_test_script', async () => {
    account.isAppiumOss = true; account.fail = false;
    const g = (await gen({ platform: 'android', language: 'java-junit5', structure: 'page-objects', orchestration: 'off' })).json as Gen & { structure?: string };
    assert.equal(g.structure, 'page-objects');
    assert.deepEqual(g.files.map((f) => f.filename).filter((f) => f.endsWith('.java')).sort(), ['src/test/java/LocalAndroidTest.java', 'src/test/java/screens/BaseScreen.java', 'src/test/java/screens/DashboardScreen.java', 'src/test/java/screens/LoginScreen.java', 'src/test/java/screens/PaymentScreen.java']);
    const test = file(g, 'src/test/java/LocalAndroidTest.java')!.content;
    assert.match(test, /new LoginScreen\(driver\)\.login\("company", "company"\)/);
    assert.match(test, /seetest:client\.setReportStatus/);
    for (const f of g.files.filter((x) => x.filename.endsWith('.java'))) {
      const v = JSON.parse((await call('validate_test_script', { scriptContent: f.content, outputFormat: 'json' })).content.map((c) => c.text ?? '').join(''));
      assert.equal(v.verdict, 'pass', f.filename);
      assert.equal(v.issues.filter((i: { severity: string }) => i.severity === 'warn').length, 0, f.filename);
    }
  });

  it('validate_test_script takes the whole project in one call, and doubts selectors only in files that have some', async () => {
    account.isAppiumOss = true; account.fail = false;
    const g = (await gen({ platform: 'android', language: 'nodejs', structure: 'page-objects' })).json as Gen;
    const js = g.files.filter((f) => f.filename.endsWith('.js'));
    assert.ok(js.length >= 5, String(js.length));
    const res = await call('validate_test_script', { files: js.map((f) => ({ fileName: f.filename, content: f.content })), outputFormat: 'json' });
    const v = JSON.parse(res.content.map((c) => c.text ?? '').join(''));
    assert.equal(v.verdict, 'pass');
    assert.equal(v.fileCount, js.length);
    assert.deepEqual(v.failedFiles, []);
    assert.deepEqual(v.files.map((f: { fileName: string }) => f.fileName), js.map((f) => f.filename));
    const info = (name: RegExp) => v.files.find((f: { fileName: string }) => name.test(f.fileName)).issues.filter((i: { label: string }) => i.label === 'no live inspection session').length;
    assert.equal(info(/wdio\.conf\.js$/), 0, 'a config file has no selector to doubt');
    assert.equal(info(/LoginScreen\.js$/), 1, 'a screen file with locators keeps the reminder');
    // One bad file fails the call and is named.
    const bad = await call('validate_test_script', { files: [{ fileName: 'ok.js', content: 'const x = 1;' }, { fileName: 'bad.js', content: 'await $("<resource-id from get_element_tree>").click();' }], outputFormat: 'json' });
    assert.equal(bad.isError, true);
    const b = JSON.parse(bad.content.map((c) => c.text ?? '').join(''));
    assert.equal(b.verdict, 'fail');
    assert.deepEqual(b.failedFiles, ['bad.js']);
    assert.equal(b.files[0].verdict, 'pass');
    const none = await call('validate_test_script', {});
    assert.equal(none.isError, true);
    assert.match(none.content.map((c) => c.text ?? '').join(''), /pass paths \(saved files\), scriptContent \(one file\) or files/);
  });

  it('validate_test_script reads saved files by path', async () => {
    const saved = process.env.MCP_DEPLOYMENT_MODE;
    const dir = mkdtempSync(join(tmpdir(), 'dai-validate-'));
    try {
      process.env.MCP_DEPLOYMENT_MODE = 'local';
      writeFileSync(join(dir, 'ok.js'), 'const x = 1;');
      writeFileSync(join(dir, 'bad.js'), 'await $("<resource-id from get_element_tree>").click();');
      const res = await call('validate_test_script', { paths: [join(dir, 'ok.js'), join(dir, 'bad.js')], outputFormat: 'json' });
      assert.equal(res.isError, true);
      const v = JSON.parse(res.content.map((c) => c.text ?? '').join(''));
      assert.equal(v.fileCount, 2);
      assert.deepEqual(v.failedFiles, [join(dir, 'bad.js')]);
      const missing = await call('validate_test_script', { paths: [join(dir, 'nope.js')] });
      assert.match(missing.content.map((c) => c.text ?? '').join(''), /does not exist/);
      process.env.MCP_DEPLOYMENT_MODE = 'docker';
      const docker = await call('validate_test_script', { paths: [join(dir, 'ok.js')] });
      assert.match(docker.content.map((c) => c.text ?? '').join(''), /paths needs the server on this machine/);
    } finally {
      if (saved === undefined) delete process.env.MCP_DEPLOYMENT_MODE; else process.env.MCP_DEPLOYMENT_MODE = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Node (both modes): screenobjects folder + spec requiring LoginScreen', async () => {
    for (const oss of [true, false]) {
      account.isAppiumOss = oss; account.fail = false;
      const g = (await gen({ platform: 'ios', language: 'nodejs', structure: 'page-objects' })).json as Gen & { structure?: string };
      assert.equal(g.structure, 'page-objects', `oss=${oss}`);
      assert.ok(file(g, 'test/screenobjects/PaymentScreen.js'), `oss=${oss}`);
      assert.match(file(g, 'test/specs/iOSNative.js')!.content, /require\('\.\.\/screenobjects\/LoginScreen'\)/);
    }
  });

  it('a real app gets a placeholder screen that validate_test_script flags, and the test keeps the fail guard', async () => {
    account.isAppiumOss = true; account.fail = false;
    const g = (await gen({ platform: 'ios', language: 'java-testng', structure: 'page-objects', confirmSelectorsVerified: true, bundleIdentifier: 'com.acme.app' })).json;
    assert.ok(file(g, 'src/test/java/screens/AppScreen.java'));
    assert.ok(!file(g, 'src/test/java/screens/LoginScreen.java'));
    const test = file(g, 'src/test/java/LocaliOSTest.java')!.content;
    assert.match(test, /Assertions\.fail|fail\(/);
    assert.match(test, /new AppScreen\(driver\)\.enterValue/);
    const v = await call('validate_test_script', { scriptContent: file(g, 'src/test/java/screens/AppScreen.java')!.content, outputFormat: 'json' });
    assert.equal(v.isError, true);
  });

  it('Node + real app: the spec requires PlaceholderScreen (LoginScreen is not shipped in placeholder mode)', async () => {
    account.isAppiumOss = true; account.fail = false;
    const g = (await gen({ platform: 'android', language: 'nodejs', structure: 'page-objects', confirmSelectorsVerified: true, packageName: 'com.acme.app' })).json;
    assert.ok(file(g, 'test/screenobjects/PlaceholderScreen.js'));
    assert.ok(!file(g, 'test/screenobjects/LoginScreen.js'));
    const spec = file(g, 'test/specs/AndroidNative.js')!.content;
    assert.match(spec, /const PlaceholderScreen = require\('\.\.\/screenobjects\/PlaceholderScreen'\)/);
    assert.doesNotMatch(spec, /screenobjects\/LoginScreen/);
  });

  it('falls back to flat with a note for Python/Robot and for Java on the Grid', async () => {
    account.isAppiumOss = true; account.fail = false;
    let g = (await gen({ platform: 'android', language: 'python', structure: 'page-objects' })).json as Gen & { structure?: string; structureNote?: string };
    assert.equal(g.structure, 'flat'); assert.match(g.structureNote ?? '', /python is generated flat/);
    account.isAppiumOss = false;
    g = (await gen({ platform: 'android', language: 'java-junit5', structure: 'page-objects', orchestration: 'off' })).json as Gen & { structure?: string; structureNote?: string };
    assert.equal(g.structure, 'flat'); assert.match(g.structureNote ?? '', /Grid project is generated flat/);
  });
});

describe('get_web_test_boilerplate — fixes found running the templates live', () => {
  const webGen = async (args: Record<string, unknown>) => {
    const res = await call('get_web_test_boilerplate', { testName: 'Checkout', outputFormat: 'json', ...args });
    return { res, json: JSON.parse(res.content.map((c) => c.text ?? '').join('')) as { files: Array<{ filename: string; content: string }> } };
  };
  const source = (j: { files: Array<{ filename: string; content: string }> }) => j.files.map((f) => f.content).join('\n');

  it('acceptInsecureCerts adds the W3C capability in every language, and only when asked', async () => {
    // Chrome, Firefox, MicrosoftEdge and Safari load self-signed.badssl.com only with it.
    const expected: Record<string, RegExp> = {
      'java-junit5': /caps\.setCapability\("acceptInsecureCerts", true\);/,
      'java-testng': /caps\.setCapability\("acceptInsecureCerts", true\);/,
      python: /caps\["acceptInsecureCerts"\] = True/,
      nodejs: /acceptInsecureCerts: true,/,
      robot: /set_capability\("acceptInsecureCerts", True\)/,
      playwright: /acceptInsecureCerts: true,[\s\S]*ignoreHTTPSErrors: true/,
    };
    for (const [language, re] of Object.entries(expected)) {
      assert.match(source((await webGen({ language, acceptInsecureCerts: true })).json), re, language);
      assert.doesNotMatch(source((await webGen({ language })).json), /acceptInsecureCerts/, language);
    }
  });

  it('nodejs: wdio 9 with classic WebDriver — under BiDi the report status never reaches the cloud', async () => {
    // on cloud Chrome 157 with a deliberately failing test: wdio 8 → report Failed; wdio 9
    // without the flag → seetest:client.* ran as page JS ("client is not defined") and the report said Passed;
    // wdio 9 + wdio:enforceWebDriverClassic → Failed.
    const { json } = await webGen({ language: 'nodejs' });
    const conf = json.files.find((f) => f.filename === 'wdio.conf.js')!.content;
    assert.match(conf, /'wdio:enforceWebDriverClassic': true,/);
    const pkg = JSON.parse(json.files.find((f) => f.filename === 'package.json')!.content);
    for (const dep of ['@wdio/cli', '@wdio/local-runner', '@wdio/mocha-framework', '@wdio/spec-reporter']) {
      assert.equal(pkg.devDependencies[dep], '^9.0.0', dep);
    }
  });

  it('playwright: SELENIUM_REMOTE_URL route, Chrome/Edge only, guarded placeholder', async () => {
    const { json } = await webGen({ language: 'playwright' });
    const names = json.files.map((f) => f.filename);
    assert.deepEqual(names, ['playwright.config.js', 'tests/Checkout.spec.js', 'package.json', '.env.example']);
    const config = json.files[0].content;
    assert.match(config, /process\.env\.SELENIUM_REMOTE_URL = `\$\{CLOUD_URL\}\/wd\/hub`;/);
    assert.match(config, /'digitalai:options': \{ accessKey: ACCESS_KEY, testName: 'Checkout' \}/);
    assert.match(config, /const ACCESS_KEY = process\.env\.DIGITAL_AI_ACCESS_KEY;/);
    assert.match(config, /if \(!process\.env\.DIGITAL_AI_ACCESS_KEY\) throw new Error/);
    assert.match(config, /channel: 'msedge'[\s\S]*channel: 'chrome'/);
    assert.doesNotMatch(config, /connectOptions|wsEndpoint/, 'the documented connectOptions route 404s live');
    assert.match(json.files[1].content, /throw new Error\('Replace this placeholder/);
    assert.match(json.files[1].content, /await page\.goto\(/);
    assert.equal(JSON.parse(json.files[2].content).devDependencies['@playwright/test'], '1.65.0');
    assert.match(JSON.stringify((json as unknown as { guidance: string[] }).guidance), /one record per browser session/);
    const r = await call('get_web_test_boilerplate', { language: 'playwright', targetBrowser: 'firefox' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text ?? '', /chrome or MicrosoftEdge only[\s\S]*execute_playwright_run/);
  });

  it('names the report with digitalai:testName (digitalai:reportName is ignored by the platform)', async () => {
    for (const language of ['java-junit5', 'python', 'nodejs']) {
      const s = source((await webGen({ language })).json);
      assert.match(s, /digitalai:testName/, language);
      assert.doesNotMatch(s, /digitalai:reportName/, language);
    }
  });

  it('python: Selenium 4 options (no desired_capabilities) and no double-indented browser lines', async () => {
    const s = source((await webGen({ language: 'python' })).json);
    assert.doesNotMatch(s, /desired_capabilities=/);
    assert.match(s, /options = ArgOptions\(\)/);
    assert.match(s, /\n {8}browser_name = os\.environ\.get\("BROWSER", "chrome"\)\n {8}caps\["browserName"\] = browser_name\n/);
  });

  it('every web language reports the real outcome', async () => {
    for (const language of ['java-junit5', 'python', 'nodejs']) {
      const s = source((await webGen({ language })).json);
      assert.match(s, /seetest:client\.setReportStatus['"], (?:skipped \? 'Skipped' : )?['"]Failed/, language);
      assert.match(s, /Skipped/, language);
      assert.match(s, /seetest:client\.startStepsGroup/, language);
    }
  });

  it('browser guidance matches the code: BROWSER only when it is read, the fixed browser when targetBrowser is set', async () => {
    const guidance = (j: unknown) => ((j as { guidance: string[] }).guidance).join('\n');
    for (const language of ['java-junit5', 'java-testng', 'python', 'nodejs', 'robot']) {
      const neutral = await webGen({ language });
      assert.match(guidance(neutral.json), /Choose the browser at run time with the BROWSER environment variable/, language);
      assert.match(source(neutral.json), /BROWSER/, `${language}: the neutral code reads BROWSER`);

      const fixed = await webGen({ language, targetBrowser: 'firefox' });
      const g = guidance(fixed.json);
      assert.match(g, /firefox/, language);
      assert.match(g, /the BROWSER environment variable is not read/, language);
      assert.doesNotMatch(g, /Set BROWSER=|Choose the browser at run time/, language);
      assert.doesNotMatch(source(fixed.json), /process\.env\.BROWSER|getenv\(\)\.getOrDefault\("BROWSER"|environ\.get\("BROWSER"|%\{BROWSER/, `${language}: fixed code does not read BROWSER`);
      assert.doesNotMatch(source(fixed.json), /browser-neutral/i, language);
    }
    assert.match(source((await webGen({ language: 'nodejs', targetBrowser: 'safari' })).json), /\/\/ Digital\.ai Selenium Grid — safari web test/);
  });

  it('robot: SeleniumLibrary suite with the report library; Edge maps to "edge"; Opera is refused', async () => {
    const { json } = await webGen({ language: 'robot' });
    assert.deepEqual(json.files.map((f) => f.filename), ['tests/Checkout.robot', 'tests/DigitalAiWebReport.py', 'requirements.txt', '.env.example']);
    const s = json.files[0].content;
    assert.match(s, /Library\s+SeleniumLibrary/);
    assert.match(s, /set_capability\("digitalai:testName", "\$\{TEST_NAME\}"\)/);
    assert.match(s, /\$\{BROWSER\}\s+%\{BROWSER=chrome\}/);
    assert.match(s, /^    Fail    Replace this placeholder/m);
    assert.match(source((await webGen({ language: 'robot', targetBrowser: 'edge' })).json), /\$\{BROWSER\}\s+edge\n/);
    const r = await call('get_web_test_boilerplate', { language: 'robot', targetBrowser: 'opera' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text ?? '', /cannot drive Opera/);
    // The Robot keyword takes SeleniumLibrary's name "edge"; "MicrosoftEdge" is the capability it sends.
    assert.match(r.content[0].text ?? '', /choose chrome, firefox, edge or safari/i);
    assert.match(source((await webGen({ language: 'robot', targetBrowser: 'MicrosoftEdge' })).json), /\$\{BROWSER\}\s+edge\n/);
  });
});

describe('get_test_boilerplate — NodeJS spec path matches wdio.conf.js', () => {
  // Regression: the spec was returned as a bare "AndroidNative.js"; saved at the project root,
  // WebdriverIO found "0 spec files" and ran nothing, without an error.
  it('every platform × server mode returns the spec at the path its config loads', async () => {
    for (const oss of [true, false]) {
      account.isAppiumOss = oss; account.fail = false;
      for (const platform of ['android', 'ios']) {
        const { json } = await gen({ platform, language: 'nodejs' });
        const conf = json.files.find((f) => f.filename === 'wdio.conf.js')!.content;
        const spec = conf.match(/specs:\s*\['\.\/([^']+)'\]/)![1];
        assert.ok(json.files.some((f) => f.filename === spec), `${oss ? 'oss' : 'grid'}/${platform}: no file at ${spec} — got ${json.files.map((f) => f.filename).join(', ')}`);
      }
    }
    account.isAppiumOss = true;
  });
});

describe('Node setup steps follow the emitted files', () => {
  for (const structure of ['flat', 'page-objects'] as const) {
    it(`${structure}: every folder of every file is created and listed`, async () => {
      account.isAppiumOss = true; account.fail = false;
      const g = (await gen({ platform: 'android', language: 'nodejs', structure })).json as Gen & { setupNote: string };
      const shell = file(g, 'setup-steps.sh')!.content;
      const dirs = [...new Set(g.files.map((f) => f.filename).filter((f) => f.includes('/') && !f.endsWith('.sh')).map((f) => f.slice(0, f.lastIndexOf('/'))))];
      for (const d of dirs) {
        assert.match(shell, new RegExp(`mkdir -p .*${d.replace('/', '\\/')}`), `setup-steps.sh misses ${d}`);
        assert.ok(g.setupNote.includes(d), `setupNote misses ${d}`);
      }
      if (structure === 'page-objects') assert.ok(dirs.includes('test/screenobjects'));
    });
  }
});

describe('web templates wait explicitly and compile on TestNG', () => {
  const webGen2 = async (language: string) => {
    const res = await call('get_web_test_boilerplate', { testName: 'Checkout', outputFormat: 'json', language });
    return JSON.parse(res.content.map((c) => c.text ?? '').join('')) as { files: Array<{ filename: string; content: string }> };
  };
  for (const language of ['java-junit5', 'java-testng', 'python']) {
    it(`${language}: no implicit wait, a find() helper, Selenium 4.51`, async () => {
      const j = await webGen2(language);
      const all = j.files.map((f) => f.content).join('\n');
      assert.doesNotMatch(all, /implicitlyWait|implicitly_wait/);
      assert.match(all, /WebDriverWait/);
      assert.match(all, language === 'python' ? /selenium>=4\.51\.0/ : /<version>4\.51\.0<\/version>/);
      if (language === 'java-testng') {
        assert.match(all, /@BeforeMethod/);
        assert.doesNotMatch(all, /public static void setUp|@BeforeClass/, 'static setUp with an instance driver never compiled');
      }
    });
  }
});

describe('no generated file carries the access key', () => {
  const KEY = /aut_1_harness_key/;
  const READS_ENV = /DIGITAL_AI_ACCESS_KEY/;

  it('mobile: every language × platform × server mode reads DIGITAL_AI_ACCESS_KEY and fails fast without it', async () => {
    for (const oss of [true, false]) {
      account.isAppiumOss = oss; account.fail = false;
      for (const platform of ['android', 'ios']) {
        for (const language of ['java-junit5', 'java-testng', 'python', 'nodejs', ...(oss ? ['robot'] : [])]) {
          const { json, human } = await gen({ platform, language, orchestration: 'off' });
          const label = `${language}/${platform}/${oss ? 'server' : 'grid'}`;
          for (const f of json.files) assert.doesNotMatch(f.content, KEY, `${label}: ${f.filename}`);
          assert.doesNotMatch(human, KEY, `${label}: human text`);
          const code = json.files.filter((f) => /\.(java|py|js|robot)$/.test(f.filename) && /accessKey|ACCESS_KEY/.test(f.content)).map((f) => f.content).join('\n');
          assert.match(code, READS_ENV, label);
          if (language.startsWith('java')) assert.match(code, /Objects\.requireNonNull\(System\.getenv\("DIGITAL_AI_ACCESS_KEY"\)/, label);
          if (language === 'python') assert.match(code, /^import os$[\s\S]*os\.environ\["DIGITAL_AI_ACCESS_KEY"\]/m, label);
          // A missing key stops the module with what to set, before any class reads it (it was a bare KeyError).
          if (language === 'python') {
            const guard = code.indexOf('if not os.environ.get("DIGITAL_AI_ACCESS_KEY"):\n    raise RuntimeError("Set the DIGITAL_AI_ACCESS_KEY environment variable');
            assert.ok(guard > code.lastIndexOf('\nimport ', code.indexOf('\nclass ')) && guard < code.indexOf('\nclass '), `${label}: the guard follows the imports and comes before the class`);
          }
          if (language === 'nodejs') assert.match(code, /^if \(!process\.env\.DIGITAL_AI_ACCESS_KEY\) throw new Error/m, label);
          if (language === 'robot') assert.match(code, /%\{DIGITAL_AI_ACCESS_KEY\}\n/, label);
          assert.ok(json.files.some((f) => f.filename === '.env.example' && /^DIGITAL_AI_ACCESS_KEY=$/m.test(f.content)), `${label}: .env.example`);
          assert.equal((json as unknown as { credentialSetup: { envVar: string } }).credentialSetup.envVar, 'DIGITAL_AI_ACCESS_KEY');
          assert.match((json as unknown as { credentialSetup: { serverKey: string } }).credentialSetup.serverKey, /NOT passed to tests run in a terminal/, label);
          assert.match(human, /NOT passed to tests run in a terminal/, `${label}: human text`);
        }
      }
    }
  });

  it('web: every language reads the key from the environment', async () => {
    for (const language of ['java-junit5', 'java-testng', 'python', 'nodejs', 'robot', 'playwright']) {
      const r = await call('get_web_test_boilerplate', { language, outputFormat: 'json' });
      const json = JSON.parse(r.content.map((c) => c.text ?? '').join('')) as { files: Array<{ filename: string; content: string }> };
      for (const f of json.files) assert.doesNotMatch(f.content, KEY, `${language}: ${f.filename}`);
      assert.match(json.files.map((f) => f.content).join('\n'), READS_ENV, language);
      if (language === 'python') assert.match(json.files.map((f) => f.content).join('\n'), /^if not os\.environ\.get\("DIGITAL_AI_ACCESS_KEY"\):$/m, 'web python: the guard');
      const human = await call('get_web_test_boilerplate', { language, outputFormat: 'human' });
      assert.match(human.content[0].text ?? '', /contain no key/, language);
    }
  });
});

describe('Python setup note names the test file', () => {
  it('both server modes and platforms', async () => {
    for (const oss of [true, false]) {
      account.isAppiumOss = oss; account.fail = false;
      for (const platform of ['android', 'ios']) {
        const { json } = await gen({ platform, language: 'python' });
        const py = json.files.find((f) => f.filename.endsWith('.py'))!.filename;
        const note = String((json as unknown as { setupNote: string }).setupNote);
        assert.ok(note.includes(`python -m pytest ${py}`), `${platform}/${oss}: ${note.slice(0, 200)}`);
        assert.ok(note.includes(`pytest -n auto -v ${py}`), `${platform}/${oss}`);
      }
    }
  });
});

describe('playwright config switches between the Selenium agent and Playwright browsers (Playwright-Issues #9)', () => {
  // Load the generated config for real, with a stub @playwright/test, under each environment.
  it('agent by default (key required); chromium/firefox/webkit without a key inside the container or with TARGET=local', async () => {
    const { spawnSync } = await import('node:child_process');
    const { mkdirSync } = await import('node:fs');
    const r = await call('get_web_test_boilerplate', { language: 'playwright', testName: 'Switch', outputFormat: 'json' });
    const files = (JSON.parse(r.content.map((c) => c.text ?? '').join('')) as { files: Array<{ filename: string; content: string }> }).files;
    const dir = mkdtempSync(join(tmpdir(), 'pw-config-'));
    try {
      writeFileSync(join(dir, 'playwright.config.js'), files.find((f) => f.filename === 'playwright.config.js')!.content);
      mkdirSync(join(dir, 'node_modules', '@playwright', 'test'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', '@playwright', 'test', 'index.js'),
        "module.exports = { defineConfig: (c) => c, devices: new Proxy({}, { get: (_, k) => ({ device: k }) }) };\n");
      const probe = "const c = require('./playwright.config.js'); console.log(JSON.stringify({ projects: c.projects.map((p) => p.name + (p.use.channel ? ':' + p.use.channel : '')), remote: process.env.SELENIUM_REMOTE_URL || null, caps: process.env.SELENIUM_REMOTE_CAPABILITIES || null }));";
      const run = (env: Record<string, string>) => {
        const base = { ...process.env } as Record<string, string>;
        for (const k of ['DIGITAL_AI_ACCESS_KEY', 'PLAYWRIGHT_BROWSERS_PATH', 'DIGITAL_AI_PLAYWRIGHT_TARGET', 'SELENIUM_REMOTE_URL', 'SELENIUM_REMOTE_CAPABILITIES', 'BROWSER']) delete base[k];
        const p = spawnSync(process.execPath, ['-e', probe], { cwd: dir, env: { ...base, ...env }, encoding: 'utf8' });
        return { code: p.status, out: p.stdout.trim(), err: p.stderr };
      };
      const agent = run({ DIGITAL_AI_ACCESS_KEY: 'k-test' });
      assert.equal(agent.code, 0, agent.err);
      const a = JSON.parse(agent.out);
      assert.deepEqual(a.projects, ['chrome:chrome']);
      assert.match(a.remote, /\/wd\/hub$/);
      assert.match(a.caps, /"digitalai:options":\{"accessKey":"k-test"/);
      assert.deepEqual(JSON.parse(run({ DIGITAL_AI_ACCESS_KEY: 'k', BROWSER: 'MicrosoftEdge' }).out).projects, ['edge:msedge']);

      const noKey = run({});
      assert.notEqual(noKey.code, 0);
      assert.match(noKey.err, /Set the DIGITAL_AI_ACCESS_KEY environment variable/);

      const switchEnvs: Array<Record<string, string>> = [{ PLAYWRIGHT_BROWSERS_PATH: '/ms-playwright' }, { DIGITAL_AI_PLAYWRIGHT_TARGET: 'local' }];
      for (const env of switchEnvs) {
        const res = run(env);
        assert.equal(res.code, 0, `${JSON.stringify(env)}: ${res.err}`);
        const j = JSON.parse(res.out);
        assert.deepEqual(j.projects, ['chromium', 'firefox', 'webkit'], JSON.stringify(env));
        assert.equal(j.remote, null, 'no Selenium agent from inside the container / local mode');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('template client pins and driver names', () => {
  it('Appium Server: Python pins Appium-Python-Client ~=6.0 with typed options; every language names the driver', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const platform of ['android', 'ios']) {
      const driver = platform === 'android' ? 'UiAutomator2' : 'XCUITest';
      const py = await gen({ platform, language: 'python' });
      assert.equal(py.json.files.find((f) => f.filename === 'requirements.txt')!.content.trim(), 'Appium-Python-Client~=6.0', platform);
      const pySrc = py.json.files.find((f) => f.filename.endsWith('.py'))!.content;
      assert.match(pySrc, new RegExp(`options = ${platform === 'android' ? 'UiAutomator2Options' : 'XCUITestOptions'}\(\)`), platform);
      assert.doesNotMatch(pySrc, /AppiumOptions/, platform);
      const node = await gen({ platform, language: 'nodejs' });
      const conf = node.json.files.find((f) => f.filename === 'wdio.conf.js')!.content;
      assert.match(conf, new RegExp(`'appium:automationName': '${driver}'`), platform);
      // With the Axe scan the Axe driver replaces it — exactly one automationName.
      const axe = (await gen({ platform, language: 'nodejs', includeAxeScan: true })).json.files.find((f) => f.filename === 'wdio.conf.js')!.content;
      assert.equal((axe.match(/'appium:automationName'/g) ?? []).length, 1, `${platform} axe`);
      assert.match(axe, new RegExp(`'appium:automationName': 'Axe${driver}'`), `${platform} axe`);
    }
  });

  it('Appium Grid pins stay on the JWP-era clients (java-client 7.6.0, Appium-Python-Client 2.2.0 + selenium 4.9.0)', async () => {
    account.isAppiumOss = false; account.fail = false;
    for (const platform of ['android', 'ios']) {
      for (const [language, projectType] of [['java-junit5', 'standalone-gradle'], ['java-testng', 'standalone-gradle'], ['java-junit5', 'standalone-maven'], ['java-testng', 'standalone-maven']]) {
        const { json } = await gen({ platform, language, projectType, orchestration: 'off' });
        const build = json.files.find((f) => /build\.gradle|pom\.xml/.test(f.filename))!.content;
        assert.match(build, /java-client['"]?,? *(?:version: *)?['"]?7\.6\.0|<artifactId>java-client<\/artifactId>\s*<version>7\.6\.0<\/version>/, `${platform}/${language}/${projectType}`);
      }
      const py = await gen({ platform, language: 'python' });
      assert.equal(py.json.files.find((f) => f.filename === 'requirements.txt')!.content.trim(), 'appium-python-client==2.2.0\nselenium==4.9.0', platform);
    }
  });
});

describe('Node Appium Server placeholder shows the wdio 9 swipe with scrollableElement', () => {
  it('Android, Appium Server only', async () => {
    account.isAppiumOss = true; account.fail = false;
    const t = (await gen({ platform: 'android', language: 'nodejs', packageName: 'com.example.app', confirmSelectorsVerified: true })).json.files.map((f) => f.content).join('\n');
    assert.match(t, /driver\.swipe\(\{ direction: 'up', scrollableElement: await \$\('<scrollable list from get_element_tree>'\) \}\)/);
    account.isAppiumOss = false;
    const g = (await gen({ platform: 'android', language: 'nodejs', packageName: 'com.example.app', confirmSelectorsVerified: true })).json.files.map((f) => f.content).join('\n');
    assert.doesNotMatch(g, /driver\.swipe/, 'wdio 7 on the Grid has no driver.swipe');
  });
});

describe('get_test_boilerplate: the app under test (repository build, installed app, OS version)', () => {
  const all = (g: Gen) => g.files.map((f) => f.content).join('\n');
  const notes = (g: Gen) => String((g as unknown as { capabilityNotes?: string[] }).capabilityNotes);
  const LANGS = ['java-junit5', 'java-testng', 'python', 'nodejs', 'robot'];
  const record = (platform: string, extra: Record<string, unknown> = {}) => ({
    id: 4711, name: 'Shop', applicationName: 'Shop', osType: platform === 'android' ? 'ANDROID' : 'IOS',
    ...(platform === 'android' ? { packageName: 'com.acme.shop', mainActivity: '.MainActivity' } : { bundleIdentifier: 'com.acme.shop' }),
    version: '2.1', releaseVersion: '2.1', buildVersion: '57', fileType: 'apk', createdAt: 1, projectsInfo: [{ id: 1, name: 'Harness' }], ...extra,
  });
  const reset = () => { repo.apps = undefined; repo.info = undefined; repo.infoError = 'Digital.ai API Error [403]: The application does not exist'; setAccessLevelOverrideForTests(null); };

  it('appId pins the build (digitalai:appReleaseVersion / appBuildVersion) in every language and both server modes', async () => {
    for (const oss of [true, false]) {
      account.isAppiumOss = oss; account.fail = false;
      for (const platform of ['android', 'ios']) {
        repo.info = record(platform);
        for (const language of oss ? LANGS : LANGS.filter((l) => l !== 'robot')) {
          const { json } = await gen({ platform, language, appId: 4711, orchestration: 'off' });
          const t = all(json);
          assert.match(t, /digitalai:appReleaseVersion['"]?(?:, |\] = |: |=)['"]?2\.1/, `${oss ? 'server' : 'grid'} ${platform}/${language}`);
          assert.match(t, /digitalai:appBuildVersion['"]?(?:, |\] = |: |=)['"]?57/, `${oss ? 'server' : 'grid'} ${platform}/${language}`);
          assert.match(notes(json), /Build pinned/);
        }
      }
    }
    reset();
  });

  it('a package or bundle id the project repository lacks gets the installed-app form: no app capability, noReset, no placeholder activity', async () => {
    account.isAppiumOss = true; account.fail = false;
    repo.apps = [];
    for (const language of LANGS) {
      const { json, human } = await gen({ platform: 'android', language, packageName: 'com.acme.uat', orchestration: 'off' });
      const t = all(json);
      assert.doesNotMatch(t, /cloud:com\.acme\.uat/, language);
      assert.doesNotMatch(t, /<your main activity/, `${language}: no placeholder activity (Appium starts the default one)`);
      assert.doesNotMatch(t, /appActivity|AppActivity|APP_ACTIVITY/, language);
      assert.match(t, /appPackage|AppPackage|APP_PACKAGE/, language);
      assert.match(t, /appium:noReset['"]?(?:, |\] = |: |=)(?:true|True|\$\{True\})/, language);
      assert.match(notes(json), /not in the repository of project "Harness".*ALREADY ON THE PHONE.*upload the build/);
      assert.match(human, /launches the copy already on the phone/);
    }
    // iOS: bundle id only.
    const ios = all((await gen({ platform: 'ios', language: 'python', bundleIdentifier: 'com.acme.uat', orchestration: 'off' })).json);
    assert.doesNotMatch(ios, /cloud:com\.acme\.uat/);
    assert.match(ios, /bundleId/);
    // A known activity is kept; a build in another project is named.
    repo.apps = [record('android', { packageName: 'com.acme.uat', projectsInfo: [{ id: 9, name: 'Other Team' }] })];
    const g = await gen({ platform: 'android', language: 'python', packageName: 'com.acme.uat', mainActivity: '.Start', orchestration: 'off' });
    assert.match(all(g.json), /appActivity', '\.Start'/);
    assert.match(notes(g.json), /A build of it is in "Other Team": ASK THE USER/);
    // The Appium Grid needs the activity: the placeholder stays (the scaffold is flagged until it is filled).
    account.isAppiumOss = false;
    repo.apps = [];
    const grid = await gen({ platform: 'android', language: 'python', packageName: 'com.acme.uat', orchestration: 'off' });
    assert.doesNotMatch(all(grid.json), /cloud:com\.acme\.uat/);
    assert.match(all(grid.json), /<your main activity/);
    assert.match(notes(grid.json), /Appium Grid needs the activity/);
    reset();
  });

  it('a package the project repository holds keeps the install form, with the activity from the record', async () => {
    account.isAppiumOss = true; account.fail = false;
    repo.apps = [record('android')];
    const t = all((await gen({ platform: 'android', language: 'python', packageName: 'com.acme.shop', orchestration: 'off' })).json);
    assert.match(t, /cloud:com\.acme\.shop\/\.MainActivity/);
    assert.doesNotMatch(t, /noReset/);
    // A project-role key gets records with an empty project list (its list is already its own project's): still the install form.
    repo.apps = [record('android', { projectsInfo: [] })];
    const role = all((await gen({ platform: 'android', language: 'python', packageName: 'com.acme.shop', orchestration: 'off' })).json);
    assert.match(role, /cloud:com\.acme\.shop\/\.MainActivity/);
    assert.doesNotMatch(role, /noReset/);
    reset();
  });

  it('osVersion pins the deviceQuery to that major version in every language', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const language of LANGS) {
      const { json } = await gen({ platform: 'android', language, osVersion: '15', region: 'US2', orchestration: 'off' });
      assert.match(all(json), /@category='PHONE' and @version>='15\.0' and @version<'16\.0' and @region='US2'/, language);
    }
    const ios = (await gen({ platform: 'ios', language: 'nodejs', osVersion: '17.3.1', orchestration: 'off' })).json;
    assert.match(all(ios), /@version>='17\.0' and @version<'18\.0'/);
    assert.match(String((ios as unknown as { osVersionNote?: string }).osVersionNote), /pinned to OS iOS 17/);
  });

  it('minOsVersion asks for that version or newer, with no upper bound, in every language; not together with osVersion', async () => {
    account.isAppiumOss = true; account.fail = false;
    for (const language of LANGS) {
      const { json } = await gen({ platform: 'android', language, minOsVersion: '15', region: 'US2', orchestration: 'off' });
      assert.match(all(json), /@category='PHONE' and @version>='15\.0' and @region='US2'/, language);
      assert.doesNotMatch(all(json), /@version</, `${language}: no upper bound`);
    }
    account.isAppiumOss = false;
    for (const language of LANGS.filter((l) => l !== 'robot')) {
      const { json } = await gen({ platform: 'android', language, minOsVersion: '8.1', orchestration: 'off' });
      assert.match(all(json), /@category='PHONE' and @version>='8\.1'(?! and @version)/, `grid ${language}`);
    }
    account.isAppiumOss = true;
    const ios = (await gen({ platform: 'ios', language: 'python', minOsVersion: '17', orchestration: 'off' })).json;
    assert.match(String((ios as unknown as { osVersionNote?: string }).osVersionNote), /asks for iOS 17\.0 or newer \(@version>='17\.0'\), with no upper bound/);
    const both = await call('get_test_boilerplate', { platform: 'android', language: 'python', demo: true, osVersion: '15', minOsVersion: '15' });
    assert.equal(both.isError, true);
    assert.match(both.content.map((c) => c.text ?? '').join(''), /pass osVersion .* or minOsVersion .*, not both/);
  });

  it('a Grid Node config has no unprefixed non-W3C capability: the app from the repository and the installed-app form', async () => {
    // wdio 7.40 (the Grid pin) refuses a session over one ("Invalid or unsupported WebDriver capabilities"); the
    // installed-app form added a bare noReset.
    const W3C = new Set(['platformName', 'browserName', 'browserVersion', 'acceptInsecureCerts', 'pageLoadStrategy', 'proxy', 'setWindowRect', 'timeouts', 'strictFileInteractability', 'unhandledPromptBehavior']);
    account.isAppiumOss = false; account.fail = false;
    for (const platform of ['android', 'ios']) {
      const id = platform === 'android' ? { packageName: 'com.acme.shop' } : { bundleIdentifier: 'com.acme.shop' };
      for (const [form, apps] of [['repository', [record(platform)]], ['installed', []]] as const) {
        repo.apps = [...apps];
        const { json } = await gen({ platform, language: 'nodejs', ...id, newSessionWaitTimeout: 60, reportKeys: { runId: 'n1' } });
        const conf = json.files.find((f) => f.filename === 'wdio.conf.js')!.content;
        const caps = conf.match(/capabilities:\s*\[\{([\s\S]*?)\}\]/)![1];
        const keys = [...caps.matchAll(/^\s*'?([\w:.-]+)'?\s*:/gm)].map((m) => m[1]);
        assert.ok(keys.length > 3, `${platform} ${form}`);
        for (const k of keys) assert.ok(W3C.has(k) || k.includes(':'), `${platform} ${form}: unprefixed capability "${k}"`);
        assert.equal(/'appium:noReset': true/.test(conf), form === 'installed', `${platform} ${form}`);
      }
    }
    reset();
  });

  it('serverModeNote names the client of the requested language only', async () => {
    const note = async (language: string, oss: boolean) => {
      account.isAppiumOss = oss; account.fail = false;
      return String(((await gen({ platform: 'android', language, orchestration: 'off' })).json as unknown as { serverModeNote: string }).serverModeNote);
    };
    const py = await note('python', true);
    assert.match(py, /Python: Appium-Python-Client 6\.x/);
    assert.doesNotMatch(py, /java-client|WebdriverIO/);
    const node = await note('nodejs', false);
    assert.match(node, /Appium Grid.*Node\.js: WebdriverIO 7\.40 pinned/);
    assert.doesNotMatch(node, /java-client|appium-python-client/i);
    assert.match(await note('java-testng', false), /Java: java-client 7\.6\.0/);
    account.isAppiumOss = true;
  });

  it('a call that is refused does not save the confirmed framework; an existing framework gets a true note', async () => {
    const savedMode = process.env.MCP_FRAMEWORK_CHOICE;
    const store = mkdtempSync(join(tmpdir(), 'dai-fw-store-'));
    const project = mkdtempSync(join(tmpdir(), 'dai-fw-project-'));
    writeFileSync(join(project, 'pom.xml'), '<artifactId>junit-jupiter</artifactId>');
    delete process.env.MCP_FRAMEWORK_CHOICE;
    process.env.MCP_FRAMEWORK_CHOICE_DIR = store;
    setFrameworkContext({ roots: async () => [pathToFileURL(project).href], canAsk: () => false, ask: async () => undefined, cloudProject: async () => 'cloud.example/Harness' });
    account.isAppiumOss = true; account.fail = false;
    try {
      const refused = await call('get_test_boilerplate', { platform: 'android', language: 'java-junit5', confirmedByUser: true, appId: 999 });
      assert.equal(refused.isError, true);
      assert.equal(existsSync(join(store, 'test-frameworks.json')), false, 'nothing was generated, so nothing is saved');
      const ok = await call('get_test_boilerplate', { platform: 'android', language: 'java-junit5', confirmedByUser: true, demo: true, outputFormat: 'json' });
      const j = JSON.parse(ok.content.map((c) => c.text ?? '').join('')) as Gen & { framework: { addedToExistingFramework?: boolean; note?: string } };
      assert.equal(existsSync(join(store, 'test-frameworks.json')), true, 'saved once files are returned');
      assert.equal(j.framework.addedToExistingFramework, true);
      assert.match(String(j.framework.note), /no build file is returned; the files are the tests and screens, plus the Test Orchestrator support files/);
      assert.ok(file(j, 'orchestrator/config.template.yml'), 'the support files the note names are returned');
      assert.equal(j.files.some((f) => /pom\.xml|build\.gradle/.test(f.filename)), false);
    } finally {
      setFrameworkContext(null);
      if (savedMode === undefined) delete process.env.MCP_FRAMEWORK_CHOICE; else process.env.MCP_FRAMEWORK_CHOICE = savedMode;
      delete process.env.MCP_FRAMEWORK_CHOICE_DIR;
      rmSync(store, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true });
      reset();
    }
  });

  it('a build the key cannot read is "not found in this project", never called deleted for a project key', async () => {
    account.isAppiumOss = true; account.fail = false;
    setAccessLevelOverrideForTests('project-user');
    const res = await call('get_test_boilerplate', { platform: 'android', language: 'python', appId: 999 });
    assert.equal(res.isError, true);
    const text = res.content.map((c) => c.text ?? '').join('');
    assert.match(text, /not found in this project \(it may be deleted or assigned to another project\): list_applications shows this project's builds/);
    assert.doesNotMatch(text, /no longer in the repository/);
    // A Cloud Admin key sees every project's builds: there it is gone.
    setAccessLevelOverrideForTests('cloud-admin');
    const admin = (await call('get_test_boilerplate', { platform: 'android', language: 'python', appId: 999 })).content.map((c) => c.text ?? '').join('');
    assert.match(admin, /is not in the repository \(deleted, or the id is wrong\)/);
    reset();
  });
});

describe('validate_test_script: advice for the kind of script', () => {
  const run = async (args: Record<string, unknown>) => {
    const res = await call('validate_test_script', { ...args, outputFormat: 'json' });
    return JSON.parse(res.content.map((c) => c.text ?? '').join('')) as { verdict: string; guidance: string };
  };

  it('a web script gets the browser inspection tools; credentials come from the environment, never the chat', async () => {
    const spec = "import { test, expect } from '@playwright/test';\ntest('login', async ({ page }) => {\n  await page.goto('[Enter target URL here]');\n  await page.fill('<selector>', 'x');\n});\n";
    const web = await run({ scriptContent: spec });
    assert.equal(web.verdict, 'fail');
    assert.match(web.guidance, /start_browser_inspection_session -> get_page_dom \/ find_web_elements/);
    assert.doesNotMatch(web.guidance, /start_inspection_session|get_element_tree|open_mobile_studio/);
    assert.match(web.guidance, /environment variables.*Never ask for a password in the chat/);
    // type_into_element with a saved test login is the mobile session's tool: a browser test is not sent to it.
    assert.doesNotMatch(web.guidance, /type_into_element|setup app-login/);
    assert.doesNotMatch(web.guidance, /real credentials from the user/);
    const many = await run({ files: [{ fileName: 'login.spec.ts', content: spec }] });
    assert.match(many.guidance, /start_browser_inspection_session/);
    const mobile = await run({ scriptContent: "caps = {'appPackage': 'com.acme.app'}\ndriver.find_element(AppiumBy.ID, '<resource-id>').click()\n" });
    assert.match(mobile.guidance, /start_inspection_session -> get_element_tree/);
    assert.doesNotMatch(mobile.guidance, /real credentials from the user/);
  });
});
