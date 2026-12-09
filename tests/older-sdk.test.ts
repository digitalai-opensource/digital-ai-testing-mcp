/**
 * A build that needs a newer Android than the device has (INSTALL_FAILED_OLDER_SDK): the answer names both versions and
 * what to do, instead of the generic install / session advice (assign the app, the pool is busy, retry shortly).
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { olderSdk, androidOfSdk, olderSdkAdvice } from '../src/utils/older-sdk.js';
import { registerApplicationTools } from '../src/tools/application-tools.js';
import { installTimeoutMs, collapseRepeatedPhrase } from '../src/api/applications.js';
import { learnedMinSdk, clearMinSdkMemoryForTests } from '../src/utils/app-min-sdk.js';
import { startStubApi, connectTools, reply, type StubApi, type ToolClient } from './helpers/offline.js';

const PLATFORM_TEXT = 'Failure [INSTALL_FAILED_OLDER_SDK: Failed parse during installPackageLI: /data/app/vmdl.tmp/base.apk (at Binary XML file line #7): Requires newer sdk version #35 (current version is #34)]';

describe('olderSdk', () => {
  it('reads the needed and the current SDK from the platform text', () => {
    assert.deepEqual(olderSdk(PLATFORM_TEXT), { needs: 35, has: 34 });
    assert.deepEqual(olderSdk('INSTALL_FAILED_OLDER_SDK: Requires newer sdk version #31 (current version is #29)'), { needs: 31, has: 29 });
    assert.equal(olderSdk('INSTALL_FAILED_INSUFFICIENT_STORAGE'), null);
    assert.equal(olderSdk('HTTP 500'), null);
  });

  it('names Android versions, and an SDK the table does not know by its number', () => {
    assert.equal(androidOfSdk(35), 'Android 15 (SDK 35)');
    assert.equal(androidOfSdk(32), 'Android 12L (SDK 32)');
    assert.equal(androidOfSdk(99), 'SDK 99');
  });

  it('the advice says which device to pick and not to retry; a bare cloud:<package> is explained', () => {
    const a = olderSdkAdvice({ needs: 35, has: 33 });
    assert.match(a, /needs Android 15 \(SDK 35\) or newer; the device has Android 13 \(SDK 33\)/);
    assert.match(a, /find_available_device with osVersion "15", or a deviceQuery with @version>='15\.0'/);
    assert.match(a, /Do not retry on the same device/);
    assert.doesNotMatch(a, /newest upload/);
    assert.match(olderSdkAdvice({ needs: 35, has: 33 }, 'cloud:com.example.bank'), /installs the newest upload of com\.example\.bank/);
    assert.doesNotMatch(olderSdkAdvice({ needs: 35, has: 33 }, 'cloud:uniqueName=Bank 2'), /newest upload/);
    assert.match(olderSdkAdvice({ needs: 99, has: 35 }), /needs SDK 99 or newer/);
  });

  it('a point release or 12L never suggests a query that also picks the older SDK', () => {
    // 8.1 (SDK 27): "8.0" would also pick 8.0 phones (SDK 26).
    assert.match(olderSdkAdvice({ needs: 27, has: 26 }), /@version>='8\.1'/);
    assert.doesNotMatch(olderSdkAdvice({ needs: 27, has: 26 }), /@version>='8\.0'/);
    // 12L (SDK 32) reports "12" like SDK 31: only 13 is sure.
    assert.match(olderSdkAdvice({ needs: 32, has: 31 }), /osVersion "13".*@version>='13\.0'/);
  });
});

describe('install_application with a build the device is too old for', () => {
  let api: StubApi;
  let tools: ToolClient;
  beforeAll(async () => {
    api = await startStubApi((req) => {
      if (req.path === '/api/v1/applications/7/install') return reply(400, { status: 'ERROR', code: 'BAD_REQUEST', message: PLATFORM_TEXT });
      if (req.path === '/api/v1/applications/8/install') return { status: 'SUCCESS', code: 'OK', data: { '101': PLATFORM_TEXT } };
      if (req.path === '/api/v1/applications/9/install') return reply(500, { status: 'ERROR', code: 'INTERNAL', message: LONG_500 });
      if (req.path === '/api/v1/applications/12/install') return new Promise((r) => setTimeout(() => r({ status: 'SUCCESS', code: 'OK', data: {} }), 500));
      if (req.path === '/api/v1/applications/13/install') return reply(400, { status: 'ERROR', code: 'BAD_REQUEST', message: 'Device is not available' });
      if (/^\/api\/v1\/applications\/1[45]\/install$/.test(req.path)) return { status: 'SUCCESS', code: 'OK', data: { '101': 'Installed successfully' } };
      const record = /^\/api\/v1\/applications\/(\d+)$/.exec(req.path);
      if (record && ['7', '14', '15'].includes(record[1])) {
        return { id: Number(record[1]), applicationName: 'Demo Shop', osType: 'ANDROID', packageName: 'com.example.shop', ...(record[1] === '15' ? {} : { uniqueName: `shop-${record[1]}` }) };
      }
      if (req.path === '/api/v1/devices') return { status: 'SUCCESS', code: 'OK', data: DEVICES };
      return undefined;
    });
    tools = await connectTools(registerApplicationTools);
  });
  afterAll(async () => { clearMinSdkMemoryForTests(); delete process.env.INSTALL_TIMEOUT_MS; await tools.close(); await api.close(); });

  it('an install error names both Android versions and drops the generic "assign and retry" advice', async () => {
    const r = await tools.call('install_application', { applicationId: 7, deviceId: '101' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /needs Android 15 \(SDK 35\) or newer; the device has Android 14 \(SDK 34\)/);
    assert.doesNotMatch(r.text, /assign_app_to_project|and retry|busy/);
  });

  it('a per-device status with the failure gets the same advice', async () => {
    const r = await tools.call('install_application', { applicationId: 8, deviceId: '101' });
    assert.match(r.text, /needs Android 15 \(SDK 35\) or newer/);
  });

  it('the platform\'s long 500 chain keeps the SDK numbers through the error-length cap', async () => {
    const r = await tools.call('install_application', { applicationId: 9, deviceId: '101' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /needs Android 15 \(SDK 35\) or newer; the device has Android 14 \(SDK 34\)/);
    // The platform's doubled lead-in is shown once.
    assert.doesNotMatch(r.text, /Failed to install application - Failed to install application/);
    assert.match(r.text, /Failed to install application - Installation results/);
  });

  it('a repeated lead-in is collapsed; other text is left alone', () => {
    assert.equal(collapseRepeatedPhrase('Error [500]: Failed to install application - Failed to install application - Failed to install application - Installation results: x'),
      'Error [500]: Failed to install application - Installation results: x');
    assert.equal(collapseRepeatedPhrase('Failed to install - Failed to install applications'), 'Failed to install - Failed to install applications');
    assert.equal(collapseRepeatedPhrase('Device is not available'), 'Device is not available');
  });

  it('the failed install is remembered for the build, and the next install on a device that is too old is refused before the platform call', async () => {
    const learned = learnedMinSdk(api.baseUrl, 7);
    assert.equal(learned?.sdk, 35);
    assert.equal(learned?.packageName, 'com.example.shop');
    assert.equal(learnedMinSdk(api.baseUrl, 9)?.sdk, 35, 'remembered also when the record cannot be read');
    const installs = () => api.requests.filter((q) => q.path === '/api/v1/applications/7/install').length;
    const before = installs();
    const old = await tools.call('install_application', { applicationId: 7, deviceId: '55' });
    assert.equal(old.res.isError, true);
    assert.equal(installs(), before, 'no platform call');
    assert.match(old.text, /Not installed: this build needs Android 15 \(SDK 35\) or newer \(learned from a failed install on \d{4}-\d\d-\d\d\); Phone Old has Android 14\.0/);
    assert.match(old.text, /find_available_device with applicationId 7 or osVersion "15"/);
    // A device that is new enough, one whose version cannot be read, and a list of devices all go to the platform.
    await tools.call('install_application', { applicationId: 7, deviceId: '56' });
    await tools.call('install_application', { applicationId: 7, deviceId: '57' });
    await tools.call('install_application', { applicationId: 7, devicesList: '55,56' });
    assert.equal(installs(), before + 3);
  });

  it('the install call gets its own longer timeout, and a timeout says the install may still be running', async () => {
    assert.equal(installTimeoutMs(false, {}), 120_000);
    assert.equal(installTimeoutMs(true, {}), 180_000);
    assert.equal(installTimeoutMs(true, { INSTALL_TIMEOUT_MS: '5000' }), 5_000);
    assert.equal(installTimeoutMs(false, { INSTALL_TIMEOUT_MS: 'abc' }), 120_000);
    // The stub answers after 500 ms: only a timeout set on this call can cut it short (the shared one is 30 s).
    process.env.INSTALL_TIMEOUT_MS = '150';
    try {
      const r = await tools.call('install_application', { applicationId: 12, deviceId: '101' });
      assert.equal(r.res.isError, true);
      assert.match(r.text, /timeout of 150ms exceeded/);
      assert.match(r.text, /the platform may still be installing\. Retry in a minute/);
      assert.match(r.text, /Do not start a session on the device just to check/);
    } finally { delete process.env.INSTALL_TIMEOUT_MS; }
  });

  it('"Device is not available" says the state changed and drops the generic 400 advice', async () => {
    const r = await tools.call('install_application', { applicationId: 13, deviceId: '101' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /state changed since it was listed .* find_available_device, or wait a minute or two/);
    assert.doesNotMatch(r.text, /assign_app_to_project/);
  });

  it('a successful Android install says how a later session keeps this build, when it has a unique name', async () => {
    const named = await tools.call('install_application', { applicationId: 14, deviceId: '101' });
    assert.notEqual(named.res.isError, true);
    assert.match(named.text, /"cloud:com\.example\.shop" installs the newest upload of that package, not necessarily this build/);
    assert.match(named.text, /"cloud:uniqueName=shop-14"/);
    const unnamed = await tools.call('install_application', { applicationId: 15, deviceId: '101' });
    assert.match(unnamed.text, /Installed successfully/);
    assert.doesNotMatch(unnamed.text, /uniqueName/);
  });
});

const DEVICES = [
  { id: 55, deviceName: 'Phone Old', deviceOs: 'Android', osVersion: '14.0' },
  { id: 56, deviceName: 'Phone New', deviceOs: 'Android', osVersion: '15.0' },
  { id: 57, deviceName: 'Phone Unknown', deviceOs: 'Android', osVersion: '' },
];

// The shape the platform answers a too-old phone with: the installer code after ~280 characters of prefixes.
const LONG_500 = 'Failed to install application - Failed to install application - Installation results: Failed to install ' +
  'applications - Failed installing application: Demo App 1 on device: LAB01SER9X with reason: Failed to install ' +
  'application: INSTALL_FAILED_OLDER_SDK: Requires newer sdk version #35 (current version is #34)\n' +
  '        at com.android.server.pm.InstallPackageHelper.preparePackageLI(InstallPackageHelper.java:1234)';

describe('the learned iOS minimum of a project', () => {
  it('is kept in the data folder for the next server run, per cloud and project, and expires after 30 days', async () => {
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { rememberIosMin, learnedIosMin, clearIosMinMemoryForTests, IOS_MIN_TTL_MS } = await import('../src/utils/app-min-sdk.js');
    const dir = mkdtempSync(join(tmpdir(), 'ios-min-'));
    const env = { MCP_DATA_DIR: dir } as NodeJS.ProcessEnv;
    try {
      rememberIosMin('https://cloud.example/', 'Default', '17.0', env);
      clearIosMinMemoryForTests();
      // A new server run (nothing in memory) still knows it, read from the file.
      assert.equal(learnedIosMin('https://CLOUD.example', 'Default', env)?.needs, '17.0');
      assert.equal(learnedIosMin('https://cloud.example', 'Other', env), undefined, 'another project has its own Appium version');
      assert.equal(learnedIosMin('https://other.example', 'Default', env), undefined);
      assert.equal(learnedIosMin('https://cloud.example', 'Default', env, Date.now() + IOS_MIN_TTL_MS + 60_000), undefined, 'a platform upgrade may change it: learned again');
      const file = JSON.parse(readFileSync(join(dir, 'app-requirements.json'), 'utf-8'));
      assert.deepEqual(Object.keys(file.ios['https://cloud.example']), ['Default']);
      rememberIosMin('https://cloud.example', 'Default', 'not a version', env);
      assert.equal(learnedIosMin('https://cloud.example', 'Default', env)?.needs, '17.0');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
