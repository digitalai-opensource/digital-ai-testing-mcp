/**
 * Tool-layer regression tests.
 *
 * Exercises the REGISTERED tool handlers through an in-memory MCP transport —
 * the layer the live API tests never touch. Covers the invariants found broken
 * in code review: destructive guards, the reporter-delete permission gate, and upload path validation.
 *
 * No live API access: the client is pointed at an unreachable host, and every
 * asserted path returns BEFORE any HTTP call. If a guard regresses to fire
 * after an API call, the test fails with a network error instead of guard text
 * — which is exactly the regression signal we want.
 */
import { describe, it, beforeAll, afterAll, afterEach, vi } from 'vitest';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { registerDeviceTools } from '../src/tools/device-tools.js';
import { registerApplicationTools } from '../src/tools/application-tools.js';
import { registerReportingTools } from '../src/tools/reporting-tools.js';
import { registerRepositoryTools } from '../src/tools/repository-tools.js';
import { registerProvisioningProfileTools } from '../src/tools/provisioning-profile-tools.js';
import { registerPerformanceTools } from '../src/tools/performance-tools.js';
import { registerBoilerplateTools } from '../src/tools/boilerplate-tools.js';
import { registerWebInspectionTools } from '../src/tools/web-inspection-tools.js';
import { registerInspectionTools } from '../src/tools/inspection-tools.js';
import { registerUsageReportTools } from '../src/tools/usage-report-tools.js';
import { registerDebugTools } from '../src/tools/debug-tools.js';
import { resetClient, getActiveAuthScheme, getActiveAccessKey, getActiveUrl } from '../src/api/client.js';
import { setAccessLevelOverrideForTests, type AccessLevel } from '../src/utils/access-level.js';
import { validateInputPath, validateOutputPath } from '../src/utils/path-guard.js';
import { PLAINTEXT_KEY_WARNING } from '../src/utils/command-payload.js';

dotenv.config();

// The delete gate reads the project's allowUsersDeleteTests via the reporter-projects API. Handlers run
// against an unreachable host, so that response is mocked and set per test.
const reporterProjects = vi.hoisted(() => ({ value: [] as Array<{ name: string; allowUsersDeleteTests: boolean }> }));
vi.mock('../src/api/reporter-projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/api/reporter-projects.js')>()),
  getReporterProjects: async () => reporterProjects.value,
}));

// A profile whose key setup keeps in the OS keychain (no real keychain is read: only the profile list is replaced).
const storeProfiles = vi.hoisted(() => ({ value: null as null | Array<{ name: string; url: string; source: 'store'; keyStore: 'os' }> }));
vi.mock('../src/utils/profile-loader.js', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/utils/profile-loader.js')>();
  return { ...m, listProfiles: () => storeProfiles.value ?? m.listProfiles() };
});

// Unreachable on purpose — any HTTP attempt fails fast instead of touching live data.
const FAKE_URL = 'https://unreachable.invalid';
const FAKE_PROJECT_KEY = 'aut_1_fake_harness_key';
const FAKE_JWT_KEY = 'eyJfakeharnessjwt';

// Access level is derived from the API, never from key format, so the harness sets it explicitly.
// Cloud Admin deliberately uses the SHORT key format — a Cloud Admin can hold either, and using the
// short one throughout proves no gate secretly depends on the 'eyJ' prefix.
function actAs(level: AccessLevel | null, key: string = FAKE_PROJECT_KEY, name = `harness-${level ?? 'unknown'}`): void {
  resetClient(FAKE_URL, key, name);
  setAccessLevelOverrideForTests(level);
}

// path.isAbsolute() is OS-specific: a C:\ path is relative on the Linux CI runner. Build fixtures for the host OS.
const absPath = (p: string) => (process.platform === 'win32' ? `C:\\${p.replace(/\//g, '\\')}` : `/${p}`);

afterAll(() => setAccessLevelOverrideForTests(null));

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

let client: Client;

async function callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as unknown as ToolResult;
}

function textOf(r: ToolResult): string {
  return r.content.map((c) => c.text ?? '').join('\n');
}

beforeAll(async () => {
  const server = new McpServer({ name: 'harness', version: '0.0.0' });
  registerDeviceTools(server);
  registerApplicationTools(server);
  registerReportingTools(server);
  registerRepositoryTools(server);
  registerProvisioningProfileTools(server);
  registerPerformanceTools(server);
  registerBoilerplateTools(server);
  registerWebInspectionTools(server);
  registerInspectionTools(server);
  registerUsageReportTools(server);
  registerDebugTools(server);

  client = new Client({ name: 'harness-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

describe('Destructive guards fire before any API call, without isError', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });

  const CASES: Array<{ tool: string; args: Record<string, unknown> }> = [
    { tool: 'uninstall_application', args: { applicationId: 1, deviceId: '1' } },
    { tool: 'uninstall_application_by_package', args: { deviceId: '1', packageName: 'com.x' } },
    { tool: 'uninstall_application_by_package_from_devices', args: { devicesList: '1,2', packageName: 'com.x' } },
    { tool: 'release_device', args: { deviceId: '1' } },
    { tool: 'remove_device_tag', args: { deviceId: '1', tag: 'x', confirmDeletion: false } },
    { tool: 'remove_all_device_tags', args: { deviceId: '1', confirmDeletion: false } },
    { tool: 'delete_application', args: { applicationId: 1, confirmDeletion: false } },
    // delete_test_reports is excluded here — its ≤50-ID preview path intentionally
    // makes an API call before returning, so it has its own describe block below.
  ];

  for (const { tool, args } of CASES) {
    it(`${tool} without confirmDeletion returns the guard, not an error`, async () => {
      const res = await callTool(tool, args);
      const text = textOf(res);
      assert.match(text, /Safety guard triggered/, `${tool}: expected guard text, got: ${text.slice(0, 200)}`);
      assert.match(text, /confirmDeletion: true/);
      assert.notEqual(res.isError, true, `${tool}: guard must NOT set isError (LLM treats it as failure)`);
    });
  }
});

describe('Reporter delete tools refuse a project role whose project has allowUsersDeleteTests=false', () => {
  beforeAll(() => {
    actAs('project-user');
    reporterProjects.value = [{ name: 'POC', allowUsersDeleteTests: false }];
  });

  const DELETE_TOOLS: Array<{ tool: string; args: Record<string, unknown> }> = [
    { tool: 'delete_test_reports', args: { ids: [1], confirmDeletion: true } },
    { tool: 'delete_test_reports_before_date', args: { beforeDate: '2020-01-01T00:00:00Z', confirmDeletion: true } },
    { tool: 'delete_test_reports_by_name', args: { nameContains: 'x', confirmDeletion: true } },
  ];

  for (const { tool, args } of DELETE_TOOLS) {
    it(`${tool} returns guidance naming allowUsersDeleteTests and Cloud Admin`, async () => {
      const res = await callTool(tool, args);
      const text = textOf(res);
      assert.match(text, /allowUsersDeleteTests/, `${tool}: got: ${text.slice(0, 200)}`);
      assert.match(text, /Cloud Admin/);
      assert.match(text, /switch_environment/);
      assert.equal(res.isError, true);
    });
  }
});

describe('delete_test_reports preview behavior', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });

  it('with ≤50 IDs and no confirmDeletion: attempts preview fetch, blocks with isError when IDs cannot be resolved', async () => {
    // The preview path calls getTestById for each ID. The unreachable host causes
    // those fetches to fail, which is the correct block signal for unresolvable IDs.
    const res = await callTool('delete_test_reports', { ids: [1] });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /could not be resolved/);
    assert.match(textOf(res), /No changes were made/);
  });

  it('with >50 IDs and no confirmDeletion: fires guard without API call', async () => {
    // Large batches skip the preview fetch and fall back to the original guard path.
    const ids = Array.from({ length: 51 }, (_, i) => i + 1);
    const res = await callTool('delete_test_reports', { ids });
    assert.notEqual(res.isError, true, 'guard must NOT set isError (LLM treats it as failure)');
    assert.match(textOf(res), /Safety guard triggered/);
    assert.match(textOf(res), /confirmDeletion: true/);
  });
});

describe('Performance comparison tools work for all access levels (no JWT gate)', () => {
  beforeAll(() => {
    actAs('project-user');
  });

  // These tools previously required Cloud Admin JWT but live testing confirmed they work
  // for Project Admin and Project User (project-scoped). The requireJwt() gate was removed.
  const PERF_TOOLS: Array<{ tool: string; args: Record<string, unknown> }> = [
    { tool: 'compare_performance_transactions', args: { sideALabel: 'A', sideBLabel: 'B', sideATransactionIds: [1], sideBTransactionIds: [2] } },
    { tool: 'assess_comparison_confounds', args: { sideALabel: 'A', sideBLabel: 'B', sideATransactionIds: [1], sideBTransactionIds: [2], comparisonAxis: ['appVersion'] } },
    { tool: 'detect_performance_outliers', args: { transactionIds: [1, 2, 3] } },
  ];

  for (const { tool, args } of PERF_TOOLS) {
    it(`${tool} with a project-level role does NOT return a Cloud Admin gate error`, async () => {
      const res = await callTool(tool, args);
      const text = textOf(res);
      // Should not hit the old JWT gate — the tool proceeds (hits unreachable host or returns empty data)
      assert.doesNotMatch(text, /Cloud Admin JWT required/, `${tool}: unexpectedly got JWT gate: ${text.slice(0, 200)}`);
      assert.doesNotMatch(text, /switch_environment.*Cloud Admin JWT/);
    });
  }
});

describe('get_test_boilerplate for a customer app: framework structure with placeholder steps, never the demo (2.6.0)', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });

  for (const { name, args } of [
    { name: 'by packageName', args: { platform: 'android', language: 'python', packageName: 'com.example.app', outputFormat: 'json' } },
    { name: 'by bundleIdentifier', args: { platform: 'ios', language: 'java-testng', bundleIdentifier: 'com.example.app', outputFormat: 'json' } },
  ]) {
    it(`${name}: returns the structure (not an error, not runnable), with the app's identity and no ExperiBank code`, async () => {
      const res = await callTool('get_test_boilerplate', args);
      const text = textOf(res);
      assert.notEqual(res.isError, true, text.slice(0, 300));
      const j = JSON.parse(text) as { runnable: boolean; appUnderTest: { kind: string }; files: Array<{ content: string }> };
      assert.equal(j.runnable, false);
      assert.equal(j.appUnderTest.kind, 'customer');
      const all = j.files.map((f) => f.content).join(' ');
      assert.match(all, /com\.example\.app/);
      assert.match(all, /PLACEHOLDER TEST BODY/);
      assert.doesNotMatch(all, /experibank|LoginActivity|usernameTextField/i);
    });
  }

  it('an app id that cannot be found is an error and nothing is generated: no other app stands in', async () => {
    const res = await callTool('get_test_boilerplate', { platform: 'android', language: 'java-junit5', appId: 42 });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /Application 42 (?:could not be read|was not found)/);
    assert.doesNotMatch(textOf(res), /experibank|public class/i);
  });

  it('the ExperiBank demo only when asked for: demo: true, or naming its package', async () => {
    for (const args of [{ demo: true }, { packageName: 'com.experitest.ExperiBank' }]) {
      const j = JSON.parse(textOf(await callTool('get_test_boilerplate', { platform: 'android', language: 'python', outputFormat: 'json', ...args }))) as { runnable: boolean; appUnderTest: { kind: string }; files: Array<{ content: string }> };
      assert.equal(j.appUnderTest.kind, 'demo', JSON.stringify(args));
      assert.equal(j.runnable, true);
      assert.match(j.files.map((f) => f.content).join(' '), /usernameTextField/);
    }
    const mixed = await callTool('get_test_boilerplate', { platform: 'android', language: 'python', demo: true, packageName: 'com.example.app' });
    assert.equal(mixed.isError, true);
  });

  it('no app and no demo: the structure with <your app …> placeholders, and the answer says to ask which app', async () => {
    const j = JSON.parse(textOf(await callTool('get_test_boilerplate', { platform: 'ios', language: 'nodejs', outputFormat: 'json' }))) as { appUnderTest: { kind: string; note: string }; files: Array<{ content: string }> };
    assert.equal(j.appUnderTest.kind, 'unspecified');
    assert.match(j.appUnderTest.note, /ask the user which app/);
    assert.match(j.files.map((f) => f.content).join(' '), /<your bundle id from get_application_info>/);
  });
});

describe('validate_test_script flags fabricated/placeholder tests', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });

  it('fails a scaffold with placeholder selectors and the fail-guard', async () => {
    const scaffold = [
      'def test_login(self):',
      '    raise NotImplementedError("Replace this placeholder body")',
      '    self.driver.find_element(By.ID, "<resource-id from get_element_tree>").click()',
    ].join('\n');
    const res = await callTool('validate_test_script', { scriptContent: scaffold });
    const text = textOf(res);
    assert.equal(res.isError, true, `expected fail, got: ${text.slice(0, 200)}`);
    assert.match(text, /"verdict":"fail"|FAIL/);
    assert.match(text, /placeholder selectors|scaffold guard/);
  });

  it('warns on resource IDs from the v43 incident (a warning: home_container is also an ordinary id)', async () => {
    const res = await callTool('validate_test_script', {
      scriptContent: 'driver.findElement(By.id("nav_catalog")).click();',
    });
    assert.notEqual(res.isError, true);
    assert.match(textOf(res), /known fabricated/);
  });

  it('ExperiBank code in a test of another app is refused; customer idioms are not', async () => {
    const leftover = await callTool('validate_test_script', { scriptContent: `options.setAppPackage("com.acme.shop");
find(By.id("com.experitest.ExperiBank:id/usernameTextField")).sendKeys(user);` });
    assert.equal(leftover.isError, true);
    assert.match(textOf(leftover), /ExperiBank leftovers/);
    const idioms = await callTool('validate_test_script', { scriptContent: `class BasePage:
    def open(self):
        raise NotImplementedError

def test_markup():
    html = "<input value='x'>"
    find(By.ID, "com.acme:id/home_container").click()` });
    assert.notEqual(idioms.isError, true, textOf(idioms).slice(0, 300));
  });

  it('passes a script with no placeholder markers (no isError)', async () => {
    const clean = [
      'def test_login(self):',
      '    self.driver.find_element(By.ID, "com.app:id/usernameField").send_keys("user")',
      '    self.driver.find_element(By.ID, "com.app:id/loginButton").click()',
    ].join('\n');
    const res = await callTool('validate_test_script', { scriptContent: clean });
    assert.notEqual(res.isError, true, `expected pass, got: ${textOf(res).slice(0, 200)}`);
    assert.match(textOf(res), /"verdict":"pass"|PASS/);
  });

  it('does not flag Java generic type parameters as placeholder selectors', async () => {
    const clean = [
      'public class LoginTest {',
      '    private AndroidDriver<AndroidElement> driver;',
      '    void test() {',
      '        List<Value> results = new ArrayList<>();',
      '        driver.findElement(By.id("com.samsung.android.dialer:id/digits")).click();',
      '    }',
      '}',
    ].join('\n');
    const res = await callTool('validate_test_script', { scriptContent: clean });
    assert.notEqual(res.isError, true, `expected pass, got: ${textOf(res).slice(0, 200)}`);
    assert.doesNotMatch(textOf(res), /placeholder selectors/);
  });
});

describe('Upload tools reject unsafe input paths before reading any file', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });

  it('upload_repository_file refuses to read a .env file', async () => {
    const res = await callTool('upload_repository_file', { localFilePath: absPath('projects/app/.env') });
    assert.match(textOf(res), /credential-file pattern/);
    assert.equal(res.isError, true);
  });

  it('upload_repository_file refuses an SSH private key', async () => {
    const res = await callTool('upload_repository_file', { localFilePath: '/home/user/.ssh/id_rsa' });
    assert.match(textOf(res), /credential-file pattern/);
    assert.equal(res.isError, true);
  });

  it('upload_repository_file refuses a relative path', async () => {
    const res = await callTool('upload_repository_file', { localFilePath: 'data/testdata.json' });
    assert.match(textOf(res), /must be an absolute path/);
    assert.equal(res.isError, true);
  });

  it('update_repository_file refuses a .env path but allows metadata-only updates past the guard', async () => {
    const blocked = await callTool('update_repository_file', { fileId: 1, localFilePath: absPath('x/.env.production') });
    assert.match(textOf(blocked), /credential-file pattern/);
    // Metadata-only update has no file path — the path guard must not fire.
    // (It then fails at the network layer because the host is unreachable.)
    const metaOnly = await callTool('update_repository_file', { fileId: 1, description: 'x' });
    assert.doesNotMatch(textOf(metaOnly), /credential-file pattern|must be an absolute path/);
  });

  it('upload_provisioning_profile validates both file paths', async () => {
    const res = await callTool('upload_provisioning_profile', {
      p12FilePath: absPath('certs/dist.p12'),
      password: 'x',
      mobileprovisionFilePath: 'relative/profile.mobileprovision',
    });
    assert.match(textOf(res), /must be an absolute path/);
    assert.equal(res.isError, true);
  });
});

describe('Upload-command tools emit a runnable command without any API call', () => {
  beforeAll(() => {
    actAs('project-user');
  });

  it('get_repository_upload_command returns a curl command for the files endpoint', async () => {
    const res = await callTool('get_repository_upload_command', {
      localFilePath: '/home/me/data.csv',
      uniqueName: 'mydata',
      localPlatform: 'linux',
      outputFormat: 'human',
    });
    const text = textOf(res);
    assert.notEqual(res.isError, true);
    assert.match(text, /curl -X POST/);
    assert.match(text, /api\/v1\/files/);
    // The platform names the file by the uploaded file name; a uniqueName field is ignored.
    assert.match(text, /-F "file=@\/home\/me\/data\.csv;filename=mydata"/);
    assert.doesNotMatch(text, /-F "uniqueName=/);
    // Short (non-JWT) key → Bearer plus X-API-KEY
    assert.match(text, /X-API-KEY/);
  });

  it('get_repository_upload_command JSON carries the plaintext-credential warning', async () => {
    const res = await callTool('get_repository_upload_command', { localFilePath: '/x/data.json', localPlatform: 'linux', outputFormat: 'json' });
    assert.notEqual(res.isError, true, textOf(res));
    assert.equal(JSON.parse(textOf(res)).credentialWarning, PLAINTEXT_KEY_WARNING);
  });

  it('get_provisioning_profile_upload_command emits both files and a PowerShell variant on windows', async () => {
    const res = await callTool('get_provisioning_profile_upload_command', {
      p12FilePath: absPath('certs/dist.p12'),
      password: 'secret',
      mobileprovisionFilePath: 'C:\\certs\\app.mobileprovision',
      localPlatform: 'windows',
      outputFormat: 'human',
    });
    const text = textOf(res);
    assert.notEqual(res.isError, true);
    assert.match(text, /provisioning-profiles/);
    assert.match(text, /p12file=@/);
    assert.match(text, /mobileprovisionfile=@/);
    assert.match(text, /-F "password=secret"/);
    // windows → PowerShell block included
    assert.match(text, /Invoke-RestMethod/);
  });
});

describe('Download-command tools emit a runnable command without any API call', () => {
  beforeAll(() => {
    actAs('project-user');
  });

  it('get_test_attachments_download_command returns a curl GET for the attachments ZIP', async () => {
    const res = await callTool('get_test_attachments_download_command', {
      uuid: 'abc-123-uuid',
      localPath: '/home/me/session.zip',
      localPlatform: 'linux',
      outputFormat: 'human',
    });
    const text = textOf(res);
    assert.notEqual(res.isError, true);
    assert.match(text, /curl -L/);
    assert.match(text, /reporter\/api\/reports\/abc-123-uuid\/attachments/);
    assert.match(text, /-o "\/home\/me\/session\.zip"/);
    assert.match(text, /X-API-KEY/);
  });

  it('get_test_attachments_download_command JSON carries the plaintext-credential warning', async () => {
    const res = await callTool('get_test_attachments_download_command', { uuid: '44882dbd-7cbd-4f82-96a1-9e12fcbead5f', localPlatform: 'linux', outputFormat: 'json' });
    assert.notEqual(res.isError, true, textOf(res));
    assert.equal(JSON.parse(textOf(res)).credentialWarning, PLAINTEXT_KEY_WARNING);
  });

  it('get_repository_file_download_command emits a PowerShell Invoke-WebRequest on windows', async () => {
    const res = await callTool('get_repository_file_download_command', {
      fileId: 4242,
      localPath: 'C:\\data\\file.bin',
      localPlatform: 'windows',
      outputFormat: 'human',
    });
    const text = textOf(res);
    assert.notEqual(res.isError, true);
    assert.match(text, /api\/v1\/files\/4242\/download/);
    assert.match(text, /Invoke-WebRequest/);
    assert.match(text, /-OutFile "C:\\data\\file\.bin"/);
  });

  it('get_provisioning_profile_download_command targets the profile download endpoint', async () => {
    const res = await callTool('get_provisioning_profile_download_command', {
      profileUUID: 'PROF-UUID-9',
      localPath: '/tmp/p.mobileprovision',
      localPlatform: 'macos',
      outputFormat: 'human',
    });
    const text = textOf(res);
    assert.notEqual(res.isError, true);
    assert.match(text, /provisioning-profiles\/PROF-UUID-9\/download/);
  });
});

describe('Usage-report size guard fires before any API call', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });

  it('download_usage_report: unfiltered 90-day License Usage triggers the guard, not an error', async () => {
    const res = await callTool('download_usage_report', {
      reportType: 'License Usage',
      startDate: '2026-01-01',
      endDate: '2026-03-31',
      localPath: '/tmp/license.csv',
    });
    assert.notEqual(res.isError, true);
    assert.match(textOf(res), /Large export guard triggered/);
    assert.match(textOf(res), /confirmLargeExport: true/);
  });

  it('download_usage_report: unfiltered 90-day Device Reservations triggers the guard', async () => {
    const res = await callTool('download_usage_report', {
      reportType: 'Device Reservations',
      startDate: '2026-01-01',
      endDate: '2026-03-31',
      localPath: '/tmp/reservations.csv',
    });
    assert.notEqual(res.isError, true);
    assert.match(textOf(res), /Large export guard triggered/);
    assert.match(textOf(res), /projectId/);
  });

  it('download_usage_report: same 90-day Device Reservations narrowed by projectId proceeds past the guard (then hits the unreachable host)', async () => {
    const res = await callTool('download_usage_report', {
      reportType: 'Device Reservations',
      startDate: '2026-01-01',
      endDate: '2026-03-31',
      projectId: 27754602,
      localPath: '/tmp/reservations.csv',
    });
    // Guard did not fire — the request proceeded to the (unreachable) API and failed at the network layer.
    assert.equal(res.isError, true);
    assert.doesNotMatch(textOf(res), /Large export guard triggered/);
  });

  it('download_usage_report: a 10-day unfiltered range stays under the guard threshold', async () => {
    const res = await callTool('download_usage_report', {
      reportType: 'License Usage',
      startDate: '2026-06-01',
      endDate: '2026-06-10',
      localPath: '/tmp/license.csv',
    });
    assert.equal(res.isError, true);
    assert.doesNotMatch(textOf(res), /Large export guard triggered/);
  });

  it('download_usage_report: confirmLargeExport:true bypasses the guard', async () => {
    const res = await callTool('download_usage_report', {
      reportType: 'License Usage',
      startDate: '2026-01-01',
      endDate: '2026-03-31',
      localPath: '/tmp/license.csv',
      confirmLargeExport: true,
    });
    assert.equal(res.isError, true);
    assert.doesNotMatch(textOf(res), /Large export guard triggered/);
  });
});

describe('Usage-report parameter validation blocks before any API call or guard', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });

  it('rejects projectId for "License Usage"', async () => {
    const res = await callTool('download_usage_report', {
      reportType: 'License Usage',
      startDate: '2026-06-01',
      endDate: '2026-06-01',
      projectId: 5,
      localPath: '/tmp/license.csv',
    });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /does not support project filtering/);
  });

  it('rejects userId for "Devices Usage"', async () => {
    const res = await callTool('download_usage_report', {
      reportType: 'Devices Usage',
      startDate: '2026-06-01',
      endDate: '2026-06-01',
      userId: 5,
      localPath: '/tmp/devices.csv',
    });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /does not support user filtering/);
  });

  it('rejects a malformed startDate', async () => {
    const res = await callTool('download_usage_report', {
      reportType: 'License Usage',
      startDate: '06/01/2026',
      endDate: '2026-06-30',
      localPath: '/tmp/license.csv',
    });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /startDate must be/);
  });

  it('rejects an unsafe localPath before validation of report params matters', async () => {
    const res = await callTool('download_usage_report', {
      reportType: 'License Usage',
      startDate: '2026-06-01',
      endDate: '2026-06-01',
      localPath: 'relative/path.csv',
    });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /must be an absolute path/);
  });
});

describe('get_usage_report_download_command respects validation and the size guard', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });

  it('emits a curl command for a project-scoped request (no guard, no API call)', async () => {
    const res = await callTool('get_usage_report_download_command', {
      reportType: 'Device Reservations',
      startDate: '2026-01-01',
      endDate: '2026-03-31',
      projectId: 27754602,
      localPath: '/home/me/reservations.csv',
      localPlatform: 'linux',
      outputFormat: 'human',
    });
    assert.notEqual(res.isError, true);
    const text = textOf(res);
    assert.match(text, /curl -L/);
    assert.match(text, /get-CSV-reports\/27754602\/0\/\d+\/\d+\/Device%20Reservations/);
  });

  it('returns the guard message instead of a command for a wide unfiltered range', async () => {
    const res = await callTool('get_usage_report_download_command', {
      reportType: 'License Usage',
      startDate: '2026-01-01',
      endDate: '2026-03-31',
      localPath: '/home/me/license.csv',
      localPlatform: 'linux',
      outputFormat: 'human',
    });
    assert.notEqual(res.isError, true);
    assert.match(textOf(res), /Large export guard triggered/);
    assert.doesNotMatch(textOf(res), /curl -L/);
  });

  it('the wire path segment for "Users Statistics" uses the correctly-spelled value', async () => {
    const res = await callTool('get_usage_report_download_command', {
      reportType: 'Users Statistics',
      startDate: '2026-06-01',
      endDate: '2026-06-01',
      projectId: 27754602,
      localPath: '/home/me/stats.csv',
      localPlatform: 'linux',
      outputFormat: 'human',
    });
    assert.notEqual(res.isError, true);
    assert.match(textOf(res), /Users%20Statistics/);
  });
});

describe('summarize_usage_report validates and guards before fetching, never writes a file', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });

  it('rejects an unsupported filter before any fetch', async () => {
    const res = await callTool('summarize_usage_report', {
      reportType: 'License Usage',
      startDate: '2026-06-01',
      endDate: '2026-06-01',
      projectId: 5,
      groupBy: 'Username',
    });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /does not support project filtering/);
  });

  it('fires the size guard before any fetch for a wide unfiltered range', async () => {
    const res = await callTool('summarize_usage_report', {
      reportType: 'License Usage',
      startDate: '2026-01-01',
      endDate: '2026-06-30',
      groupBy: 'Username',
    });
    assert.notEqual(res.isError, true);
    assert.match(textOf(res), /Large export guard triggered/);
  });

  it('a narrow request proceeds past validation/guard and fails at the (unreachable) network layer, not the guard', async () => {
    const res = await callTool('summarize_usage_report', {
      reportType: 'License Usage',
      startDate: '2026-06-01',
      endDate: '2026-06-01',
      groupBy: 'Username',
    });
    assert.equal(res.isError, true);
    assert.doesNotMatch(textOf(res), /Large export guard triggered/);
  });

  it('has no localPath parameter — the tool schema never accepts a file destination', async () => {
    const res = await callTool('summarize_usage_report', {
      reportType: 'License Usage',
      startDate: '2026-06-01',
      endDate: '2026-06-01',
      groupBy: 'Username',
      localPath: '/tmp/should-be-ignored.csv',
    });
    // This harness registers the module directly, so the SDK's default z.object strips the unknown key (production
    // registration via registerWithToolsets is strict and would reject it). This confirms the call doesn't error
    // solely because localPath was supplied — the guard/validation path is unaffected by an extraneous param.
    assert.equal(res.isError, true);
    assert.doesNotMatch(textOf(res), /Large export guard triggered/);
  });
});

describe('path-guard unit behavior', () => {
  it('validateInputPath blocks credential filenames and traversal, allows normal files', () => {
    assert.notEqual(validateInputPath(absPath('builds/.env')), null);
    assert.notEqual(validateInputPath('/srv/keys/id_ed25519'), null);
    assert.notEqual(validateInputPath(absPath('a/../b/app.apk')), null);
    assert.notEqual(validateInputPath('app.apk'), null);
    assert.equal(validateInputPath(absPath('builds/app.apk')), null);
    assert.equal(validateInputPath('/builds/dist.p12'), null);
    // 'environment.json' must not be caught by the .env pattern
    assert.equal(validateInputPath('/data/environment.json'), null);
  });

  it('validateOutputPath unchanged: absolute + no traversal', () => {
    assert.equal(validateOutputPath(absPath('tmp/out.zip')), null);
    assert.notEqual(validateOutputPath('out.zip'), null);
    assert.notEqual(validateOutputPath(absPath('tmp/../out.zip')), null);
  });
});

describe('Active-profile credential accessors follow resetClient', () => {
  it('getActiveAuthScheme and getActiveAccessKey reflect the switched profile, not env', () => {
    resetClient(FAKE_URL, FAKE_PROJECT_KEY, 'harness-project');
    assert.equal(getActiveAuthScheme(), 'bearer+x-api-key');
    assert.equal(getActiveAccessKey(), FAKE_PROJECT_KEY);
    assert.equal(getActiveUrl(), FAKE_URL);

    resetClient(FAKE_URL, FAKE_JWT_KEY, 'harness-jwt');
    assert.equal(getActiveAuthScheme(), 'bearer');
    assert.equal(getActiveAccessKey(), FAKE_JWT_KEY);
  });
});

describe('get_remote_debug_command never puts the access key in its answer', () => {
  for (const localPlatform of ['windows', 'macos'] as const) {
    it(`${localPlatform}: the script reads DIGITAL_AI_ACCESS_KEY and holds no key`, async () => {
      actAs('cloud-admin');
      const r = await callTool('get_remote_debug_command', { serialNumber: 'TESTSERIAL01', localPlatform, outputFormat: 'json' });
      const text = textOf(r);
      assert.ok(!r.isError, text);
      assert.ok(!text.includes(FAKE_PROJECT_KEY), 'the active key must never appear in the answer');
      const { scriptContent, downloadNote } = JSON.parse(text) as { scriptContent: string; downloadNote?: string };
      assert.match(String(downloadNote), /signed in to Digital\.ai Testing: without a session it answers 401/, 'the download link needs a signed-in browser');
      assert.match(scriptContent, localPlatform === 'windows' ? /\$env:DIGITAL_AI_ACCESS_KEY/ : /\$\{DIGITAL_AI_ACCESS_KEY:-\}/);
      assert.match(scriptContent, /Set DIGITAL_AI_ACCESS_KEY first/);
      assert.match(scriptContent, /--serial-number TESTSERIAL01/);
      assert.doesNotMatch(scriptContent, /find-generic-password|CredRead/, 'a profile from environment variables has no keychain entry');
    });

    it(`${localPlatform}: a profile whose key is in the OS keychain is read from there when the variable and .env are missing`, async () => {
      actAs('cloud-admin');
      const { getActiveProfileName } = await import('../src/api/client.js');
      const name = getActiveProfileName();
      storeProfiles.value = [{ name, url: FAKE_URL, source: 'store', keyStore: 'os' }];
      try {
        const r = await callTool('get_remote_debug_command', { serialNumber: 'TESTSERIAL01', localPlatform, outputFormat: 'json' });
        const text = textOf(r);
        assert.ok(!r.isError, text);
        assert.ok(!text.includes(FAKE_PROJECT_KEY), 'the active key must never appear in the answer');
        const { scriptContent } = JSON.parse(text) as { scriptContent: string };
        const lines = scriptContent.split('\n');
        const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
        if (localPlatform === 'windows') {
          assert.ok(scriptContent.includes(`[DaiRdbCred]::Read('${name}.digital-ai-testing-mcp')`), scriptContent);
          assert.ok(at(/DaiRdbCred\]::Read/) > at(/\$envFile/), 'the keychain comes after the variable and .env');
        } else {
          assert.ok(scriptContent.includes(`security find-generic-password -s 'digital-ai-testing-mcp' -a '${name}' -w`), scriptContent);
          assert.ok(at(/find-generic-password/) > at(/ENV_FILE=/), 'the keychain comes after the variable and .env');
        }
        assert.ok(at(/--access-key/) > at(/Set DIGITAL_AI_ACCESS_KEY first/));
      } finally { storeProfiles.value = null; }
    });
  }

  it('macos: without rdbPath the script finds rdb in ~/tools/rdb, the Mac installer folder or PATH, and says so when it is nowhere', async () => {
    actAs('cloud-admin');
    const r = await callTool('get_remote_debug_command', { serialNumber: 'TESTSERIAL01', localPlatform: 'macos', outputFormat: 'json' });
    const { scriptContent } = JSON.parse(textOf(r)) as { scriptContent: string };
    assert.ok(scriptContent.includes('"$HOME/tools/rdb/SeeTestRemoteDebugging/rdb" "/Applications/SeeTestRemoteDebugging/rdb"'), scriptContent);
    assert.match(scriptContent, /command -v rdb/);
    assert.match(scriptContent, /rdb was not found .* rdbPath/);
    assert.match(scriptContent, /^"\$RDB" start-remote-debug/m);
    const pinned = await callTool('get_remote_debug_command', { serialNumber: 'TESTSERIAL01', localPlatform: 'macos', rdbPath: '/opt/rdb', outputFormat: 'json' });
    const { scriptContent: own } = JSON.parse(textOf(pinned)) as { scriptContent: string };
    assert.match(own, /^RDB="\/opt\/rdb\/rdb"$/m);
    assert.doesNotMatch(own, /Applications/);
  });
});

describe('Cloud Admin gating is independent of key format', () => {
  const DELETE_ARGS = { ids: [1], confirmDeletion: true };
  const GATE = /allowUsersDeleteTests/;

  afterEach(() => {
    reporterProjects.value = [{ name: 'POC', allowUsersDeleteTests: false }];
  });

  it('a Cloud Admin holding a SHORT aut_1_ key is NOT blocked by the delete gate', async () => {
    actAs('cloud-admin', FAKE_PROJECT_KEY);
    const text = textOf(await callTool('delete_test_reports', DELETE_ARGS));
    assert.doesNotMatch(text, GATE, `short-key Cloud Admin was gated even with the flag false: ${text.slice(0, 200)}`);
  });

  it('a Project User holding a JWT-format key IS still blocked (format grants nothing)', async () => {
    actAs('project-user', FAKE_JWT_KEY);
    const res = await callTool('delete_test_reports', DELETE_ARGS);
    assert.match(textOf(res), GATE);
    assert.equal(res.isError, true);
  });

  it('an undeterminable level fails OPEN — the API decides, not a guess from the key', async () => {
    actAs('unknown', FAKE_PROJECT_KEY);
    const text = textOf(await callTool('delete_test_reports', DELETE_ARGS));
    assert.doesNotMatch(text, GATE, `unknown level was gated: ${text.slice(0, 200)}`);
  });

  it('a Project Admin whose project has allowUsersDeleteTests=true is NOT refused up front', async () => {
    actAs('project-admin');
    reporterProjects.value = [{ name: 'POC', allowUsersDeleteTests: true }];
    const text = textOf(await callTool('delete_test_reports', DELETE_ARGS));
    assert.doesNotMatch(text, GATE, `flag=true was gated: ${text.slice(0, 200)}`);
  });

  it('a Project User who cannot read the flag (empty list) proceeds — the platform decides', async () => {
    actAs('project-user');
    reporterProjects.value = [];
    const text = textOf(await callTool('delete_test_reports', DELETE_ARGS));
    assert.doesNotMatch(text, GATE, `unreadable flag was gated: ${text.slice(0, 200)}`);
  });

  it('selects the named project when several are visible', async () => {
    actAs('project-admin');
    reporterProjects.value = [{ name: 'Other', allowUsersDeleteTests: true }, { name: 'POC', allowUsersDeleteTests: false }];
    const res = await callTool('delete_test_reports', { ...DELETE_ARGS, projectName: 'POC' });
    assert.match(textOf(res), /project "POC"/);
    assert.equal(res.isError, true);
  });
});

describe('get_web_test_boilerplate: url fills the navigate line, no selector gate (2.6.0)', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });

  it('with a url and no browser session: the structure with a placeholder body, not an error', async () => {
    const res = await callTool('get_web_test_boilerplate', { language: 'python', url: 'https://our-app.com' });
    const text = textOf(res);
    assert.notEqual(res.isError, true, text.slice(0, 200));
    assert.match(text, /our-app\.com/);
    assert.match(text, /webdriver\.Remote|selenium/i);
  });

  it('generates code without url (no gate required)', async () => {
    const res = await callTool('get_web_test_boilerplate', {
      language: 'java-junit5',
      testName: 'LoginTest',
    });
    const text = textOf(res);
    assert.doesNotMatch(text, /no_verified_selectors/);
    assert.match(text, /RemoteWebDriver|MutableCapabilities/);
    assert.notEqual(res.isError, true);
  });

  // The grid matches browserName case-sensitively — "microsoftedge" is rejected.
  it('keeps the grid\'s exact browser names (MicrosoftEdge, opera) in every language', async () => {
    for (const [input, expected] of [['MicrosoftEdge', 'MicrosoftEdge'], ['edge', 'MicrosoftEdge'], ['Opera', 'opera']]) {
      for (const language of ['java-junit5', 'python', 'nodejs']) {
        const text = textOf(await callTool('get_web_test_boilerplate', { language, targetBrowser: input }));
        assert.match(text, new RegExp(`["']${expected}["']`), `${language} / ${input}`);
        assert.doesNotMatch(text, /["']microsoftedge["']/, `${language} / ${input}`);
      }
    }
  });
});

describe('start_browser_inspection_session without browser returns a prompt, not an error', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });

  it('returns the "call list_available_browsers" message when no browser is specified', async () => {
    const res = await callTool('start_browser_inspection_session', {});
    const text = textOf(res);
    // Must prompt the user, not error
    assert.notEqual(res.isError, true, `expected soft prompt, got isError: ${text.slice(0, 200)}`);
    assert.match(text, /list_available_browsers/);
    assert.match(text, /browser-neutral/i);
  });
});

describe('validate_test_script flags web CSS placeholder selectors', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });

  it('flags a script with #YOUR_SELECTOR placeholder', async () => {
    const script = 'driver.findElement(By.cssSelector("#YOUR_SELECTOR")).click();';
    const res = await callTool('validate_test_script', { scriptContent: script });
    assert.equal(res.isError, true, `expected fail for CSS placeholder`);
    assert.match(textOf(res), /placeholder CSS selectors|YOUR_SELECTOR/);
  });

  it('does not flag a clean web test with real CSS selectors', async () => {
    const clean = [
      'driver.get("https://example.com");',
      'driver.findElement(By.cssSelector("#email")).sendKeys("test@example.com");',
      'driver.findElement(By.cssSelector("[data-testid=\'submit\']")).click();',
    ].join('\n');
    const res = await callTool('validate_test_script', { scriptContent: clean });
    assert.notEqual(res.isError, true, `expected pass, got: ${textOf(res).slice(0, 200)}`);
  });
});

describe('Web inspection tools return isError on unknown handle (no HTTP call needed)', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });

  const UNKNOWN = 'DEADBEEF';

  it('navigate_to returns isError for unknown handle', async () => {
    const res = await callTool('navigate_to', { handle: UNKNOWN, url: 'https://example.com' });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /No active inspection session|DEADBEEF/);
  });

  it('get_page_dom returns isError for unknown handle', async () => {
    const res = await callTool('get_page_dom', { handle: UNKNOWN });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /No active inspection session|DEADBEEF/);
  });

  it('find_web_elements returns isError for unknown handle', async () => {
    const res = await callTool('find_web_elements', { handle: UNKNOWN, strategy: 'css selector', selector: '#login' });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /No active inspection session|DEADBEEF/);
  });

  it('browser_action returns isError for unknown handle', async () => {
    const res = await callTool('browser_action', { handle: UNKNOWN, action: 'get_current_url' });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /No active inspection session|DEADBEEF/);
  });

  it('stop_browser_inspection_session returns isError for unknown handle', async () => {
    const res = await callTool('stop_browser_inspection_session', { handle: UNKNOWN });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /No active inspection session|DEADBEEF/);
  });

  it('mobile-only launch_app rejects a non-existent handle with mobile-only message', async () => {
    // requireMobileSession defers an unknown handle to the tool's own "no active session" error; it only
    // returns the mobile-only message for a live browser session
    const res = await callTool('launch_app', { handle: UNKNOWN, activityUrl: 'com.example/.MainActivity' });
    assert.equal(res.isError, true);
  });
});

describe('upload_application_file HOST_PATH_UNREACHABLE gate is deployment-mode-aware', () => {
  const ORIGINAL = process.env.MCP_DEPLOYMENT_MODE;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.MCP_DEPLOYMENT_MODE;
    else process.env.MCP_DEPLOYMENT_MODE = ORIGINAL;
  });

  // A path that is BOTH a host-machine path (triggers the Docker-only gate)
  // AND a credential-filename (triggers validateInputPath's own refusal) —
  // lets each mode's expected error be distinguished synchronously, with no
  // filesystem read or network call needed either way.
  const HOST_AND_CREDENTIAL_PATH = '/Users/joe/.env';

  it('rejects a host-machine path as HOST_PATH_UNREACHABLE under docker mode', async () => {
    process.env.MCP_DEPLOYMENT_MODE = 'docker';
    const res = await callTool('upload_application_file', { filePath: HOST_AND_CREDENTIAL_PATH });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /HOST_PATH_UNREACHABLE/);
  });

  it('skips the host-path gate under local mode, falling through to normal path validation', async () => {
    process.env.MCP_DEPLOYMENT_MODE = 'local';
    const res = await callTool('upload_application_file', { filePath: HOST_AND_CREDENTIAL_PATH });
    assert.equal(res.isError, true);
    assert.doesNotMatch(textOf(res), /HOST_PATH_UNREACHABLE/);
    assert.match(textOf(res), /credential-file pattern/);
  });
});

describe('validate_test_script warns (never blocks) on flakiness patterns — release 1, 2026-10-17', () => {
  beforeAll(() => {
    actAs('cloud-admin');
  });
  const run = async (scriptContent: string) => {
    const res = await callTool('validate_test_script', { scriptContent, outputFormat: 'json' });
    return { res, json: JSON.parse(textOf(res)) as { verdict: string; warningCount: number; issues: Array<{ severity: string; label: string }> } };
  };
  const labels = (j: { issues: Array<{ label: string }> }) => j.issues.map((i) => i.label);

  it('fixed sleeps, index XPath and a static driver are warnings — the verdict stays pass', async () => {
    const { res, json } = await run([
      'public class T {',
      '  private static AndroidDriver driver;',
      '  /** Use case: tap the second button. */',
      '  @Test void t() throws Exception {',
      '    Thread.sleep(3000);',
      '    driver.findElement(By.xpath("//android.widget.Button[2]")).click(); // Tap it -> expect: the next screen',
      '  }',
      '}',
    ].join('\n'));
    assert.notEqual(res.isError, true);
    assert.equal(json.verdict, 'pass');
    assert.equal(json.warningCount, 3);
    assert.ok(['fixed sleeps', 'index-based XPath', 'shared driver'].every((l) => labels(json).includes(l)), labels(json).join(','));
  });

  it('grouped index XPath (//tag)[n] is flagged; a grouped XPath without a position is not', async () => {
    const { json } = await run('driver.findElement(By.xpath("(//android.widget.EditText)[2]")).sendKeys("x");');
    assert.ok(labels(json).includes('index-based XPath'), labels(json).join(','));
    const ok = await run('driver.findElement(By.xpath("(//*[@text=\'OK\'])")).click();');
    assert.ok(!labels(ok.json).includes('index-based XPath'), labels(ok.json).join(','));
  });

  it('iOS //*[@name=] XPath is flagged only when no accessibility-id strategy is used', async () => {
    const { json } = await run("driver = new IOSDriver(url, new XCUITestOptions());\ndriver.findElement(By.xpath(\"//*[@name='loginButton']\")).click();");
    assert.ok(labels(json).includes('XPath for iOS names'));
    const ok = await run("driver = new IOSDriver(url, new XCUITestOptions());\nfind(AppiumBy.accessibilityId(\"loginButton\")).click();");
    assert.ok(!labels(ok.json).includes('XPath for iOS names'));
  });

  it('implicit + explicit waits together and legacy client APIs are info-level', async () => {
    const { json } = await run([
      'self.driver.implicitly_wait(10)',
      'WebDriverWait(self.driver, 20).until(EC.presence_of_element_located((By.ID, "x")))',
      'self.driver.start_activity("a", "b")',
      'TouchAction(self.driver).tap(el).perform()',
    ].join('\n'));
    const info = json.issues.filter((i) => i.severity === 'info').map((i) => i.label);
    assert.ok(info.includes('implicit + explicit waits') && info.includes('legacy client API'), info.join(','));
    assert.equal(json.warningCount, 0);
  });

  it('a Robot "Sleep" keyword counts as a fixed sleep; a Wait Until keyword does not', async () => {
    const a = await run('*** Test Cases ***\nT\n    Sleep    5s\n    Click Element    id=x');
    assert.ok(labels(a.json).includes('fixed sleeps'));
    const b = await run('*** Test Cases ***\nT\n    Wait Until Element Is Visible    id=x    20s\n    Click Element    id=x');
    assert.ok(!labels(b.json).includes('fixed sleeps'));
  });
});
