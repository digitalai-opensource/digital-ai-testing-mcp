/**
 * start_inspection_session against a stub Grid: what the response says about the screen that is actually in front.
 * Remediation note with noReset (default true) a running Android app resumes on its LAST screen, not on
 * the requested appActivity; the agent assumed the login screen and wasted three "No element found" calls.
 * Debug-mode intake an iOS simulator start timed out at the 120 s default (simulators boot inside the
 * request), and the platform refuses device queries over 255 characters.
 */
import { describe, it, beforeAll, afterAll, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerInspectionTools, looksLikeTablet, isPhoneForOrientation } from '../src/tools/inspection-tools.js';
import { setAccessLevelOverrideForTests } from '../src/utils/access-level.js';
import { clearIosMinForTests, isSameActivity, sessionCreateTimeoutMs, deviceQueryLengthError, DEVICE_QUERY_MAX_LENGTH, newSessionWaitSeconds, idleTimeoutSeconds, DEFAULT_IDLE_TIMEOUT_SECONDS, platformCountsNote } from '../src/api/webdriver.js';
import { startStubApi, connectTools, accountInfo, reply, type StubApi, type ToolClient } from './helpers/offline.js';

let foreground = '.makePaymentView';
let foregroundPackage = 'com.experitest.ExperiBank';
let sweepable = false;
let orientation = 'PORTRAIT';
let keyboardHidden = false;
let keyboardStaysUp = false;
/** When set, the device record lookup answers with this platform category (otherwise the lookup fails, as before). */
let deviceCategory: string | null = null;
/** The active project is an Appium Grid project (the stub then answers JWP-style is not needed: only the mode matters). */
let gridProject = false;
/** The repository's builds for GET /api/v1/applications; null = the repository cannot be read (404). */
let repoApps: unknown[] | null = null;
/** desiredCapabilities of the last session request. */
let lastCaps: Record<string, unknown> = {};
let api: StubApi;
let tools: ToolClient;

beforeAll(async () => {
  api = await startStubApi((req) => {
    if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default', gridProject ? { project: { id: 1, name: 'Default', isAppiumOss: false } } : {});
    if (req.path === '/api/v1/applications' && repoApps) return repoApps;
    if (req.path === '/wd/hub/session' && req.method === 'POST') {
      const requested = String(req.json.desiredCapabilities?.['digitalai:deviceQuery']);
      lastCaps = req.json.desiredCapabilities ?? {};
      // A build that installs only on Android 15: any query that does not ask for it lands on an older phone.
      if (String(lastCaps.app).startsWith('cloud:com.example.needs15') && !requested.includes("@version>='15.0'")) {
        return reply(500, { value: { message: 'Could not start appium test. Failed to install app: Failure [INSTALL_FAILED_OLDER_SDK: Requires newer sdk version #35 (current version is #34)]' } });
      }
      // An iPhone below the iOS the cloud's automation agent supports, unless the query asks for a newer one.
      if (lastCaps.platformName === 'iOS' && requested.includes("@os='iOS'") && !requested.includes('@version>=') && String(lastCaps['digitalai:testName']).includes('old iPhone')) {
        return reply(500, { value: { message: 'Failed to prepare the Appium Infrastructure: runWDA > Cannot start run_wda : Could not install application: java.lang.RuntimeException: DeviceOSVersionTooLow: The device OS version is too low for WebDriverAgentRunner-Runner.app. Have 16.5; need 17.0.' } });
      }
      if (requested.includes('SLOW')) return new Promise((r) => setTimeout(() => r({}), 400));
      // The platform's own refusals, as they arrive (HTTP 500 with the reason in value.message).
      if (requested.includes('NO_MATCH')) return reply(500, { value: { message: `Could not start appium test. Test request timed out. No available device matching the query: ${requested}` } });
      if (requested.includes('BOOT_FAIL')) return reply(500, { value: { message: 'Could not start appium test. Failed to boot emulator.' } });
      if (requested.includes('BARE_500')) return reply(500, {});
      if (requested.includes('OLD_ANDROID')) return reply(500, { value: { message: 'Could not start appium test. Failed to install app: Failure [INSTALL_FAILED_OLDER_SDK: Failed parse during installPackageLI: /data/app/vmdl.tmp/base.apk (at Binary XML file line #7): Requires newer sdk version #35 (current version is #34)]' } });
      // W3C (Appium Server) shape
      return { value: { sessionId: 'sid-1', capabilities: {
        'digitalai:reportTestId': 4242, 'digitalai:reportUrl': 'https://r/4242', deviceUDID: 'UDID-1',
        'digitalai:cloudDeviceName': 'Pixel 7 US-1', 'digitalai:publicModel': 'Pixel 7', platformName: 'Android', platformVersion: '14', appPackage: 'com.experitest.ExperiBank',
      } } };
    }
    if (req.path === '/api/v1/devices' && deviceCategory) {
      return { status: 'SUCCESS', code: 'OK', data: [{ id: '77', deviceName: 'Pixel 7 US-1', udid: 'UDID-1', displayStatus: 'In Use', agentName: 'a', region: 'US1', deviceCategory }] };
    }
    if (req.path === '/wd/hub/session/sid-1/appium/device/current_activity') return { value: foreground };
    if (req.path === '/wd/hub/session/sid-1/execute/sync' && req.json.script === 'mobile: getCurrentPackage') return { value: foregroundPackage };
    if (req.path === '/wd/hub/session/sid-1' && req.method === 'DELETE') return { value: null };
    if (req.path === '/wd/hub/session/sid-1/orientation') return { value: orientation };
    if (req.path === '/wd/hub/session/sid-1/execute/sync' && req.json.script === 'mobile: isKeyboardShown') return { value: keyboardStaysUp || !keyboardHidden };
    if (req.path === '/wd/hub/session/sid-1/execute/sync' && req.json.script === 'mobile: hideKeyboard') { keyboardHidden = true; return { value: null }; }
    if (req.path === '/reporter/api/tests/list') {
      // After a timed-out start the platform may have created the session anyway — its report carries the test name.
      return sweepable
        ? { count: 1, data: [{ test_id: 777, name: req.json.filter?.[0]?.value, status: 'Incomplete', start_time: new Date().toISOString() }] }
        : { count: 0, data: [] };
    }
    if (req.path === '/reporter/api/tests/delete') return {};
    return undefined;
  });
  tools = await connectTools(registerInspectionTools);
});
afterAll(async () => { await tools.close(); await api.close(); });
afterEach(async () => {
  setAccessLevelOverrideForTests(null);
  for (const h of handles.splice(0)) await tools.call('stop_inspection_session', { handle: h });
});
const handles: string[] = [];

async function start(args: Record<string, unknown>) {
  setAccessLevelOverrideForTests('cloud-admin');
  const j = await tools.callJson('start_inspection_session', args);
  handles.push(j.handle as string);
  return j;
}

describe('start_inspection_session reports the screen in front', () => {
  it('names the resumed screen and explains noReset when it differs from appActivity', async () => {
    foreground = '.makePaymentView';
    const j = await start({ platform: 'android', appPackage: 'com.experitest.ExperiBank', appActivity: '.LoginActivity' });
    assert.equal(j.currentActivity, '.makePaymentView');
    assert.match(String(j.screenNote), /showing "\.makePaymentView", not the requested "\.LoginActivity"/);
    assert.match(String(j.screenNote), /noReset is true/);
    assert.match(String(j.screenNote), /get_element_tree|noReset: false/);
  });

  it('says the app is NOT in front when another package (a launcher) is — never "resumed"', async () => {
    foreground = '.activities.LauncherActivity';
    foregroundPackage = 'com.sec.android.app.launcher';
    try {
      const j = await start({ platform: 'android', app: 'cloud:com.experitest.ExperiBank/.LoginActivity', appPackage: 'com.experitest.ExperiBank', appActivity: '.LoginActivity' });
      assert.match(String(j.screenNote), /NOT in the foreground: com\.sec\.android\.app\.launcher is/);
      assert.match(String(j.screenNote), /launch_app\(packageName: "com\.experitest\.ExperiBank", activity: "\.LoginActivity"\)/);
      assert.doesNotMatch(String(j.screenNote), /resumed/);
    } finally {
      foregroundPackage = 'com.experitest.ExperiBank';
    }
  });

  it('a launcher activity with no readable package (the Appium Grid has no shell) still says the app is not in front', async () => {
    foreground = '.NexusLauncherActivity';
    foregroundPackage = '';
    try {
      const j = await start({ platform: 'android', app: 'cloud:com.experitest.ExperiBank/.LoginActivity', appPackage: 'com.experitest.ExperiBank', appActivity: '.LoginActivity' });
      assert.match(String(j.screenNote), /NOT in the foreground: the phone's home screen is \(activity "\.NexusLauncherActivity"\)/);
      assert.match(String(j.screenNote), /launch_app\(packageName: "com\.experitest\.ExperiBank"/);
      assert.doesNotMatch(String(j.screenNote), /resumed|noReset/);
    } finally {
      foregroundPackage = 'com.experitest.ExperiBank';
    }
  });

  it("an app's own HomeActivity / LauncherActivity with no readable package is not taken for the phone's home screen", async () => {
    foregroundPackage = '';
    try {
      for (const act of ['.ui.HomeActivity', '.LauncherActivity', 'com.experitest.ExperiBank.home.MainActivity']) {
        foreground = act;
        const j = await start({ platform: 'android', app: 'cloud:com.experitest.ExperiBank/.LoginActivity', appPackage: 'com.experitest.ExperiBank', appActivity: '.LoginActivity' });
        assert.doesNotMatch(String(j.screenNote ?? ''), /home screen/, act);
      }
    } finally {
      foregroundPackage = 'com.experitest.ExperiBank';
    }
  });

  it('with noReset false (a repository build) another screen is not explained by noReset', async () => {
    foreground = '.makePaymentView';
    const j = await start({ platform: 'android', app: 'cloud:com.experitest.ExperiBank/.LoginActivity', appActivity: '.LoginActivity' });
    assert.match(String(j.screenNote), /showing "\.makePaymentView", not the requested "\.LoginActivity"/);
    assert.doesNotMatch(String(j.screenNote), /noReset/);
  });

  it('a uniqueName app reference is not mistaken for a package name', async () => {
    foreground = '.LoginActivity';
    const j = await start({ platform: 'android', app: 'cloud:uniqueName=SeeTestDemoApp' });
    assert.doesNotMatch(String(j.screenNote ?? ''), /NOT in the foreground/);
  });

  it('stays quiet when the requested activity is in front, in either spelling', async () => {
    foreground = 'com.experitest.ExperiBank.LoginActivity';
    const j = await start({ platform: 'android', appPackage: 'com.experitest.ExperiBank', appActivity: '.LoginActivity' });
    assert.equal(j.currentActivity, 'com.experitest.ExperiBank.LoginActivity');
    assert.equal(j.screenNote, undefined);
  });

  it('the idle-timeout note does not name the Grid — Appium Server sessions expire the same way', async () => {
    const r = await tools.callJson('start_inspection_session', { platform: 'android' });
    handles.push(r.handle as string);
    assert.match(String(r.idleTimeoutNote), /^This session ends after 5 minute\(s\) without a command/);
    assert.doesNotMatch(String(r.idleTimeoutNote), /Grid sessions/);
  });

  it('a plain session (no app) adds nothing', async () => {
    const j = await start({ platform: 'android' });
    assert.equal('currentActivity' in j, false);
    assert.equal('screenNote' in j, false);
  });

  it('a phone left in LANDSCAPE gets an orientationNote; portrait and tablets do not', async () => {
    orientation = 'LANDSCAPE';
    try {
      const j = await start({ platform: 'android' });
      assert.equal(j.orientation, 'LANDSCAPE');
      assert.match(String(j.orientationNote), /set_orientation", orientation: "PORTRAIT"/);
    } finally {
      orientation = 'PORTRAIT';
    }
    // XCUITest reports landscape-right with its own constant, not "LANDSCAPE".
    orientation = 'UIA_DEVICE_ORIENTATION_LANDSCAPERIGHT';
    try {
      const r = await start({ platform: 'android' });
      assert.match(String(r.orientationNote), /set_orientation", orientation: "PORTRAIT"/);
    } finally {
      orientation = 'PORTRAIT';
    }
    const p = await start({ platform: 'android' });
    assert.equal(p.orientation, 'PORTRAIT');
    assert.equal('orientationNote' in p, false);
    assert.equal(looksLikeTablet('Galaxy Tab S7 Plus SM-T970'), true);
    assert.equal(looksLikeTablet('iPad Pro 12.9'), true);
    assert.equal(looksLikeTablet('Pixel 7 US-1 Pixel 7'), false);
    assert.equal(looksLikeTablet('LAB-01 iPad13,4'), true);
    assert.equal(looksLikeTablet('Galaxy Tab S6 Lite SM-P610'), true);
  });

  it("the platform's device category decides the LANDSCAPE note when it is known; the name guess is only the fallback", async () => {
    // The stub device is named "Pixel 7" — a phone by name. A FOLDABLE or TABLET record must still suppress the note.
    orientation = 'LANDSCAPE';
    try {
      for (const [category, warned] of [['FOLDABLE', false], ['TABLET', false], ['PHONE', true], ['UNKNOWN', true]] as const) {
        deviceCategory = category;
        const j = await start({ platform: 'android' });
        assert.equal('orientationNote' in j, warned, category);
      }
    } finally {
      orientation = 'PORTRAIT';
      deviceCategory = null;
    }
    assert.equal(isPhoneForOrientation('PHONE', 'Galaxy Tab S7'), true, 'a known category beats the name');
    assert.equal(isPhoneForOrientation('tablet', 'Pixel 7'), false);
    assert.equal(isPhoneForOrientation(undefined, 'iPad Pro 12.9'), false, 'no record: the name guess');
    assert.equal(isPhoneForOrientation(undefined, 'Pixel 7'), true);
  });

  it('hide_keyboard re-checks: a keyboard that stays up is a warning, not "Keyboard hidden"', async () => {
    const j = await start({ platform: 'android' });
    keyboardHidden = false;
    keyboardStaysUp = true;
    orientation = 'LANDSCAPE';
    try {
      const { res, text } = await tools.call('hide_keyboard', { handle: j.handle });
      assert.notEqual(res.isError, true);
      assert.match(text, /STILL shown/);
      assert.match(text, /LANDSCAPE.*set_orientation/);
      assert.doesNotMatch(text, /✅ Keyboard hidden/);
    } finally {
      keyboardStaysUp = false;
      orientation = 'PORTRAIT';
    }
    keyboardHidden = false;
    const ok = await tools.call('hide_keyboard', { handle: j.handle });
    assert.match(ok.text, /✅ Keyboard hidden/);
  });

  it('isSameActivity compares the final segment, case-insensitively', () => {
    assert.equal(isSameActivity('.LoginActivity', 'com.experitest.ExperiBank.LoginActivity'), true);
    assert.equal(isSameActivity('com.x/.LoginActivity', '.loginactivity'), true);
    assert.equal(isSameActivity('.LoginActivity', '.makePaymentView'), false);
  });
});

describe('session start limits', () => {
  it('waits longer for emulators/simulators and projection; INSPECTION_SESSION_TIMEOUT_MS overrides', () => {
    assert.equal(sessionCreateTimeoutMs("@os='ios' and @category='PHONE'", false, {}), 120_000);
    assert.equal(sessionCreateTimeoutMs("@os='ios' and @emulator='true'", false, {}), 240_000);
    assert.equal(sessionCreateTimeoutMs("@os='ios' and @emulator = 'TRUE'", false, {}), 240_000);
    assert.equal(sessionCreateTimeoutMs("@os='android'", true, {}), 240_000);
    assert.equal(sessionCreateTimeoutMs("@os='android'", false, { INSPECTION_SESSION_TIMEOUT_MS: '300000' }), 300_000);
    assert.equal(sessionCreateTimeoutMs("@os='android'", false, { INSPECTION_SESSION_TIMEOUT_MS: 'nope' }), 120_000);
  });

  it('asks the platform to give up 15 s before the client does, so its reason arrives first', async () => {
    assert.equal(newSessionWaitSeconds(120_000), 105);
    assert.equal(newSessionWaitSeconds(240_000), 225);
    assert.equal(newSessionWaitSeconds(5_000), 10, 'never below 10 s');
    api.requests.length = 0;
    const j = await start({ platform: 'android' });
    assert.ok(j.handle);
    const sent = api.requests.find((r) => r.path === '/wd/hub/session' && r.method === 'POST')!.json;
    assert.equal(sent.desiredCapabilities['digitalai:newSessionWaitTimeout'], 105);
    assert.equal(sent.capabilities.alwaysMatch['digitalai:newSessionWaitTimeout'], 105);
  });

  it('sends an idle limit (newCommandTimeout) so a pause between prompts does not end the session', async () => {
    assert.equal(idleTimeoutSeconds(undefined, {}), DEFAULT_IDLE_TIMEOUT_SECONDS);
    assert.equal(idleTimeoutSeconds(undefined, { MCP_SESSION_IDLE_TIMEOUT_SECONDS: '600' }), 600);
    assert.equal(idleTimeoutSeconds(120, { MCP_SESSION_IDLE_TIMEOUT_SECONDS: '600' }), 120, 'the parameter wins');
    assert.equal(idleTimeoutSeconds(5, {}), 60, 'never below 60 s');
    assert.equal(idleTimeoutSeconds(99_999, {}), 1800, 'never above 30 min');
    assert.equal(idleTimeoutSeconds(undefined, { MCP_SESSION_IDLE_TIMEOUT_SECONDS: 'nope' }), DEFAULT_IDLE_TIMEOUT_SECONDS);
    api.requests.length = 0;
    const j = await start({ platform: 'android' });
    let sent = api.requests.find((r) => r.path === '/wd/hub/session' && r.method === 'POST')!.json;
    assert.equal(sent.desiredCapabilities.newCommandTimeout, 300);
    assert.equal(sent.capabilities.alwaysMatch['appium:newCommandTimeout'], 300);
    assert.match(JSON.stringify(j.idleTimeoutNote), /5 minute/);
    api.requests.length = 0;
    await start({ platform: 'android', idleTimeoutSeconds: 900 });
    sent = api.requests.find((r) => r.path === '/wd/hub/session' && r.method === 'POST')!.json;
    assert.equal(sent.desiredCapabilities.newCommandTimeout, 900);
  });

  it('refuses a device query over 255 characters before any session request', async () => {
    assert.equal(deviceQueryLengthError('x'.repeat(DEVICE_QUERY_MAX_LENGTH)), null);
    api.requests.length = 0;
    setAccessLevelOverrideForTests('cloud-admin');
    const { res, text } = await tools.call('start_inspection_session', { deviceQuery: "@os='android' and " + "@name='x' or ".repeat(30) + "@name='y'" });
    assert.equal(res.isError, true);
    assert.match(text, /Device query length restricted to 255 characters \(this one is \d+/);
    assert.equal(api.requests.some((r) => r.path === '/wd/hub/session'), false);
  });

  it('a client-side timeout names INSPECTION_SESSION_TIMEOUT_MS, skips the premature cleanup, and the report is swept later', async () => {
    process.env.INSPECTION_SESSION_TIMEOUT_MS = '100';
    try {
      setAccessLevelOverrideForTests('cloud-admin');
      api.requests.length = 0;
      const { res, text } = await tools.call('start_inspection_session', { deviceQuery: "@os='android' and @name='SLOW'" });
      assert.equal(res.isError, true);
      assert.match(text, /no answer from the platform within 0 s/);
      assert.match(text, /INSPECTION_SESSION_TIMEOUT_MS/);
      assert.match(text, /run cleanup_inspection_sessions afterwards/);
      assert.doesNotMatch(text, /find_available_device/);
      // Nothing exists on the platform yet, so the failed-start report lookup must not run now.
      assert.equal(api.requests.some((r) => r.path === '/reporter/api/tests/list'), false);

      // Later the platform finished the start: cleanup finds the report by test name and offers to delete it.
      sweepable = true;
      const preview = await tools.call('cleanup_inspection_sessions', {});
      assert.match(preview.text, /777/);
      assert.match(preview.text, /1 from timed-out starts/);
      const done = await tools.call('cleanup_inspection_sessions', { confirmDeletion: true });
      assert.equal(done.res.isError, undefined);
      assert.match(done.text, /777/);
    } finally {
      sweepable = false;
      delete process.env.INSPECTION_SESSION_TIMEOUT_MS;
    }
  });

  it('an emulator timeout says the boot may still fail, and a repeat of the same query is told not to retry unchanged', async () => {
    process.env.INSPECTION_SESSION_TIMEOUT_MS = '100';
    try {
      setAccessLevelOverrideForTests('cloud-admin');
      const deviceQuery = "@os='android' and @emulator='true' and @name='SLOW_EMU'";
      const first = await tools.call('start_inspection_session', { deviceQuery });
      assert.equal(first.res.isError, true);
      assert.match(first.text, /may also fail to boot/);
      assert.match(first.text, /list_virtual_device_templates/);
      assert.doesNotMatch(first.text, /timed out \d+ times/);
      assert.doesNotMatch(first.text, /find_available_device/, 'emulators are not listed by find_available_device');
      const second = await tools.call('start_inspection_session', { deviceQuery });
      assert.match(second.text, /^.*timed out 2 times in this session — do not retry it unchanged/);
    } finally {
      delete process.env.INSPECTION_SESSION_TIMEOUT_MS;
    }
  });

  it('the bracketed platform counts after "No available device" are said not to be the matching devices', () => {
    const note = platformCountsNote('No available device matching the query: @os=\'ios\' [Available: 5, In Use: 4]');
    assert.match(note, /NOT the devices that match this query/);
    assert.match(note, /find_available_device with the same filters/);
    assert.equal(platformCountsNote('No available device matching the query: @os=\'ios\''), '');
  });

  it("an emulator start the platform refuses points at the template catalog, never at real-device advice", async () => {
    setAccessLevelOverrideForTests('cloud-admin');
    const emulator = (marker: string) => `@os='android' and @emulator='true' and @model='pixel_4' and @name='${marker}'`;

    const noMatch = await tools.call('start_inspection_session', { deviceQuery: emulator('NO_MATCH') });
    assert.equal(noMatch.res.isError, true);
    assert.match(noMatch.text, /No available device matching the query/, "the platform's reason is kept");
    assert.match(noMatch.text, /list_virtual_device_templates/);
    assert.match(noMatch.text, /waited its whole 225 s/);
    assert.match(noMatch.text, /Do not repeat the query unchanged/);
    assert.doesNotMatch(noMatch.text, /run find_available_device|prefer a generic @os/);

    const bootFail = await tools.call('start_inspection_session', { deviceQuery: emulator('BOOT_FAIL') });
    assert.equal(bootFail.res.isError, true);
    assert.match(bootFail.text, /Failed to boot emulator/);
    assert.match(bootFail.text, /another OS version or model from list_virtual_device_templates, or use a real device/);
    assert.doesNotMatch(bootFail.text, /run find_available_device|prefer a generic @os|waited its whole/);

    const bare = await tools.call('start_inspection_session', { deviceQuery: emulator('BARE_500') });
    assert.match(bare.text, /HTTP 500\. For an emulator\/simulator: \(1\) check the query against list_virtual_device_templates/);
    assert.doesNotMatch(bare.text, /run find_available_device/);

    // A real-device query keeps the device-pool diagnostics.
    const real = await tools.call('start_inspection_session', { deviceQuery: "@os='android' and @name='NO_MATCH'" });
    assert.equal(real.res.isError, true);
    assert.match(real.text, /run find_available_device\(os: "android"\)/);
    assert.doesNotMatch(real.text, /list_virtual_device_templates/);
  });

  it('a build that needs a newer Android names both versions and says not to retry, never "busy" or "retry shortly"', async () => {
    setAccessLevelOverrideForTests('cloud-admin');
    const r = await tools.call('start_inspection_session', { deviceQuery: "@os='android' and @name='OLD_ANDROID'", app: 'cloud:com.example.bank/.Main' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /needs Android 15 \(SDK 35\) or newer; the device has Android 14 \(SDK 34\)/);
    assert.match(r.text, /osVersion "15"|@version>='15\.0'/);
    assert.match(r.text, /Do not retry on the same device/);
    assert.match(r.text, /cloud:com\.example\.bank\/\.Main installs the newest upload of com\.example\.bank/);
    assert.doesNotMatch(r.text, /busy|retry shortly|Diagnostics/);
  });
});

describe('start_inspection_session: which build is installed, and the Android it needs', () => {
  const shop = (id: number, releaseVersion: string, buildVersion: string, uniqueName: string | null, packageName = 'com.example.shop') =>
    ({ id, name: 'Shop', applicationName: 'Shop', packageName, osType: 'ANDROID', releaseVersion, buildVersion, uniqueName, createdAt: id, projectsInfo: [{ id: 1, name: 'Default' }] });
  const dataDirBefore = process.env.MCP_DATA_DIR;
  let dataFolder = '';
  beforeAll(() => { dataFolder = mkdtempSync(join(tmpdir(), 'dai-start-')); process.env.MCP_DATA_DIR = dataFolder; });
  afterAll(() => {
    if (dataDirBefore === undefined) delete process.env.MCP_DATA_DIR; else process.env.MCP_DATA_DIR = dataDirBefore;
    rmSync(dataFolder, { recursive: true, force: true });
  });
  afterEach(() => { gridProject = false; repoApps = null; clearIosMinForTests(); });

  it('Appium Grid: a version is turned into the unique name of the build that has it, and the answer says so', async () => {
    gridProject = true;
    repoApps = [shop(30, '3.0', '300', 'shop-3'), shop(20, '2.0', '200', 'shop-2')];
    const j = await start({ platform: 'android', app: 'cloud:com.example.shop/.Main', appReleaseVersion: '2.0' });
    assert.equal(lastCaps.app, 'cloud:uniqueName=shop-2');
    assert.equal(lastCaps.appPackage, 'com.example.shop');
    assert.equal(lastCaps.appActivity, '.Main');
    assert.equal(lastCaps['digitalai:appReleaseVersion'], undefined);
    assert.match(JSON.stringify(j.startNotes), /does not select a build by version.*cloud:uniqueName=shop-2/);
  });

  it('Appium Grid: a version no build has is refused before any session request, listing the versions', async () => {
    gridProject = true;
    repoApps = [shop(30, '3.0', '300', 'shop-3'), shop(20, '2.0', '200', 'shop-2')];
    setAccessLevelOverrideForTests('cloud-admin');
    const before = api.requests.filter((r) => r.path === '/wd/hub/session').length;
    const r = await tools.call('start_inspection_session', { platform: 'android', app: 'cloud:com.example.shop/.Main', appReleaseVersion: '9.9' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /No build of com\.example\.shop in this project has release version 9\.9/);
    assert.match(r.text, /3\.0 \(build 300\)/);
    assert.equal(api.requests.filter((x) => x.path === '/wd/hub/session').length, before);
  });

  it('the sample app by its package: a skipped newest build is not installed, the newest other one is named', async () => {
    const demo = (id: number, releaseVersion: string, buildVersion: string, uniqueName: string | null) =>
      ({ ...shop(id, releaseVersion, buildVersion, uniqueName, 'com.experitest.ExperiBank') });
    repoApps = [demo(50, '1.013', '1013', 'custom1'), demo(40, '1.3209', '3209', 'oldOne')];
    const j = await start({ platform: 'android', app: 'cloud:com.experitest.ExperiBank/.LoginActivity' });
    assert.equal(lastCaps.app, 'cloud:com.experitest.ExperiBank/.LoginActivity');
    assert.equal(lastCaps['digitalai:appReleaseVersion'], '1.3209');
    assert.equal(lastCaps['digitalai:appBuildVersion'], '3209');
    assert.match(JSON.stringify(j.startNotes), /custom.*1\.3209/);
    // Appium Grid: named by its unique name.
    gridProject = true;
    await start({ platform: 'android', app: 'cloud:com.experitest.ExperiBank/.LoginActivity' });
    assert.equal(lastCaps.app, 'cloud:uniqueName=oldOne');
    assert.equal(lastCaps['digitalai:appReleaseVersion'], undefined);
    // The caller's own version is their choice.
    gridProject = false;
    await start({ platform: 'android', app: 'cloud:com.experitest.ExperiBank/.LoginActivity', appReleaseVersion: '1.013' });
    assert.equal(lastCaps['digitalai:appReleaseVersion'], '1.013');
  });

  it('excludeSerials leaves phones out of the default query, after the learned minimums; a caller query is untouched', async () => {
    const { createInspectionSession } = await import('../src/api/webdriver.js');
    setAccessLevelOverrideForTests('cloud-admin');
    const s = await createInspectionSession({ platform: 'android', excludeSerials: ["BA'D1"] });
    handles.push(s.handle);
    assert.match(String(lastCaps['digitalai:deviceQuery']), /^@os='android' and @category='PHONE'.* and @serialnumber!='BAD1'$/);
    const t = await createInspectionSession({ platform: 'android', deviceQuery: "@os='android'", excludeSerials: ['BAD1'] });
    handles.push(t.handle);
    assert.equal(lastCaps['digitalai:deviceQuery'], "@os='android'");
  });

  it('Appium Grid: a version no build has is refused before a busy pinned device is looked at', async () => {
    gridProject = true;
    deviceCategory = 'PHONE'; // the device list answers: Pixel 7 US-1 is In Use
    repoApps = [shop(30, '3.0', '300', 'shop-3'), shop(20, '2.0', '200', 'shop-2')];
    setAccessLevelOverrideForTests('cloud-admin');
    try {
      const r = await tools.call('start_inspection_session', { platform: 'android', device: 'Pixel 7 US-1', app: 'cloud:com.example.shop/.Main', appReleaseVersion: '9.9' });
      assert.equal(r.res.isError, true);
      assert.match(r.text, /No build of com\.example\.shop in this project has release version 9\.9/);
      assert.doesNotMatch(r.text, /In Use/);
    } finally {
      deviceCategory = null;
    }
  });

  it('Appium Server: the version capabilities are sent as before and the repository is not read', async () => {
    repoApps = [shop(30, '3.0', '300', 'shop-3'), shop(20, '2.0', '200', 'shop-2')];
    const before = api.requests.filter((r) => r.path === '/api/v1/applications').length;
    const j = await start({ platform: 'android', app: 'cloud:com.example.shop/.Main', appReleaseVersion: '2.0', appBuildVersion: '200' });
    assert.equal(lastCaps.app, 'cloud:com.example.shop/.Main');
    assert.equal(lastCaps['digitalai:appReleaseVersion'], '2.0');
    assert.equal(lastCaps['digitalai:appBuildVersion'], '200');
    assert.equal(j.startNotes, undefined);
    assert.equal(api.requests.filter((r) => r.path === '/api/v1/applications').length, before);
  });

  it('a failed start teaches what the build needs: the next default query asks for it and says so', async () => {
    repoApps = [shop(41, '2.0', '2', 'needs15-new', 'com.example.needs15'), shop(40, '1.0', '1', 'needs15-old', 'com.example.needs15')];
    setAccessLevelOverrideForTests('cloud-admin');
    const first = await tools.call('start_inspection_session', { platform: 'android', app: 'cloud:com.example.needs15/.Main' });
    assert.equal(first.res.isError, true);
    assert.match(first.text, /needs Android 15 \(SDK 35\) or newer/);
    assert.match(first.text, /resets this phone, so it is refused \(Cleanup\) for a minute or two/);
    // The same call again: the default query now asks for Android 15, so the start works.
    const j = await start({ platform: 'android', app: 'cloud:com.example.needs15/.Main' });
    assert.match(String(lastCaps['digitalai:deviceQuery']), /@category='PHONE' and @version>='15\.0'/);
    assert.match(JSON.stringify(j.startNotes), /default device query asks for @version>='15\.0'.*learned from a failed install/);
  });

  it("the requirement belongs to the build: the caller's own query and another build are left alone", async () => {
    repoApps = [shop(41, '2.0', '2', 'needs15-new', 'com.example.needs15'), shop(40, '1.0', '1', 'needs15-old', 'com.example.needs15')];
    // An explicit query is the caller's choice, even when the build's requirement is known.
    setAccessLevelOverrideForTests('cloud-admin');
    const own = await tools.call('start_inspection_session', { platform: 'android', app: 'cloud:com.example.needs15/.Main', deviceQuery: "@os='android' and @name='Any'" });
    assert.equal(own.res.isError, true);
    assert.equal(lastCaps['digitalai:deviceQuery'], "@os='android' and @name='Any'");
    // A newer upload under the same package is another build: nothing is known about it, so nothing is narrowed.
    repoApps = [shop(42, '3.0', '3', 'needs15-newest', 'com.example.needs15'), ...repoApps];
    await tools.call('start_inspection_session', { platform: 'android', app: 'cloud:com.example.needs15/.Main' });
    assert.doesNotMatch(String(lastCaps['digitalai:deviceQuery']), /@version/);
  });

  it('an iPhone below the iOS the session needs: both versions and the query, no "retry shortly"; the next default start skips such phones', async () => {
    setAccessLevelOverrideForTests('cloud-admin');
    const r = await tools.call('start_inspection_session', { platform: 'ios', testName: 'old iPhone' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /This iPhone runs iOS 16\.5; the Appium version of this session needs iOS 17\.0 or newer/);
    assert.match(r.text, /@version>='17\.0'/);
    assert.match(r.text, /Do not retry unchanged/);
    assert.doesNotMatch(r.text, /retry shortly|Diagnostics|busy/);
    const j = await start({ platform: 'ios', testName: 'old iPhone' });
    assert.match(String(lastCaps['digitalai:deviceQuery']), /@os='iOS' and @category='PHONE' and @version>='17\.0'/);
    assert.match(JSON.stringify(j.startNotes), /a start on \d{4}-\d{2}-\d{2} was refused on an older iPhone/);
  });
});
