import { afterAll, beforeAll, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { avoidedReason, chooseDemoBuild } from '../src/api/demo-builds.js';
import type { Application } from '../src/types/digital-ai.js';
import { registerBoilerplateTools } from '../src/tools/boilerplate-tools.js';
import { startStubApi, connectTools, accountInfo, type StubApi, type ToolClient } from './helpers/offline.js';

const android = (id: number, releaseVersion: string, buildVersion: string, uniqueName: string | null = null) =>
  ({ id, osType: 'ANDROID', packageName: 'com.experitest.ExperiBank', releaseVersion, buildVersion, uniqueName, createdAt: id }) as unknown as Application;
const ios = (id: number, buildVersion: string) =>
  ({ id, osType: 'IOS', bundleIdentifier: 'com.experitest.ExperiBank', releaseVersion: '1.0', buildVersion, uniqueName: null, createdAt: id }) as unknown as Application;

describe('builds demo runs skip unless named', () => {
  it('knows the custom Android build and the iOS builds that close at Send Payment, and nothing of another app', () => {
    assert.match(avoidedReason(android(1, '1.013', '1013'))!, /custom/);
    assert.match(avoidedReason(ios(2, '13361'))!, /Send Payment/);
    assert.equal(avoidedReason(android(3, '1.3209', '3209')), undefined);
    assert.equal(avoidedReason({ osType: 'ANDROID', packageName: 'com.example.shop', buildVersion: '1013' } as Application), undefined);
  });

  it('newest is a skipped build: the newest other build is named by its versions (Appium Server)', () => {
    const builds = [android(40, '1.013', '1013', 'customA'), android(39, '1.013', '1013', 'customB'), android(30, '1.3209', '3209', 'standard1'), android(20, '1.3051', '3051')];
    const c = chooseDemoBuild(builds);
    assert.equal(c.status, 'named');
    if (c.status !== 'named') return;
    assert.equal(c.use.id, 30);
    assert.equal(c.appRef, undefined);
    assert.match(c.note, /1\.013 \(build 1013.*custom.*1\.3209 \(build 3209.*pass its appId/);
  });

  it('Appium Grid: the build is named by its unique name; without one, the newest upload stays and the note says so', () => {
    const named = chooseDemoBuild([android(40, '1.013', '1013'), android(30, '1.3209', '3209', 'standard1')], { gridProject: true });
    assert.equal(named.status === 'named' && named.appRef, 'cloud:uniqueName=standard1');
    const noName = chooseDemoBuild([android(40, '1.013', '1013'), android(30, '1.3209', '3209')], { gridProject: true });
    assert.equal(noName.status, 'only-avoided');
    assert.match(noName.status === 'only-avoided' ? noName.note : '', /cannot select that build/);
  });

  it('a usable newest build, an unreadable repository and an empty one change nothing', () => {
    assert.equal(chooseDemoBuild([android(30, '1.3209', '3209'), android(40, '1.013', '1013')]).status, 'as-is');
    assert.equal(chooseDemoBuild(undefined).status, 'as-is');
    assert.equal(chooseDemoBuild([]).status, 'as-is');
  });

  it('a build named by appId is used, skipped or not; the newest named build needs nothing', () => {
    const builds = [android(40, '1.013', '1013'), android(30, '1.3209', '3209')];
    assert.equal(chooseDemoBuild(builds, { named: builds[0] }).status, 'as-is');
    const older = chooseDemoBuild([android(50, '1.3266', '3266'), android(40, '1.013', '1013')], { named: android(40, '1.013', '1013') });
    assert.equal(older.status === 'named' && older.use.id, 40);
  });

  it('only skipped builds: nothing is changed and the note says so', () => {
    const c = chooseDemoBuild([ios(2, '13361'), ios(1, '13075')]);
    assert.equal(c.status, 'only-avoided');
  });
});

describe('get_test_boilerplate demo: the build it installs', () => {
  let api: StubApi;
  let tools: ToolClient;
  let grid = false;
  beforeAll(async () => {
    api = await startStubApi((req) => {
      if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default', { project: { id: 1, name: 'Default', isAppiumOss: !grid } });
      if (req.path === '/api/v1/applications') return [android(50, '1.013', '1013', 'custom1'), android(40, '1.3209', '3209', 'standard1')].map((a) => ({ ...a, projectsInfo: [{ id: 1, name: 'Default' }] }));
      return undefined;
    });
    tools = await connectTools(registerBoilerplateTools);
  });
  afterAll(async () => { await tools.close(); await api.close(); });

  it('Appium Server: the demo test pins the newest build demo runs may use, and says why', async () => {
    grid = false;
    const j = await tools.callJson('get_test_boilerplate', { platform: 'android', language: 'python', demo: true, outputFormat: 'json' });
    const test = (j.files as Array<{ content: string }>).map((f) => f.content).join('\n');
    assert.match(test, /digitalai:appReleaseVersion'?, '1\.3209'/);
    assert.match(test, /digitalai:appBuildVersion'?, '3209'/);
    assert.match(JSON.stringify(j.capabilityNotes), /custom.*1\.3209/);
  });

  it('Appium Grid: the demo test names that build by its unique name', async () => {
    grid = true;
    const j = await tools.callJson('get_test_boilerplate', { platform: 'android', language: 'python', demo: true, outputFormat: 'json' });
    const test = (j.files as Array<{ content: string }>).map((f) => f.content).join('\n');
    assert.match(test, /cloud:uniqueName=standard1/);
    assert.doesNotMatch(test, /appReleaseVersion/);
  });
});
