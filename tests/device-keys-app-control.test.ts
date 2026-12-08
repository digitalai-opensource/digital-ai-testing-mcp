/**
 * Device keys, app lifecycle and biometric mocking against a stub Grid — the fixes 
 * (iPhone 13 mini / iOS 17.6, Galaxy S25+ / Android 15, both Appium Server):
 *  - mobile: pressButton has no "power" button ("The device under test only supports the following buttons: home,
 *    volumedown, volumeup") — POWER toggles mobile: lock / unlock instead.
 *  - seetest:client.setAuthenticationReply refuses delay 0 on both platforms and numeric codes on iOS (string replies:
 *    Success / AuthenticationFailedError / UserCancelError / StopMock) — a 0 default had made every call fail.
 *  - mobile: startActivity without stop:true only re-fronts a running app; terminateApp needs a timeout for slow exits.
 *  - iOS sessions identify the app with bundleId, not the Android-only appPackage.
 *  - XCUITest's `hittable` differs from `visible` and is surfaced beside clickable.
 */
import { describe, it, beforeAll, afterAll, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { registerInspectionTools } from '../src/tools/inspection-tools.js';
import { registerPerformanceTools } from '../src/tools/performance-tools.js';
import { setAccessLevelOverrideForTests } from '../src/utils/access-level.js';
import { mockAuthentication, describeBattery, setDeepLinkSettleForTests } from '../src/api/webdriver.js';
import { startStubApi, connectTools, accountInfo, reply, type StubApi, type ToolClient } from './helpers/offline.js';

let api: StubApi;
let tools: ToolClient;
let locked = false;
let iosVersion = '17';
let authReply: unknown = { value: { message: null } };
let alertOpen = true;
let deleteFails = false;
let appearance = 'light';
const gridExecuted: Array<{ script: string; args: unknown[] }> = [];
const netState: Record<string, boolean> = { wifi: true, bluetooth: false };
const executed: Array<{ script: string; args: unknown[] }> = [];
const sessionBodies: Array<Record<string, unknown>> = [];
/** The account lookup answers an Appium Grid project (isAppiumOss: false) while set. */
let gridProject = false;
const DECLARED = ['android.permission.INTERNET', 'android.permission.READ_EXTERNAL_STORAGE', 'android.permission.RECORD_AUDIO'];
const granted = new Set(['android.permission.INTERNET']);
const findBodies: Array<{ using: string; value: string }> = [];
const actionBodies: unknown[] = [];
/** The camera injection command succeeds while set (the default answer is "application is not instrumented"). */
let captureOk = false;
/** What the application repository answers; null = it cannot be read. */
let appRecords: unknown[] | null = null;

beforeAll(async () => {
  setDeepLinkSettleForTests(0);
  api = await startStubApi((req) => {
    if (req.path === '/api/v1/users/my-account-info') {
      return gridProject ? { status: 'SUCCESS', data: { ...accountInfo('Admin', 'Default').data, project: { id: 1, name: 'Default', isAppiumOss: false } } } : accountInfo('Admin', 'Default');
    }
    if (req.path === '/wd/hub/session' && req.method === 'POST') {
      sessionBodies.push(req.json as Record<string, unknown>);
      const ios = String(req.json.desiredCapabilities?.platformName) === 'iOS';
      if (String(req.json.desiredCapabilities?.['digitalai:deviceQuery']).includes('GRID')) {
        return { sessionId: 'CLOUD-SID:grid-1', status: 0, value: { 'digitalai:reportTestId': 23, platformName: 'Android' } };
      }
      return { value: { sessionId: ios ? 'ios-1' : 'and-1', capabilities: { 'digitalai:reportTestId': ios ? 21 : 22, platformName: ios ? 'iOS' : 'Android', platformVersion: ios ? iosVersion : '17' } } };
    }
    if (req.path === '/wd/hub/session/CLOUD-SID:grid-1/execute') {
      gridExecuted.push({ script: String(req.json.script), args: req.json.args as unknown[] });
      if (/\(\)$/.test(String(req.json.script)) || (req.json.args as unknown[]).length > 0) return { value: { status: true } };
      return reply(500, { value: { message: "javascript error (javascript error. Cannot parse the command: invalid parameters delimiter '(' or ')'.)" }, status: 17 });
    }
    if (/^\/wd\/hub\/session\/[^/]+\/execute\/sync$/.test(req.path)) {
      const script = String(req.json.script);
      const args = req.json.args as unknown[];
      executed.push({ script, args });
      if (script === 'mobile: shell') return { value: `ran: ${(args[0] as { command: string }).command}\n` };
      // Runtime permissions: only declared ones change.
      if (script === 'mobile: getPermissions') {
        const type = (args[0] as { type: string }).type;
        return { value: type === 'requested' ? DECLARED : type === 'granted' ? [...granted] : DECLARED.filter((p) => !granted.has(p)) };
      }
      if (script === 'mobile: changePermissions') {
        const a = args[0] as { permissions: string[]; action: string };
        for (const p of a.permissions) if (DECLARED.includes(p)) { if (a.action === 'grant') granted.add(p); else granted.delete(p); }
        return { value: null };
      }
      // An iPhone below 16.4 opens no URL at all (neither in a named app nor in the default one).
      if (script === 'mobile: deepLink' && parseFloat(iosVersion) < 16.4) return reply(500, { value: { error: 'unknown error', message: 'Device does not have the capability to open the default app from a url' } });
      // Naming this app fails on a newer iPhone (the driver answers 500).
      if (script === 'mobile: deepLink' && (args[0] as { bundleId?: string }).bundleId === 'com.old.ios') return reply(500, { value: { error: 'unknown error', message: 'An unknown server-side error occurred while processing the command.' } });
      if (script === 'mobile: pressButton' && (args[0] as { name: string }).name === 'power') {
        return reply(500, { value: { error: 'unknown error', message: "The button 'power' is not supported. The device under test only supports the following buttons: (home, volumedown, volumeup)" } });
      }
      if (script === 'mobile: isLocked') return { value: locked };
      if (script === 'mobile: lock') { locked = true; return { value: null }; }
      if (script === 'mobile: unlock') { locked = false; return { value: null }; }
      if (script === 'mobile: terminateApp') return { value: true };
      if (script === 'mobile: isAppInstalled') return { value: true };
      if (script === 'mobile: getCurrentActivity') return { value: '.LoginActivity' };
      if (script === 'mobile: getCurrentPackage') return { value: 'com.experitest.ExperiBank' };
      if (script === 'mobile: activeAppInfo') return { value: { bundleId: 'com.experitest.ExperiBank', pid: 42, name: '' } };
      if (script === 'mobile: alert') return { value: (args[0] as { action: string }).action === 'getButtons' ? ['Yes', 'No'] : null };
      if (script === 'seetest:client.getNetworkConnection') return { value: netState[String(args[0])] ?? false };
      if (script === 'seetest:client.setNetworkConnection') { netState[String(args[0])] = args[1] === true; return { value: { message: null } }; }
      if (script === 'seetest:client.simulateCapture' && captureOk) return { value: null };
      if (script === 'seetest:client.simulateCapture') return reply(404, { value: { error: 'unknown command', message: 'Failed to execute simulateCapture(): application is not instrumented' } });
      if (script === 'seetest:client.endPerformanceTransaction') return { value: { transactionId: 99, transactionName: args[0] } };
      const ios = req.path.includes('/ios-1/');
      if (script === 'mobile: deviceInfo') return { value: ios ? { model: 'iPhone', currentLocale: 'en_US', timeZone: 'America/Los_Angeles', isSimulator: false, thermalState: 0, userInterfaceStyle: 'light' } : { brand: 'samsung', model: 'SM-S936U1', manufacturer: 'samsung', apiVersion: '35', platformVersion: '15', locale: 'en_US', timeZone: 'America/New_York', realDisplaySize: '1080x2340', displayDensity: 450 } };
      if (script === 'mobile: batteryInfo') return { value: { level: 1, state: 5 } };
      if (script === 'mobile: isLocked') return { value: locked };
      if (script === 'mobile: deviceScreenInfo') return { value: { statusBarSize: { width: 390, height: 47 }, scale: 3, screenSize: { width: 390, height: 844 } } };
      if (script === 'mobile: getAppearance') return { value: { style: appearance } };
      if (script === 'mobile: setAppearance') { appearance = (args[0] as { style: string }).style; return { value: null }; }
      if (script === 'mobile: getUiMode') return { value: appearance === 'dark' ? 'yes' : 'no' };
      if (script === 'mobile: setUiMode') { appearance = (args[0] as { value: string }).value === 'yes' ? 'dark' : 'light'; return { value: null }; }
      if (script === 'mobile: getSystemBars') return { value: { statusBar: { visible: true, x: 0, y: 0, width: 1080, height: 92 } } };
      if (script === 'mobile: getDisplayDensity') return { value: 450 };
      if (script === 'mobile: getDeviceTime') return { value: '2026-10-18 20:25:26 -04:00' };
      if (script === 'mobile: performAccessibilityAudit') return { value: [{ type: 'XCUIAccessibilityAuditTypeContrast', detailedDescription: 'Element has insufficient contrast\nmore', elementDescription: 'StaticText' }] };
      if (script === 'seetest:client.setAuthenticationReply') return authReply;
      return { value: null };
    }
    if (/\/elements$/.test(req.path)) { findBodies.push(req.json as { using: string; value: string }); return { value: [{ 'element-6066-11e4-a52e-4f735466cecf': 'el-1' }] }; }
    if (/\/actions$/.test(req.path)) { actionBodies.push(req.json); return { value: null }; }
    if (req.path === '/api/v1/applications') return appRecords ?? undefined;
    if (req.path === '/api/v1/files') return { status: 'SUCCESS', data: [{ id: 501, uniqueName: 'mcp-har-x.har', size: 290, projectName: 'Default', extension: 'har' }, { id: 502, uniqueName: 'runlog.log', size: 33000, projectName: 'Default', extension: 'log' }, { id: 503, uniqueName: 'emptylog.log', size: 104, projectName: 'Default', extension: 'log' }], code: 'OK' };
    if (req.path === '/reporter/api/tests/delete') return deleteFails ? reply(400, { message: 'org.hibernate.TransientPropertyValueException: Persistent instance of Attachment references an unsaved transient instance of TestTransactionServer' }) : {};
    if (/\/alert\/text$/.test(req.path)) return alertOpen ? { value: 'Are you sure you want to send payment?' } : reply(404, { value: { error: 'no such alert', message: 'An attempt was made to operate on a modal dialog when one was not open' } });
    if (/\/element\/el-1\/attribute\/(\w+)$/.test(req.path)) {
      const attr = req.path.split('/').pop();
      const values: Record<string, string> = { name: 'usernameTextField', label: 'Username', type: 'XCUIElementTypeTextField', enabled: 'true', visible: 'true', hittable: 'false' };
      return attr! in values ? { value: values[attr!] } : reply(404, { value: { error: 'invalid argument', message: `no attribute ${attr}` } });
    }
    if (/\/element\/el-1\/rect$/.test(req.path)) return { value: { x: 10, y: 20, width: 100, height: 40 } };
    if (req.path.startsWith('/wd/hub/session/') && req.method === 'DELETE') return { value: null };
    if (req.path === '/reporter/api/tests/delete') return {};
    return undefined;
  });
  tools = await connectTools(registerInspectionTools, registerPerformanceTools);
  setAccessLevelOverrideForTests('cloud-admin');
});
afterAll(async () => {
  setAccessLevelOverrideForTests(null);
  await tools.close();
  await api.close();
});
beforeEach(() => { executed.length = 0; sessionBodies.length = 0; locked = false; alertOpen = true; deleteFails = false; appearance = 'light'; gridExecuted.length = 0; netState.bluetooth = false; authReply = { value: { message: null } }; captureOk = false; appRecords = null; });

async function session(platform: 'ios' | 'android', extra: Record<string, unknown> = {}): Promise<string> {
  return (await tools.callJson('start_inspection_session', { platform, ...extra })).handle as string;
}

describe('press_key POWER on iOS (Appium Server)', () => {
  it('never sends pressButton power — it locks an unlocked device and unlocks a locked one', async () => {
    const h = await session('ios');
    let r = await tools.call('press_key', { handle: h, key: 'POWER' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.match(r.text, /device locked/);
    r = await tools.call('press_key', { handle: h, key: 'POWER' });
    assert.match(r.text, /device unlocked/);
    const scripts = executed.map((x) => x.script);
    assert.deepEqual(scripts, ['mobile: isLocked', 'mobile: lock', 'mobile: isLocked', 'mobile: unlock']);
    assert.ok(!scripts.includes('mobile: pressButton'));
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('HOME still goes through mobile: pressButton', async () => {
    const h = await session('ios');
    const r = await tools.call('press_key', { handle: h, key: 'HOME' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.deepEqual(executed[0], { script: 'mobile: pressButton', args: [{ name: 'home' }] });
    await tools.call('stop_inspection_session', { handle: h });
  });
});

describe('mock_authentication', () => {
  it('sends the iOS string replies with a delay of at least 1 ms by default', async () => {
    const h = await session('ios');
    for (const [reply, expected] of [['success', 'Success'], ['failed', 'AuthenticationFailedError'], ['cancel', 'UserCancelError'], ['clear', 'StopMock']] as const) {
      executed.length = 0;
      const r = await tools.call('mock_authentication', { handle: h, reply });
      assert.equal(r.res.isError, undefined, r.text);
      assert.deepEqual(executed[0], { script: 'seetest:client.setAuthenticationReply', args: [expected, 1] });
    }
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('sends the Android enum replies and keeps an explicit delay', async () => {
    const h = await session('android');
    const r = await tools.call('mock_authentication', { handle: h, reply: 'success', delay: 250 });
    assert.equal(r.res.isError, undefined, r.text);
    assert.deepEqual(executed[0], { script: 'seetest:client.setAuthenticationReply', args: ['AUTHENTICATION_SUCCEEDED', 250] });
    // The platform accepts the reply for a build uploaded without the option too: the answer says what to check.
    assert.match(r.text, /If the system prompt still appears, the build was uploaded without touchId: upload it again with touchId: true under a new unique name and install it with instrument: true/);
    assert.doesNotMatch((await tools.call('mock_authentication', { handle: h, reply: 'clear' })).text, /touchId/);
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('clamps a zero delay to 1 at the API layer (the platform rejects 0)', async () => {
    const h = await session('android');
    await mockAuthentication(h, 'clear', 0);
    assert.deepEqual(executed[0].args, ['CLEAR_MOCK', 1]);
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('explains instrumentation when the platform answers "application is not instrumented"', async () => {
    authReply = reply(500, { value: { error: 'unknown error', message: 'Failed to execute setAuthenticationReply(): application is not instrumented' } });
    const h = await session('ios');
    const r = await tools.call('mock_authentication', { handle: h, reply: 'success' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /not instrumented/);
    assert.match(r.text, /instrument=true|digitalai:instrumentApp/);
    await tools.call('stop_inspection_session', { handle: h });
  });
});

describe('launch_app / app_control on Appium Server Android', () => {
  it('launch_app force-stops a running app before starting the activity (stop: true)', async () => {
    const h = await session('android');
    const r = await tools.call('launch_app', { handle: h, packageName: 'com.experitest.ExperiBank', activity: '.LoginActivity' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.deepEqual(executed[0], { script: 'mobile: startActivity', args: [{ intent: 'com.experitest.ExperiBank/.LoginActivity', wait: true, stop: true }] });
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('terminate waits for a slow exit (timeout) and reports the result', async () => {
    const h = await session('android');
    const r = await tools.call('app_control', { handle: h, action: 'terminate', packageName: 'com.experitest.ExperiBank' });
    assert.match(r.text, /Terminated/);
    assert.deepEqual(executed[0], { script: 'mobile: terminateApp', args: [{ appId: 'com.experitest.ExperiBank', timeout: 3000 }] });
    await tools.call('stop_inspection_session', { handle: h });
  });
});

describe('iOS session capabilities and element attributes', () => {
  it('identifies the app with bundleId (never the Android-only appPackage/appActivity)', async () => {
    const h = await session('ios', { app: 'cloud:com.experitest.ExperiBank', appPackage: 'com.experitest.ExperiBank', appActivity: '.Ignored' });
    const body = sessionBodies[0];
    const desired = body.desiredCapabilities as Record<string, unknown>;
    const always = (body.capabilities as { alwaysMatch: Record<string, unknown> }).alwaysMatch;
    assert.equal(desired.bundleId, 'com.experitest.ExperiBank');
    assert.equal(always['appium:bundleId'], 'com.experitest.ExperiBank');
    assert.ok(!('appPackage' in desired) && !('appium:appPackage' in always) && !('appActivity' in desired));
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('an iOS session without an app asks for every app\'s webviews on Appium Server projects; not with an app, on Android or on the Grid', async () => {
    const capsOf = async (platform: 'ios' | 'android', args: Record<string, unknown>) => {
      sessionBodies.length = 0;
      const h = await session(platform, args);
      const body = sessionBodies[0];
      await tools.call('stop_inspection_session', { handle: h });
      return { desired: body.desiredCapabilities as Record<string, unknown>, always: (body.capabilities as { alwaysMatch: Record<string, unknown> }).alwaysMatch };
    };
    const bare = await capsOf('ios', {});
    // desiredCapabilities is the half the platform reads in this dual-protocol body.
    assert.deepEqual(bare.desired.additionalWebviewBundleIds, ['*']);
    assert.deepEqual(bare.always['appium:additionalWebviewBundleIds'], ['*']);
    gridProject = true;
    try {
      const grid = await capsOf('ios', {});
      assert.ok(!('additionalWebviewBundleIds' in grid.desired) && !('appium:additionalWebviewBundleIds' in grid.always), 'never on an Appium Grid project');
    } finally { gridProject = false; }
    assert.ok(!('appium:additionalWebviewBundleIds' in (await capsOf('ios', { app: 'cloud:com.experitest.ExperiBank', appPackage: 'com.experitest.ExperiBank' })).always));
    assert.ok(!('appium:additionalWebviewBundleIds' in (await capsOf('ios', { appPackage: 'com.experitest.ExperiBank' })).always));
    assert.ok(!('appium:additionalWebviewBundleIds' in (await capsOf('android', {})).always));
  });

  it('Android sessions keep appPackage/appActivity', async () => {
    const h = await session('android', { app: 'cloud:com.experitest.ExperiBank/.LoginActivity', appPackage: 'com.experitest.ExperiBank', appActivity: '.LoginActivity' });
    const desired = sessionBodies[0].desiredCapabilities as Record<string, unknown>;
    assert.equal(desired.appPackage, 'com.experitest.ExperiBank');
    assert.equal(desired.appActivity, '.LoginActivity');
    assert.ok(!('bundleId' in desired));
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('find_elements shows hittable separately from clickable on iOS', async () => {
    const h = await session('ios');
    const r = await tools.call('find_elements', { handle: h, strategy: 'accessibility id', selector: 'usernameTextField' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.match(r.text, /clickable:\s+true/);
    assert.match(r.text, /hittable:\s+false \(visible but not on the hit-test path/);
    await tools.call('stop_inspection_session', { handle: h });
  });
});

describe('app_control release-2 actions', () => {
  it('background / is_installed / current / install map to the documented mobile: commands', async () => {
    const h = await session('android');
    let r = await tools.call('app_control', { handle: h, action: 'background', seconds: 2 });
    assert.match(r.text, /com\.experitest\.ExperiBank was sent to the background for 2 s; com\.experitest\.ExperiBank is in front now/);
    assert.ok(executed.some((e) => e.script === 'mobile: backgroundApp' && JSON.stringify(e.args) === JSON.stringify([{ seconds: 2 }])));
    // Naming another app than the one in front: say so instead of claiming it was "brought back".
    r = await tools.call('app_control', { handle: h, action: 'background', seconds: 2, packageName: 'com.other.app' });
    assert.match(r.text, /com\.other\.app was NOT in the foreground \(com\.experitest\.ExperiBank was\)/);
    assert.doesNotMatch(r.text, /brought back/);
    r = await tools.call('app_control', { handle: h, action: 'is_installed', packageName: 'com.experitest.ExperiBank' });
    assert.match(r.text, /is installed/);
    assert.deepEqual(executed.at(-1), { script: 'mobile: isAppInstalled', args: [{ appId: 'com.experitest.ExperiBank' }] });
    r = await tools.call('app_control', { handle: h, action: 'current' });
    assert.match(r.text, /package com\.experitest\.ExperiBank, activity \.LoginActivity/);
    r = await tools.call('app_control', { handle: h, action: 'install', appRef: 'com.experitest.ExperiBank/.LoginActivity' });
    assert.match(r.text, /Installed cloud:com\.experitest\.ExperiBank\/\.LoginActivity/);
    assert.deepEqual(executed.at(-1), { script: 'mobile: installApp', args: [{ appPath: 'cloud:com.experitest.ExperiBank/.LoginActivity' }] });
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('iOS current reads activeAppInfo and is_installed uses bundleId', async () => {
    const h = await session('ios');
    const r = await tools.call('app_control', { handle: h, action: 'current' });
    assert.match(r.text, /Foreground app: com\.experitest\.ExperiBank, pid 42/);
    await tools.call('app_control', { handle: h, action: 'is_installed', packageName: 'com.experitest.ExperiBank' });
    assert.deepEqual(executed.at(-1), { script: 'mobile: isAppInstalled', args: [{ bundleId: 'com.experitest.ExperiBank' }] });
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('install requires a repository reference', async () => {
    const h = await session('android');
    const r = await tools.call('app_control', { handle: h, action: 'install' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /install requires appRef/);
    await tools.call('stop_inspection_session', { handle: h });
  });
});

describe('device_control alerts (release 2)', () => {
  it('get_alert returns the text and, on iOS, the button labels; accept_alert presses one by label', async () => {
    const h = await session('ios');
    const r = await tools.call('device_control', { handle: h, action: 'get_alert' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.match(r.text, /Alert text: "Are you sure you want to send payment\?"/);
    assert.match(r.text, /Buttons: "Yes", "No"/);
    const a = await tools.call('device_control', { handle: h, action: 'accept_alert', buttonLabel: 'No' });
    assert.match(a.text, /button "No" pressed/);
    assert.deepEqual(executed.at(-1), { script: 'mobile: alert', args: [{ action: 'accept', buttonLabel: 'No' }] });
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('no alert open → a plain "No alert is present" error (XCUITest wording mapped)', async () => {
    alertOpen = false;
    const h = await session('ios');
    const r = await tools.call('device_control', { handle: h, action: 'get_alert' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /No alert is present on the screen/);
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('buttonLabel is refused on Android with the tap-by-text alternative', async () => {
    const h = await session('android');
    const r = await tools.call('device_control', { handle: h, action: 'accept_alert', buttonLabel: 'OK' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /buttonLabel is iOS-only/);
    await tools.call('stop_inspection_session', { handle: h });
  });
});

describe('device_control shell', () => {
  it('a read-only command runs at once; a changing one returns a guard preview and runs only with confirmChange', async () => {
    const h = await session('android');
    let r = await tools.call('device_control', { handle: h, action: 'shell', command: 'dumpsys battery' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.match(r.text, /^\$ adb shell dumpsys battery\nran: dumpsys battery/);
    assert.deepEqual(executed.at(-1), { script: 'mobile: shell', args: [{ command: 'dumpsys battery', args: [], timeout: 60_000 }] });

    const before = executed.length;
    r = await tools.call('device_control', { handle: h, action: 'shell', command: 'getprop ro.product.model; reboot' });
    assert.equal(r.res.isError, undefined, 'a guard is an instruction, not a failure');
    assert.match(r.text, /Safety guard triggered[\s\S]*shell operators[\s\S]*confirmChange: true[\s\S]*No changes were made/);
    assert.equal(executed.length, before, 'nothing sent to the device');

    r = await tools.call('device_control', { handle: h, action: 'shell', command: 'settings put global airplane_mode_on 1', confirmChange: true });
    assert.match(r.text, /ran: settings put global airplane_mode_on 1/);
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('refused on iOS, on the Appium Grid, and without a command', async () => {
    const ios = await session('ios');
    let r = await tools.call('device_control', { handle: ios, action: 'shell', command: 'getprop' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /Android only/);
    await tools.call('stop_inspection_session', { handle: ios });

    const grid = await session('android', { deviceQuery: "@os='android' and GRID" });
    r = await tools.call('device_control', { handle: grid, action: 'shell', command: 'getprop' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /Appium Server project/);
    r = await tools.call('device_control', { handle: grid, action: 'shell' });
    assert.match(r.text, /shell requires command/);
    await tools.call('stop_inspection_session', { handle: grid });
  });
});

describe('release-3 session tools', () => {
  it('session_capture: start/stop for har and device_log, repository lookup, empty-HAR note, double start refused', async () => {
    const h = await session('android');
    let r = await tools.call('session_capture', { handle: h, kind: 'har', action: 'start', name: 'mcp-har-x' });
    assert.match(r.text, /har capture started → repository file "mcp-har-x\.har"/);
    assert.deepEqual(executed.at(-1), { script: 'seetest:client.startHarRecording', args: ['cloud:mcp-har-x.har'] });
    r = await tools.call('session_capture', { handle: h, kind: 'har', action: 'start' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /already running/);
    r = await tools.call('session_capture', { handle: h, kind: 'device_log', action: 'start', name: 'runlog' });
    assert.deepEqual(executed.at(-1), { script: 'seetest:client.startLoggingDevice', args: ['cloud:runlog.log'] });
    r = await tools.call('session_capture', { handle: h, kind: 'har', action: 'stop' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.match(r.text, /id 501, 290 bytes/);
    assert.match(r.text, /HAR holds no entries/);
    assert.deepEqual(executed.at(-1), { script: 'seetest:client.stopHarRecording', args: [] });
    r = await tools.call('session_capture', { handle: h, kind: 'device_log', action: 'stop' });
    assert.match(r.text, /id 502, 33000 bytes/);
    assert.doesNotMatch(r.text, /holds no entries|EMPTY/);
    // A device log with no log line is the platform's header and footer only (104 bytes): said, not reported as a success.
    await tools.call('session_capture', { handle: h, kind: 'device_log', action: 'start', name: 'emptylog' });
    r = await tools.call('session_capture', { handle: h, kind: 'device_log', action: 'stop' });
    assert.match(r.text, /id 503, 104 bytes/);
    assert.match(r.text, /The capture is EMPTY: .*get_device_log/);
    r = await tools.call('session_capture', { handle: h, kind: 'har', action: 'stop' });
    assert.equal(r.res.isError, true);
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('network_control: get/set a connection and apply NV conditions', async () => {
    const h = await session('android');
    let r = await tools.call('network_control', { handle: h, action: 'get', kind: 'wifi' });
    assert.match(r.text, /^wifi: ON/);
    r = await tools.call('network_control', { handle: h, action: 'set', kind: 'bluetooth', enabled: true });
    assert.match(r.text, /bluetooth: ON/);
    assert.deepEqual(executed.filter((e) => e.script === 'seetest:client.setNetworkConnection').at(-1)?.args, ['bluetooth', true]);
    r = await tools.call('network_control', { handle: h, action: 'set_conditions', profile: '3G-average', durationMs: 5000 });
    assert.match(r.text, /NV profile "3G-average" applied .* for 5 s/);
    assert.deepEqual(executed.at(-1), { script: 'seetest:client.setNetworkConditions', args: ['3G-average', 5000] });
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('network_control set is refused on iOS', async () => {
    const h = await session('ios');
    const r = await tools.call('network_control', { handle: h, action: 'set', kind: 'wifi', enabled: false });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /Android-only/);
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('inject_camera_image validates the source first and explains instrumentation', async () => {
    const h = await session('android');
    let r = await tools.call('inject_camera_image', { handle: h, source: 'https://x/y.ico' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /not a jpg\/jpeg\/png/);
    r = await tools.call('inject_camera_image', { handle: h, source: 'C:/photo.png' });
    assert.match(r.text, /source must be "cloud:/);
    assert.equal(executed.filter((e) => e.script === 'seetest:client.simulateCapture').length, 0);
    r = await tools.call('inject_camera_image', { handle: h, source: 'cloud:cheque.png' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /not instrumented/);
    assert.match(r.text, /instrument=true/);
    assert.doesNotMatch(r.text, /terminated/);
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('inject_camera_image warns when the build the session started from has no camera support, and reads the record once', async () => {
    // The platform answers "armed" for such a build too, and the capture is the real camera.
    const build = (id: number, cameraSupport: boolean) => ({ id, osType: 'ANDROID', packageName: 'com.example.scan', cameraSupport, createdAt: id });
    const lookups = () => api.requests.filter((q) => q.path === '/api/v1/applications').length;
    const start = () => session('android', { app: 'cloud:com.example.scan', appPackage: 'com.example.scan' });
    captureOk = true;
    appRecords = [build(5, false)];
    let h = await start();
    const before = lookups();
    let r = await tools.call('inject_camera_image', { handle: h, source: 'cloud:cheque.png' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.match(r.text, /uploaded without the camera option \(its record says cameraSupport false\): the capture will be the real camera/);
    assert.match(r.text, /camera: true under a new unique name/);
    assert.doesNotMatch(r.text, /armed/);
    await tools.call('inject_camera_image', { handle: h, source: 'cloud:cheque.png' });
    assert.equal(lookups(), before + 1, 'one lookup per session');
    await tools.call('stop_inspection_session', { handle: h });

    appRecords = [build(6, true)];
    h = await start();
    r = await tools.call('inject_camera_image', { handle: h, source: 'cloud:cheque.png' });
    assert.match(r.text, /Camera injection armed/);
    assert.doesNotMatch(r.text, /real camera/);
    await tools.call('stop_inspection_session', { handle: h });

    // Uploads of the package that disagree: which one is installed is not known.
    appRecords = [build(7, true), build(8, false)];
    h = await start();
    r = await tools.call('inject_camera_image', { handle: h, source: 'cloud:cheque.png' });
    assert.match(r.text, /armed.* If the capture is the real camera, the build was uploaded without camera: true/);
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('inject_camera_image on a session that names no repository build says what to check, without a lookup', async () => {
    captureOk = true;
    appRecords = [{ id: 5, osType: 'ANDROID', packageName: 'com.example.scan', cameraSupport: false }];
    const h = await session('android');
    const before = api.requests.filter((q) => q.path === '/api/v1/applications').length;
    const r = await tools.call('inject_camera_image', { handle: h, source: 'cloud:cheque.png' });
    assert.match(r.text, /Camera injection armed/);
    assert.match(r.text, /If the capture is the real camera, the build was uploaded without camera: true \(get_application_info shows cameraSupport\)/);
    assert.equal(api.requests.filter((q) => q.path === '/api/v1/applications').length, before);
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('app_control clear_web_cache sends the 0-arg hybridClearCache', async () => {
    const h = await session('android');
    const r = await tools.call('app_control', { handle: h, action: 'clear_web_cache' });
    assert.match(r.text, /cache cleared/);
    assert.deepEqual(executed.at(-1), { script: 'seetest:client.hybridClearCache', args: [] });
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('performance_transaction_control forApplication uses the per-app start', async () => {
    const h = await session('android');
    const r = await tools.call('performance_transaction_control', { handle: h, action: 'start', networkProfile: 'Monitor', forApplication: 'com.experitest.ExperiBank' });
    assert.match(r.text, /per-application performance transaction for com\.experitest\.ExperiBank/);
    assert.deepEqual(executed.at(-1), { script: 'seetest:client.startPerformanceTransactionForApplication', args: ['com.experitest.ExperiBank', 'Monitor'] });
    await tools.call('performance_transaction_control', { handle: h, action: 'end', transactionName: 'T' });
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('stop_inspection_session explains a report the platform refuses to delete (transaction attached)', async () => {
    deleteFails = true;
    const h = await session('android');
    const r = await tools.call('stop_inspection_session', { handle: h });
    assert.equal(r.res.isError, undefined, r.text);
    assert.match(r.text, /Report NOT deleted \(test_id=22\): the report holds a performance transaction/);
  });
});

describe('device_control diagnostics', () => {
  it('device_info condenses deviceInfo/battery/screen/bars/density/appearance per platform', async () => {
    const a = await session('android');
    let r = await tools.call('device_control', { handle: a, action: 'device_info' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.match(r.text, /model: SM-S936U1/); assert.match(r.text, /apiVersion: 35/); assert.match(r.text, /displayDensity: 450/);
    assert.match(r.text, /appearance: light/); assert.match(r.text, /systemBars: \{"statusBar"/); assert.match(r.text, /locked: false/);
    await tools.call('stop_inspection_session', { handle: a });
    const i = await session('ios');
    r = await tools.call('device_control', { handle: i, action: 'device_info' });
    assert.match(r.text, /platform: iOS/); assert.match(r.text, /screen: \{"statusBarSize"/); assert.match(r.text, /isSimulator: false/);
    await tools.call('stop_inspection_session', { handle: i });
  });

  it('set_appearance toggles dark mode on both platforms (setAppearance / setUiMode night)', async () => {
    const a = await session('android');
    let r = await tools.call('device_control', { handle: a, action: 'set_appearance', style: 'dark' });
    assert.match(r.text, /Appearance is now dark/);
    assert.deepEqual(executed.filter((e) => e.script === 'mobile: setUiMode').at(-1)?.args, [{ mode: 'night', value: 'yes' }]);
    await tools.call('stop_inspection_session', { handle: a });
    const i = await session('ios');
    r = await tools.call('device_control', { handle: i, action: 'set_appearance', style: 'dark' });
    assert.match(r.text, /Appearance is now dark/);
    assert.deepEqual(executed.filter((e) => e.script === 'mobile: setAppearance').at(-1)?.args, [{ style: 'dark' }]);
    await tools.call('stop_inspection_session', { handle: i });
  });

  it('accessibility_audit lists XCTest findings on iOS and points Android to includeAxeScan', async () => {
    const i = await session('ios');
    let r = await tools.call('device_control', { handle: i, action: 'accessibility_audit' });
    assert.match(r.text, /1 accessibility finding\(s\)/);
    assert.match(r.text, /XCUIAccessibilityAuditTypeContrast: Element has insufficient contrast/);
    await tools.call('stop_inspection_session', { handle: i });
    const a = await session('android');
    r = await tools.call('device_control', { handle: a, action: 'accessibility_audit' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /includeAxeScan/);
    await tools.call('stop_inspection_session', { handle: a });
  });
});

describe('Appium Grid: zero-argument seetest commands run in the inline form', () => {
  const grid = async () => (await tools.callJson('start_inspection_session', { platform: 'android', deviceQuery: "@os='android' and @name='GRID'" })).handle as string;

  it('reset_geolocation, clear_web_cache and the capture stops send "seetest:client.cmd()"', async () => {
    const h = await grid();
    let r = await tools.call('device_control', { handle: h, action: 'reset_geolocation' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.deepEqual(gridExecuted.at(-1), { script: 'seetest:client.clearLocation()', args: [] });
    r = await tools.call('app_control', { handle: h, action: 'clear_web_cache' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.deepEqual(gridExecuted.at(-1), { script: 'seetest:client.hybridClearCache()', args: [] });
    await tools.call('session_capture', { handle: h, kind: 'har', action: 'start', name: 'g' });
    assert.deepEqual(gridExecuted.at(-1), { script: 'seetest:client.startHarRecording', args: ['cloud:g.har'] });
    r = await tools.call('session_capture', { handle: h, kind: 'har', action: 'stop' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.deepEqual(gridExecuted.at(-1), { script: 'seetest:client.stopHarRecording()', args: [] });
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('commands with arguments keep the separate-argument form on the Grid', async () => {
    const h = await grid();
    await tools.call('device_control', { handle: h, action: 'set_geolocation', latitude: 37.33, longitude: -122.03 });
    const last = gridExecuted.at(-1)!;
    assert.equal(last.script, 'seetest:client.setLocation');
    assert.equal(last.args.length, 2);
    await tools.call('stop_inspection_session', { handle: h });
  });
});

describe('set_appearance reminder', () => {
  it('reminds to restore only while the device differs from where it started', async () => {
    const h = await session('ios');
    let r = await tools.call('device_control', { handle: h, action: 'set_appearance', style: 'dark' });
    assert.match(r.text, /Set it back to light before stopping/);
    r = await tools.call('device_control', { handle: h, action: 'set_appearance', style: 'light' });
    assert.match(r.text, /the appearance the device started with/);
    assert.doesNotMatch(r.text, /Set it back/);
    await tools.call('stop_inspection_session', { handle: h });
  });
});

describe('best-practice inspection additions', () => {
  it('app_control permissions: list, grant, revoke; undeclared permissions are named; Android Appium Server only', async () => {
    const h = await session('android');
    let r = await tools.call('app_control', { handle: h, action: 'permissions', packageName: 'com.experitest.ExperiBank' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.match(r.text, /Granted: android\.permission\.INTERNET\nDenied: android\.permission\.READ_EXTERNAL_STORAGE, android\.permission\.RECORD_AUDIO/);
    r = await tools.call('app_control', { handle: h, action: 'permissions', packageName: 'com.experitest.ExperiBank', permissionAction: 'grant', permissions: ['android.permission.READ_EXTERNAL_STORAGE', 'android.permission.CAMERA'] });
    assert.match(r.text, /READ_EXTERNAL_STORAGE: granted\nandroid\.permission\.CAMERA: NOT DECLARED by the app/);
    r = await tools.call('app_control', { handle: h, action: 'permissions', packageName: 'com.experitest.ExperiBank', permissionAction: 'revoke', permissions: ['android.permission.READ_EXTERNAL_STORAGE'] });
    assert.match(r.text, /READ_EXTERNAL_STORAGE: not granted[\s\S]*relaunch it with launch_app/);
    r = await tools.call('app_control', { handle: h, action: 'permissions', permissionAction: 'grant' });
    assert.match(r.text, /requires packageName/);
    await tools.call('stop_inspection_session', { handle: h });
    const ios = await session('ios');
    r = await tools.call('app_control', { handle: ios, action: 'permissions', packageName: 'com.experitest.ExperiBank' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /On iOS the system permission dialog/);
    assert.doesNotMatch(r.text, /Appium Grid/);
    await tools.call('stop_inspection_session', { handle: ios });
  });

  it('tap_element x+y taps a point with W3C pointer actions; both coordinates required; not combined with an element', async () => {
    const h = await session('android');
    actionBodies.length = 0;
    let r = await tools.call('tap_element', { handle: h, x: 540, y: 1200 });
    assert.equal(r.res.isError, undefined, r.text);
    assert.match(r.text, /Tapped the point \(540, 1200\)/);
    assert.match(JSON.stringify(actionBodies.at(-1)), /"pointerMove","duration":0,"x":540,"y":1200/);
    r = await tools.call('tap_element', { handle: h, x: 540 });
    assert.match(r.text, /needs both x and y/);
    r = await tools.call('tap_element', { handle: h, x: 1, y: 2, elementId: 'el-1' });
    assert.match(r.text, /not both/);
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('find_elements accepts "-android uiautomator" and sends it as the W3C strategy', async () => {
    const h = await session('android');
    findBodies.length = 0;
    const r = await tools.call('find_elements', { handle: h, strategy: '-android uiautomator', selector: 'new UiSelector().resourceIdMatches(".*login")' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.deepEqual(findBodies.at(-1), { using: '-android uiautomator', value: 'new UiSelector().resourceIdMatches(".*login")' });
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('a simulated location is reset when the session stops (iOS keeps it otherwise — the next user would inherit it)', async () => {
    const h = await session('ios');
    await tools.call('device_control', { handle: h, action: 'set_geolocation', latitude: 51.5, longitude: -0.12 });
    executed.length = 0;
    const r = await tools.call('stop_inspection_session', { handle: h });
    assert.ok(executed.some((e) => e.script === 'mobile: resetSimulatedLocation'), JSON.stringify(executed));
    assert.match(r.text, /simulated location was reset before stopping/);
    const h2 = await session('android');
    executed.length = 0;
    const r2 = await tools.call('stop_inspection_session', { handle: h2 });
    assert.ok(!executed.some((e) => /Geolocation|SimulatedLocation/.test(e.script)), 'no reset when no location was set');
    assert.doesNotMatch(r2.text, /simulated location/);
  });
});

describe('second best-practice pass', () => {
  it('press_key longPress sends isLongPress on Android Appium Server; refused on iOS and the Grid', async () => {
    const h = await session('android');
    const r = await tools.call('press_key', { handle: h, key: 'HOME', longPress: true });
    assert.equal(r.res.isError, undefined, r.text);
    assert.match(r.text, /long press/);
    assert.deepEqual(executed[0], { script: 'mobile: pressKey', args: [{ keycode: 3, isLongPress: true }] });
    await tools.call('stop_inspection_session', { handle: h });
    const i = await session('ios');
    const ri = await tools.call('press_key', { handle: i, key: 'HOME', longPress: true });
    assert.equal(ri.res.isError, true);
    assert.match(ri.text, /Android Appium Server sessions only/);
    await tools.call('stop_inspection_session', { handle: i });
    const g = (await tools.callJson('start_inspection_session', { platform: 'android', deviceQuery: "@os='android' and @name='GRID'" })).handle as string;
    const rg = await tools.call('press_key', { handle: g, key: 'HOME', longPress: true });
    assert.equal(rg.res.isError, true);
    await tools.call('stop_inspection_session', { handle: g });
  });

  it('launch_app launchArguments: iOS terminates, then launches with arguments; refused on Android', async () => {
    const h = await session('ios');
    const r = await tools.call('launch_app', { handle: h, packageName: 'com.apple.Preferences', launchArguments: ['-AppleLanguages', '(de)'] });
    assert.equal(r.res.isError, undefined, r.text);
    // (The map recorder asks which app is in front in the background: not a command of launch_app.)
    const ran = executed.filter((e) => e.script !== 'mobile: activeAppInfo');
    assert.deepEqual(ran.map((e) => e.script), ['mobile: terminateApp', 'mobile: launchApp']);
    assert.deepEqual(ran[1].args, [{ bundleId: 'com.apple.Preferences', arguments: ['-AppleLanguages', '(de)'] }]);
    await tools.call('stop_inspection_session', { handle: h });
    const a = await session('android');
    const ra = await tools.call('launch_app', { handle: a, packageName: 'com.x', activity: '.Main', launchArguments: ['-x'] });
    assert.equal(ra.res.isError, true);
    assert.match(ra.text, /iOS only/);
    await tools.call('stop_inspection_session', { handle: a });
  });

  it('deep_link on iOS names the app that opens the URL (Safari opens web URLs with no prompt)', async () => {
    const h = await session('ios');
    const r = await tools.call('app_control', { handle: h, action: 'deep_link', url: 'https://example.com', packageName: 'com.apple.mobilesafari' });
    assert.equal(r.res.isError, undefined, r.text);
    assert.deepEqual(executed[0], { script: 'mobile: deepLink', args: [{ url: 'https://example.com', bundleId: 'com.apple.mobilesafari' }] });
    // The command is accepted before anything opens: the answer says what is in front (here another app than asked).
    assert.match(r.text, /But com\.experitest\.ExperiBank is in front, not com\.apple\.mobilesafari: the link did not open there/);
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('deep_link on iOS: when naming the app fails, once more without it (iOS picks the app), and says so', async () => {
    const h = await session('ios');
    executed.length = 0;
    const r = await tools.call('app_control', { handle: h, action: 'deep_link', url: 'https://example.com', packageName: 'com.old.ios' });
    assert.equal(r.res.isError, undefined, r.text);
    const links = executed.filter((e) => e.script === 'mobile: deepLink').map((e) => e.args[0]);
    assert.deepEqual(links, [{ url: 'https://example.com', bundleId: 'com.old.ios' }, { url: 'https://example.com' }]);
    assert.match(r.text, /chosen by iOS: naming the app \(com\.old\.ios\) failed/);
    await tools.call('stop_inspection_session', { handle: h });
  });

  it('deep_link on an iPhone below 16.4: no retry (the driver opens no URL there), and the phone is named as the cause', async () => {
    iosVersion = '16.0';
    try {
      const h = await session('ios');
      executed.length = 0;
      const r = await tools.call('app_control', { handle: h, action: 'deep_link', url: 'https://example.com', packageName: 'com.apple.mobilesafari' });
      assert.equal(r.res.isError, true);
      assert.equal(executed.filter((e) => e.script === 'mobile: deepLink').length, 1);
      assert.match(r.text, /iOS 16\.0: the driver opens URLs only on iOS 16\.4 or later/);
      assert.doesNotMatch(r.text, /leave packageName out/);
      await tools.call('stop_inspection_session', { handle: h });
    } finally { iosVersion = '17'; }
  });
});

describe('device_info battery', () => {
  it('adds percent and a state name, keeping the raw fields', () => {
    assert.deepEqual(describeBattery({ level: 1, state: 5 }, 'android'), { level: 1, state: 5, percent: 100, stateName: 'full' });
    assert.deepEqual(describeBattery({ level: 0.42, state: 3 }, 'android'), { level: 0.42, state: 3, percent: 42, stateName: 'discharging' });
    assert.deepEqual(describeBattery({ level: 0.87, state: 2 }, 'ios'), { level: 0.87, state: 2, percent: 87, stateName: 'charging' });
    assert.deepEqual(describeBattery({ level: 1, state: 3 }, 'ios'), { level: 1, state: 3, percent: 100, stateName: 'full' });
    // An iOS simulator reports -1 / 0: unknown, so no percent.
    assert.deepEqual(describeBattery({ level: -1, state: 0 }, 'ios'), { level: -1, state: 0, stateName: 'unknown' });
    assert.equal(describeBattery(undefined, 'ios'), undefined);
  });
});

describe('a device this server just released', () => {
  it('remembers the release by serial, whatever its case, for ten minutes', async () => {
    const { recordReleasedDevice, secondsSinceReleased } = await import('../src/api/webdriver.js');
    const t0 = 1_800_000_000_000;
    recordReleasedDevice('R58M123ABC', t0);
    assert.equal(secondsSinceReleased('r58m123abc', t0 + 4_400), 4);
    assert.equal(secondsSinceReleased('R58M123ABC', t0 + 599_000), 599);
    assert.equal(secondsSinceReleased('R58M123ABC', t0 + 600_000), null);
    assert.equal(secondsSinceReleased('OTHER', t0), null);
    assert.equal(secondsSinceReleased(undefined, t0), null);
  });
});
