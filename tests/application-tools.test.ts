/**
 * Application tool handlers against a stub API (tests/api/applications.test.ts covers the live API itself).
 *  - nameContains matches the package / bundle id and internal name, not only the display name: the Android ExperiBank
 *    demo is "SeeTestDemoApp" by display name
 *  - the list output carries the identifier so the agent can recognise an app by package
 *  - osType accepts the platform's own spelling ("ANDROID")
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { registerApplicationTools, installAnswerAfterMs, clearInstallJobsForTests } from '../src/tools/application-tools.js';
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
/** Records the stub's application list holds besides APPS: builds the repository held before an upload. */
let heldByRepository: number[] = [];

beforeAll(async () => {
  api = await startStubApi((req) => {
    if (req.path === '/api/v1/users/my-account-info') return account ? { status: 'SUCCESS', data: account } : undefined;
    // A slow install: the platform answers only when the install is done (30, 32: success; 31: the device was taken).
    const install = /^\/api\/v1\/applications\/(\d+)\/install$/.exec(req.path);
    if (install) {
      return new Promise((r) => setTimeout(() => r(install[1] === '31'
        ? reply(400, { status: 'ERROR', code: 'BAD_REQUEST', message: 'Device is not available' })
        : { status: 'SUCCESS', code: 'OK', data: { [req.query.get('deviceId') ?? 'all']: 'Installed successfully' } }), 400));
    }
    // Uninstall reads its parameters from the query string, as the platform does: a JSON body alone is refused.
    if (/\/uninstall(-by-packageName(-devices)?)?$/.test(req.path)) {
      return req.query.get('deviceId') || req.query.get('devicesList')
        ? { status: 'SUCCESS', code: 'OK', data: { [req.query.get('deviceId') ?? 'all']: 'Uninstalled' } }
        : reply(400, { status: 'ERROR', code: 'BAD_REQUEST', message: "Invalid value for parameter 'deviceId'" });
    }
    // An upload answers with the id of the record the repository holds for the build: 40 new without camera support,
    // 41 a record the repository already held, 42 new with camera support, 43 new although its creation time looks an
    // hour old (this machine's clock runs ahead), 44 already held although its creation time looks new (clock behind).
    // The platform says `created: true` for a reused record too, so the flag tells nothing.
    if (req.path === '/api/v1/applications/new-from-url') return { status: 'SUCCESS', code: 'OK', data: { id: /(\d+)\.apk$/.exec(String(req.json.url))?.[1], created: true } };
    const uploaded = /^\/api\/v1\/applications\/(4[0-4])$/.exec(req.path);
    if (uploaded) {
      return { ...app(Number(uploaded[1]), 'Scan', 'scan', 'ANDROID', { packageName: 'com.example.scan' }), cameraSupport: uploaded[1] !== '40', createdAt: uploaded[1] === '41' || uploaded[1] === '43' ? Date.now() - 3_600_000 : Date.now() };
    }
    const one = /^\/api\/v1\/applications\/(\d+)$/.exec(req.path);
    // An id the key cannot read: the platform answers 403 "does not exist" (deleted, or another project's build).
    if (one) return APPS.find((a) => a.id === Number(one[1])) ?? reply(403, { message: 'The application does not exist' });
    if (req.path !== '/api/v1/applications') return undefined;
    const os = req.query.get('osType')?.toUpperCase();
    const pkg = req.query.get('packageName');
    const list = APPS.filter((a) => (!os || a.osType === os) && (!pkg || a.packageName === pkg)); // the real endpoint returns the array directly, no envelope
    return heldByRepository.length ? [...list, ...heldByRepository.map((id) => app(id, 'Scan', 'scan', 'ANDROID', { packageName: 'com.example.scan' }))] : list;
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

  it('no match: both the JSON and the text answer carry the store-install steps (they are no longer in the server instructions)', async () => {
    const j = await tools.callJson('list_applications', { packageName: 'com.nobody.here' });
    const g = j._storeInstallGuidance as { appNotInRepository: boolean; androidFlow: string };
    assert.equal(g.appNotInRepository, true);
    assert.match(g.androidFlow, /market:\/\/details/);
    const { text } = await tools.call('list_applications', { packageName: 'com.nobody.here', outputFormat: 'human' });
    assert.match(text, /APP NOT IN REPOSITORY: .*ASK how to proceed/);
    assert.match(text, /Android: start_inspection_session\(no appId\)/);
    assert.match(text, /iOS: start_inspection_session\(no appId\) → launch_app\(packageName:"com\.apple\.AppStore"\)/);
    const found = await tools.call('list_applications', { nameContains: 'bank', outputFormat: 'human' });
    assert.doesNotMatch(found.text, /APP NOT IN REPOSITORY/);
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

  it('allProjects under a project role says the key sees one project; a Cloud Admin gets no such note', () => asUser(async () => {
    // It answered with the one project's builds (or none) and no word why.
    try {
      setAccessLevelOverrideForTests('project-user');
      const j = await tools.callJson('list_applications', { packageName: 'com.none.here', allProjects: true });
      assert.deepEqual(j.applications, []);
      assert.equal(j.allProjectsNote, 'This key sees one project ("Mobile-Grid-Team"): allProjects lists only its builds.');
      assert.equal((await tools.callJson('list_applications', { packageName: 'com.grid.wallet' })).allProjectsNote, undefined, 'only with allProjects');
      setAccessLevelOverrideForTests('cloud-admin');
      assert.equal((await tools.callJson('list_applications', { packageName: 'com.none.here', allProjects: true })).allProjectsNote, undefined);
    } finally { setAccessLevelOverrideForTests(null); }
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

describe('install_application answers early and a repeat call collects the result', () => {
  // An install can outlast the time an MCP client waits for a tool call: the client never saw the result and started
  // the install again while it was running. The stub installs in 400 ms; the tool answers after 250 ms here.
  beforeAll(() => { process.env.INSTALL_ANSWER_AFTER_MS = '250'; });
  afterAll(() => { delete process.env.INSTALL_ANSWER_AFTER_MS; clearInstallJobsForTests(); });
  const installs = (id: number) => api.requests.filter((q) => q.path === `/api/v1/applications/${id}/install`).length;

  it('the wait is 50 s unless INSTALL_ANSWER_AFTER_MS says otherwise', () => {
    assert.equal(installAnswerAfterMs({}), 50_000);
    assert.equal(installAnswerAfterMs({ INSTALL_ANSWER_AFTER_MS: '900' }), 900);
    assert.equal(installAnswerAfterMs({ INSTALL_ANSWER_AFTER_MS: 'soon' }), 50_000);
  });

  it('a slow install answers "still running"; the same call joins it and returns the result, once', async () => {
    const args = { applicationId: 30, deviceId: '101' };
    const first = await tools.call('install_application', args);
    assert.notEqual(first.res.isError, true);
    assert.match(first.text, /install of app 30 is still running on device 101\. Call install_application again with the same arguments in about 30 s/);
    assert.match(first.text, /Do not start it on another device meanwhile/);
    const second = await tools.call('install_application', args);
    assert.match(second.text, /Device 101: Installed successfully/);
    // A collected result says it is an earlier call's: a call meant as a new install must not read it as one that just ran.
    assert.match(second.text, /result of the install an earlier call started \d+ s ago; nothing was installed by this call/);
    assert.equal(installs(30), 1, 'the repeat call started no second install');
    // The result was handed over: the same call now is a new install.
    assert.match((await tools.call('install_application', args)).text, /still running/);
    assert.equal(installs(30), 2);
  });

  it('a failure collected by the repeat call carries its advice', async () => {
    const args = { applicationId: 31, deviceId: '101' };
    assert.match((await tools.call('install_application', args)).text, /still running/);
    const second = await tools.call('install_application', args);
    assert.equal(second.res.isError, true);
    assert.match(second.text, /Device is not available/);
    assert.match(second.text, /state changed since it was listed/);
    assert.doesNotMatch(second.text, /assign_app_to_project/);
    assert.equal(installs(31), 1);
  });

  it('other devices or options are another install', async () => {
    const answers = await Promise.all([
      tools.call('install_application', { applicationId: 32, deviceId: '101' }),
      tools.call('install_application', { applicationId: 32, deviceId: '102' }),
      tools.call('install_application', { applicationId: 32, deviceId: '101', instrument: true }),
      tools.call('install_application', { applicationId: 32, deviceId: ' 101 ' }),
    ]);
    assert.ok(answers.every((a) => /still running/.test(a.text)));
    assert.equal(installs(32), 3, 'the fourth call names the first one\'s device and joined it');
  });
});

describe('uninstall sends the device where the platform reads it', () => {
  // Sent as a JSON body, every uninstall was refused with a 400 naming the deviceId parameter.
  it('by application id, by package on one device, and by package on several', async () => {
    let r = await tools.call('uninstall_application', { applicationId: 30, deviceId: '7', confirmDeletion: true });
    assert.notEqual(r.res.isError, true, r.text);
    r = await tools.call('uninstall_application_by_package', { deviceId: '7', packageName: 'com.example.scan', confirmDeletion: true });
    assert.notEqual(r.res.isError, true, r.text);
    r = await tools.call('uninstall_application_by_package_from_devices', { devicesList: '7,8', packageName: 'com.example.scan', confirmDeletion: true });
    assert.notEqual(r.res.isError, true, r.text);
    const sent = api.requests.filter((q) => /uninstall/.test(q.path));
    assert.equal(sent.length, 3);
    assert.deepEqual(sent.map((q) => q.query.get('deviceId') ?? q.query.get('devicesList')), ['7', '7', '7,8']);
    assert.equal(sent[1].query.get('packageName'), 'com.example.scan');
  });
});

describe('an upload of a build the repository already holds keeps the earlier options', () => {
  beforeAll(() => { heldByRepository = [41, 44]; });
  afterAll(() => { heldByRepository = []; });

  const upload = (id: number, options: Record<string, unknown>) => tools.call('upload_application_from_url', { url: `https://files.example/${id}.apk`, ...options });
  const lookups = (id: number) => api.requests.filter((q) => q.path === `/api/v1/applications/${id}`).length;

  it('camera: true answered with a record without camera support says the option did not apply', async () => {
    const r = await upload(40, { camera: true, uniqueName: 'scan' });
    assert.notEqual(r.res.isError, true);
    assert.match(r.text, /App ID: 40/);
    assert.match(r.text, /already held this build and kept its earlier options \(camera support is off\): camera from this upload does not apply/);
    assert.match(r.text, /Upload it under a new uniqueName, or delete this record first/);
  });

  it('an earlier record says so for touchId too, which no record field shows', async () => {
    const r = await upload(41, { touchId: true, networkCaptureSupport: true });
    assert.match(r.text, /kept its earlier options: touchId, networkCaptureSupport from this upload do not apply/);
  });

  it('a reused record is told from a new one by what the repository held before, not by the clock', async () => {
    assert.doesNotMatch((await upload(43, { touchId: true })).text, /earlier options/, 'new record, creation time an hour old');
    assert.match((await upload(44, { touchId: true })).text, /kept its earlier options: touchId from this upload does not apply/, 'held before, creation time new');
  });

  it('a new record with the option applied gets no note, and without those options the record is not read', async () => {
    assert.doesNotMatch((await upload(42, { camera: true })).text, /earlier options/);
    const before = lookups(40);
    assert.doesNotMatch((await upload(40, { uniqueName: 'scan' })).text, /earlier options/);
    assert.equal(lookups(40), before);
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
