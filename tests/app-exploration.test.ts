import { describe, it, assert } from 'vitest';
import { loginParts, parseScreen, screenSignature, classifyTap, isLoading, hasWords, candidateTaps, locatorFor, startShownById } from '../src/utils/app-exploration.js';
import type { ScreenElement } from '../src/utils/app-exploration.js';

// Page sources shaped like three different customer apps (none is the sample app): rules that fit one app only fail here.

const shopHome = (feedText: string, balance: string) => `<?xml version="1.0"?><hierarchy>
<android.widget.FrameLayout class="android.widget.FrameLayout" bounds="[0,0][1080,2340]" clickable="false" enabled="true">
  <android.widget.TextView class="android.widget.TextView" resource-id="com.acme.shop:id/balance" text="${balance}" bounds="[40,120][600,200]" clickable="false" enabled="true"/>
  <androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" resource-id="com.acme.shop:id/feed" bounds="[0,220][1080,2000]" clickable="false" enabled="true">
    <android.widget.LinearLayout class="android.widget.LinearLayout" resource-id="com.acme.shop:id/product_row" bounds="[0,220][1080,420]" clickable="true" enabled="true">
      <android.widget.TextView class="android.widget.TextView" resource-id="com.acme.shop:id/title" text="${feedText}" bounds="[40,240][800,300]" clickable="false" enabled="true"/>
    </android.widget.LinearLayout>
    <android.widget.LinearLayout class="android.widget.LinearLayout" resource-id="com.acme.shop:id/product_row" bounds="[0,420][1080,620]" clickable="true" enabled="true">
      <android.widget.TextView class="android.widget.TextView" resource-id="com.acme.shop:id/title" text="Shoes" bounds="[40,440][800,500]" clickable="false" enabled="true"/>
    </android.widget.LinearLayout>
    <android.widget.LinearLayout class="android.widget.LinearLayout" resource-id="com.acme.shop:id/product_row" bounds="[0,620][1080,820]" clickable="true" enabled="true">
      <android.widget.TextView class="android.widget.TextView" resource-id="com.acme.shop:id/title" text="Hats" bounds="[40,640][800,700]" clickable="false" enabled="true"/>
    </android.widget.LinearLayout>
  </androidx.recyclerview.widget.RecyclerView>
  <android.widget.Button class="android.widget.Button" resource-id="com.acme.shop:id/pay" text="Pay now" bounds="[40,2020][1040,2120]" clickable="true" enabled="true"/>
  <android.widget.ImageButton class="android.widget.ImageButton" resource-id="com.acme.shop:id/fab" bounds="[900,1800][1040,1940]" clickable="true" enabled="true"/>
  <com.google.android.material.bottomnavigation.BottomNavigationView class="com.google.android.material.bottomnavigation.BottomNavigationView" bounds="[0,2140][1080,2340]" clickable="false" enabled="true">
    <android.widget.FrameLayout class="android.widget.FrameLayout" content-desc="Home" bounds="[0,2140][360,2340]" clickable="true" enabled="true"/>
    <android.widget.FrameLayout class="android.widget.FrameLayout" content-desc="Orders" bounds="[360,2140][720,2340]" clickable="true" enabled="true"/>
    <android.widget.FrameLayout class="android.widget.FrameLayout" content-desc="Account" bounds="[720,2140][1080,2340]" clickable="true" enabled="true"/>
  </com.google.android.material.bottomnavigation.BottomNavigationView>
</android.widget.FrameLayout></hierarchy>`;

const loginForm = `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" bounds="[0,0][1080,2340]" clickable="false" enabled="true">
  <android.widget.EditText class="android.widget.EditText" resource-id="org.example.bank:id/user" text="" bounds="[40,600][1040,700]" clickable="true" enabled="true"/>
  <android.widget.EditText class="android.widget.EditText" resource-id="org.example.bank:id/pin" text="" bounds="[40,720][1040,820]" clickable="true" enabled="true"/>
  <android.widget.Button class="android.widget.Button" resource-id="org.example.bank:id/signin" text="Sign in" bounds="[40,860][1040,960]" clickable="true" enabled="true"/>
  <android.widget.Switch class="android.widget.Switch" resource-id="org.example.bank:id/remember" text="Remember me" checkable="true" bounds="[40,980][1040,1060]" clickable="true" enabled="true"/>
  <android.widget.TextView class="android.widget.TextView" text="Help" bounds="[40,1100][300,1160]" clickable="true" enabled="true"/>
</android.widget.FrameLayout></hierarchy>`;

const iosSettings = (title: string) => `<?xml version="1.0" encoding="UTF-8"?><AppiumAUT>
<XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Notes Pro" label="Notes Pro" enabled="true" visible="true" x="0" y="0" width="390" height="844">
  <XCUIElementTypeNavigationBar type="XCUIElementTypeNavigationBar" name="${title}" enabled="true" visible="true" x="0" y="47" width="390" height="44">
    <XCUIElementTypeButton type="XCUIElementTypeButton" name="Back" label="Back" enabled="true" visible="true" x="0" y="47" width="80" height="44"/>
    <XCUIElementTypeStaticText type="XCUIElementTypeStaticText" name="${title}" label="${title}" enabled="true" visible="true" x="150" y="58" width="90" height="22"/>
  </XCUIElementTypeNavigationBar>
  <XCUIElementTypeTable type="XCUIElementTypeTable" enabled="true" visible="true" x="0" y="91" width="390" height="700">
    <XCUIElementTypeCell type="XCUIElementTypeCell" name="folder_cell" label="Work" enabled="true" visible="true" x="0" y="91" width="390" height="44"/>
    <XCUIElementTypeCell type="XCUIElementTypeCell" name="folder_cell" label="Personal" enabled="true" visible="true" x="0" y="135" width="390" height="44"/>
    <XCUIElementTypeSwitch type="XCUIElementTypeSwitch" name="sync" label="iCloud sync" value="1" enabled="true" visible="true" x="300" y="180" width="51" height="31"/>
  </XCUIElementTypeTable>
  <XCUIElementTypeButton type="XCUIElementTypeButton" name="Delete All" label="Delete All" enabled="true" visible="true" x="20" y="790" width="350" height="44"/>
  <XCUIElementTypeTabBar type="XCUIElementTypeTabBar" enabled="true" visible="true" x="0" y="795" width="390" height="49">
    <XCUIElementTypeButton type="XCUIElementTypeButton" name="Notes" label="Notes" enabled="true" visible="true" x="0" y="795" width="195" height="49"/>
    <XCUIElementTypeButton type="XCUIElementTypeButton" name="Search" label="Search" enabled="true" visible="true" x="195" y="795" width="195" height="49"/>
  </XCUIElementTypeTabBar>
  <XCUIElementTypeButton type="XCUIElementTypeButton" name="hidden" label="Hidden" enabled="true" visible="false" x="0" y="0" width="1" height="1"/>
</XCUIElementTypeApplication></AppiumAUT>`;

describe('screenSignature: the same screen whatever its content, different screens apart', () => {
  it('a feed, a balance or row text that changes per visit does not create a new screen', () => {
    const a = screenSignature(parseScreen(shopHome('Jacket', '$120.00'), 'android'), '.HomeActivity');
    const b = screenSignature(parseScreen(shopHome('Umbrella', '$95.10'), 'android'), '.HomeActivity');
    assert.equal(a, b);
  });
  it('different screens differ: another activity, another layout, another iOS navigation title', () => {
    const home = parseScreen(shopHome('Jacket', '$1'), 'android');
    assert.notEqual(screenSignature(home, '.HomeActivity'), screenSignature(home, '.OrdersActivity'));
    assert.notEqual(screenSignature(home, '.MainActivity'), screenSignature(parseScreen(loginForm, 'android'), '.MainActivity'));
    assert.notEqual(screenSignature(parseScreen(iosSettings('Folders'), 'ios')), screenSignature(parseScreen(iosSettings('Settings'), 'ios')));
  });
  it('rows of one list template count once: three rows and two rows give the same screen', () => {
    const three = shopHome('A', '1');
    const two = three.replace(/<android\.widget\.LinearLayout[^>]*bounds="\[0,620\]\[1080,820\]"[\s\S]*?<\/android\.widget\.LinearLayout>/, '');
    assert.equal(screenSignature(parseScreen(three, 'android'), '.Home'), screenSignature(parseScreen(two, 'android'), '.Home'));
  });
  it('the iOS on-screen keyboard is not part of the screen, and its keys are not controls', () => {
    const page = (kb: string) =>
      `<XCUIElementTypeApplication type="XCUIElementTypeApplication" name="App" visible="true"><XCUIElementTypeWindow type="XCUIElementTypeWindow" visible="true">` +
      `<XCUIElementTypeTextField type="XCUIElementTypeTextField" name="guideName" visible="true" enabled="true" x="20" y="100" width="300" height="40"/>` +
      `<XCUIElementTypeButton type="XCUIElementTypeButton" name="Create" label="Create" visible="true" enabled="true" x="20" y="160" width="100" height="40"/>` +
      kb + `</XCUIElementTypeWindow></XCUIElementTypeApplication>`;
    const keyboard =
      `<XCUIElementTypeKeyboard type="XCUIElementTypeKeyboard" visible="true" x="0" y="500" width="390" height="300">` +
      `<XCUIElementTypeKey type="XCUIElementTypeKey" name="q" label="q" visible="true" x="0" y="510" width="39" height="40"/>` +
      `<XCUIElementTypeButton type="XCUIElementTypeButton" name="Next keyboard" label="Next keyboard" visible="true" x="0" y="700" width="40" height="40"/>` +
      `</XCUIElementTypeKeyboard>`;
    const without = parseScreen(page(''), 'ios');
    const withKb = parseScreen(page(keyboard), 'ios');
    assert.equal(screenSignature(withKb), screenSignature(without));
    assert.notOk(withKb.some((e) => e.id === 'Next keyboard' || e.id === 'q'));
    // iOS 18 draws the dock (emoji, dictation) OUTSIDE the Keyboard element: Apple Maps listed "Emoji" and "Dictate" as
    // routes. Anything starting at or below the keyboard's top edge is the keyboard's.
    const dock =
      `<XCUIElementTypeOther type="XCUIElementTypeOther" visible="true" x="0" y="760" width="390" height="84">` +
      `<XCUIElementTypeButton type="XCUIElementTypeButton" name="Emoji" label="Emoji" visible="true" enabled="true" x="10" y="780" width="40" height="40"/>` +
      `<XCUIElementTypeButton type="XCUIElementTypeButton" name="dictation" label="Dictate" visible="true" enabled="true" x="340" y="780" width="40" height="40"/>` +
      `</XCUIElementTypeOther>`;
    const withDock = parseScreen(page(keyboard + dock), 'ios');
    assert.notOk(withDock.some((e) => /Emoji|dictation/.test(e.id ?? '')));
    assert.equal(screenSignature(withDock), screenSignature(without));
    assert.ok(withDock.some((e) => e.id === 'Create'), 'controls above the keyboard stay');
    // Without a keyboard, a button at the bottom of the screen is the app's.
    assert.ok(parseScreen(page(dock), 'ios').some((e) => e.id === 'Emoji'));
  });
});

describe('classifyTap: an allow-list of navigation, never a guess', () => {
  const byId = (els: ReturnType<typeof parseScreen>, id: string) => els.find((e) => e.id === id || e.description === id || e.text === id)!;
  it('Android: tabs and list rows are navigation; Pay, an icon-only button, a switch and text fields are not tapped', () => {
    const els = parseScreen(shopHome('Jacket', '$1'), 'android');
    assert.equal(classifyTap(byId(els, 'Orders')).kind, 'navigation');
    assert.equal(classifyTap(byId(els, 'com.acme.shop:id/product_row')).kind, 'navigation');
    assert.equal(classifyTap(byId(els, 'com.acme.shop:id/pay')).kind, 'action');
    assert.match(classifyTap(byId(els, 'com.acme.shop:id/fab')).reason, /icon-only/);
    const login = parseScreen(loginForm, 'android');
    assert.equal(classifyTap(byId(login, 'org.example.bank:id/user')).kind, 'input');
    assert.equal(classifyTap(byId(login, 'org.example.bank:id/remember')).kind, 'action');
    assert.equal(classifyTap(byId(login, 'org.example.bank:id/signin')).kind, 'action', 'a sign-in button is a write path (accounts), never navigation');
    assert.equal(classifyTap(byId(login, 'Help')).kind, 'navigation', 'a whole-label navigation word');
  });
  it('iOS: tab buttons, cells and the navigation bar’s Back are navigation; Delete All and a switch are not; invisible elements are ignored', () => {
    const els = parseScreen(iosSettings('Folders'), 'ios');
    assert.equal(classifyTap(byId(els, 'Search')).kind, 'navigation');
    assert.equal(classifyTap(byId(els, 'folder_cell')).kind, 'navigation');
    assert.equal(classifyTap(byId(els, 'Back')).kind, 'navigation');
    assert.equal(classifyTap(byId(els, 'Delete All')).kind, 'destructive');
    assert.equal(classifyTap(byId(els, 'sync')).kind, 'action');
    assert.equal(els.some((e) => e.id === 'hidden'), false);
  });
});

describe('drop-downs are picked, never typed', () => {
  // Compose's drop-down: a clickable EditText showing the value, its caption and a Spinner inside; a plain text field has none.
  const node = (cls: string, a: string, inner = '') => `<${cls} class="${cls}" ${a}>${inner}</${cls}>`;
  const billPay = `<hierarchy>${node('android.widget.ScrollView', 'clickable="false" bounds="[0,0][1080,2340]"', [
    node('android.widget.TextView', 'text="Bill Pay" clickable="false" bounds="[45,299][249,371]"'),
    node('android.widget.EditText', 'text="Electric Company" clickable="true" bounds="[45,416][1035,597]"',
      node('android.widget.TextView', 'text="Payee" clickable="false" bounds="[90,417][189,462]"') + node('android.widget.Spinner', 'text="" clickable="true" bounds="[900,451][1000,586]"')),
    node('android.widget.ImageView', 'text="" package="com.android.systemui" resource-id="com.android.systemui:id/recent_apps" clickable="true" bounds="[700,2210][900,2340]"'),
    node('android.widget.EditText', 'text="" clickable="true" bounds="[45,868][1035,1049]"', node('android.widget.TextView', 'text="Amount" clickable="false" bounds="[90,869][250,910]"')),
    node('android.widget.Spinner', 'text="" resource-id="com.acme:id/when" clickable="true" bounds="[45,1100][1035,1200]"', node('android.widget.TextView', 'text="Today" clickable="false" bounds="[90,1110][250,1190]"')),
  ].join(''))}</hierarchy>`;
  it('a field with a Spinner inside, and a Spinner itself, are drop-downs with their caption; a plain field stays a text field', () => {
    const els = parseScreen(billPay, 'android');
    const payee = els.find((e) => e.text === 'Electric Company')!;
    assert.equal(payee.choice, true);
    assert.equal(payee.caption, 'Payee');
    assert.equal(classifyTap(payee).kind, 'choice');
    assert.equal(classifyTap(payee, true).kind, 'choice', 'write paths do not make a drop-down something to type into');
    const amount = els.find((e) => e.type === 'android.widget.EditText' && !e.text)!;
    assert.equal(amount.choice, undefined);
    assert.equal(classifyTap(amount).kind, 'input');
    assert.equal(amount.caption, 'Amount');
    assert.equal(classifyTap(els.find((e) => e.id === 'com.acme:id/when')!).kind, 'choice');
    assert.equal(els.filter((e) => e.choice).length, 2, 'the arrow inside a drop-down is part of it, not a second one');
    // The Appium Grid's tree holds the phone's navigation bar: never the app's, never a route.
    assert.equal(els.some((e) => e.id?.includes('recent_apps')), false);
    assert.equal(parseScreen(billPay, 'android', { keepSystemUi: true }).some((e) => e.id?.includes('recent_apps')), true, 'kept when the system UI is in front (its dialog)');
    // Another app's overlay (Samsung's edge panel handle) is left out while the app is in front; Android's own dialogs stay.
    const overlay = billPay.replace('</hierarchy>', '<android.widget.FrameLayout class="android.widget.FrameLayout" package="com.samsung.android.app.cocktailbarservice" content-desc="Edge panels" clickable="true" bounds="[1060,600][1080,900]"></android.widget.FrameLayout><android.widget.Button class="android.widget.Button" package="android" text="Close app" clickable="true" bounds="[100,1000][900,1100]"></android.widget.Button></hierarchy>');
    const own = parseScreen(overlay, 'android', { appPackage: 'com.acme' });
    assert.equal(own.some((e) => e.description === 'Edge panels'), false);
    assert.equal(own.some((e) => e.text === 'Close app'), true);
    assert.equal(parseScreen(overlay, 'android').some((e) => e.description === 'Edge panels'), true, 'kept when the app in front is not known');
  });
  it('a form flow lists its drop-downs apart from the fields to type, with the options the crawl read', async () => {
    const { proposeFlows } = await import('../src/utils/exploration-flows.js');
    const x = (v: string) => ({ using: 'xpath' as const, value: v });
    const m = {
      app: { platform: 'android', appId: 'com.acme.bank' }, device: { name: 'P', os: 'Android', version: '14' }, startedAt: '', stoppedBecause: '', taps: 1, notes: [],
      screens: [{ signature: 's', title: 'Bill Pay', foreground: null, path: [{ label: 'Bill Pay', locator: x("//*[@text='Bill Pay']") }], elements: 9, assertable: [], navigation: [],
        notVisited: [
          { label: 'Electric Company', field: 'Payee', kind: 'choice', reason: '', locator: x("(//*[contains(@class,'EditText')])[1]"), options: ['Electric Company', 'Water Utility'] },
          { label: 'Amount', kind: 'input', reason: '', locator: x("(//*[contains(@class,'EditText')])[2]") },
          { label: 'Pay Bill', kind: 'unknown', reason: '', locator: x("//*[@text='Pay Bill']") },
        ] }],
    };
    const form = proposeFlows(m as never).find((f) => f.kind === 'form')!;
    assert.deepEqual(form.needsData, ['Amount']);
    assert.deepEqual(form.choices, [{ field: 'Payee', shown: 'Electric Company', options: ['Electric Company', 'Water Utility'] }]);
    const { codegenInput } = await import('../src/utils/exploration-flows.js');
    const ci = codegenInput(m as never, [form.id]);
    assert.deepEqual(ci.skipped, []);
    assert.equal(ci.flows[0].choices?.[0].label, 'Payee');
    assert.equal(ci.flows[0].fields?.[0].locator.value, "(//*[contains(@class,'EditText')])[2]");
  });
});

describe('candidateTaps: what the crawler visits and what it only records', () => {
  it('collapses the rows of one list template and records the rest as unvisited with a reason', () => {
    const { taps, unvisited } = candidateTaps(parseScreen(shopHome('Jacket', '$1'), 'android'));
    const rows = taps.filter((t) => t.element.inList);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].collapsed, 2);
    assert.deepEqual(taps.filter((t) => t.element.inNavigation === 'tabs').map((t) => t.element.description), ['Home', 'Orders', 'Account']);
    assert.ok(unvisited.some((u) => u.element.id === 'com.acme.shop:id/pay' && u.kind === 'action'));
    assert.ok(unvisited.some((u) => u.element.id === 'com.acme.shop:id/fab'));
  });
});

import { beforeAll, afterAll } from 'vitest';
import { startStubApi, connectTools, accountInfo, type StubApi, type ToolClient } from './helpers/offline.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerExplorationTools } from '../src/tools/exploration-tools.js';

describe('start_app_exploration: the user\u2019s app, its version and its OS first; never a stand-in', () => {
  let stub: StubApi;
  let t: ToolClient;
  beforeAll(async () => {
    stub = await startStubApi((req) => {
      if (req.path === '/api/v1/applications/7') return { id: 7, name: 'Shop', packageName: 'com.acme.shop', mainActivity: '.Main', releaseVersion: '4.2.0', osType: 'ANDROID' };
      if (req.path.startsWith('/api/v1/applications/')) return { __status: 404 } as never;
      return undefined;
    });
    t = await connectTools(registerExplorationTools);
  });
  afterAll(async () => { await t.close(); await stub.close(); });

  it('refuses without an app, without a version for a bare package, and for an iOS request on an Android record', async () => {
    let r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /Ask the user for their app, its version and its OS/);
    r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', packageName: 'com.acme.shop' });
    assert.match(r.text, /appVersion is required/);
    r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'ios', appId: 7 });
    assert.match(r.text, /has no iOS bundle id/);
  });

  it('a test login is read from environment variables named by the caller; a missing one is refused without asking for the password', async () => {
    delete process.env.NO_SUCH_USER_VAR;
    const r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', appId: 7, loginUserEnv: 'NO_SUCH_USER_VAR', loginPasswordEnv: 'NO_SUCH_PASS_VAR' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /never ask for the password in the chat/i);
    assert.match(r.text, /NO_SUCH_USER_VAR, NO_SUCH_PASS_VAR\./, 'names the variables that are missing');
    assert.match(r.text, /app-login <name>/, 'points to the saved-login route');
    assert.notMatch(r.text, /setx/);
  });

  it('a login variable is never the server’s own credential or setting, nor one named as a key, token or secret', async () => {
    const { loginEnvRefusal } = await import('../src/utils/app-logins.js');
    for (const name of ['DIGITAL_AI_ACCESS_KEY', 'DIGITAL_AI_BASE_URL', 'DAI_PROFILE_QA_KEY', 'MCP_REPORT_DIR', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NPM_TOKEN', 'API_KEY']) {
      assert.match(loginEnvRefusal('loginUserEnv', name) ?? '', /cannot be used/, name);
    }
    for (const name of ['MYAPP_TEST_USER', 'MYAPP_TEST_PASSWORD', 'BANK_LOGIN', 'KEYCLOAK_USER', 'MONKEY_PASSWORD']) assert.equal(loginEnvRefusal('loginUserEnv', name), undefined, name);
    // Through the tool: refused before anything is read or started, and the value never appears.
    process.env.EXPLORE_OK_PASS = 'pw';
    try {
      const r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', appId: 7, loginUserEnv: 'DIGITAL_AI_ACCESS_KEY', loginPasswordEnv: 'EXPLORE_OK_PASS' });
      assert.equal(r.res.isError, true);
      assert.match(r.text, /loginUserEnv "DIGITAL_AI_ACCESS_KEY" cannot be used: it holds this server's own credentials or settings/);
      assert.match(r.text, /testLogin/);
      if (process.env.DIGITAL_AI_ACCESS_KEY) assert.ok(!r.text.includes(process.env.DIGITAL_AI_ACCESS_KEY));
    } finally { delete process.env.EXPLORE_OK_PASS; }
  });

  it('testLogin: an unsaved name is refused with the command that saves it; not together with the env names', async () => {
    let r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', appId: 7, testLogin: 'daibank' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /app-login daibank|credential store is switched off/);
    r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', appId: 7, testLogin: 'daibank', loginUserEnv: 'A' });
    assert.match(r.text, /not both/);
  });

  it('without allowWritePaths: the app and login are checked first, then the question comes back, nothing started', async () => {
    let r = await t.call('start_app_exploration', { platform: 'android', appId: 7, testLogin: 'nosuch' });
    assert.equal(r.res.isError, true, 'a missing login is named before the write-paths question');
    assert.match(r.text, /app-login nosuch|credential store is switched off/);
    process.env.EXPLORE_Q_USER = 'qa-user-88'; process.env.EXPLORE_Q_PASS = 'q-Pass!';
    try {
      r = await t.call('start_app_exploration', { platform: 'android', appId: 7, loginUserEnv: 'EXPLORE_Q_USER', loginPasswordEnv: 'EXPLORE_Q_PASS', outputFormat: 'json' });
      assert.notEqual(r.res.isError, true, r.text);
      const j = JSON.parse(r.text);
      assert.equal(j.status, 'needs_answer');
      assert.equal(j.jobId, undefined, 'no job, no device');
      assert.notMatch(r.text, /qa-user-88|q-Pass!/);
      // 3.0: without mode the same message also asks guided or automatic.
      r = await t.call('start_app_exploration', { platform: 'android', appId: 7, loginUserEnv: 'EXPLORE_Q_USER', loginPasswordEnv: 'EXPLORE_Q_PASS' });
      assert.match(r.text, /in ONE message: 1\) GUIDED or AUTOMATIC\?[\s\S]*start_inspection_session[\s\S]*2\) If automatic:[\s\S]*allowWritePaths = their answer, or start_inspection_session if they chose guided/);
      // The request already said "map the app": only the write-path question.
      r = await t.call('start_app_exploration', { platform: 'android', appId: 7, loginUserEnv: 'EXPLORE_Q_USER', loginPasswordEnv: 'EXPLORE_Q_PASS', mode: 'automatic' });
      assert.match(r.text, /ask the user ONE question[\s\S]*allowWritePaths = their answer\./);
      assert.notMatch(r.text, /GUIDED or AUTOMATIC/);
      // Guided: nothing starts; the guided tool is named.
      r = await t.call('start_app_exploration', { platform: 'android', appId: 7, mode: 'guided', outputFormat: 'json' });
      assert.equal(JSON.parse(r.text).status, 'use_inspection');
    } finally { delete process.env.EXPLORE_Q_USER; delete process.env.EXPLORE_Q_PASS; }
  });

  it('the start answer never contains the test login’s values, only where they come from', async () => {
    process.env.EXPLORE_T_USER = 'qa-user-77'; process.env.EXPLORE_T_PASS = 's3cret-Pass!';
    try {
      const r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', appId: 7, loginUserEnv: 'EXPLORE_T_USER', loginPasswordEnv: 'EXPLORE_T_PASS', outputFormat: 'json' });
      assert.notEqual(r.res.isError, true, r.text);
      assert.notMatch(r.text, /qa-user-77|s3cret-Pass!/);
      assert.match(r.text, /from EXPLORE_T_USER \/ EXPLORE_T_PASS/);
      const id = JSON.parse(r.text).jobId as string;
      await t.call('app_map_status', { jobId: id, cancel: true });
    } finally { delete process.env.EXPLORE_T_USER; delete process.env.EXPLORE_T_PASS; }
  });

  it('an unknown job id is an error', async () => {
    const r = await t.call('app_map_status', { jobId: 'explore-none' });
    assert.equal(r.res.isError, true);
  });
});

describe('the write-paths setting and destructive actions', () => {
  // A Compose-style screen: tappable containers whose words are in child texts, no tab bar, no list widget.
  const compose = `<hierarchy><android.view.View class="android.view.View" bounds="[0,0][1080,2340]" clickable="false" enabled="true">
    <android.view.View class="android.view.View" bounds="[40,400][1040,520]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" text="History" bounds="[60,420][400,500]" clickable="false" enabled="true"/></android.view.View>
    <android.view.View class="android.view.View" bounds="[40,540][1040,660]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" text="Transfer" bounds="[60,560][400,640]" clickable="false" enabled="true"/></android.view.View>
    <android.view.View class="android.view.View" bounds="[40,680][1040,800]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" text="Close Account" bounds="[60,700][500,780]" clickable="false" enabled="true"/></android.view.View>
    <android.view.View class="android.view.View" bounds="[40,820][1040,940]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" text="Log Out" bounds="[60,840][400,920]" clickable="false" enabled="true"/></android.view.View>
  </android.view.View></hierarchy>`;
  const els = parseScreen(compose, 'android');
  const byWords = (w: string) => els.find((e) => e.innerText === w)!;

  it('a tappable container takes its words from its child text, and gets a locator from them', () => {
    assert.equal(byWords('History').clickable, true);
    assert.equal(locatorFor(byWords('History'), 'android')?.value, "//*[@clickable='true'][.//*[@text='History' or @content-desc='History']]");
    // A bare resource-id (Compose testTag): Appium's "id" does not find it, an attribute xpath does.
    const tagEl = { ...byWords('History'), id: 'login.username' };
    assert.deepEqual(locatorFor(tagEl, 'android'), { using: 'xpath', value: "//*[@resource-id='login.username']" });
    assert.deepEqual(locatorFor({ ...tagEl, id: 'com.acme:id/user' }, 'android'), { using: 'id', value: 'com.acme:id/user' });
  });
  it('without write paths only navigation is tapped; unknown buttons and write paths are recorded', () => {
    const { taps, unvisited } = candidateTaps(els, false);
    assert.deepEqual(taps.map((t) => t.element.innerText), []);
    assert.deepEqual(unvisited.map((u) => [u.element.innerText, u.kind]), [['History', 'unknown'], ['Transfer', 'action'], ['Close Account', 'destructive'], ['Log Out', 'destructive']]);
  });
  it('with write paths allowed, unknown buttons and write paths are tapped; destructive ones never are', () => {
    const { taps, unvisited } = candidateTaps(els, true);
    assert.deepEqual(taps.map((t) => t.element.innerText), ['History', 'Transfer']);
    assert.deepEqual(unvisited.map((u) => [u.element.innerText, u.kind]), [['Close Account', 'destructive'], ['Log Out', 'destructive']]);
    assert.match(unvisited[0].reason, /needs the user.s confirmation each time/);
  });
});

describe('read-only navigation by wording, and loaders', () => {
  const screen = (inner: string) => parseScreen(`<hierarchy><android.view.View class="android.view.View" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.view.View></hierarchy>`, 'android');
  const card = (t: string) => `<android.view.View class="android.view.View" bounds="[40,400][1040,520]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" text="${t}" bounds="[60,420][400,500]" clickable="false" enabled="true"/></android.view.View>`;

  it('a card that says it opens something to view is navigation even read-only; a write word still wins', () => {
    assert.equal(classifyTap(screen(card('Checking Tap to view history $1,000.00')).find((e) => e.clickable)!, false).kind, 'navigation');
    assert.equal(classifyTap(screen(card('View statements')).find((e) => e.clickable)!, false).kind, 'navigation');
    assert.equal(classifyTap(screen(card('Tap to pay now')).find((e) => e.clickable)!, false).kind, 'action');
    assert.equal(classifyTap(screen(card('Tap to view and delete')).find((e) => e.clickable)!, true).kind, 'destructive');
  });

  it('a progress bar or a loading text means the screen has not settled; a drop-down is not a loader', () => {
    assert.equal(isLoading(screen('<android.widget.ProgressBar class="android.widget.ProgressBar" bounds="[500,1100][580,1180]" clickable="false" enabled="true"/>')), true);
    assert.equal(isLoading(screen('<android.widget.TextView class="android.widget.TextView" text="Loading accounts…" bounds="[60,420][400,500]" clickable="false" enabled="true"/>')), true);
    assert.equal(isLoading(screen('<android.widget.Spinner class="android.widget.Spinner" bounds="[60,420][400,500]" clickable="true" enabled="true"/>')), false);
    assert.equal(isLoading(screen(card('Checking'))), false);
  });

  it('a row that shows a name and an amount opens what it shows, read-only too; write, destructive and store words still win', () => {
    // Compose draws the card's words as child texts: the name, a masked number, a caption and the amount.
    const account = (...parts: string[]) => `<android.view.View class="android.view.View" bounds="[40,400][1040,620]" clickable="true" enabled="true">${parts.map((p, i) => `<android.widget.TextView class="android.widget.TextView" text="${p}" bounds="[60,${420 + i * 40}][900,${450 + i * 40}]" clickable="false" enabled="true"/>`).join('')}</android.view.View>`;
    const tap = (xml: string) => classifyTap(screen(xml).find((e) => e.clickable)!, false);
    assert.equal(tap(account('Checking', '••0954', 'Available', '$1,000.00')).kind, 'navigation');
    assert.equal(tap(account('Savings', 'Balance', '5.012,50 €')).kind, 'navigation');
    assert.equal(tap(account('Pay card', '$412.37')).kind, 'action', 'a write word wins');
    assert.equal(tap(account('Remove account', '$1,000.00')).kind, 'destructive');
    assert.equal(tap(account('$1,264.57')).kind, 'destructive', 'a bare price is never a row of a name and a value');
    assert.equal(tap(account('Upgrade', 'Premium')).kind, 'unknown', 'no value: effect not known');
  });
});

describe('the exact build, resuming, and unlabelled controls', () => {
  let stub: StubApi;
  let t: ToolClient;
  const dir = mkdtempSync(join(tmpdir(), 'dai-explore-'));
  const saved = process.env.MCP_EXPLORATION_DIR;
  beforeAll(async () => {
    process.env.MCP_EXPLORATION_DIR = dir;
    stub = await startStubApi((req) => {
      if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Mobile QA');
      if (req.path === '/api/v1/applications/8') return { id: 8, packageName: 'com.acme.shop', mainActivity: '.Main', releaseVersion: '4.3.0', buildVersion: '12', projectsInfo: [{ id: 9, name: 'Web Team' }] };
      if (req.path === '/api/v1/applications') return [
        { id: 8, packageName: 'com.acme.shop', releaseVersion: '4.3.0', buildVersion: '12', projectsInfo: [{ id: 9, name: 'Web Team' }] },
        { id: 5, packageName: 'com.acme.shop', releaseVersion: '4.2.0', buildVersion: '11', projectsInfo: [{ id: 1, name: 'Mobile QA' }] },
      ];
      return undefined;
    });
    t = await connectTools(registerExplorationTools);
  });
  afterAll(async () => { await t.close(); await stub.close(); if (saved === undefined) delete process.env.MCP_EXPLORATION_DIR; else process.env.MCP_EXPLORATION_DIR = saved; rmSync(dir, { recursive: true, force: true }); });

  it('a map handed back by its content (Docker: the server cannot read the project) is listed and kept under its id', async () => {
    const { exportManifest } = await import('../src/utils/exploration-files.js');
    const map = { app: { platform: 'android', appId: 'com.acme.shop' }, device: { name: 'P', os: 'Android', version: '14' }, startedAt: '', stoppedBecause: 'finished', taps: 1, notes: [],
      screens: [
        { signature: 'a', title: 'Home', foreground: null, path: [], elements: 3, assertable: [], navigation: [{ label: 'Orders', locator: { using: 'id', value: 'o' }, leadsTo: 'Orders' }], notVisited: [] },
        { signature: 'b', title: 'Orders', foreground: null, path: [{ label: 'Orders', locator: { using: 'id', value: 'o' } }], elements: 3, assertable: [{ label: 'Orders', locator: { using: 'id', value: 't' } }], navigation: [], notVisited: [] },
      ] };
    const content = JSON.stringify(exportManifest(map as never, 'explore-handback1'));
    const r = await t.call('app_map_flows', { mapContent: content });
    assert.notEqual(r.res.isError, true, r.text);
    assert.match(r.text, /open-orders/);
    // Saved on the server: the id alone works afterwards.
    assert.match((await t.call('app_map_flows', { jobId: 'explore-handback1' })).text, /open-orders/);
  });

  it('a build of another project is refused, naming the builds the active project can install', async () => {
    const r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', appId: 8 });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /assigned to Web Team, not to the active project Mobile QA/);
    assert.match(r.text, /5: version 4\.2\.0 build 11/);
    assert.match(r.text, /ASK THE USER[\s\S]*never switch_environment on your own/i, 'the agent asks before changing the profile');
    assert.match(r.text, /does not choose[\s\S]*STOP[\s\S]*never explore a different build/, 'a skipped question is not a choice');
  });

  it('resumeFrom: an unknown run, a finished run and a run of another platform are refused; a run with open routes continues', async () => {
    let r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', resumeFrom: 'explore-nothere' });
    assert.match(r.text, /no saved exploration explore-nothere/);
    const base = { app: { platform: 'android', appId: 'com.acme.shop', activity: '.Main', version: '4.2.0', appReleaseVersion: '4.2.0', appBuildVersion: '11' }, device: { name: 'Pixel', os: 'Android', version: '14' }, startedAt: '2026-11-27T00:00:00Z', stoppedBecause: 'x', screens: [{ signature: 's1', title: 'Home', foreground: null, path: [], elements: 3, assertable: [], navigation: [], notVisited: [] }], taps: 0, notes: [], settings: { allowWritePaths: false, maxDepth: 6, loginRef: { testLogin: 'shop' } } };
    writeFileSync(join(dir, 'explore-done1.json'), JSON.stringify(base));
    r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', resumeFrom: 'explore-done1' });
    assert.match(r.text, /no routes left to follow/);
    const openHome = [{ ...base.screens[0], navigation: [{ label: 'Orders', locator: { using: 'id', value: 'com.acme.shop:id/orders' } }] }];
    writeFileSync(join(dir, 'explore-open1.json'), JSON.stringify({ ...base, screens: openHome, frontier: [{ screen: 'Home', label: 'Orders' }], settings: { allowWritePaths: false, maxDepth: 6 } }));
    r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'ios', resumeFrom: 'explore-open1' });
    assert.match(r.text, /android app, not ios/);
    r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', resumeFrom: 'explore-open1', outputFormat: 'json' });
    assert.notEqual(r.res.isError, true, r.text);
    assert.match(r.text, /"resumes":"explore-open1"/);
    assert.match(r.text, /"releaseVersion":"4\.2\.0","buildVersion":"11"/, 'the earlier run’s build is pinned');
  });

  it('routes skipped as unreachable can be resumed; a map whose only routes are store routes is complete, and says why', async () => {
    const prev = JSON.parse(readFileSync(join(dir, 'explore-done1.json'), 'utf8'));
    const unreachable = { label: 'Orders', locator: { using: 'id', value: 'com.acme.shop:id/orders' }, note: 'its screen could not be reached again by the stored route' };
    writeFileSync(join(dir, 'explore-unr1.json'), JSON.stringify({ ...prev, screens: [{ ...prev.screens[0], navigation: [unreachable] }], settings: { allowWritePaths: false, maxDepth: 6 } }));
    let r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', resumeFrom: 'explore-unr1', outputFormat: 'json' });
    assert.notEqual(r.res.isError, true, r.text);
    assert.match(r.text, /"resumes":"explore-unr1"/);
    const store = [{ label: 'Get', locator: { using: 'accessibility id', value: 'ProductPageExtension.offerButton[state=get]' } }, { label: 'Install', locator: { using: 'id', value: 'com.acme.shop:id/install' } }];
    writeFileSync(join(dir, 'explore-store1.json'), JSON.stringify({ ...prev, screens: [{ ...prev.screens[0], navigation: store }], frontier: [{ screen: 'Home', label: 'Get' }, { screen: 'Home', label: 'Install' }], settings: { allowWritePaths: false, maxDepth: 6 } }));
    r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', resumeFrom: 'explore-store1' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /2 route\(s\) it left are ones an exploration does not tap under today's rules \(inside an app store page, install or buy something/);
    assert.notMatch(r.text, /depth limit/);
    // installedApp with resumeFrom: the saved map names the app (B7: a wasted call).
    r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', resumeFrom: 'explore-store1', installedApp: true });
    assert.match(r.text, /nothing left a resume may follow/);
    // The status of that map is judged the same way: complete, never "resumeFrom follows them" (B7).
    r = await t.call('app_map_status', { jobId: 'explore-store1', outputFormat: 'human' });
    assert.match(r.text, /2 route\(s\) it left are ones an exploration does not tap[\s\S]*complete as it is/);
    assert.notMatch(r.text, /resumeFrom/);
    r = await t.call('app_map_status', { jobId: 'explore-unr1', outputFormat: 'json' });
    assert.match(r.text, /"routesLeft":1/);
  });

  it('the status of a map saved under older rules is judged by today’s: frontier, notes and the stop reason agree with routesLeft', async () => {
    const prev = JSON.parse(readFileSync(join(dir, 'explore-done1.json'), 'utf8'));
    const nav = [
      { label: 'Orders', locator: { using: 'id', value: 'com.acme.shop:id/orders' } },
      { label: 'Home, Add', locator: { using: 'id', value: 'com.acme.shop:id/tile' } },
      { label: 'Pin', locator: { using: 'id', value: 'com.acme.shop:id/pin' } },
    ];
    writeFileSync(join(dir, 'explore-old1.json'), JSON.stringify({ ...prev, screens: [{ ...prev.screens[0], navigation: nav }], stoppedBecause: 'stopped short: 3 route(s) were not followed', frontier: nav.map((n) => ({ screen: 'Home', label: n.label })), settings: { allowWritePaths: false, maxDepth: 6 } }));
    const r = await t.call('app_map_status', { jobId: 'explore-old1', outputFormat: 'json' });
    const s = JSON.parse(r.text);
    assert.equal(s.routesLeft, 1);
    assert.deepEqual(s.manifest.frontier.map((f: { label: string }) => f.label), ['Orders']);
    assert.match(s.manifest.screens[0].navigation[1].note, /^not tapped: "Home, Add" may change data/);
    assert.match(s.manifest.stoppedBecause, /1 route\(s\) left to follow under today's rules \(the run listed 3/);
    const saved = JSON.parse(readFileSync(join(dir, 'explore-old1.json'), 'utf8'));
    assert.equal(saved.frontier.length, 3, 'the saved file itself is not rewritten by a status call');
  });

  it('a saved run whose login is no longer saved is refused on resume, never run without it', async () => {
    const prev = JSON.parse(readFileSync(join(dir, 'explore-done1.json'), 'utf8'));
    writeFileSync(join(dir, 'explore-open2.json'), JSON.stringify({ ...prev, screens: [{ ...prev.screens[0], navigation: [{ label: 'Orders', locator: { using: 'id', value: 'com.acme.shop:id/orders' } }] }], frontier: [{ screen: 'Home', label: 'Orders' }] }));
    const r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', resumeFrom: 'explore-open2' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /test login|credential store/);
  });

  it('a control labelled only with punctuation has no label', () => {
    const els = parseScreen('<hierarchy><android.view.View class="android.view.View" bounds="[0,0][100,100]" clickable="true" enabled="true" text="▾"/></hierarchy>', 'android');
    assert.equal(hasWords(els[0]), false);
    assert.equal(classifyTap(els[0], false).kind, 'unknown');
  });
});

describe('resuming a run that mapped nothing', () => {
  it('says to start again on another phone instead of claiming the run is complete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dai-explore-empty-'));
    const saved = process.env.MCP_EXPLORATION_DIR;
    process.env.MCP_EXPLORATION_DIR = dir;
    const stub = await startStubApi(() => undefined);
    const t = await connectTools(registerExplorationTools);
    try {
      writeFileSync(join(dir, 'explore-empty1.json'), JSON.stringify({ app: { platform: 'android', appId: 'com.acme.shop' }, device: { name: 'Phone X', os: 'Android', version: '13' }, startedAt: '', stoppedBecause: 'the app did not come to the front (com.android.chrome stayed in front)', screens: [], taps: 0, notes: [] }));
      const r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', resumeFrom: 'explore-empty1' });
      assert.equal(r.res.isError, true);
      assert.match(r.text, /mapped no screens/);
      assert.match(r.text, /another phone \(it ran on Phone X\)/);
    } finally {
      await t.close(); await stub.close();
      if (saved === undefined) delete process.env.MCP_EXPLORATION_DIR; else process.env.MCP_EXPLORATION_DIR = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('page-source text', () => {
  it('decodes numeric character references (iOS line breaks)', () => {
    const els = parseScreen('<AppiumAUT><XCUIElementTypeStaticText type="XCUIElementTypeStaticText" name="a&#13;b &#x41;" label="a&#13;b &#x41;" enabled="true" visible="true" x="0" y="0" width="10" height="10"/></AppiumAUT>', 'ios');
    assert.equal(els[0].description ?? els[0].text, 'a\rb A');
  });
});

describe('similarScreen: one screen across visits, two screens apart', () => {
  it('matches a table that drew more rows, never different screens with one title or untitled screens', async () => {
    const { similarScreen } = await import('../src/utils/app-exploration.js');
    const buttons = (n: number) => ({ title: 'Buttons', fg: null, labels: ['Back', `Gray (+${n} similar rows)`, 'Rounded', 'More info'] });
    assert.equal(similarScreen(buttons(7), buttons(9)), true);
    assert.equal(similarScreen({ title: 'Details', fg: null, labels: ['Back', 'Edit order', 'Track parcel'] }, { title: 'Details', fg: null, labels: ['Back', 'Play', 'Add to list'] }), false);
    assert.equal(similarScreen({ title: '(untitled screen)', fg: null, labels: [] }, { title: '(untitled screen)', fg: null, labels: [] }), false);
    assert.equal(similarScreen({ title: 'Home', fg: '.A', labels: ['X'] }, { title: 'Home', fg: '.B', labels: ['X'] }), false);
  });
});

describe('similarScreen with a title that changed between visits', () => {
  it('matches a sizeable, nearly identical set of routes; not a small or different one', async () => {
    const { similarScreen } = await import('../src/utils/app-exploration.js');
    const routes = ['Buttons', 'Controls', 'TextFields', 'SearchBar', 'Pickers', 'Map'];
    assert.equal(similarScreen({ title: 'UICatalog', fg: null, labels: routes }, { title: 'Buttons', fg: null, labels: routes }), true);
    assert.equal(similarScreen({ title: 'A', fg: null, labels: ['Back', 'Save'] }, { title: 'B', fg: null, labels: ['Back', 'Save'] }), false);
    assert.equal(similarScreen({ title: 'A', fg: null, labels: routes }, { title: 'B', fg: null, labels: ['Buttons', 'Controls', 'Orders', 'Cart', 'Help', 'Map'] }), false);
  });

  it('matches a table drawn only in part after a relaunch (14 of its 23 routes), not a small or unrelated subset', async () => {
    const { similarScreen } = await import('../src/utils/app-exploration.js');
    // The partial read's title is its first row ("Buttons"), one of the full screen's routes.
    const all = ['Buttons Various uses', ...Array.from({ length: 22 }, (_, i) => `Row ${String.fromCharCode(65 + i)}`)];
    assert.equal(similarScreen({ title: 'UICatalog', fg: null, labels: all }, { title: 'Buttons', fg: null, labels: all.slice(0, 14) }), true);
    assert.equal(similarScreen({ title: 'UICatalog', fg: null, labels: all }, { title: 'Buttons', fg: null, labels: all.slice(0, 4) }), false, 'four routes are too few to say');
    assert.equal(similarScreen({ title: 'UICatalog', fg: null, labels: all }, { title: 'Buttons', fg: null, labels: all.slice(0, 8) }), false, 'a third of the list is another screen as likely');
    assert.equal(similarScreen({ title: 'UICatalog', fg: null, labels: all }, { title: 'Other', fg: null, labels: [...all.slice(0, 12), 'Pay', 'Order'] }), false, 'two routes of its own (12 of 14 shared): another screen');
  });
});

describe('baseLabel', () => {
  it('ignores live numbers and the similar-rows suffix', async () => {
    const { baseLabel } = await import('../src/utils/app-exploration.js');
    assert.equal(baseLabel('Current Memory Usage: 399091.0 MB'), baseLabel('Current Memory Usage: 401.5 MB'));
    assert.equal(baseLabel('Checking $1,000.00 (+3 similar rows)'), baseLabel('Checking $975.50'));
  });
  it('ignores a trailing accessory name that one read includes and the next leaves out (iOS 18 table rows)', async () => {
    const { baseLabel, similarScreen } = await import('../src/utils/app-exploration.js');
    assert.equal(baseLabel('GLKit GLKitExplain chevron'), baseLabel('GLKit GLKitExplain'));
    assert.equal(baseLabel('Settings chevron.right'), 'Settings');
    assert.equal(baseLabel('Orders Disclosure Indicator'), 'Orders');
    assert.equal(baseLabel('Chevron Bank'), 'Chevron Bank', 'only a TRAILING accessory name is dropped');
    const first = ['Buttons Various uses of UIButton chevron', 'Controls Various uses of UIControl chevron', 'Pickers Uses of UIPickerView chevron', 'Web Uses of WKWebView chevron'];
    const later = first.map((l) => l.replace(/ chevron$/, ''));
    assert.equal(similarScreen({ title: 'UICatalog', fg: null, labels: first }, { title: 'Buttons', fg: null, labels: later }), true);
  });
});

describe('systemPicker: iOS system pickers inside the app window are not the app', () => {
  const ios = (ids: string[]) => parseScreen(`<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="App">${ids.map((i) => `<XCUIElementTypeOther type="XCUIElementTypeOther" name="${i}" enabled="true" visible="true" x="0" y="0" width="10" height="10"/>`).join('')}</XCUIElementTypeApplication></AppiumAUT>`, 'ios');
  it('recognises the Photos picker and the camera by the OS identifiers seen live', async () => {
    const { systemPicker } = await import('../src/utils/app-exploration.js');
    assert.equal(systemPicker(ios(['Back', 'photosView_content_scroll_view', 'Cancel']), 'ios'), 'photo picker');
    assert.equal(systemPicker(ios(['PXGSingleViewLayout-Group', 'PXGSingleViewContainerView_AX']), 'ios'), 'photo picker');
    assert.equal(systemPicker(ios(['Viewfinder', 'Toolbar', 'Done']), 'ios'), 'camera');
    // iOS 16: the picker is drawn out of process; the app shows a navigation bar titled Photos with Cancel.
    const ios16 = parseScreen('<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="App"><XCUIElementTypeNavigationBar type="XCUIElementTypeNavigationBar" name="Photos" enabled="true" visible="true" x="0" y="0" width="390" height="44"><XCUIElementTypeButton type="XCUIElementTypeButton" name="Cancel" label="Cancel" enabled="true" visible="true" x="300" y="5" width="80" height="30"/></XCUIElementTypeNavigationBar></XCUIElementTypeApplication></AppiumAUT>', 'ios');
    assert.equal(systemPicker(ios16, 'ios'), 'photo picker');
  });
  it('leaves the app’s own screens alone, and Android (other packages are already another app)', async () => {
    const { systemPicker } = await import('../src/utils/app-exploration.js');
    assert.equal(systemPicker(ios(['makePaymentView', 'PXCheckoutButton', 'Cancel']), 'ios'), undefined, 'one PX… id alone is not the Photos framework');
    assert.equal(systemPicker(ios(['photosView_content_scroll_view']), 'android'), undefined);
  });
});

describe('installing or buying is never the crawl’s to do', () => {
  const btn = (text: string, id: string | null = null) => ({ type: 'XCUIElementTypeButton', id, text, description: null, innerText: null, innerParts: [], clickable: true, enabled: true, checkable: false, password: false, bounds: null, depth: 3, path: 'a/b' }) as unknown as Parameters<typeof classifyTap>[0];
  it('Get, Install, a price or a store offer button needs confirmation, even with write paths allowed', () => {
    for (const allow of [false, true]) {
      assert.equal(classifyTap(btn('Get', 'ProductPageExtension.offerButton[state=get]'), allow).kind, 'destructive');
      assert.equal(classifyTap(btn('Install'), allow).kind, 'destructive');
      assert.equal(classifyTap(btn('$4.99'), allow).kind, 'destructive');
      assert.equal(classifyTap(btn('Start free trial'), allow).kind, 'destructive');
      assert.equal(classifyTap(btn('Artwork', 'shop_offer_button'), allow).kind, 'destructive');
    }
    assert.match(classifyTap(btn('Get')).reason, /install or buy/);
  });
  it('a booking is a write: "Reserve a table" in a list is not tapped read-only (a Google Maps run tapped it)', () => {
    const card = (t: string) => ({ ...btn(t), inList: true }) as Parameters<typeof classifyTap>[0];
    for (const t of ['Reserve a table', 'Reserve', 'Book now', 'Book a table']) {
      assert.equal(classifyTap(card(t), false).kind, 'action', t);
      assert.equal(classifyTap(card(t), true).kind, 'navigation', `${t}: write paths allowed`);
    }
    assert.equal(classifyTap(card('Reservations')).kind, 'navigation', 'a list of reservations is a place to look');
  });
  it('ordinary words that merely contain those letters stay what they were', () => {
    assert.equal(classifyTap(btn('Get directions')).kind, 'unknown');
    assert.equal(classifyTap({ ...btn('Downloads'), inList: true } as Parameters<typeof classifyTap>[0]).kind, 'navigation');
  });
  it('a resume re-checks stored routes: the Get button an earlier map recorded is not tapped', async () => {
    const { unsafeStoredRoute } = await import('../src/utils/app-exploration.js');
    assert.match(unsafeStoredRoute('Get', 'ProductPageExtension.offerButton[state=get]') ?? '', /install or buy/);
    assert.match(unsafeStoredRoute('Settings', 'logoutButton') ?? '', /delete or end/);
    assert.equal(unsafeStoredRoute('Library', 'LibraryButton'), undefined);
    assert.equal(unsafeStoredRoute('Places', "//*[@name='Places']"), undefined);
  });
  it('the App Store sheet inside an app is a system page, closed and not mapped', async () => {
    const { systemPicker } = await import('../src/utils/app-exploration.js');
    const ios = (ids: string[]) => parseScreen(`<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Maps">${ids.map((i) => `<XCUIElementTypeButton type="XCUIElementTypeButton" name="${i}" enabled="true" visible="true" x="0" y="0" width="10" height="10"/>`).join('')}</XCUIElementTypeApplication></AppiumAUT>`, 'ios');
    assert.equal(systemPicker(ios(['ProductPageExtension.onboarding.continueButton', 'Continue']), 'ios'), 'App Store page');
    assert.equal(systemPicker(ios(['Done', 'ProductPageExtension.offerButton[state=get]']), 'ios'), 'App Store page');
  });
});

describe('a lone Continue on a first-launch screen', () => {
  const ios = (body: string) => parseScreen(`<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="App">${body}</XCUIElementTypeApplication></AppiumAUT>`, 'ios');
  const text = (t: string) => `<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" label="${t}" enabled="true" visible="true" x="0" y="0" width="200" height="20"/>`;
  const button = (t: string) => `<XCUIElementTypeButton type="XCUIElementTypeButton" name="${t}" label="${t}" enabled="true" visible="true" x="0" y="600" width="200" height="40"/>`;
  it('is navigation in a read-only run when the screen asks for nothing; a link that mentions privacy does not count', async () => {
    const els = ios(text("What's New") + text('An interactive globe') + text('Walking directions') + button('About the App & Privacy…') + button('Continue'));
    const { taps } = candidateTaps(els, false);
    assert.ok(taps.some((t) => t.element.text === 'Continue'), JSON.stringify(taps.map((t) => t.element.text)));
  });
  it('stays a write when going on means agreeing or paying, when there is a field, or when there are two of them', async () => {
    for (const body of [
      text('By continuing you agree to the Terms') + button('Continue'),
      text('By continuing you agree to the Terms') + button('Next'),
      text('Start your free trial') + button('Continue'),
      text('Welcome') + button('I Agree'),
      text('Welcome') + `<XCUIElementTypeTextField type="XCUIElementTypeTextField" name="email" enabled="true" visible="true" x="0" y="100" width="200" height="30"/>` + button('Continue'),
      text('Welcome') + button('Continue') + button('Get Started'),
    ]) {
      const { taps } = candidateTaps(ios(body), false);
      assert.ok(!taps.some((t) => /continue|get started|next|agree/i.test(t.element.text ?? '')), body);
    }
  });

  it('a bare Start is not a way past a first-launch screen (on a directions sheet it starts navigation)', () => {
    const pick = (body: string) => candidateTaps(ios(body), false).taps.map((t) => t.element.text);
    assert.ok(!pick(text('Overview') + text('18 min (8.8 km) Fastest route') + button('Start')).includes('Start'));
    assert.ok(pick(text('Welcome') + text('Find places nearby') + button('Start exploring')).includes('Start exploring'));
  });

  it('Forward, Next and Skip pass a first-launch screen whatever its text says, as long as the tap agrees to nothing', async () => {
    const pick = (body: string) => candidateTaps(ios(body), false).taps.map((t) => t.element.text);
    // The welcome screens of a reader app: a privacy notice with only a Forward arrow, a sign-in pitch, topics to follow.
    assert.ok(pick(text('Data & Privacy') + text('We believe you should not have to provide personal information') + button('Forward')).includes('Forward'));
    assert.ok(pick(text('Sign in to sync your places') + button('Continue')).includes('Continue'));
    assert.ok(pick(text('Follow your curiosity') + text('Select topics that interest you') + button('Skip') + button('Next')).includes('Skip'));
    // Going on means agreeing: only a Skip.
    assert.deepEqual(pick(text('By continuing you agree to the Terms of Use') + button('Skip') + button('Continue')).filter((t) => /skip|continue/i.test(t ?? '')), ['Skip']);
  });

  it('marks the way past a first-launch screen as shown once, and nothing else', async () => {
    const once = (body: string) => candidateTaps(ios(body), false).taps.filter((t) => t.once).map((t) => t.element.text);
    assert.deepEqual(once(text('Follow your curiosity') + button('Skip') + button('Next')), ['Skip'], 'only the chosen way forward');
    assert.deepEqual(candidateTaps(ios(text('Follow your curiosity') + button('Skip')), true).taps.filter((t) => t.once).map((t) => t.element.text), ['Skip'], 'with write paths too');
    assert.deepEqual(once(text('Settings') + button('Notifications') + button('About')), [], 'an ordinary screen has none');
  });
});

describe('sameKindOfScreen: detail screens of one template, judged by structure', () => {
  it('two transaction details (different titles, few routes) are one kind; a menu’s destinations are not', async () => {
    const { sameKindOfScreen } = await import('../src/utils/app-exploration.js');
    const s = (labels: string[], extra: Partial<{ container: string; elements: number; kinds: string[] }> = {}) => ({
      foreground: '.Main', elements: extra.elements ?? 20, ...(extra.container ? { container: extra.container } : {}),
      navigation: labels.map((label) => ({ label, locator: { value: label.toLowerCase() } })), notVisited: (extra.kinds ?? []).map((kind) => ({ kind })) as never,
    });
    assert.equal(sameKindOfScreen(s(['Pending', 'Questions about this transaction?', 'Back']), s(['Questions about this transaction?', 'Back'], { elements: 16 })), true);
    assert.equal(sameKindOfScreen(s(['Back']), s(['Back'])), false, 'only a way back: nothing says they are one kind (a menu of plain pages)');
    assert.equal(sameKindOfScreen(s(['Edit profile', 'Back']), s(['Change password', 'Back'])), false);
    assert.equal(sameKindOfScreen(s(['Details', 'Back']), s(['Details', 'Back'], { container: 'OrderView' })), false, 'another named container');
    assert.equal(sameKindOfScreen(s(['Details', 'Back']), s(['Details', 'Back'], { kinds: ['input'] })), false, 'another kind of control left untapped');
    assert.equal(sameKindOfScreen(s(['Details', 'Back']), s(['Details', 'Back'], { elements: 60 })), false, 'a much larger screen');
    // As an Android crawl records them: only Back as a route, the rest untapped (kind "unknown").
    const d = (left: string[]) => ({ foreground: '.Main', elements: 18, navigation: [{ label: 'Back', locator: { value: 'back' } }], notVisited: left.map((label) => ({ label, kind: 'unknown' as const })) });
    assert.equal(sameKindOfScreen(d(['Pending', 'Questions about this transaction?']), d(['Questions about this transaction?'])), true, 'the same controls left untapped');
    assert.equal(sameKindOfScreen(d(['Notifications']), d(['Dark mode'])), false, 'a menu of plain pages holds different controls');
    // Only a way back and nothing untapped (a statement, a receipt): the titles without dates and numbers decide.
    const page = (title: string) => ({ title, foreground: '.Main', elements: 62, navigation: [{ label: 'Back', locator: { value: 'app:id/topBar.back' } }], notVisited: [] });
    assert.equal(sameKindOfScreen(page('November 2026 statement'), page('October 2026 statement')), true);
    assert.equal(sameKindOfScreen(page('Receipt #10442 – Dec 3'), page('Receipt #9981 – Nov 28')), true);
    assert.equal(sameKindOfScreen(page('Privacy policy'), page('Terms of use')), false, 'a menu of plain pages');
    assert.equal(sameKindOfScreen(page('2026'), page('2025')), false, 'nothing left of the titles says what they are');
    assert.equal(sameKindOfScreen(page('Menu1'), page('Menu2')), false, 'a number joined to a word is part of the name');
  });
});

describe('classifyTap: a control that switches how the screen is shown is not a route', () => {
  const ctl = (text: string): ScreenElement => ({ type: 'android.view.View', text, clickable: true, enabled: true, bounds: [0, 0, 100, 50] } as ScreenElement);
  for (const label of ['Switch to text input mode', 'Switch to calendar input mode', 'December 2026 Switch to selecting a year', 'Swipe to select a year or tap to switch back to selecting a day', 'Grid view']) {
    it(label, () => {
      const r = classifyTap(ctl(label), true);
      assert.equal(r.kind, 'action');
      assert.match(r.reason, /changes how this screen is shown/);
    });
  }
  it('ordinary routes are unchanged', () => {
    for (const label of ['Statements', 'Switch account', 'Switch to the new app', 'View details']) {
      assert.notMatch(classifyTap(ctl(label), true).reason, /changes how this screen is shown/, label);
    }
  });
});

describe('isBackRoute', () => {
  it('reads a way back from its label or its id, never from a label that only holds the word', async () => {
    const { isBackRoute } = await import('../src/utils/app-exploration.js');
    assert.equal(isBackRoute('Back'), true);
    assert.equal(isBackRoute('Close', 'close'), true);
    assert.equal(isBackRoute('', 'navBackButton'), true);
    assert.equal(isBackRoute('Back to school deals'), false);
    assert.equal(isBackRoute('Cancel order'), false);
  });
});

describe('similarScreen without routes', () => {
  it('never matches two screens that have nothing to compare (a login screen and the home screen behind it)', async () => {
    const { similarScreen } = await import('../src/utils/app-exploration.js');
    assert.equal(similarScreen({ title: 'Bank', fg: null, labels: [] }, { title: 'Bank', fg: null, labels: [] }), false);
    assert.equal(similarScreen({ title: 'Bank', fg: null, labels: [] }, { title: 'Bank', fg: null, labels: ['Logout'] }), false);
  });
});

describe('distinctTitle', () => {
  it('tells screens with one title apart by their container name, else their first route, else a number', async () => {
    const { distinctTitle } = await import('../src/utils/app-exploration.js');
    const els = parseScreen('<AppiumAUT><XCUIElementTypeOther type="XCUIElementTypeOther" name="makePaymentView" enabled="true" visible="true" x="0" y="0" width="10" height="10"/></AppiumAUT>', 'ios');
    const taken = new Set(['SeeTestDemoApp']);
    assert.equal(distinctTitle(els, 'Home', taken), 'Home');
    assert.equal(distinctTitle(els, 'SeeTestDemoApp', taken), 'SeeTestDemoApp (makePaymentView)');
    assert.equal(distinctTitle([], 'SeeTestDemoApp', taken, 'Expense Report'), 'SeeTestDemoApp (Expense Report)');
    assert.equal(distinctTitle([], 'SeeTestDemoApp', taken), 'SeeTestDemoApp (2)');
    assert.equal(distinctTitle([], 'SeeTestDemoApp', taken, 'Back'), 'SeeTestDemoApp (2)', 'a Back button says nothing about the screen');
  });
});

describe('similarScreen with named containers', () => {
  it('keeps screens with different container names apart', async () => {
    const { similarScreen } = await import('../src/utils/app-exploration.js');
    const routes = ['countryButton', 'cancelButton', 'sendButton'];
    assert.equal(similarScreen({ title: 'App', fg: null, labels: routes, container: 'makePaymentView' }, { title: 'App', fg: null, labels: routes, container: 'mortgageRequestView' }), false);
    assert.equal(similarScreen({ title: 'App', fg: null, labels: routes, container: 'makePaymentView' }, { title: 'App', fg: null, labels: routes, container: 'makePaymentView' }), true);
  });
});

describe('backControl: iOS back without ever tapping a destructive button', () => {
  const ios = (inner: string) => parseScreen(`<AppiumAUT>${inner}</AppiumAUT>`, 'ios');
  const btn = (name: string, x: number, nav = false) => `${nav ? '<XCUIElementTypeNavigationBar type="XCUIElementTypeNavigationBar" name="bar" enabled="true" visible="true" x="0" y="0" width="400" height="44">' : ''}<XCUIElementTypeButton type="XCUIElementTypeButton" name="${name}" label="${name}" enabled="true" visible="true" x="${x}" y="10" width="40" height="30"/>${nav ? '</XCUIElementTypeNavigationBar>' : ''}`;
  it('picks a back-labelled control, never Logout, and nothing when only a destructive button is there', async () => {
    const { backControl } = await import('../src/utils/app-exploration.js');
    assert.equal(backControl(ios(btn('logoutButton', 5, true) + btn('backButton', 300)))?.id, 'backButton');
    assert.equal(backControl(ios(btn('Logout', 5, true))), undefined);
    assert.equal(backControl(ios(btn('Cancel', 20) + btn('Back', 5, true)))?.id, 'Back');
  });

  it('a label that only holds a back word names an action, not the way back', async () => {
    const { backControl } = await import('../src/utils/app-exploration.js');
    for (const name of ['Cancel order', 'Mark as done', 'Feedback', 'Cashback', 'Close account', 'Done editing']) {
      assert.equal(backControl(ios(btn(name, 5))), undefined, name);
    }
    // The real way back is still found next to them, by its whole label or by an id that names it.
    assert.equal(backControl(ios(btn('Cancel order', 5) + btn('Close', 300)))?.id, 'Close');
    for (const id of ['BackButton', 'nav_back', 'closeButton', 'navigationBarBackButton']) assert.equal(backControl(ios(btn(id, 5)))?.id, id, id);
  });

  it('judges the candidate by the session: a control that writes is not the way back in a read-only run', async () => {
    const { backControl } = await import('../src/utils/app-exploration.js');
    // An id that says back on a control whose label says it saves: a write under read-only, allowed with write paths.
    const saveAndBack = '<XCUIElementTypeButton type="XCUIElementTypeButton" name="backButton" label="Save and close" enabled="true" visible="true" x="5" y="10" width="40" height="30"/>';
    assert.equal(backControl(ios(saveAndBack)), undefined);
    assert.equal(backControl(ios(saveAndBack), true)?.id, 'backButton');
  });
});

describe('safety words in ids and camelCase names', () => {
  it('treats logoutButton, btn_delete and an id-only sign-out as destructive, payButton as a write path', async () => {
    const { asWords } = await import('../src/utils/app-exploration.js');
    assert.equal(asWords('logoutButton'), 'logout Button');
    const el = (name: string) => parseScreen(`<AppiumAUT><XCUIElementTypeButton type="XCUIElementTypeButton" name="${name}" label="${name}" enabled="true" visible="true" x="0" y="0" width="40" height="30"/></AppiumAUT>`, 'ios')[0];
    assert.equal(classifyTap(el('logoutButton'), true).kind, 'destructive');
    assert.equal(classifyTap(el('btn_delete'), true).kind, 'destructive');
    assert.equal(classifyTap(el('signOutButton'), true).kind, 'destructive');
    assert.equal(classifyTap(el('makePaymentButton'), false).kind, 'unknown');
    assert.equal(classifyTap(el('payButton'), false).kind, 'action');
    const android = parseScreen('<hierarchy><android.widget.ImageButton class="android.widget.ImageButton" resource-id="com.acme:id/sign_out" bounds="[0,0][10,10]" clickable="true" enabled="true"/></hierarchy>', 'android')[0];
    assert.equal(classifyTap(android, true).kind, 'destructive');
  });
});

describe('saving a place and clearing something, read-only (Google Maps "Set home", Apple Maps add-a-place, weather tiles)', () => {
  const el = (label: string, id = label) => parseScreen(`<AppiumAUT><XCUIElementTypeButton type="XCUIElementTypeButton" name="${id}" label="${label}" enabled="true" visible="true" x="0" y="0" width="40" height="30"/></AppiumAUT>`, 'ios')[0];
  it('"Set home" and "Set as default" are writes; "Settings" is not', () => {
    assert.equal(classifyTap(el('Set home'), false).kind, 'action');
    assert.equal(classifyTap(el('Set as default'), false).kind, 'action');
    assert.notEqual(classifyTap(el('Settings'), false).kind, 'action');
    // Apple Maps: "Mark My Location" drops a pin; a resume would have tapped it.
    assert.equal(classifyTap(el('Mark My Location'), false).kind, 'action');
    assert.equal(classifyTap(el('Drop Pin'), false).kind, 'action');
    assert.notEqual(classifyTap(el('Marketplace'), false).kind, 'action', '"Market" is another word');
    // Apple Maps' profile row: downloading maps onto a shared phone changes it.
    assert.equal(classifyTap(el('Offline Maps, Download'), false).kind, 'action');
  });
  it('"Clear" is destructive as the verb a label begins with, not inside prose', () => {
    assert.equal(classifyTap(el('Clear history'), true).kind, 'destructive');
    assert.equal(classifyTap(el('Search, Clear all'), true).kind, 'destructive');
    assert.notEqual(classifyTap(el('mostly clear, 32 degrees', 'WeatherTile'), true).kind, 'destructive');
  });
  it('an editor screen (container Add…, Edit…, New…) is a form: its Done is never tapped and a stored Done is never resumed', async () => {
    const { holdsForm, storedHoldsForm, isEditorContainer } = await import('../src/utils/app-exploration.js');
    const screen = parseScreen(`<AppiumAUT><XCUIElementTypeOther type="XCUIElementTypeOther" name="AddFromACView" enabled="true" visible="true" x="0" y="0" width="390" height="800"><XCUIElementTypeSearchField type="XCUIElementTypeSearchField" name="Search" label="Search" enabled="true" visible="true" x="10" y="60" width="370" height="40"/><XCUIElementTypeButton type="XCUIElementTypeButton" name="TrailingButton" label="Done" enabled="true" visible="true" x="320" y="10" width="60" height="30"/></XCUIElementTypeOther></AppiumAUT>`, 'ios');
    assert.equal(holdsForm(screen), true, 'a search field alone, but an add-a-place screen');
    assert.ok(!candidateTaps(screen, true).taps.some((t) => /done/i.test(t.element.text ?? t.element.description ?? '')), 'Done is not tapped, write paths or not');
    assert.equal(storedHoldsForm([], 'AddFromACView'), true);
    assert.equal(isEditorContainer('com.app:id/AddressView'), false, '"Address" is not "Add"');
  });
});

describe('apps already on the phone (Google Maps, Apple Maps)', () => {
  it('answers a system permission dialog with the most temporary choice, else a refusal, never a lasting grant', async () => {
    const { systemDialogAnswer } = await import('../src/utils/app-exploration.js');
    const dialog = (buttons: string[]) => parseScreen(`<hierarchy>${buttons.map((b, i) => `<android.widget.Button class="android.widget.Button" text="${b}" bounds="[0,${i * 100}][500,${i * 100 + 90}]" clickable="true" enabled="true"/>`).join('')}</hierarchy>`, 'android');
    const pkg = 'com.google.android.permissioncontroller';
    assert.equal(systemDialogAnswer(dialog(['While using the app', 'Only this time', 'Don’t allow']), pkg, 'android')?.answer, 'Only this time');
    assert.equal(systemDialogAnswer(dialog(['Allow', 'Don’t allow']), pkg, 'android')?.answer, 'Don’t allow');
    assert.equal(systemDialogAnswer(dialog(['Only this time']), 'com.acme.shop', 'android'), undefined, 'the app’s own screen is not a system dialog');
    const ios = parseScreen('<AppiumAUT><XCUIElementTypeAlert type="XCUIElementTypeAlert" name="Allow Maps to use your location?" enabled="true" visible="true" x="0" y="0" width="300" height="200"><XCUIElementTypeButton type="XCUIElementTypeButton" name="Allow Once" label="Allow Once" enabled="true" visible="true" x="0" y="100" width="300" height="40"/><XCUIElementTypeButton type="XCUIElementTypeButton" name="Allow While Using App" label="Allow While Using App" enabled="true" visible="true" x="0" y="140" width="300" height="40"/></XCUIElementTypeAlert></AppiumAUT>', 'ios');
    assert.equal(systemDialogAnswer(ios, 'com.apple.Maps', 'ios')?.answer, 'Allow Once');
  });

  it('reads the installed version from dumpsys', async () => {
    const { versionFromDumpsys } = await import('../src/utils/app-exploration.js');
    assert.equal(versionFromDumpsys('  Package [com.google.android.apps.maps]\n    versionCode=1062 minSdk=28\n    versionName=26.47.03.123 (build)\n'), '26.47.03.123');
    assert.equal(versionFromDumpsys(''), undefined);
  });
});

describe('start_app_exploration installedApp', () => {
  it('needs a package or bundle id, not a repository id', async () => {
    const stub = await startStubApi(() => undefined);
    const t = await connectTools(registerExplorationTools);
    try {
      let r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', installedApp: true, appId: 7 });
      assert.match(r.text, /NOT in the repository/);
      r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', installedApp: true });
      assert.match(r.text, /installedApp needs packageName/);
      r = await t.call('start_app_exploration', { allowWritePaths: false, platform: 'android', installedApp: true, packageName: 'com.google.android.apps.maps', outputFormat: 'json' });
      assert.notEqual(r.res.isError, true, r.text);
    } finally { await t.close(); await stub.close(); }
  });
});

describe('bottom navigation drawn with plain views', () => {
  it('a row of labelled controls at the bottom is navigation, so read-only crawls follow it', () => {
    const els = parseScreen(`<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" bounds="[0,0][1080,2400]" clickable="false" enabled="true">
      <android.widget.Button class="android.widget.Button" text="Search here" bounds="[0,1000][1080,1100]" clickable="true" enabled="true"/>
      <android.widget.FrameLayout class="android.widget.FrameLayout" content-desc="You" resource-id="com.google.android.apps.maps:id/saved_tab_strip_button" bounds="[360,2105][720,2274]" clickable="true" enabled="true"/>
      <android.widget.FrameLayout class="android.widget.FrameLayout" content-desc="Contribute" resource-id="com.google.android.apps.maps:id/contribute_tab_strip_button" bounds="[720,2105][1080,2274]" clickable="true" enabled="true"/>
    </android.widget.FrameLayout></hierarchy>`, 'android');
    const you = els.find((e) => e.description === 'You')!;
    assert.equal(you.inNavigation, 'tabs');
    assert.equal(classifyTap(you, false).kind, 'navigation');
    assert.equal(els.find((e) => e.text === 'Search here')!.inNavigation, null);
  });
});

describe('prompts at start', () => {
  it('dismissing a promo or permission prompt is navigation; Continue is not', () => {
    const b = (t: string) => parseScreen(`<hierarchy><android.widget.Button class="android.widget.Button" text="${t}" bounds="[0,500][500,600]" clickable="true" enabled="true"/></hierarchy>`, 'android')[0];
    for (const t of ['Got it', 'Not now', 'No thanks', 'Skip', 'Dismiss']) assert.equal(classifyTap(b(t), false).kind, 'navigation', t);
    assert.notEqual(classifyTap(b('OK'), false).kind, 'navigation', 'OK can accept a notice or terms');
    assert.notEqual(classifyTap(b('Continue'), false).kind, 'navigation');
  });
});

describe('action rows are not tab bars', () => {
  it('two buttons at the bottom of a sheet (Start, Add stops) are not tabs; a full-width bar of three is', () => {
    const screen = (inner: string) => parseScreen(`<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" bounds="[0,0][1080,2400]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`, 'android');
    const btn = (t: string, x1: number, x2: number, y1: number, y2: number) => `<android.widget.Button class="android.widget.Button" text="${t}" bounds="[${x1},${y1}][${x2},${y2}]" clickable="true" enabled="true"/>`;
    const sheet = screen(btn('Start', 40, 400, 2000, 2120) + btn('Add stops', 420, 800, 2000, 2120));
    assert.equal(sheet.find((e) => e.text === 'Start')!.inNavigation, null);
    const bar = screen(btn('Home', 0, 360, 2260, 2400) + btn('Search', 360, 720, 2260, 2400) + btn('Library', 720, 1080, 2260, 2400));
    assert.equal(bar.find((e) => e.text === 'Search')!.inNavigation, 'tabs');
  });
});

describe('crash dialogs', () => {
  it('recognises Android crash and not-responding dialogs, not ordinary text', async () => {
    const { crashDialog } = await import('../src/utils/app-exploration.js');
    const t = (s: string) => parseScreen(`<hierarchy><android.widget.TextView class="android.widget.TextView" text="${s}" bounds="[0,0][500,90]" clickable="false" enabled="true"/></hierarchy>`, 'android');
    assert.equal(crashDialog(t('Maps keeps stopping')), 'Maps keeps stopping');
    assert.equal(crashDialog(t('Bank isn’t responding')), 'Bank isn’t responding');
    assert.equal(crashDialog(t('Your transfer has stopped at the limit for today')), undefined);
    assert.equal(crashDialog(t('Welcome')), undefined);
  });
});

describe('store links and stored store pages, judged before a resume follows anything', async () => {
  const { unsafeStoredRoute, storedSystemPicker } = await import('../src/utils/app-exploration.js');
  const btn = (text: string, id?: string) => ({ type: 'XCUIElementTypeButton', text, id, clickable: true, enabled: true }) as Parameters<typeof classifyTap>[0];
  it('a link that opens the app store is never tapped, write paths or not', () => {
    for (const label of ['App Store', 'View in App Store', 'Open in Google Play', 'Download on the App Store', 'Rate this app']) {
      assert.equal(classifyTap(btn(label), true).kind, 'action', label);
      assert.equal(classifyTap(btn(label), false).kind, 'action', label);
      assert.ok(unsafeStoredRoute(label), label);
    }
    // An advertisement or a link to another web site is never tapped either.
    for (const label of ['Visit Site', 'Make Your Reservations at Example Grill · Visit site', 'About this ad', 'Sponsored', 'Ad · Example Grill']) {
      assert.equal(classifyTap(btn(label), true).kind, 'action', label);
      assert.ok(unsafeStoredRoute(label), label);
    }
    assert.notEqual(classifyTap(btn('Adjust settings'), true).kind, 'action', '"ad" only as a word of its own');
    // A shop app's own words stay as they were.
    assert.notEqual(classifyTap(btn('Store locator'), true).kind, 'action');
    assert.notEqual(classifyTap(btn('View in store'), true).reason.includes('app store'), true);
  });
  it('a stored screen whose routes carry the App Store sheet\u2019s ids is recognised from the stored locators', () => {
    assert.equal(storedSystemPicker(['ProductPageExtension.offerButton[state=get]', 'ProductPageExtension.shelfItem.productTopLockup[id=x]'], 'ios'), 'App Store page');
    assert.equal(storedSystemPicker(['//XCUIElementTypeButton[@name="Get"]', 'profileButton'], 'ios'), undefined);
    assert.equal(storedSystemPicker(['ProductPageExtension.offerButton'], 'android'), undefined);
  });
});

describe('what counts as a login screen', () => {
  const field = (id: string, extra = '') => `<android.widget.EditText class="android.widget.EditText" resource-id="com.acme.shop:id/${id}" text="" bounds="[40,300][1040,400]" clickable="true" enabled="true" ${extra}/>`;
  const screen = (inner: string) => parseScreen(`<hierarchy>${inner}</hierarchy>`, 'android');

  it('a form whose field names only contain "pin" or "pass" inside another word is not a login', () => {
    assert.equal(loginParts(screen(field('shipping_name') + field('shipping_city'))), null);
    assert.equal(loginParts(screen(field('passenger_name') + field('typing_hint'))), null);
  });

  it('a password field is known by its attribute, or by an id that says password or PIN as a word', () => {
    assert.ok(loginParts(screen(field('user') + field('secret', 'password="true"'))));
    assert.equal(loginParts(screen(field('usernameTextField') + field('passwordTextField')))!.password.id, 'com.acme.shop:id/passwordTextField');
    assert.equal(loginParts(screen(field('account') + field('pin_entry')))!.password.id, 'com.acme.shop:id/pin_entry');
  });

  // A sign-up form has a password field too: the test login must never be typed into it and submitted.
  const text = (t: string, y: number) => `<android.widget.TextView class="android.widget.TextView" text="${t}" bounds="[40,${y}][1040,${y + 60}]" clickable="false" enabled="true"/>`;
  const button = (t: string, y: number, width = 1000, height = 120) => `<android.widget.Button class="android.widget.Button" text="${t}" bounds="[40,${y}][${40 + width},${y + height}]" clickable="true" enabled="true"/>`;
  const user = field('email');
  const password = field('pw', 'password="true"');

  it('a form headed "Create account" is not a login, whatever its button says', () => {
    assert.equal(loginParts(screen(text('Create account', 100) + field('name') + user + password + button('Continue', 900) + button('Log in', 1100, 200, 60))), null);
    assert.equal(loginParts(screen(text('Sign up', 100) + user + password + button('Next', 900))), null);
  });

  it('a form whose main button signs up, or whose "Log in" is only a link beside a larger Continue, is not a login', () => {
    assert.equal(loginParts(screen(user + password + button('Sign up', 900) + button('Log in', 1100, 200, 60))), null, 'the sign-up button is the larger one');
    assert.equal(loginParts(screen(user + password + button('Register', 900))), null, 'the only button registers');
    assert.equal(loginParts(screen(field('name') + user + password + button('Continue', 900) + button('Log in', 1100, 200, 60))), null, 'Log in is a link away from this form');
  });

  it('a form that asks for the password twice, or has more than three fields, is not a login', () => {
    assert.equal(loginParts(screen(user + password + field('pw2', 'password="true"') + button('Continue', 900))), null);
    assert.equal(loginParts(screen(field('first') + field('last') + user + password + button('Continue', 900))), null);
  });

  it('a login screen with its own "Sign up" link stays a login', () => {
    const parts = loginParts(screen(text('Welcome back', 100) + user + password + button('Log in', 900) + button('Sign up', 1100, 200, 60)));
    assert.equal(parts?.submit?.text, 'Log in');
    assert.ok(loginParts(screen(field('company') + user + password + button('Continue', 900))), 'three fields and a plain Continue');
    // Compose draws a link as a tappable box around a text: the text is no heading.
    const composeLink = '<android.view.View class="android.view.View" bounds="[40,1100][240,1160]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" text="Sign up" bounds="[50,1105][230,1155]" clickable="false" enabled="true"/></android.view.View>';
    assert.ok(loginParts(screen(user + password + button('Log in', 900) + composeLink)));
  });
});

describe('startShownById: the start screen after an iOS relaunch, by its routes’ ids', () => {
  const ids = (...names: string[]) => parseScreen(`<AppiumAUT>${names.map((n, i) => `<XCUIElementTypeCell type="XCUIElementTypeCell" name="${n}" label="${n.toUpperCase()}" enabled="true" visible="true" x="0" y="${i * 90}" width="390" height="80"/>`).join('')}</AppiumAUT>`, 'ios');
  const route = (v: string, extra: { tab?: boolean; scrollPage?: number } = {}) => ({ locator: { using: 'accessibility id', value: v }, ...extra });
  const stored = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o'].map((v) => route(v));
  it('5 or more of the first screenful’s ids, and a third of them, on screen: the start screen', () => {
    assert.ok(startShownById(ids('a', 'b', 'c', 'd', 'e'), stored));
  });
  it('fewer than 5, or under a third, is not enough', () => {
    assert.notOk(startShownById(ids('a', 'b', 'c', 'd'), stored));
    assert.notOk(startShownById(ids('a', 'b', 'c', 'd', 'e'), [...stored, ...stored.map((r) => route(`${r.locator.value}2`))]));
  });
  it('tabs and rows below the fold do not count (a tab bar is on every tab’s screen)', () => {
    const tabs = ['t1', 't2', 't3', 't4', 't5'].map((v) => route(v, { tab: true }));
    assert.notOk(startShownById(ids('t1', 't2', 't3', 't4', 't5'), [...tabs, route('x'), route('y')]));
    assert.notOk(startShownById(ids('a', 'b', 'c', 'd', 'e'), ['a', 'b', 'c', 'd', 'e'].map((v) => route(v, { scrollPage: 1 }))));
  });
});

describe('sameKindOfScreen: two statements of one template list other rows', () => {
  it('the same row template and the same other controls by shape are one kind, whatever the rows say and however many', async () => {
    const { sameKindOfScreen } = await import('../src/utils/app-exploration.js');
    const statement = (rows: string, more: number, elements: number, extra: Array<{ label: string; locator: { using: string; value: string } }> = []) => ({
      foreground: '.Main', elements, notVisited: [{ kind: 'unknown' as const, label: 'Questions?' }],
      navigation: [
        { label: `${rows} (+${more} similar rows)`, locator: { using: 'xpath', value: `//*[@resource-id='tx.1'][.//*[@text='${rows}']]` }, template: 'LinearLayout/View:tx.#' },
        { label: `Download ${rows.slice(0, 3)} statement`, locator: { using: 'xpath', value: `//*[@text='Download ${rows.slice(0, 3)} statement']` } },
        ...extra,
      ],
    });
    // Other merchants, other counts, other element totals: one kind.
    assert.equal(sameKindOfScreen(statement('Coffee House', 9, 40), statement('Gas Station', 2, 18)), true);
    // Another template, or another control: not one kind.
    const base = statement('Gas Station', 2, 18);
    const other = { ...base, navigation: base.navigation.map((n, i) => (i === 0 ? { ...n, template: 'LinearLayout/View:order.#' } : n)) };
    assert.equal(sameKindOfScreen(statement('Coffee House', 9, 40), other), false);
    assert.equal(sameKindOfScreen(statement('Coffee House', 9, 40), statement('Gas Station', 2, 18, [{ label: 'Dispute', locator: { using: 'id', value: 'com.bank:id/dispute' } }])), false);
    // Without rows the label rule still decides (a menu of plain pages stays a menu).
    const plain = (label: string) => ({ foreground: '.Main', elements: 20, notVisited: [], navigation: [{ label, locator: { using: 'id', value: `com.bank:id/${label.toLowerCase()}` } }] });
    assert.equal(sameKindOfScreen(plain('Notifications'), plain('Privacy')), false);
  });
});

describe('display state: show / hide, expand / collapse are not data and not a new screen', () => {
  it('a label that differs only by a display word is no data change; a real state change still is', async () => {
    const { dataChange } = await import('../src/utils/app-exploration.js');
    const el = (text: string) => ({ type: 'android.widget.Button', id: 'com.bank:id/toggle', text, description: null, innerText: null, innerParts: [], clickable: true, enabled: true }) as never;
    assert.equal(dataChange([el('Hide balances')], [el('Show balances')]), null);
    assert.equal(dataChange([el('Show full number')], [el('Hide full number')]), null);
    assert.equal(dataChange([el('See more')], [el('See less')]), null);
    assert.match(dataChange([el('Follow')], [el('Following')]) ?? '', /became "Following"/);
  });

  it('two reads of one screen whose only difference is a toggled label are the same screen', async () => {
    const { similarScreen, isDisplayToggle } = await import('../src/utils/app-exploration.js');
    const side = (labels: string[]) => ({ title: 'Account details', fg: '.Main', labels });
    assert.ok(similarScreen(side(['Show full number', 'Statements']), side(['Hide full number', 'Statements'])));
    assert.ok(isDisplayToggle('Show full number') && isDisplayToggle('Collapse') && isDisplayToggle('See more'));
    assert.ok(!isDisplayToggle('More') && !isDisplayToggle('Statements'));
  });
});

describe('the same title, activity and tab bar is the same screen read with a route more', () => {
  it('matches when the own routes of one are among the other’s; not when only one control is shared', async () => {
    const { similarScreen } = await import('../src/utils/app-exploration.js');
    const tabs = ['Home', 'Cards', 'More'];
    const side = (own: string[]) => ({ title: 'Welcome, Pat', fg: '.Main', labels: [...own, ...tabs], tabs });
    // Jaccard 5/9 alone would not match.
    const more = ['Statements', 'Help', 'Offers', 'Rewards', 'Profile', 'Inbox'];
    assert.ok(similarScreen(side(['Statements', 'Help']), side(more)));
    assert.ok(!similarScreen(side(['Statements', 'Help']), { ...side(more), tabs: ['Home', 'Cards'] }), 'another tab bar');
    // Tab pages titled with the app's name: one shared bell says nothing.
    assert.ok(!similarScreen(side(['Notifications']), side(['Notifications', 'Lock card', 'Card details', 'Limits', 'Pin'])));
  });
});

describe('a row that asks a question is a help entry, not an action', () => {
  const row = (text: string, id: string | null = null, extra: Record<string, unknown> = {}) => ({ type: 'android.widget.TextView', id, text, description: null, innerText: null, innerParts: [], clickable: true, enabled: true, inList: true, inNavigation: null, ...extra }) as never;

  it('a question that begins with a question word opens its answer, read-only too', () => {
    for (const label of ['Can I cancel a payment?', 'How do I delete my account?', 'What happens when I log out?', 'How do I send money abroad?', 'Can I add a second card?']) {
      assert.equal(classifyTap(row(label)).kind, 'navigation', label);
    }
    // A question title with its own answer line as a child text: still one help entry.
    assert.equal(classifyTap(row('Can I cancel a payment?', null, { innerParts: ['Can I cancel a payment?', 'Scheduled payments can be stopped'] })).kind, 'navigation');
  });

  it('the cases the safety words were written for stay refused', () => {
    assert.equal(classifyTap(row('Cancel payment', null, { inList: false })).kind, 'destructive');
    assert.equal(classifyTap(row('Delete account?', null, { inList: false })).kind, 'destructive', 'a prompt to act, not a question word');
    assert.equal(classifyTap(row('Cancel this payment?', null, { inList: false })).kind, 'destructive');
    assert.equal(classifyTap(row('Can I cancel a payment?', 'com.acme.bank:id/btn_delete')).kind, 'destructive', 'the id is still read');
    // A row whose own subtitle acts is judged by that subtitle.
    assert.equal(classifyTap(row('Can I stop it?', null, { innerParts: ['Can I stop it?', 'Cancel this payment now'] })).kind, 'destructive');
  });
});

describe('controls the crawl never follows: drag handles, punctuation, trip starts', () => {
  const btn = (text: string | null, id: string | null = null, extra: Record<string, unknown> = {}) => ({ type: 'android.widget.Button', id, text, description: null, innerText: null, innerParts: [], clickable: true, enabled: true, inList: false, inNavigation: null, ...extra }) as never;

  it('a sheet’s drag handle (by label or id) and a punctuation-only label are not routes, write paths or not', async () => {
    const { classifyTap, unsafeStoredRoute } = await import('../src/utils/app-exploration.js');
    for (const allow of [false, true]) {
      assert.equal(classifyTap(btn('Drag handle'), allow).kind, 'unknown');
      assert.equal(classifyTap(btn(null, 'com.maps:id/sheet_drag_handle'), allow).kind, 'unknown');
      assert.equal(classifyTap(btn('Grabber', null, { inList: true }), allow).kind, 'unknown');
      assert.equal(classifyTap(btn('—', null, { inList: true }), allow).kind, 'unknown');
    }
    assert.match(unsafeStoredRoute('Drag handle', undefined, true) ?? '', /drag handle/);
    assert.equal(classifyTap(btn('Handle payments'), true).kind, 'navigation', 'a word inside a label is not a handle');
  });

  it('Start / Go / Navigate are writes (never tapped read-only, refused in stored maps) and never tabs', async () => {
    const { classifyTap, unsafeStoredRoute, parseScreen } = await import('../src/utils/app-exploration.js');
    for (const label of ['Start', 'Go', 'Navigate', 'Start navigation']) {
      assert.equal(classifyTap(btn(label), false).kind, 'action', label);
      assert.equal(classifyTap(btn(label, null, { inNavigation: 'tabs' }), false).kind, 'action', `${label} as a tab`);
      assert.ok(unsafeStoredRoute(label, undefined, false), label);
    }
    // A directions sheet's action row hugs the bottom and spans the width: not a tab bar.
    const b = (t: string, x: number) => `<android.widget.Button class="android.widget.Button" package="com.maps" text="${t}" bounds="[${x},2200][${x + 340},2330]" clickable="true" enabled="true"/>`;
    const sheet = parseScreen(`<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.maps" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${b('Start', 10)}${b('Add stops', 370)}${b('Share', 730)}</android.widget.FrameLayout></hierarchy>`, 'android');
    assert.ok(!sheet.some((e) => e.inNavigation === 'tabs'), 'no tab in a directions sheet');
    const bar = parseScreen(`<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.maps" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${b('Explore', 10)}${b('Saved', 370)}${b('Updates', 730)}</android.widget.FrameLayout></hierarchy>`, 'android');
    assert.equal(bar.filter((e) => e.inNavigation === 'tabs').length, 3, 'a real tab bar still is one');
  });
});

describe('cards that show a value, and e-mail addresses in status text', () => {
  it('a container showing an amount or a masked number, or several texts of its own, is card-like; a button is not', async () => {
    const { cardLike, looksLikeCardLabel } = await import('../src/utils/app-exploration.js');
    const c = (innerParts: string[], text: string | null = null) => ({ type: 'android.view.View', id: null, text, description: null, innerText: innerParts.join(' ') || null, innerParts, clickable: true, enabled: true, inList: false, inNavigation: null }) as never;
    assert.ok(cardLike(c(['Checking', '••0954', 'Available $1,000.00'])));
    assert.ok(cardLike(c(['Savings', 'Interest earned'])));
    assert.ok(!cardLike(c([], 'Transfer')));
    assert.ok(looksLikeCardLabel('Visa **** 1234') && looksLikeCardLabel('Checking XXXX0954') && !looksLikeCardLabel('Bill Pay'));
  });

  it('maskEmails hides addresses', async () => {
    const { maskEmails } = await import('../src/utils/app-exploration.js');
    assert.equal(maskEmails('10 screen(s), 18 tap(s): someone@example.com'), '10 screen(s), 18 tap(s): <email>');
  });
});

describe('advertisements and links to other web sites', () => {
  // The shape of a sponsored result card in a maps app (bounds as read on a phone): the card holds the "Sponsored" mark,
  // photo tiles that open the ad, and Directions / Website buttons.
  const screen = `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.maps" bounds="[0,0][1080,2340]" clickable="false" enabled="true">
    <android.view.ViewGroup class="android.view.ViewGroup" package="com.maps" content-desc="Thai Palace, 4.5 stars" bounds="[0,500][1080,980]" clickable="true" enabled="true"/>
    <android.view.ViewGroup class="android.view.ViewGroup" package="com.maps" bounds="[0,1011][1080,1878]" clickable="true" enabled="true">
      <android.view.ViewGroup class="android.view.ViewGroup" package="com.maps" content-desc="Sponsored" bounds="[56,1037][224,1082]" clickable="false" enabled="true"/>
      <android.view.ViewGroup class="android.view.ViewGroup" package="com.maps" content-desc="About this ad" bounds="[235,1034][286,1085]" clickable="true" enabled="true"/>
      <android.view.ViewGroup class="android.view.ViewGroup" package="com.maps" content-desc="Example Grill, Never-Ending First Course Is Always On Us., , " bounds="[56,1298][455,1675]" clickable="true" enabled="true"/>
      <android.view.ViewGroup class="android.view.ViewGroup" package="com.maps" content-desc="Directions" bounds="[56,1720][389,1833]" clickable="true" enabled="true"/>
    </android.view.ViewGroup>
    <androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.maps" bounds="[0,1900][1080,2300]" clickable="false" enabled="true">
      <android.view.ViewGroup class="android.view.ViewGroup" package="com.maps" bounds="[0,1900][1080,2300]" clickable="true" enabled="true">
        <android.view.ViewGroup class="android.view.ViewGroup" package="com.maps" content-desc="Sponsored" bounds="[56,1920][224,1960]" clickable="false" enabled="true"/>
        <android.view.ViewGroup class="android.view.ViewGroup" package="com.maps" content-desc="Second Grill, Order today" bounds="[56,2000][1000,2200]" clickable="true" enabled="true"/>
      </android.view.ViewGroup>
    </androidx.recyclerview.widget.RecyclerView>
  </android.widget.FrameLayout></hierarchy>`;
  const els = parseScreen(screen, 'android');

  it('nothing inside a sponsored card is tapped, write paths or not; a result outside it is', () => {
    for (const writes of [false, true]) {
      const { taps, unvisited } = candidateTaps(els, writes);
      const label = (e: { text: string | null; description: string | null; innerText: string | null }) => e.text ?? e.description ?? e.innerText ?? '';
      // (Read-only, a lone button whose effect is unknown is not tapped anyway.)
      if (writes) assert.ok(taps.some((t) => /Thai Palace/.test(label(t.element))), `writes ${writes}`);
      assert.ok(!taps.some((t) => /Example Grill|Directions|About this ad/.test(label(t.element))), taps.map((t) => label(t.element)).join(' | '));
      const why = unvisited.find((u) => /^Example Grill/.test(label(u.element)))!.reason;
      if (writes) assert.ok(/part of an advertisement/.test(why), why);
      // A list row inside a sponsored card (followed read-only as a row before): held back in both modes.
      assert.ok(!taps.some((t) => /Second Grill/.test(label(t.element))), `writes ${writes}`);
    }
  });

  // A sponsored card taller than a page: page 1 shows its mark and its carousel, page 2 only the carousel's second tile
  // and an ordinary result. On page 2 nothing marks the card any more; its words do.
  const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.maps" bounds="[0,0][1080,2340]" clickable="false" enabled="true"><androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.maps" bounds="[0,300][1080,2300]" clickable="false" enabled="true">${inner}</androidx.recyclerview.widget.RecyclerView></android.widget.FrameLayout></hierarchy>`;
  const G = (desc: string, b: string, inner = '') => `<android.view.ViewGroup class="android.view.ViewGroup" package="com.maps"${desc ? ` content-desc="${desc}"` : ''} bounds="${b}" clickable="true" enabled="true">${inner}</android.view.ViewGroup>`;
  const tileOne = 'Offers and leaflets, A wide choice in our market halls, , ';
  const tileTwo = 'Example Market Northtown, Discover local specialities in your market hall., , ';
  const pageOne = A(
    G('', '[0,300][1080,1500]',
      `<android.view.ViewGroup class="android.view.ViewGroup" package="com.maps" content-desc="Sponsored" bounds="[56,320][224,365]" clickable="false" enabled="true"/>` +
      G('About this ad', '[235,317][286,368]') +
      G('', '[0,900][1080,1400]', G(tileOne, '[56,920][700,1380]') + G(tileTwo, '[720,920][1364,1380]'))) +
    G('Corner Grocery, 4.4 stars', '[0,1520][1080,1900]'));
  const pageTwo = A(G(tileTwo, '[56,320][700,780]') + G('Second Grocery, 4.1 stars', '[0,900][1080,1300]'));
  const said = (e: { text: string | null; description: string | null; innerText: string | null }) => e.text ?? e.description ?? e.innerText ?? '';

  it('a tile of a sponsored card is still part of the advertisement on the page where the card’s mark has scrolled away', () => {
    for (const writes of [false, true]) {
      const first = candidateTaps(parseScreen(pageOne, 'android'), writes);
      assert.ok(first.ads.some((a) => a.includes('Example Market Northtown')), first.ads.join(' | '));
      // Without what the earlier page said, the tile reads as a row of the list (the gap this closes).
      assert.ok(candidateTaps(parseScreen(pageTwo, 'android'), writes).taps.flatMap((t) => [t.element, ...(t.siblings ?? [])]).some((e) => said(e) === tileTwo), `writes ${writes}`);
      const second = candidateTaps(parseScreen(pageTwo, 'android'), writes, first.ads);
      assert.ok(!second.taps.flatMap((t) => [t.element, ...(t.siblings ?? [])]).some((e) => /Example Market/.test(said(e))), second.taps.map((t) => said(t.element)).join(' | '));
      assert.match(second.unvisited.find((u) => said(u.element) === tileTwo)!.reason, /part of an advertisement/);
      // An ordinary result of the same list is still a route (it shares the tile's row template).
      assert.ok(second.taps.flatMap((t) => [t.element, ...(t.siblings ?? [])]).some((e) => /Second Grocery/.test(said(e))), `writes ${writes}`);
      assert.ok(second.ads.some((a) => a.includes('Example Market Northtown')));
    }
  });

  it('a short label an advertisement also uses ("Directions") is not tied to it by its words alone', () => {
    const ads = ['Sponsored About this ad Directions Call Website'];
    const page = A(G('Directions', '[56,400][389,513]') + G('Opening hours today', '[56,600][1000,713]'));
    const found = candidateTaps(parseScreen(page, 'android'), true, ads);
    const routes = found.taps.flatMap((t) => [t.element, ...(t.siblings ?? [])]).map(said);
    assert.ok(routes.includes('Directions'), routes.join(' | '));
    assert.ok(routes.includes('Opening hours today'), routes.join(' | '));
  });

  // The strip of buttons under a result of a list: Directions and Services beside Call and Share.
  const strip = A(
    G('Corner Grocery, 4.4 stars', '[0,400][1080,800]') +
    G('', '[0,820][1080,940]', G('Directions', '[40,830][300,930]') + G('Services', '[320,830][560,930]') + G('Call', '[580,830][780,930]') + G('Share', '[800,830][1040,930]')));

  it('read-only, a button in a strip of action buttons under a list entry is a button, not a row: recorded, not tapped', () => {
    const readOnly = candidateTaps(parseScreen(strip, 'android'), false);
    assert.ok(readOnly.taps.some((t) => /Corner Grocery/.test(said(t.element))));
    assert.ok(!readOnly.taps.some((t) => /^(Directions|Services)$/.test(said(t.element))), readOnly.taps.map((t) => said(t.element)).join(' | '));
    const why = readOnly.unvisited.find((u) => said(u.element) === 'Directions')!;
    assert.equal(why.kind, 'unknown');
    assert.match(why.reason, /effect is not known; recorded, not tapped/);
    // With write paths the same buttons are followed, as any button whose effect is not known is.
    const writes = candidateTaps(parseScreen(strip, 'android'), true);
    assert.ok(writes.taps.some((t) => said(t.element) === 'Directions'));
  });

  it('a row of a list beside nothing that writes stays a row', () => {
    const plain = A(G('', '[0,820][1080,940]', G('Statements', '[40,830][500,930]') + G('Account details', '[520,830][1040,930]')));
    const found = candidateTaps(parseScreen(plain, 'android'), false);
    const routes = found.taps.flatMap((t) => [t.element, ...(t.siblings ?? [])]).map(said);
    assert.ok(routes.includes('Statements') && routes.includes('Account details'), routes.join(' | '));
  });

  it('links to other web sites are never tapped, however they are worded', async () => {
    const { unsafeStoredRoute } = await import('../src/utils/app-exploration.js');
    const btn = (text: string) => ({ type: 'android.widget.Button', text, id: null, clickable: true, enabled: true }) as Parameters<typeof classifyTap>[0];
    for (const label of ['Website', 'Menu link · poke.house', 'Example Brewhouse, Visit us or check us out online for our menu', 'example.com/menu']) {
      assert.equal(classifyTap(btn(label), true).kind, 'action', label);
      assert.ok(unsafeStoredRoute(label), label);
    }
    for (const label of ['Version 2.0.4', 'Account details', 'Statements', 'Adjust settings']) assert.notEqual(classifyTap(btn(label), true).kind, 'action', label);
  });

  it('an e-mail address in a label (an account row) is not a link to another web site', async () => {
    const { unsafeStoredRoute } = await import('../src/utils/app-exploration.js');
    const row = { type: 'android.widget.TextView', text: 'jane.doe@example.com', id: null, clickable: true, enabled: true, inList: true } as unknown as Parameters<typeof classifyTap>[0];
    assert.equal(classifyTap(row, false).kind, 'navigation');
    assert.equal(unsafeStoredRoute('Signed in as jane.doe@example.com', undefined, true), undefined);
  });
});

describe('keypad keys are typing: never tapped, write paths or not', async () => {
  const { isKeypadKeyLabel, keypadKeys, unsafeStoredRoute, typedInto } = await import('../src/utils/app-exploration.js');
  const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
  const btn = (text: string, i: number, id = '') => `<android.widget.Button class="android.widget.Button" text="${text}"${id ? ` resource-id="${id}"` : ''} bounds="[${40 + (i % 3) * 300},${900 + Math.floor(i / 3) * 200}][${300 + (i % 3) * 300},${1080 + Math.floor(i / 3) * 200}]" clickable="true" enabled="true"/>`;
  const field = (text: string) => `<android.widget.EditText class="android.widget.EditText" resource-id="com.acme.pay:id/amount" text="${text}" bounds="[40,300][1040,420]" clickable="true" enabled="true"/>`;

  it('a decimal-point or backspace key is not a route, with a reason that says it types; a stored one is not replayed', () => {
    for (const label of ['Decimal point .', 'Decimal point', 'Decimal separator ,', 'Backspace', 'Delete digit']) assert.ok(isKeypadKeyLabel(label), label);
    for (const label of ['Point of sale', 'Decimal places', 'Back', 'Delete', '5 items']) assert.ok(!isKeypadKeyLabel(label), label);
    const els = parseScreen(A(`${field('')}${btn('Decimal point .', 0, 'com.acme.pay:id/amount_decimal')}${btn('History', 1)}`), 'android');
    const found = candidateTaps(els, true);
    assert.deepEqual(found.taps.map((t) => t.element.text), ['History']);
    const key = found.unvisited.find((u) => u.element.text === 'Decimal point .')!;
    assert.equal(key.kind, 'action');
    assert.match(key.reason, /keypad.*never types/);
    assert.match(unsafeStoredRoute('Decimal point .', undefined, true) ?? '', /keypad/);
  });

  it('the digits of a keypad are its keys; a calendar and a pager are no keypad', () => {
    const pad = parseScreen(A(['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', 'Help'].map((t, i) => btn(t, i)).join('')), 'android');
    assert.deepEqual([...keypadKeys(pad)].sort(), ['.', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9']);
    const found = candidateTaps(pad, true);
    assert.deepEqual(found.taps.map((t) => t.element.text), ['Help']);
    assert.ok(found.unvisited.filter((u) => /keypad/.test(u.reason)).length >= 10);
    const calendar = parseScreen(A(Array.from({ length: 31 }, (_, i) => btn(String(i + 1), i)).join('')), 'android');
    assert.equal(keypadKeys(calendar).size, 0);
    const pager = parseScreen(A(['1', '2', '3', '4', '5'].map((t, i) => btn(t, i)).join('')), 'android');
    assert.equal(keypadKeys(pager).size, 0);
  });

  it('a tap that only changed what a text field holds typed into it; another screen, or no change, did not', () => {
    const form = (amount: string, extra = '') => parseScreen(A(`<android.widget.TextView class="android.widget.TextView" text="Send money" bounds="[40,100][600,180]" clickable="false" enabled="true"/>${field(amount)}${btn('Max', 0)}${btn('History', 1)}${extra}`), 'android');
    assert.deepEqual(typedInto(form(''), form('250.00')), { field: 'amount', shows: '250.00' });
    assert.equal(typedInto(form(''), form('')), null);
    const other = parseScreen(A(`<android.widget.TextView class="android.widget.TextView" text="Request money" bounds="[40,100][600,180]" clickable="false" enabled="true"/>${field('12')}${btn('Contacts', 0)}${btn('Scan', 1)}${btn('Split', 2)}`), 'android');
    assert.equal(typedInto(form(''), other), null);
    // A password field's content is never quoted.
    const pw = (text: string) => parseScreen(A(`<android.widget.EditText class="android.widget.EditText" resource-id="com.acme.pay:id/pin" password="true" text="${text}" bounds="[40,300][1040,420]" clickable="true" enabled="true"/>${btn('Show', 0)}`), 'android');
    assert.deepEqual(typedInto(pw(''), pw('••')), { field: 'pin', shows: null });
  });
});

describe('ids generated per item: words for the label and the locator', async () => {
  const { looksGeneratedId } = await import('../src/utils/app-exploration.js');
  const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
  const row = (y: number, id: string, texts: string[]) => `<android.view.View class="android.view.View" resource-id="${id}" bounds="[0,${y}][1080,${y + 180}]" clickable="true" enabled="true">${texts.map((t, i) => `<android.widget.TextView class="android.widget.TextView" text="${t}" bounds="[${40 + i * 300},${y + 20}][${300 + i * 300},${y + 100}]" clickable="false" enabled="true"/>`).join('')}</android.view.View>`;

  it('a uuid, a long hex run and a long digit run look generated; names, versions and short numbers do not', () => {
    for (const id of ['order.3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d', 'item_9f86d081884c7d65', 'com.acme.shop:id/row_1733500000', 'msg-00a1b2c3']) assert.ok(looksGeneratedId(id), id);
    for (const id of ['com.acme.shop:id/product_row', 'row_12', 'statement.2026-11', 'feedback', 'account.details', 'deadbeef']) assert.ok(!looksGeneratedId(id), id);
  });

  it('a row with a generated id is located by its words inside the id’s fixed part, with as many as single it out', () => {
    const els = parseScreen(A([
      row(300, 'order.3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d', ['Corner Cafe', 'May 2', '4.50']),
      row(500, 'order.7d1e2f3a-4b5c-4d6e-8f70-a1b2c3d4e5f6', ['Book Barn', 'May 2', '18.00']),
      row(700, 'order.0a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d', ['Corner Cafe', 'May 1', '3.75']),
      row(900, 'order.5c4d3e2f-1a0b-4c9d-8e7f-6a5b4c3d2e1f', []),
    ].join('')), 'android');
    const rows = els.filter((e) => e.id?.startsWith('order.'));
    assert.equal(locatorFor(rows[1], 'android', els)?.value, "//*[starts-with(@resource-id,'order.')][.//*[@text='Book Barn' or @content-desc='Book Barn']]");
    // Two rows start with the same words: the next text tells them apart.
    assert.equal(locatorFor(rows[0], 'android', els)?.value, "//*[starts-with(@resource-id,'order.')][.//*[@text='Corner Cafe' or @content-desc='Corner Cafe']][.//*[@text='May 2' or @content-desc='May 2']]");
    // A row that shows no words (cut by the fold) has only its id.
    assert.equal(locatorFor(rows[3], 'android', els)?.value, "//*[@resource-id='order.5c4d3e2f-1a0b-4c9d-8e7f-6a5b4c3d2e1f']");
    // An id that is not generated is still the locator.
    const named = parseScreen(A(row(300, 'account.details', ['Details'])), 'android');
    assert.equal(locatorFor(named.find((e) => e.id === 'account.details')!, 'android', named)?.value, "//*[@resource-id='account.details']");
  });
});

describe('one screen across a toggle that hides its values; one kind of detail screen with a control more', async () => {
  const { similarScreen, sameKindOfScreen, displayLabel } = await import('../src/utils/app-exploration.js');

  it('a start screen whose amounts are masked after "Hide amounts" is the same screen, not a second one', () => {
    assert.equal(displayLabel('Current ••1234 Available $2,500.00'), displayLabel('Current ••1234 Available $••••••'));
    const tabs = ['Home', 'Pay', 'More'];
    const shown = { title: 'Welcome', fg: '.Main', tabs, labels: ['Hide amounts', 'Current ••1234 Available $2,500.00', 'Reserve ••9876 Available $80.10', 'Card ••5555 Balance $12.00', 'Move', 'Scan', 'Bills', 'Coffee Pending · May 2 -$4.50', ...tabs] };
    const hidden = { title: 'Welcome', fg: '.Main', tabs, labels: ['Show amounts', 'Current ••1234 Available $••••••', 'Reserve ••9876 Available $••••••', 'Card ••5555 Balance $••••••', 'Move', 'Scan', 'Bills', 'Coffee', ...tabs] };
    assert.ok(similarScreen(shown, hidden));
    // Another tab's page with the same title and tab bar but its own routes stays another screen.
    const other = { title: 'Welcome', fg: '.Main', tabs, labels: ['Offers', 'Rewards', 'Invite', 'Limits', ...tabs] };
    assert.ok(!similarScreen(shown, other));
  });

  it('a control that cannot be tapped on one detail screen does not make it another kind; a switch does', () => {
    const nav = [{ label: 'Ask about this order', locator: { using: 'xpath', value: "//*[@resource-id='detail.help']" } }, { label: 'Back', locator: { using: 'xpath', value: "//*[@resource-id='bar.back']" } }];
    const first = { foreground: '.Main', elements: 38, navigation: nav, notVisited: [{ kind: 'unknown' as const, label: 'Pending' }] };
    const second = { foreground: '.Main', elements: 35, navigation: nav, notVisited: [] };
    assert.ok(sameKindOfScreen(first, second));
    assert.ok(!sameKindOfScreen({ ...first, notVisited: [{ kind: 'action' as const, label: 'Notify me' }] }, second));
  });
});

describe('a list of options with one selected: choosing a row is a write', async () => {
  const { choiceRows, dataChange } = await import('../src/utils/app-exploration.js');
  const names = ['By car', 'On foot', 'By bus', 'By bike'];
  // Cells that share one id; the chosen one has value "checked" and a check-mark image inside.
  const iosOptions = (chosen: string) => `<?xml version="1.0"?><AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Trips" label="Trips" enabled="true" visible="true" x="0" y="0" width="390" height="844">
<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" name="Preferences" label="Preferences" enabled="true" visible="true" x="20" y="60" width="200" height="40"/>
<XCUIElementTypeTable type="XCUIElementTypeTable" enabled="true" visible="true" x="0" y="120" width="390" height="600">${names.map((t, i) => `<XCUIElementTypeCell type="XCUIElementTypeCell" name="optionCell" label="${t}"${t === chosen ? ' value="checked"' : ''} enabled="true" visible="true" x="0" y="${120 + i * 50}" width="390" height="50">${t === chosen ? `<XCUIElementTypeImage type="XCUIElementTypeImage" name="checkmark" label="selected" value="checked" enabled="true" visible="true" x="340" y="${130 + i * 50}" width="24" height="24"/>` : ''}</XCUIElementTypeCell>`).join('')}</XCUIElementTypeTable>
</XCUIElementTypeApplication></AppiumAUT>`;
  const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
  const androidRow = (t: string, x: number, y: number, attrs: string, inner = '') => `<android.widget.LinearLayout class="android.widget.LinearLayout" resource-id="com.acme.trips:id/option" bounds="[${x},${y}][${x + 250},${y + 150}]" clickable="true" enabled="true" ${attrs}><android.widget.TextView class="android.widget.TextView" text="${t}" bounds="[${x + 20},${y + 20}][${x + 200},${y + 100}]" clickable="false" enabled="true"/>${inner}</android.widget.LinearLayout>`;
  const androidList = (rows: string) => A(`<androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" bounds="[0,300][1080,1500]" clickable="false" enabled="true">${rows}</androidx.recyclerview.widget.RecyclerView>`);

  it('read-only: no row of the list is a route, each is listed with the reason; with write paths the list is a route', () => {
    const els = parseScreen(iosOptions('On foot'), 'ios');
    assert.deepEqual(els.filter((e) => e.selected).map((e) => e.text), ['On foot']);
    assert.equal(choiceRows(els).size, 4);
    const readOnly = candidateTaps(els, false);
    assert.equal(readOnly.taps.length, 0);
    const listed = readOnly.unvisited.filter((u) => /selects an option.*write paths not allowed/.test(u.reason));
    assert.deepEqual(listed.map((u) => u.element.text), names);
    assert.ok(listed.every((u) => u.kind === 'action'));
    const writes = candidateTaps(els, true);
    assert.equal(writes.taps.length, 1);
    assert.equal(writes.taps[0].collapsed, 3);
  });

  it('Android: selected="true" on a row, a checked radio button or a check-mark image inside it marks the chosen row', () => {
    const marks = ['selected="true"', '', ''];
    const inner = ['', '<android.widget.RadioButton class="android.widget.RadioButton" checked="true" checkable="false" bounds="[200,320][240,360]" clickable="false" enabled="true"/>', '<android.widget.ImageView class="android.widget.ImageView" content-desc="Selected" bounds="[200,320][240,360]" clickable="false" enabled="true"/>'];
    for (const k of [0, 1, 2]) {
      const els = parseScreen(androidList(names.map((t, i) => androidRow(t, 0, 300 + i * 160, i === 1 ? marks[k] : '', i === 1 ? inner[k] : '')).join('')), 'android');
      assert.equal(choiceRows(els).size, 4, `mark ${k}`);
      assert.equal(candidateTaps(els, false).taps.length, 0, `mark ${k}`);
    }
  });

  it('not a list of options: rows that are all marked, rows side by side, and a list with no mark', () => {
    const allMarked = parseScreen(androidList(names.map((t, i) => androidRow(t, 0, 300 + i * 160, 'selected="true"')).join('')), 'android');
    assert.equal(choiceRows(allMarked).size, 0);
    const strip = parseScreen(androidList(names.map((t, i) => androidRow(t, i * 260, 300, i === 0 ? 'selected="true"' : '')).join('')), 'android');
    assert.equal(choiceRows(strip).size, 0);
    const plain = parseScreen(androidList(names.map((t, i) => androidRow(t, 0, 300 + i * 160, '')).join('')), 'android');
    assert.equal(choiceRows(plain).size, 0);
    assert.equal(candidateTaps(plain, false).taps.length, 1);
  });

  it('the change guard: a selected mark that moved to another row is a data change; the same choice read twice is not', () => {
    assert.equal(dataChange(parseScreen(iosOptions('On foot'), 'ios'), parseScreen(iosOptions('By bus'), 'ios')), 'the selection moved from "On foot" to "By bus"');
    assert.equal(dataChange(parseScreen(iosOptions('On foot'), 'ios'), parseScreen(iosOptions('On foot'), 'ios')), null);
  });
});

describe('screenTitle: a heading or a plain text names the screen, never a chip, a button or an e-mail address', async () => {
  const { screenTitle } = await import('../src/utils/app-exploration.js');
  // A chat screen of a made-up app: the top bar holds only a logo and Back, the body a long message, a row of suggestion
  // chips (each a clickable container with its text in a child) and a field with its placeholder in a child.
  const tv = (text: string, y: number, extra = '') => `<android.widget.TextView class="android.widget.TextView" package="com.acme.help" text="${text}" bounds="[60,${y}][900,${y + 60}]" clickable="false" enabled="true"${extra}/>`;
  const chip = (text: string, id: string, x: number) => `<android.view.View class="android.view.View" package="com.acme.help" resource-id="com.acme.help:id/chat.suggestion.${id}" bounds="[${x},1800][${x + 300},1900]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.acme.help" text="${text}" bounds="[${x + 20},1820][${x + 280},1880]" clickable="false" enabled="true"/></android.view.View>`;
  const chat = (extra = '') => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.acme.help" bounds="[0,0][1080,2340]" clickable="false" enabled="true">
${extra}
<android.view.View class="android.view.View" package="com.acme.help" resource-id="com.acme.help:id/chat.message.0" bounds="[40,300][1000,500]" clickable="false" enabled="true">${tv('Hi, I am the assistant of this app. Ask me anything about your accounts.', 320)}</android.view.View>
<android.widget.HorizontalScrollView class="android.widget.HorizontalScrollView" package="com.acme.help" bounds="[0,1780][1080,1920]" scrollable="true" clickable="false" enabled="true">
${chip('Check my orders', 'orders', 20)}${chip('Track a parcel', 'parcel', 340)}
</android.widget.HorizontalScrollView>
<android.widget.EditText class="android.widget.EditText" package="com.acme.help" bounds="[20,2000][900,2120]" clickable="true" enabled="true">${tv('Ask a question', 2030)}</android.widget.EditText>
<android.widget.Button class="android.widget.Button" package="com.acme.help" content-desc="Back" resource-id="com.acme.help:id/topBar.back" bounds="[0,80][140,200]" clickable="true" enabled="true"/>
</android.widget.FrameLayout></hierarchy>`;

  it('a screen whose only short texts are chips and a placeholder is untitled (it was titled after its first chip)', () => {
    const els = parseScreen(chat(), 'android');
    assert.ok(els.find((e) => e.text === 'Check my orders')?.inTappable, 'the chip text is part of a control');
    assert.equal(screenTitle(els), '(untitled screen)');
  });

  it('a plain text after the chips in the tree still names the screen; a heading wins over both', () => {
    // Compose places a scaffold's top bar after its body: the title can come after the chips in the page source.
    assert.equal(screenTitle(parseScreen(chat().replace('</android.widget.FrameLayout></hierarchy>', `${tv('Help chat', 100)}</android.widget.FrameLayout></hierarchy>`), 'android')), 'Help chat');
    assert.equal(screenTitle(parseScreen(chat(`${tv('Today', 240)}${tv('Support', 100, ' heading="true"')}`), 'android')), 'Support');
  });

  it('a text that is only an e-mail address is never the title (an account screen showed the signed-in address first)', () => {
    const account = `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.acme.help" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${tv('someone@example.com', 100)}${tv('Your account', 200)}</android.widget.FrameLayout></hierarchy>`;
    assert.equal(screenTitle(parseScreen(account, 'android')), 'Your account');
  });

  it('a clickable screen-sized container does not make its texts a control', () => {
    const page = `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.acme.help" bounds="[0,0][1080,2340]" clickable="false" enabled="true"><android.widget.ScrollView class="android.widget.ScrollView" package="com.acme.help" bounds="[0,0][1080,2340]" clickable="true" enabled="true">${tv('Order 42', 100)}</android.widget.ScrollView></android.widget.FrameLayout></hierarchy>`;
    assert.equal(screenTitle(parseScreen(page, 'android')), 'Order 42');
  });

  it('an iOS table drawn without its navigation bar is still titled by its first row', () => {
    const ios = `<?xml version="1.0"?><AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Catalog" enabled="true" visible="true" x="0" y="0" width="390" height="844">
<XCUIElementTypeTable type="XCUIElementTypeTable" enabled="true" visible="true" x="0" y="100" width="390" height="700">
<XCUIElementTypeCell type="XCUIElementTypeCell" enabled="true" visible="true" x="0" y="100" width="390" height="44"><XCUIElementTypeStaticText type="XCUIElementTypeStaticText" name="Buttons" label="Buttons" enabled="true" visible="true" x="20" y="110" width="200" height="24"/></XCUIElementTypeCell>
</XCUIElementTypeTable></XCUIElementTypeApplication></AppiumAUT>`;
    assert.equal(screenTitle(parseScreen(ios, 'ios')), 'Buttons');
  });
});
