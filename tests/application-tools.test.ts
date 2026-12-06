/**
 * Application tool handlers against a stub API (tests/api/applications.test.ts covers the live API itself).
 *  - nameContains matches the package / bundle id and internal name, not only the display name: the Android ExperiBank
 *    demo is "SeeTestDemoApp" by display name
 *  - the list output carries the identifier so the agent can recognise an app by package
 *  - osType accepts the platform's own spelling ("ANDROID")
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { registerApplicationTools } from '../src/tools/application-tools.js';
import { startStubApi, connectTools, reply, type StubApi, type ToolClient } from './helpers/offline.js';
import { setAccessLevelOverrideForTests } from '../src/utils/access-level.js';
import { missingBuildText } from '../src/utils/missing-build.js';

const app = (id: number, applicationName: string, name: string, osType: 'IOS' | 'ANDROID', ids: { packageName?: string; bundleIdentifier?: string }) => ({
  id, applicationName, name, osType, version: '1', buildVersion: '1', releaseVersion: '1.0', fileType: osType === 'IOS' ? 'ipa' : 'apk',
  createdAt: 1_700_000_000_000 + id, createdAtFormatted: '2026-10-01 00:00:00', isForSimulator: false, cameraSupport: false, networkCaptureSupport: false,
  projectsInfo: [{ id: 1, name: 'Default' }], ...ids,
});
const APPS = [
  app(1, 'SeeTestDemoApp', 'com.experitest.ExperiBank/.LoginActivity', 'ANDROID', { packageName: 'com.experitest.ExperiBank' }),
  app(2, 'ExperiBank', 'ExperiBank', 'IOS', { bundleIdentifier: 'com.experitest.ExperiBank' }),
  app(3, 'DAI Bank', 'com.daibank.mobile/.MainActivity', 'ANDROID', { packageName: 'com.daibank.mobile' }),
];

// Project-first lookups: the same DAI Bank build in the active project (10) and in another one (11, 12).
const other = (a: ReturnType<typeof app>) => ({ ...a, projectsInfo: [{ id: 7, name: 'Other' }] });
const DAI_V2 = { releaseVersion: '2.0', buildVersion: '2' };
APPS.push(
  { ...app(10, 'DAI Bank', 'dai-2', 'ANDROID', { packageName: 'com.daibank.mobile' }), ...DAI_V2 },
  { ...other(app(11, 'DAI Bank', 'dai-2-other', 'ANDROID', { packageName: 'com.daibank.mobile' })), ...DAI_V2 },
  other(app(12, 'Only Elsewhere', 'only', 'ANDROID', { packageName: 'com.only.elsewhere' })),
  // As a project role's key sees its own project's build: no project list at all.
  { ...app(20, 'Grid Wallet', 'grid', 'ANDROID', { packageName: 'com.grid.wallet' }), projectsInfo: [] },
  { ...app(21, 'Sim Shop', 'sim', 'IOS', { bundleIdentifier: 'com.sim.shop' }), uniqueName: 'simshop', buildVersion: '77', isForSimulator: true } as ReturnType<typeof app>,
);
let account: unknown; // my-account-info answer; unset = the platform did not answer (no scoping)

let api: StubApi;
let tools: ToolClient;

beforeAll(async () => {
  api = await startStubApi((req) => {
    if (req.path === '/api/v1/users/my-account-info') return account ? { status: 'SUCCESS', data: account } : undefined;
    const one = /^\/api\/v1\/applications\/(\d+)$/.exec(req.path);
    // An id the key cannot read: the platform answers 403 "does not exist" (deleted, or another project's build).
    if (one) return APPS.find((a) => a.id === Number(one[1])) ?? reply(403, { message: 'The application does not exist' });
    if (req.path !== '/api/v1/applications') return undefined;
    const os = req.query.get('osType')?.toUpperCase();
    const pkg = req.query.get('packageName');
    return APPS.filter((a) => (!os || a.osType === os) && (!pkg || a.packageName === pkg)); // the real endpoint returns the array directly, no envelope
  });
  tools = await connectTools(registerApplicationTools);
});
afterAll(async () => { await tools.close(); await api.close(); });

describe('list_applications nameContains', () => {
  it('finds an app by its package name when the display name differs, and reports the identifier', async () => {
    const j = await tools.callJson('list_applications', { nameContains: 'ExperiBank', osType: 'android' });
    const apps = j.applications as Array<{ id: number; name: string; identifier: string | null }>;
    assert.deepEqual(apps.map((a) => a.id), [1]);
    assert.equal(apps[0].name, 'SeeTestDemoApp');
    assert.equal(apps[0].identifier, 'com.experitest.ExperiBank');
  });

  it('still matches the display name, across both platforms', async () => {
    const j = await tools.callJson('list_applications', { nameContains: 'experibank' });
    assert.deepEqual((j.applications as Array<{ id: number }>).map((a) => a.id).sort(), [1, 2]);
  });

  it("accepts the platform's own OS spelling and the human output shows the identifier", async () => {
    const { res, text } = await tools.call('list_applications', { nameContains: 'bank', osType: 'ANDROID', outputFormat: 'human' });
    assert.notEqual(res.isError, true, text);
    assert.match(text, /Found 4 application/); // 1, 3 and the two DAI Bank 2.0 copies (no project known: unscoped)
    assert.match(text, /SeeTestDemoApp \(ID 1\).*com\.experitest\.ExperiBank/);
  });
});

describe('project first (install, inspection and exploration run in the active project)', () => {
  const withAccount = async (fn: () => Promise<void>) => {
    account = { project: { id: 1, name: 'Default' } };
    try { await fn(); } finally { account = undefined; }
  };

  it('lists only the active project\'s matches and counts the others', () => withAccount(async () => {
    const j = await tools.callJson('list_applications', { packageName: 'com.daibank.mobile' });
    assert.deepEqual((j.applications as Array<{ id: number }>).map((a) => a.id).sort((a, b) => a - b), [3, 10]);
    const scope = j.scope as { searched: string; otherProjectMatches: number };
    assert.equal(scope.searched, 'active project');
    assert.equal(scope.otherProjectMatches, 1);
  }));

  it('falls back to other projects only when the active one has no match, and says to ask the user', () => withAccount(async () => {
    const { text } = await tools.call('list_applications', { nameContains: 'only elsewhere', outputFormat: 'human' });
    assert.match(text, /Nothing in your active project "Default" matches/);
    assert.match(text, /ASK THE USER/);
    assert.match(text, /Only Elsewhere \(ID 12\)/);
  }));

  it('allProjects lists every match', () => withAccount(async () => {
    const j = await tools.callJson('list_applications', { packageName: 'com.daibank.mobile', allProjects: true });
    assert.deepEqual((j.applications as Array<{ id: number }>).map((a) => a.id).sort((a, b) => a - b), [3, 10, 11]);
    assert.equal(j.scope, undefined);
  }));

  it('get_application_info on another project\'s copy names the same build in the active project', () => withAccount(async () => {
    const { text } = await tools.call('get_application_info', { applicationId: 11, outputFormat: 'human' });
    assert.match(text, /not in your active project "Default"/);
    assert.match(text, /use ID 10 instead/);
  }));

  it('get_application_info on a build only elsewhere says to ask the user; in the active project it says nothing', () => withAccount(async () => {
    assert.match((await tools.call('get_application_info', { applicationId: 12, outputFormat: 'human' })).text, /ASK THE USER/);
    assert.doesNotMatch((await tools.call('get_application_info', { applicationId: 10, outputFormat: 'human' })).text, /active project/);
  }));
});

describe('list_applications fields', () => {
  it('each entry carries buildVersion, uniqueName and (iOS) isForSimulator when the record has them', async () => {
    const j = await tools.callJson('list_applications', { nameContains: 'shop' });
    const a = (j.applications as Array<Record<string, unknown>>)[0];
    assert.equal(a.buildVersion, '77');
    assert.equal(a.uniqueName, 'simshop');
    assert.equal(a.isForSimulator, true);
    const android = (await tools.callJson('list_applications', { packageName: 'com.daibank.mobile', allProjects: true })).applications as Array<Record<string, unknown>>;
    assert.ok(android.every((x) => !('isForSimulator' in x) && !('uniqueName' in x)));
  });
});

describe('a project role sees builds without their project list', () => {
  const asUser = async (fn: () => Promise<void>) => {
    account = { role: 'User', project: { id: 5, name: 'Mobile-Grid-Team' } };
    try { await fn(); } finally { account = undefined; }
  };

  it('an empty project list is not shown as "no project": the own project of the key is named once', () => asUser(async () => {
    const j = await tools.callJson('list_applications', { packageName: 'com.grid.wallet' });
    const a = (j.applications as Array<Record<string, unknown>>)[0];
    assert.equal(a.id, 20);
    assert.equal('projects' in a, false);
    assert.match(String(j.projectsNote), /not visible to this role; this list holds the builds of your project "Mobile-Grid-Team"/);
    assert.equal((j.scope as { searched: string }).searched, 'active project');
    const { text } = await tools.call('list_applications', { packageName: 'com.grid.wallet', outputFormat: 'human' });
    assert.match(text, /not visible to this role/);
  }));

  it('get_application_info and find_latest_application do not call it unassigned', () => asUser(async () => {
    const info = await tools.call('get_application_info', { applicationId: 20, outputFormat: 'human' });
    assert.doesNotMatch(info.text, /not in your active project|ASK THE USER/);
    assert.match(info.text, /builds of your project "Mobile-Grid-Team"/);
    const latest = await tools.callJson('find_latest_application', { packageName: 'com.grid.wallet' });
    assert.equal(latest.projectWarning, undefined);
    assert.match(String(latest.projectsNote), /Mobile-Grid-Team/);
  }));

  it('a Cloud Admin still sees an empty list as it is', async () => {
    account = { role: 'Admin', project: { id: 1, name: 'Default' } };
    try {
      const j = await tools.callJson('list_applications', { packageName: 'com.grid.wallet', allProjects: true });
      assert.deepEqual((j.applications as Array<Record<string, unknown>>)[0].projects, []);
      assert.equal(j.projectsNote, undefined);
    } finally { account = undefined; }
  });
});

describe('a build the key cannot read (403 "does not exist")', () => {
  // A project key gets the same answer for a deleted build and for one assigned to another project; agents told
  // "deleted" stopped looking for a build that existed.
  it('get_application_info calls it deleted only for a Cloud Admin key', async () => {
    try {
      setAccessLevelOverrideForTests('project-user');
      const { res, text } = await tools.call('get_application_info', { applicationId: 4040, outputFormat: 'human' });
      assert.equal(res.isError, true);
      assert.match(text, /The application does not exist/);
      assert.match(text, /not found in this project \(it may be deleted or assigned to another project\)/);
      assert.doesNotMatch(text, /deleted or never uploaded/);
      setAccessLevelOverrideForTests('cloud-admin');
      assert.match((await tools.call('get_application_info', { applicationId: 4040, outputFormat: 'human' })).text, /is not in the repository \(deleted, or the id is wrong\)/);
    } finally { setAccessLevelOverrideForTests(null); }
  });

  it('names the builds of the same app the key can read, newest first, never the missing one', async () => {
    try {
      setAccessLevelOverrideForTests('project-user');
      const text = await missingBuildText(10, 'Digital.ai API Error [403]: The application does not exist', 'explored build', { platform: 'android', id: 'com.daibank.mobile' });
      assert.match(text, /This project holds other builds of com\.daibank\.mobile: 11 \(version 2\.0 build 2\), 3 \(version 1\.0 build 1\)\./);
      assert.match(text, /ASK THE USER/);
      // No other build of the app: nothing is named.
      assert.doesNotMatch(await missingBuildText(12, '403 The application does not exist', 'explored build', { platform: 'android', id: 'com.only.elsewhere' }), /This project holds/);
    } finally { setAccessLevelOverrideForTests(null); }
  });
});
