/**
 * Guided inspection sessions record a map (3.0): the screens the user goes through, the routes they took with the best
 * locator of each tapped control, and writes they made. A scripted phone: no device, no network.
 */
import { describe, it, beforeEach, vi } from 'vitest';
import assert from 'node:assert/strict';

const phone = vi.hoisted(() => ({ screen: 'home', pkg: 'com.example.app', remindersOn: false, commands: 0 }));
const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
const title = (t: string) => `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${t}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>`;
const button = (t: string, id: string, y: number) => `<android.widget.Button class="android.widget.Button" package="com.example.app" text="${t}" resource-id="com.example.app:id/${id}" bounds="[40,${y}][1040,${y + 120}]" clickable="true" enabled="true"/>`;
const SCREENS: Record<string, () => string> = {
  home: () => A(title('Home') + button('Settings', 'settings', 400) + button(phone.remindersOn ? 'Reminders, On' : 'Reminders, Off', 'reminders', 600)),
  settings: () => A(title('Settings') + button('About', 'about', 400)),
  about: () => A(title('About') + `<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,300][200,380]" clickable="false" enabled="true"/>`),
};

vi.mock('../src/api/webdriver.js', () => ({
  getPageSource: vi.fn(async () => SCREENS[phone.screen]()),
  getForegroundActivity: vi.fn(async () => `.${phone.screen}`),
  getForegroundPackage: vi.fn(async () => phone.pkg),
  getForegroundBundleId: vi.fn(async () => phone.pkg),
  // The element a test "taps": its rectangle on the current screen.
  getElementRect: vi.fn(async () => ({ x: 40, y: 400, width: 1000, height: 120 })),
  // Commands sent that can change the screen (the real count comes from the HTTP layer).
  screenCommandCount: vi.fn(() => phone.commands),
}));

const { openInspectionMap, beforeInspectionTap, afterInspectionAction, closeInspectionMap, inspectionMapFor, inspectionMapId, noteInspectionTyping } = await import('../src/api/inspection-map.js');
// The older tests walk one or two taps; the minimum a session needs before its map is saved is tested on its own.
const kept = (h: string) => { const r = closeInspectionMap(h, 0); if (!r || 'notSaved' in r) throw new Error('no map saved'); return r; };
const device = { name: 'Phone', os: 'Android', version: '14' };

describe('guided sessions record a map', () => {
  beforeEach(() => { phone.screen = 'home'; phone.pkg = 'com.example.app'; phone.remindersOn = false; });

  it('records the screens and the route the user took, with the tapped control’s own locator', async () => {
    openInspectionMap('h1', { platform: 'android', appId: 'com.example.app', device });
    const step = await beforeInspectionTap('h1', 'settings-el');
    assert.deepEqual(step, { label: 'Settings', locator: { using: 'id', value: 'com.example.app:id/settings' } }, 'the locator found on the screen, not the agent’s selector');
    phone.screen = 'settings';
    const line = await afterInspectionAction('h1', step);
    assert.match(line ?? '', /Map: new screen "Settings" \(2 screens mapped\)/);
    const m = inspectionMapFor('h1')!;
    assert.equal(m.source, 'inspection');
    const home = m.screens.find((s) => s.title === 'Home')!;
    const nav = home.navigation.find((n) => n.label === 'Settings')!;
    assert.equal(nav.leadsTo, 'Settings');
    assert.equal(nav.by, 'user');
    assert.deepEqual(m.screens.find((s) => s.title === 'Settings')!.path.map((p) => p.label), ['Settings']);
    const saved = kept('h1');
    assert.match(saved.id, /^map-[a-z0-9]+$/, 'new maps (both modes) are map-…; explore-… ids stay readable');
    assert.equal(saved.manifest.screens.length, 2);
  });

  it('a session from another map saves a NEW map naming it (the source is never changed); a one-tap look saves none', async () => {
    phone.screen = 'home';
    openInspectionMap('k1', { platform: 'android', appId: 'com.example.app', device });
    let step = await beforeInspectionTap('k1', 'settings-el');
    phone.screen = 'settings'; await afterInspectionAction('k1', step);
    const source = kept('k1');
    const before = JSON.stringify(source.manifest);
    // A reproduction: starts from that map, taps one control, stops.
    phone.screen = 'home';
    openInspectionMap('k2', { platform: 'android', appId: 'com.example.app', device, continueMap: { id: source.id, manifest: source.manifest } });
    step = await beforeInspectionTap('k2', 'settings-el');
    phone.screen = 'settings'; await afterInspectionAction('k2', step);
    const look = closeInspectionMap('k2');
    assert.ok(look && 'notSaved' in look, 'one tap: no map');
    assert.match((look as { notSaved: string }).notSaved, new RegExp(`tapped 1 element\\(s\\) on the way \\(fewer than 2\\).*map ${source.id} is unchanged`));
    // A walk from it: two taps, saved under a new id that names the source.
    phone.screen = 'home';
    openInspectionMap('k3', { platform: 'android', appId: 'com.example.app', device, continueMap: { id: source.id, manifest: source.manifest } });
    step = await beforeInspectionTap('k3', 'settings-el');
    phone.screen = 'settings'; await afterInspectionAction('k3', step);
    step = await beforeInspectionTap('k3', 'about-el');
    phone.screen = 'about'; await afterInspectionAction('k3', step);
    assert.equal(inspectionMapId('k3'), source.id, 'check_locators names the map the session started from (where a repair goes)');
    const walk = closeInspectionMap('k3');
    assert.ok(walk && !('notSaved' in walk));
    assert.notEqual(walk.id, source.id, 'a new map');
    assert.equal(walk.manifest.continuedFrom, source.id);
    assert.equal(JSON.stringify(source.manifest), before, 'the source map is not changed');
  });

  it('a tap by coordinates records the screen reached but no route', async () => {
    openInspectionMap('h2', { platform: 'android', appId: 'com.example.app', device });
    await afterInspectionAction('h2');
    phone.screen = 'about';
    await afterInspectionAction('h2');
    const m = kept('h2').manifest;
    assert.deepEqual(m.screens.map((s) => s.title).sort(), ['About', 'Home']);
    assert.ok(m.screens.every((s) => s.navigation.every((n) => !n.leadsTo)), 'no route from a point');
  });

  it('coming back to a screen the user changed marks the route as a user write (never replayed automatically)', async () => {
    openInspectionMap('h3', { platform: 'android', appId: 'com.example.app', device });
    const step = await beforeInspectionTap('h3', 'settings-el');
    phone.screen = 'settings';
    await afterInspectionAction('h3', step);
    // While on Settings the user turns reminders on (a write), then goes back.
    phone.remindersOn = true;
    phone.screen = 'home';
    await afterInspectionAction('h3');
    const m = kept('h3').manifest;
    const nav = m.screens.find((s) => s.title === 'Home')!.navigation.find((n) => n.label === 'Settings')!;
    assert.match(nav.changedData ?? '', /"Reminders, Off" became "Reminders, On"/);
    assert.equal(nav.userWrite, true);
    const { unsafeStep } = await import('../src/api/app-crawl.js');
    assert.match(unsafeStep({ label: 'Settings', locator: nav.locator }, m.screens.find((s) => s.title === 'Home'), false) ?? '', /changed the app/);
  });

  it('another app in front is not mapped; a session with nothing mapped saves nothing', async () => {
    openInspectionMap('h4', { platform: 'android', appId: 'com.example.app', device });
    phone.pkg = 'com.other.app';
    // A session that has not walked the app (no element tapped) says nothing about a map: a launch and a Home key are a look.
    assert.equal(await afterInspectionAction('h4'), null);
    assert.equal(closeInspectionMap('h4', 0), null);
  });

  it('once the session walks the app, another app in front is said once per app, not after every action', async () => {
    openInspectionMap('h4b', { platform: 'android', appId: 'com.example.app', device });
    const step = await beforeInspectionTap('h4b', 'settings-el');
    phone.screen = 'settings'; await afterInspectionAction('h4b', step);
    phone.pkg = 'com.other.app';
    assert.match(await afterInspectionAction('h4b') ?? '', /com\.other\.app is in front, not the app: not mapped/);
    assert.equal(await afterInspectionAction('h4b'), null, 'said once');
    closeInspectionMap('h4b', 0);
  });

  it('a session started without an app adopts the first app in front that is not a launcher', async () => {
    openInspectionMap('h5', { platform: 'android', appId: null, device });
    phone.pkg = 'com.sec.android.app.launcher';
    assert.equal(await afterInspectionAction('h5'), null);
    phone.pkg = 'com.example.app';
    assert.match(await afterInspectionAction('h5') ?? '', /new screen "Home"/);
    assert.equal(kept('h5').manifest.app.appId, 'com.example.app');
  });
});

describe('a guided login is recorded like an exploration\u2019s', () => {
  it('the login screen gets its field locators and the screens after it start over (tests log in first)', async () => {
    const login = A(title('Banking') + `<android.widget.EditText class="android.widget.EditText" package="com.example.app" resource-id="com.example.app:id/user" text="jdoe" bounds="[40,300][1040,400]" clickable="true" enabled="true"/><android.widget.EditText class="android.widget.EditText" package="com.example.app" resource-id="com.example.app:id/pass" password="true" text="" bounds="[40,450][1040,550]" clickable="true" enabled="true"/>` + button('Sign In', 'signin', 400));
    SCREENS.login = () => login;
    phone.screen = 'login'; phone.pkg = 'com.example.app';
    openInspectionMap('h6', { platform: 'android', appId: 'com.example.app', device });
    // The user name field still shows what was typed when Sign In is tapped.
    noteInspectionTyping('h6', 'jdoe');
    const step = await beforeInspectionTap('h6', 'signin');
    phone.screen = 'home';
    await afterInspectionAction('h6', step);
    const m = kept('h6').manifest;
    const ls = m.screens.find((s) => s.title === 'Banking')!;
    assert.equal(ls.login, 'done');
    assert.deepEqual(ls.loginLocators, { user: { using: 'id', value: 'com.example.app:id/user' }, password: { using: 'id', value: 'com.example.app:id/pass' }, submit: { using: 'id', value: 'com.example.app:id/signin' } });
    assert.deepEqual(m.screens.find((s) => s.title === 'Home')!.path, [], 'the screen after the login is the start');
    assert.ok(!JSON.stringify(m).includes('jdoe'), 'the typed user name is nowhere in the map');
  });

  it('leaving the login screen by another control (a "Forgot password" link) is a route, not the login', async () => {
    const field = (id: string, y: number, extra = '') => `<android.widget.EditText class="android.widget.EditText" package="com.example.app" resource-id="com.example.app:id/${id}" text="" bounds="[40,${y}][1040,${y + 100}]" clickable="true" enabled="true" ${extra}/>`;
    // The scripted phone answers every tap with the rectangle at y 400: that is the Forgot password link here.
    SCREENS.login2 = () => A(title('Banking') + field('user', 200) + field('pass', 310, 'password="true"') + button('Forgot password?', 'forgot', 400) + button('Sign In', 'signin', 600));
    SCREENS.reset = () => A(title('Reset password') + button('Send link', 'send', 800));
    phone.screen = 'login2'; phone.pkg = 'com.example.app';
    openInspectionMap('h7', { platform: 'android', appId: 'com.example.app', device });
    const step = await beforeInspectionTap('h7', 'forgot');
    assert.equal(step?.label, 'Forgot password?');
    phone.screen = 'reset';
    await afterInspectionAction('h7', step);
    const m = kept('h7').manifest;
    const ls = m.screens.find((s) => s.title === 'Banking')!;
    assert.equal(ls.login, undefined, 'nothing was typed and the control is not a submit: not a login');
    assert.equal(ls.loginLocators, undefined);
    assert.equal(ls.navigation.find((n) => n.label === 'Forgot password?')?.leadsTo, 'Reset password');
    assert.equal(m.screens.find((s) => s.title === 'Reset password')!.path.length, 1, 'the screen behind the link keeps its route');
  });
});

describe('the app a guided map names', () => {
  it('a session that installed the app from the repository makes a repository map (its tests install it too)', async () => {
    phone.screen = 'home'; phone.pkg = 'com.example.app';
    openInspectionMap('h7', { platform: 'android', appId: 'com.example.app', device, app: 'cloud:com.example.app/.Main', activity: '.Main' });
    await afterInspectionAction('h7');
    const m = kept('h7').manifest;
    assert.equal(m.app.source, 'repository');
    assert.equal(m.app.appRef, 'cloud:com.example.app/.Main');
    assert.equal(m.app.activity, '.Main');
    openInspectionMap('h8', { platform: 'android', appId: 'com.example.app', device });
    await afterInspectionAction('h8');
    assert.equal(kept('h8').manifest.app.source, 'installed', 'no app capability: the app was already on the phone');
  });
});

describe('go_to_screen replays a mapped route', async () => {
  const { goToMappedScreen } = await import('../src/api/inspection-map.js');
  const { unsafePath } = await import('../src/api/app-crawl.js');
  // A map with Home → Settings → About, made by a guided session.
  const build = async (handle: string) => {
    phone.screen = 'home'; phone.pkg = 'com.example.app'; phone.remindersOn = false;
    openInspectionMap(handle, { platform: 'android', appId: 'com.example.app', device });
    let step = await beforeInspectionTap(handle, 'settings-el');
    phone.screen = 'settings'; await afterInspectionAction(handle, step);
    step = await beforeInspectionTap(handle, 'about-el');
    phone.screen = 'about'; await afterInspectionAction(handle, step);
  };
  const deps = (taps: string[]) => ({
    launch: async () => { phone.screen = 'home'; },
    find: async (_u: string, v: string) => (phone.screen === 'home' && /settings/.test(v) ? 'e-settings' : phone.screen === 'settings' && /about/.test(v) ? 'e-about' : null),
    tap: async (id: string) => { taps.push(id); phone.screen = id === 'e-settings' ? 'settings' : id === 'e-about' ? 'about' : phone.screen; },
    type: async () => undefined,
    swipeUp: async () => undefined,
    pollMs: 0,
    unsafePath: (m: import('../src/api/app-crawl.js').Manifest, x: import('../src/api/app-crawl.js').ManifestScreen) => unsafePath(m, x, false),
  });

  it('launches the app and taps the stored steps to the screen', async () => {
    await build('g1');
    const taps: string[] = [];
    const r = await goToMappedScreen('g1', 'About', deps(taps));
    assert.equal(r.ok, true, r.text);
    assert.deepEqual(taps, ['e-settings', 'e-about']);
    assert.match(r.text, /On "About" \(2 steps replayed from the map\)/);
    // Not started from a map: check_locators names no map to repair.
    assert.equal(inspectionMapId('g1'), undefined);
    closeInspectionMap('g1', 0);
  });

  it('a step that is not found means the app changed there', async () => {
    await build('g2');
    const d = deps([]);
    const r = await goToMappedScreen('g2', 'About', { ...d, find: async (u, v) => (/about/.test(v) ? null : d.find(u, v)) });
    assert.equal(r.ok, false);
    assert.match(r.text, /Step 2 of 2, "About", was not found: the app changed here/);
    closeInspectionMap('g2', 0);
  });

  it('a first-launch step the phone does not show is skipped; any other missing step still stops the replay', async () => {
    await build('g4');
    const m = inspectionMapFor('g4')!;
    // The map was made on a fresh install: "Settings" was the way past a welcome screen.
    for (const s of m.screens) for (const st of s.path) if (st.label === 'Settings') st.once = true;
    const taps: string[] = [];
    const d = deps(taps);
    // This phone is already past it: the app opens on Settings.
    const r = await goToMappedScreen('g4', 'About', { ...d, launch: async () => { phone.screen = 'settings'; } });
    assert.equal(r.ok, true, r.text);
    assert.deepEqual(taps, ['e-about']);
    assert.match(r.text, /not shown, so skipped: "Settings" \(a first-launch screen the app shows once\)/);
    closeInspectionMap('g4', 0);
  });

  it('a route that changed data is refused, and an unknown screen lists the mapped ones', async () => {
    await build('g3');
    const m = inspectionMapFor('g3')!;
    m.screens.find((s) => s.title === 'Home')!.navigation.find((n) => n.label === 'Settings')!.changedData = 'the switch "x" turned on';
    const r = await goToMappedScreen('g3', 'About', deps([]));
    assert.equal(r.ok, false);
    assert.match(r.text, /is not replayed: it is reached only through "Settings"/);
    assert.match((await goToMappedScreen('g3', 'Nowhere', deps([]))).text, /No screen "Nowhere" in the map\. Mapped screens: Home; Settings; About/);
    closeInspectionMap('g3', 0);
  });
});

describe('go_to_screen logs in first when the app shows its login (recognised by its fields)', async () => {
  const { goToMappedScreen } = await import('../src/api/inspection-map.js');
  it('types the saved login into the stored fields and taps submit, then follows the route', async () => {
    const field = (id: string, pw = false, extra = '') => `<android.widget.EditText class="android.widget.EditText" package="com.example.app" resource-id="com.example.app:id/${id}"${pw ? ' password="true"' : ''} text="" bounds="[40,${pw ? 450 : 300}][1040,${pw ? 550 : 400}]" clickable="true" enabled="true"/>${extra}`;
    // Recorded filled in (an extra hint view while typing); shown empty later: a different layout, the same login.
    SCREENS.login = () => A(title('Banking') + field('user') + field('pass', true) + button('Sign In', 'signin', 400));
    phone.screen = 'login'; phone.pkg = 'com.example.app';
    openInspectionMap('l1', { platform: 'android', appId: 'com.example.app', device });
    let step = await beforeInspectionTap('l1', 'signin');
    phone.screen = 'home'; await afterInspectionAction('l1', step);
    step = await beforeInspectionTap('l1', 'settings-el');
    phone.screen = 'settings'; await afterInspectionAction('l1', step);
    SCREENS.login = () => A(title('Banking') + `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Forgot password?" bounds="[40,800][600,860]" clickable="false" enabled="true"/>` + field('user') + field('pass', true) + button('Sign In', 'signin', 400));
    const typed: string[] = []; const taps: string[] = [];
    const r = await goToMappedScreen('l1', 'Settings', {
      launch: async () => { phone.screen = 'login'; },
      find: async (_u, v) => (phone.screen === 'login' ? `f:${v}` : phone.screen === 'home' && /settings/.test(v) ? 'e-settings' : null),
      tap: async (id) => { taps.push(id); if (/signin/.test(id)) phone.screen = 'home'; else if (id === 'e-settings') phone.screen = 'settings'; },
      type: async (_id, t) => { typed.push(t); },
      swipeUp: async () => undefined, pollMs: 0,
      unsafePath: () => undefined,
      login: { username: 'qa', password: 'pw' },
    });
    assert.equal(r.ok, true, r.text + ' | map: ' + inspectionMapFor('l1')!.screens.map((x) => x.title + '=' + x.signature).join(', '));
    assert.deepEqual(typed, ['qa', 'pw']);
    assert.ok(taps.some((t) => /signin/.test(t)) && taps.includes('e-settings'));
    assert.ok(!JSON.stringify(inspectionMapFor('l1')).includes('"pw"'), 'the typed login is not in the map');
    closeInspectionMap('l1', 0);
  });
});

describe('a screen reached without a tap on an element has no known route', async () => {
  const { goToMappedScreen } = await import('../src/api/inspection-map.js');
  const { unsafePath, resumableRoutes, screenAtPath } = await import('../src/api/app-crawl.js');
  const { proposeFlows } = await import('../src/utils/exploration-flows.js');
  const byTitle = (h: string, t: string) => inspectionMapFor(h)!.screens.find((s) => s.title === t)!;
  beforeEach(() => { phone.screen = 'home'; phone.pkg = 'com.example.app'; phone.remindersOn = false; });

  it('it does not take the route of the screen before, and neither do the screens opened from it', async () => {
    openInspectionMap('n1', { platform: 'android', appId: 'com.example.app', device });
    // Home -> Settings by an element tap (a real route), back on Home, then a tap on a POINT opens About.
    const step = await beforeInspectionTap('n1', 'settings-el');
    phone.screen = 'settings'; await afterInspectionAction('n1', step);
    phone.screen = 'about'; await afterInspectionAction('n1');
    const about = byTitle('n1', 'About');
    assert.equal(about.noRoute, true);
    assert.deepEqual(about.path, [], 'not the route of Settings, the screen before');
    const m = inspectionMapFor('n1')!;
    assert.equal(screenAtPath(m, [])?.title, 'Home', 'the start screen is still the one with the empty route');
    assert.ok(!proposeFlows(m).some((f) => f.screen === 'About'), 'no test is proposed for it');
    assert.ok(!resumableRoutes(m, true).some((r) => r.screen === 'About'), 'a resume does not look for it');
    const r = await goToMappedScreen('n1', 'About', { launch: async () => undefined, find: async () => null, tap: async () => undefined, type: async () => undefined, swipeUp: async () => undefined, pollMs: 0, unsafePath: (mf, x) => unsafePath(mf, x, false) });
    assert.equal(r.ok, false);
    assert.match(r.text, /No route to "About" is known/);
    const saved = kept('n1').manifest;
    assert.ok(saved.notes.some((n) => /^No route is known to "About"/.test(n)), saved.notes.join(' | '));
  });

  it('a later tap on an element that opens it records the route', async () => {
    openInspectionMap('n2', { platform: 'android', appId: 'com.example.app', device });
    await afterInspectionAction('n2', null, 'launch');
    phone.screen = 'settings'; await afterInspectionAction('n2'); // a tap on a point
    assert.equal(byTitle('n2', 'Settings').noRoute, true);
    // Opened from a screen with no route: no route either.
    let step = await beforeInspectionTap('n2', 'about-el');
    phone.screen = 'about'; await afterInspectionAction('n2', step);
    assert.equal(byTitle('n2', 'About').noRoute, true);
    // Back on Home, Settings is opened by its button: now it has a route, and so has About when opened from it again.
    phone.screen = 'home'; await afterInspectionAction('n2');
    step = await beforeInspectionTap('n2', 'settings-el');
    phone.screen = 'settings'; await afterInspectionAction('n2', step);
    assert.equal(byTitle('n2', 'Settings').noRoute, undefined);
    assert.deepEqual(byTitle('n2', 'Settings').path.map((p) => p.label), ['Settings']);
    step = await beforeInspectionTap('n2', 'about-el');
    phone.screen = 'about'; await afterInspectionAction('n2', step);
    assert.deepEqual(byTitle('n2', 'About').path.map((p) => p.label), ['Settings', 'About']);
    assert.equal(byTitle('n2', 'About').noRoute, undefined);
    assert.ok(!kept('n2').manifest.notes.some((n) => /^No route is known/.test(n)));
  });

  it('a launch shows the start screen, and a state of the same screen keeps that screen’s route', async () => {
    openInspectionMap('n3', { platform: 'android', appId: 'com.example.app', device });
    const step = await beforeInspectionTap('n3', 'settings-el');
    phone.screen = 'settings'; await afterInspectionAction('n3', step);
    // The same screen with a sheet open (same title, other controls), reached by a swipe: a state of Settings.
    SCREENS.settingsSheet = () => A(title('Settings') + button('Share', 'share', 400) + button('Copy link', 'copy', 600) + button('Print', 'print', 800));
    phone.screen = 'settingsSheet'; await afterInspectionAction('n3');
    const sheet = inspectionMapFor('n3')!.screens.find((s) => s.notVisited.some((n) => n.label === 'Share'))!;
    assert.equal(sheet.noRoute, undefined);
    assert.deepEqual(sheet.path.map((p) => p.label), ['Settings']);
    // launch_app from there to a screen not seen yet: the app's start, an empty route that is real.
    SCREENS.welcome = () => A(title('Welcome') + button('Start', 'start', 400));
    phone.screen = 'welcome'; await afterInspectionAction('n3', null, 'launch');
    const welcome = byTitle('n3', 'Welcome');
    assert.equal(welcome.noRoute, undefined);
    assert.deepEqual(welcome.path, []);
    closeInspectionMap('n3', 0);
    delete SCREENS.settingsSheet; delete SCREENS.welcome;
  });
});

describe('recording does not hold a tap up: the screen is read after an action, not before the next tap', async () => {
  const { getPageSource } = await import('../src/api/webdriver.js');
  const { setInspectionApp } = await import('../src/api/inspection-map.js');
  const reads = () => vi.mocked(getPageSource).mock.calls.length;
  beforeEach(() => { phone.screen = 'home'; phone.pkg = 'com.example.app'; phone.remindersOn = false; phone.commands = 0; });

  it('a tap that follows a recorded action reads nothing before it; the route is still the control’s own locator', async () => {
    openInspectionMap('r1', { platform: 'android', appId: 'com.example.app', device });
    await afterInspectionAction('r1', null, 'launch'); // the launch was read
    const before = reads();
    const step = await beforeInspectionTap('r1', 'settings-el'); // the tap itself is sent after this call
    assert.equal(reads(), before, 'no page source before the tap');
    assert.deepEqual(step, { label: 'Settings', locator: { using: 'id', value: 'com.example.app:id/settings' } });
    closeInspectionMap('r1', 0);
  });

  it('reads once before the tap when a command that can change the screen was sent since the last read', async () => {
    openInspectionMap('r2', { platform: 'android', appId: 'com.example.app', device });
    await afterInspectionAction('r2', null, 'launch');
    // A swipe (not recorded) moved the app to another screen.
    phone.commands++; phone.screen = 'settings';
    const before = reads();
    const step = await beforeInspectionTap('r2', 'about-el');
    assert.equal(reads(), before + 1, 'one read, not a settled series');
    assert.equal(step?.label, 'About', 'matched on the screen as it is now, not the remembered one');
    closeInspectionMap('r2', 0);
  });

  it('reads once when the remembered screen has no control where the tap lands (the screen changed by itself)', async () => {
    openInspectionMap('r3', { platform: 'android', appId: 'com.example.app', device });
    phone.screen = 'about'; // nothing tappable at the tapped rectangle
    await afterInspectionAction('r3', null, 'launch');
    phone.screen = 'settings'; // the content loaded since: no command was sent
    const before = reads();
    const step = await beforeInspectionTap('r3', 'about-el');
    assert.equal(reads(), before + 1);
    assert.equal(step?.label, 'About');
    closeInspectionMap('r3', 0);
  });

  it('another app launched in the session stops the recording, says so once, and keeps the first app’s map', async () => {
    openInspectionMap('r4', { platform: 'android', appId: 'com.example.app', device });
    const step = await beforeInspectionTap('r4', 'settings-el');
    phone.screen = 'settings'; await afterInspectionAction('r4', step);
    // launch_app of another app: the tool names it, then asks for the map line.
    setInspectionApp('r4', 'com.other.app');
    phone.pkg = 'com.other.app'; phone.screen = 'home';
    const alert = await afterInspectionAction('r4', null, 'launch');
    assert.match(alert ?? '', /RECORDING STOPPED\. This session's map is of com\.example\.app \(2 screens\), and com\.other\.app was launched/);
    assert.match(alert ?? '', /Tell the user/);
    // Nothing more is recorded, and the alert is not repeated.
    assert.equal(await beforeInspectionTap('r4', 'settings-el'), null);
    assert.equal(await afterInspectionAction('r4'), null);
    const saved = kept('r4').manifest;
    assert.equal(saved.app.appId, 'com.example.app');
    assert.deepEqual(saved.screens.map((s) => s.title).sort(), ['Home', 'Settings']);
    assert.ok(saved.notes.some((n) => /Recording stopped when com\.other\.app was launched/.test(n)));
  });

  it('with nothing mapped yet, the session simply works on the app launched', async () => {
    openInspectionMap('r5', { platform: 'android', appId: 'com.first.app', device });
    setInspectionApp('r5', 'com.example.app', '.Main');
    assert.match(await afterInspectionAction('r5', null, 'launch') ?? '', /new screen "Home"/);
    const saved = kept('r5').manifest;
    assert.equal(saved.app.appId, 'com.example.app');
    assert.equal(saved.app.activity, '.Main');
  });
});

describe('a session that only looks (no element tapped) gives no map warnings', async () => {
  const { setInspectionApp } = await import('../src/api/inspection-map.js');
  it('launching another app after a look says nothing; the recording still stops', async () => {
    phone.screen = 'home'; phone.pkg = 'com.example.app';
    openInspectionMap('q1', { platform: 'android', appId: 'com.example.app', device });
    await afterInspectionAction('q1', null, 'launch');
    setInspectionApp('q1', 'com.other.app');
    phone.pkg = 'com.other.app';
    assert.equal(await afterInspectionAction('q1', null, 'launch'), null);
    assert.ok(inspectionMapFor('q1')!.notes.some((n) => /Recording stopped/.test(n)));
    closeInspectionMap('q1', 0);
  });
});

describe('the screen after an action is read in the background', async () => {
  const { recordAfterAction, inspectionMapIdle, setInspectionApp } = await import('../src/api/inspection-map.js');
  beforeEach(() => { phone.screen = 'home'; phone.pkg = 'com.example.app'; phone.remindersOn = false; phone.commands = 0; });

  it('the answer does not wait for the read; the map is complete once the recorder is idle', async () => {
    openInspectionMap('b1', { platform: 'android', appId: 'com.example.app', device });
    const started = Date.now();
    assert.equal(recordAfterAction('b1', null, 'launch'), null, 'nothing to say yet');
    assert.ok(Date.now() - started < 100, 'returned at once');
    assert.equal(inspectionMapFor('b1')!.screens.length, 0, 'the read is still under way');
    await inspectionMapIdle('b1');
    assert.deepEqual(inspectionMapFor('b1')!.screens.map((s) => s.title), ['Home']);
    closeInspectionMap('b1', 0);
  });

  it('the next tap waits for it, so the route starts on the screen the action reached; its line comes with the next answer', async () => {
    openInspectionMap('b2', { platform: 'android', appId: 'com.example.app', device });
    recordAfterAction('b2', null, 'launch');
    // The agent taps Settings before the launch's read has finished.
    const step = await beforeInspectionTap('b2', 'settings-el');
    assert.equal(step?.label, 'Settings');
    phone.screen = 'settings';
    const line = recordAfterAction('b2', step);
    assert.match(line ?? '', /^Map, after the app launch \(the screen the session was on before this action\): new screen "Home" \(1 screen mapped\)\./);
    await inspectionMapIdle('b2');
    const m = inspectionMapFor('b2')!;
    assert.equal(m.screens.find((s) => s.title === 'Home')!.navigation.find((n) => n.label === 'Settings')!.leadsTo, 'Settings');
    assert.deepEqual(m.screens.find((s) => s.title === 'Settings')!.path.map((p) => p.label), ['Settings']);
    // The tap's own line comes with the answer after it, and names the tap it describes.
    phone.screen = 'home';
    assert.match(recordAfterAction('b2', null, undefined, 'press_back') ?? '', /^Map, after your previous tap \("Settings"\): new screen "Settings"/);
    await inspectionMapIdle('b2');
    // An action the recorder has no label for is named by the tool's own description, not "your previous action".
    assert.match(recordAfterAction('b2', null) ?? '', /^Map, after your previous press_back: /);
    await inspectionMapIdle('b2');
    closeInspectionMap('b2', 0);
  });

  it('actions recorded one after the other keep their order, whatever the pace', async () => {
    openInspectionMap('b3', { platform: 'android', appId: 'com.example.app', device });
    recordAfterAction('b3', null, 'launch');
    const first = await beforeInspectionTap('b3', 'settings-el');
    phone.screen = 'settings'; recordAfterAction('b3', first);
    const second = await beforeInspectionTap('b3', 'about-el');
    phone.screen = 'about'; recordAfterAction('b3', second);
    await inspectionMapIdle('b3');
    assert.deepEqual(inspectionMapFor('b3')!.screens.map((s) => [s.title, s.path.map((p) => p.label).join(' > ')]), [['Home', ''], ['Settings', 'Settings'], ['About', 'Settings > About']]);
    closeInspectionMap('b3', 0);
  });

  it('a read during which another command reached the phone is not taken for the screen before the next tap', async () => {
    const { getPageSource } = await import('../src/api/webdriver.js');
    openInspectionMap('b4', { platform: 'android', appId: 'com.example.app', device });
    // A swipe is sent while the recorder reads the screen after the launch.
    vi.mocked(getPageSource).mockImplementationOnce(async () => { phone.commands++; return SCREENS[phone.screen](); });
    vi.mocked(getPageSource).mockImplementationOnce(async () => { phone.commands++; return SCREENS[phone.screen](); });
    await afterInspectionAction('b4', null, 'launch');
    const before = vi.mocked(getPageSource).mock.calls.length;
    await beforeInspectionTap('b4', 'settings-el');
    assert.equal(vi.mocked(getPageSource).mock.calls.length, before + 1, 'read again before the tap');
    closeInspectionMap('b4', 0);
  });

  it('the alert that recording stopped is given at once, not a step later', async () => {
    openInspectionMap('b5', { platform: 'android', appId: 'com.example.app', device });
    await afterInspectionAction('b5', null, 'launch');
    const step = await beforeInspectionTap('b5', 'settings-el');
    phone.screen = 'settings'; await afterInspectionAction('b5', step);
    setInspectionApp('b5', 'com.other.app');
    assert.match(recordAfterAction('b5', null, 'launch') ?? '', /RECORDING STOPPED/);
    assert.equal(recordAfterAction('b5'), null);
    closeInspectionMap('b5', 0);
  });
});

describe('the phone’s screen against a screen of the map (check_locators)', async () => {
  const { compareWithMapScreen } = await import('../src/api/inspection-map.js');
  beforeEach(() => { phone.screen = 'home'; phone.pkg = 'com.example.app'; phone.remindersOn = false; phone.commands = 0; });

  it('says whether the phone shows it, and what changed: a route gone, one added, a locator changed for the same label', async () => {
    openInspectionMap('c1', { platform: 'android', appId: 'com.example.app', device });
    await afterInspectionAction('c1', null, 'launch');
    const step = await beforeInspectionTap('c1', 'settings-el');
    phone.screen = 'settings'; await afterInspectionAction('c1', step);
    // A new build: Settings has its About button under another id and a new Help button.
    SCREENS.settings2 = () => A(title('Settings') + button('About', 'about_app', 400) + button('Help', 'help', 600));
    phone.screen = 'settings2';
    const c = (await compareWithMapScreen('c1', 'Settings'))!;
    assert.equal(c.target, 'Settings');
    assert.deepEqual(c.routesAdded, ['Help']);
    assert.deepEqual(c.locatorsChanged, [{ label: 'About', before: 'com.example.app:id/about', after: 'com.example.app:id/about_app' }]);
    phone.screen = 'home';
    const h = (await compareWithMapScreen('c1', 'Settings'))!;
    assert.equal(h.shown, false);
    assert.equal(h.known, 'Home');
    assert.equal((await compareWithMapScreen('c1', 'Nowhere'))!.target, undefined);
    closeInspectionMap('c1', 0);
    delete SCREENS.settings2;
  });
});
