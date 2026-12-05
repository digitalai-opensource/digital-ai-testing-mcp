/**
 * A build that needs a newer Android than the device has (INSTALL_FAILED_OLDER_SDK): the answer names both versions and
 * what to do, instead of the generic install / session advice (assign the app, the pool is busy, retry shortly).
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { olderSdk, androidOfSdk, olderSdkAdvice } from '../src/utils/older-sdk.js';
import { registerApplicationTools } from '../src/tools/application-tools.js';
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
});

describe('install_application with a build the device is too old for', () => {
  let api: StubApi;
  let tools: ToolClient;
  beforeAll(async () => {
    api = await startStubApi((req) => {
      if (req.path === '/api/v1/applications/7/install') return reply(400, { status: 'ERROR', code: 'BAD_REQUEST', message: PLATFORM_TEXT });
      if (req.path === '/api/v1/applications/8/install') return { status: 'SUCCESS', code: 'OK', data: { '101': PLATFORM_TEXT } };
      if (req.path === '/api/v1/applications/9/install') return reply(500, { status: 'ERROR', code: 'INTERNAL', message: LONG_500 });
      return undefined;
    });
    tools = await connectTools(registerApplicationTools);
  });
  afterAll(async () => { await tools.close(); await api.close(); });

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
  });
});

// The shape the platform answers a too-old phone with: the installer code after ~280 characters of prefixes.
const LONG_500 = 'Failed to install application - Failed to install application - Installation results: Failed to install ' +
  'applications - Failed installing application: Demo App 1 on device: LAB01SER9X with reason: Failed to install ' +
  'application: INSTALL_FAILED_OLDER_SDK: Requires newer sdk version #35 (current version is #34)\n' +
  '        at com.android.server.pm.InstallPackageHelper.preparePackageLI(InstallPackageHelper.java:1234)';
