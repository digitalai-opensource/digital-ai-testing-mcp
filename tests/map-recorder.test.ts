/**
 * The shared map recorder (3.0): what the automatic exploration and guided inspection sessions both use to turn screens
 * into a map. No device: screens are parsed from page sources and handed over, as the caller does after a read.
 */
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { createRecorder, fieldLocator, labelOf } from '../src/api/map-recorder.js';
import { parseScreen, screenSignature } from '../src/utils/app-exploration.js';
import type { Manifest } from '../src/api/app-crawl.js';

const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
const title = (t: string) => `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${t}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>`;
const button = (t: string, id: string, y = 400) => `<android.widget.Button class="android.widget.Button" package="com.example.app" text="${t}" resource-id="com.example.app:id/${id}" bounds="[40,${y}][1040,${y + 120}]" clickable="true" enabled="true"/>`;
const read = (xml: string) => { const els = parseScreen(xml, 'android'); return { els, fg: '.Main', pkg: 'com.example.app', sig: screenSignature(els, '.Main') }; };
const fresh = (): Manifest => ({ app: { platform: 'android', appId: 'com.example.app' }, device: { name: 'Phone', os: 'Android', version: '14' }, startedAt: '', stoppedBecause: '', screens: [], taps: 0, notes: [], settings: { allowWritePaths: false, maxDepth: 3 } });

describe('map recorder', () => {
  it('records a screen with its routes, its not-tapped controls and locators, and recognises it again', () => {
    const m = fresh();
    const rec = createRecorder({ manifest: m, platform: 'android', allowWritePaths: false, domains: null, inApp: (r) => r.pkg === 'com.example.app' });
    const home = read(A(title('Home') + button('Settings', 'settings') + button('Delete account', 'delete', 600)));
    const s = rec.record(home, []);
    assert.equal(s.title, 'Home');
    assert.deepEqual(s.navigation.map((n) => [n.label, n.locator?.value]), [['Settings', 'com.example.app:id/settings']]);
    assert.equal(s.notVisited.find((n) => n.label === 'Delete account')?.kind, 'destructive');
    assert.equal(rec.known(home), s);
    assert.ok(rec.isScreen(home, s));
    assert.equal(m.screens.length, 1);
  });

  it('two screens of one template (one structure, other titles) are two screens; a list left scrolled is still its screen', () => {
    const m = fresh();
    const rec = createRecorder({ manifest: m, platform: 'android', allowWritePaths: false, domains: null, inApp: () => true });
    const account = (name: string) => read(A(title(name) + button('Details', 'details') + button('Statements', 'statements', 600)));
    const checking = rec.record(account('Checking'), []);
    const savings = account('Savings');
    assert.equal(savings.sig, account('Checking').sig, 'the structure leaves the text out');
    assert.equal(rec.known(savings), undefined, 'Savings is not Checking');
    assert.ok(!rec.isScreen(savings, checking));
    const second = rec.record(savings, []);
    assert.equal(rec.known(account('Savings')), second);
    assert.equal(rec.known(account('Checking')), checking);
    // A title read from a row of the stored screen (the list was left scrolled) says nothing against it.
    const row = (t: string) => `<android.widget.LinearLayout class="android.widget.LinearLayout" package="com.example.app" bounds="[0,1000][1080,1150]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${t}" bounds="[40,1010][900,1100]" clickable="false" enabled="true"/></android.widget.LinearLayout>`;
    const list = (t: string) => read(A(title(t) + button('Details', 'details') + button('Statements', 'statements', 600) + row('Transfer to Savings Dec 2, 2026 -$200.00')));
    const stored = rec.record(list('Brokerage'), []);
    assert.equal(rec.known(list('Transfer to Savings')), stored);
  });

  it('refuses a screen of another app, naming a crash when there is one', () => {
    const rec = createRecorder({ manifest: fresh(), platform: 'android', allowWritePaths: false, domains: null, inApp: () => false, crashText: () => 'App keeps stopping' });
    assert.throws(() => rec.record(read(A(title('X'))), []), /the app crashed \("App keeps stopping"\)/);
  });

  it('the login button the crawl logged in with is the login, not a control whose effect is unknown', () => {
    const field = (id: string, y: number, password = false) => `<android.widget.EditText class="android.widget.EditText" package="com.example.app" text="" resource-id="com.example.app:id/${id}" password="${password}" bounds="[40,${y}][1040,${y + 100}]" clickable="true" enabled="true"/>`;
    const screen = () => read(A(title('Welcome') + field('user', 300) + field('pass', 450, true) + button('Sign In', 'signin', 600)));
    const done = createRecorder({ manifest: fresh(), platform: 'android', allowWritePaths: false, domains: null, inApp: () => true }).record(screen(), [], 'done');
    assert.equal(done.loginLocators?.submit?.value, 'com.example.app:id/signin');
    assert.ok(!done.notVisited.some((n) => n.label === 'Sign In'), JSON.stringify(done.notVisited));
    // A login screen the crawl could NOT pass keeps it listed: it is what the user has to look at.
    const needed = createRecorder({ manifest: fresh(), platform: 'android', allowWritePaths: false, domains: null, inApp: () => true }).record(screen(), [], 'needed');
    assert.ok(needed.notVisited.some((n) => n.label === 'Sign In'));
  });

  it('records a change a route left on its screen (the change guard), and the default web domain', () => {
    const m = fresh();
    const rec = createRecorder({ manifest: m, platform: 'android', allowWritePaths: false, domains: null, inApp: () => true });
    const before = read(A(title('Home') + button('Reminders, Off', 'reminders')));
    const s = rec.record(before, []);
    const nav = { label: 'Offers', locator: null };
    rec.sawChange(nav, s, before, read(A(title('Home') + button('Reminders, On', 'reminders'))));
    assert.match((nav as { changedData?: string }).changedData ?? '', /"Reminders, Off" became "Reminders, On"/);
    assert.equal(m.dataChanges?.length, 1);
    const web = read(A(`<android.widget.EditText class="android.widget.EditText" package="com.example.app" resource-id="com.example.app:id/url_bar" text="help.example.com/faq" bounds="[0,0][1080,90]" clickable="false" enabled="true"/>` + title('Help')));
    rec.record(web, [{ label: 'Help', locator: { using: 'id', value: 'x' } }]);
    assert.deepEqual(rec.domains(), ['example.com']);
    assert.deepEqual(m.settings?.allowedDomains, ['example.com']);
  });

  it('labelOf names a control by text, description, child text, id, then type', () => {
    assert.equal(labelOf({ type: 'a.Button', id: 'p:id/x', text: null, description: null, innerText: 'Pay bill', innerParts: [] } as never), 'Pay bill');
    assert.equal(labelOf({ type: 'a.Button', id: null, text: null, description: null, innerText: null, innerParts: [] } as never), 'Button');
  });
});

describe('fieldLocator: a field without an id is found by its caption, its position only as a last resort', () => {
  const field = (cap: string, y: number, pw = false) => `<android.widget.EditText class="android.widget.EditText" package="com.example.app" text="" password="${pw}" bounds="[40,${y}][1040,${y + 140}]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${cap}" bounds="[60,${y + 10}][400,${y + 60}]" clickable="false" enabled="true"/></android.widget.EditText>`;
  it('uses the caption drawn inside a Compose field when no other field has it', () => {
    const els = parseScreen(A(title('Sign in') + field('Username', 300) + field('Password', 500, true)), 'android');
    const fields = els.filter((e) => /EditText/.test(e.type));
    assert.deepEqual(fieldLocator('android', els, fields[0]), { using: 'xpath', value: "//*[contains(@class,'EditText')][.//*[@text='Username']]" });
    assert.deepEqual(fieldLocator('android', els, fields[1]), { using: 'xpath', value: "//*[contains(@class,'EditText')][.//*[@text='Password']]" });
  });
  it('falls back to the position when two fields share a caption', () => {
    const els = parseScreen(A(field('Amount', 300) + field('Amount', 500)), 'android');
    const fields = els.filter((e) => /EditText/.test(e.type));
    assert.deepEqual(fieldLocator('android', els, fields[1]), { using: 'xpath', value: "(//*[contains(@class,'EditText')])[2]" });
  });
});

describe('screen identity', () => {
  const rec = (m = fresh()) => createRecorder({ manifest: m, platform: 'android', allowWritePaths: false, domains: null, inApp: () => true });

  it('two screens built from one template but with different titles are two screens, however alike their routes', () => {
    const r = rec();
    const routes = button('Details', 'details', 400) + button('Help', 'help', 600) + button('More', 'more', 800) + button('Back', 'back', 1000);
    const checking = r.record(read(A(title('Checking') + routes)), []);
    // Another layout detail so the structure (signature) differs a little, as two reads of real account screens do.
    const savings = read(A(title('Savings') + routes + `<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,1000][200,1100]" clickable="false" enabled="true"/>`));
    assert.notEqual(r.known(savings), checking);
  });

  it('a title that is a live value (an amount) on both reads is still the same screen', () => {
    const r = rec();
    const routes = button('Details', 'details', 400) + button('Statements', 'statements', 600) + button('Pay', 'paynow', 800);
    const s = r.record(read(A(title('$1,000.00') + routes)), []);
    const again = read(A(title('$975.50') + routes + `<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,1000][200,1100]" clickable="false" enabled="true"/>`));
    assert.equal(r.known(again), s);
  });

  it('a start screen titled by a live place name is recognised from its first screenful, not from routes found by scrolling', () => {
    const m = fresh();
    const r = rec(m);
    const chip = (place: string) => `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${place} Cloudy, 5°, Moderate" bounds="[40,200][900,260]" clickable="false" enabled="true"/>`;
    const tabs = button('You', 'tab_you', 1900) + button('Contribute', 'tab_contribute', 2100);
    const row = (t: string, y: number) => `<android.widget.LinearLayout class="android.widget.LinearLayout" package="com.example.app" resource-id="com.example.app:id/${t.toLowerCase()}" bounds="[0,${y}][1080,${y + 150}]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${t}" bounds="[40,${y + 20}][900,${y + 120}]" clickable="false" enabled="true"/></android.widget.LinearLayout>`;
    const firstScreenful = `<androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" bounds="[0,300][1080,1000]" clickable="false" enabled="true">${row('Restaurants', 300)}${row('Coffee', 460)}${row('Groceries', 620)}</androidx.recyclerview.widget.RecyclerView>`;
    const s = r.record(read(A(title('Griesheim') + chip('Griesheim') + firstScreenful + tabs)), []);
    // Routes a scroll found further down: a fresh read never shows them.
    for (const [k, label] of ['Local gems', 'Top list', 'Pub crawl', 'Dinner picks', 'Hotels', 'See all', 'Trending', 'Events'].entries()) s.navigation.push({ label, locator: { using: 'id', value: `x${k}` }, scrollPage: 1 + (k % 3) });
    const back = read(A(title('Sossenheim') + chip('Sossenheim') + firstScreenful + tabs + `<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,1000][200,1100]" clickable="false" enabled="true"/>`));
    assert.equal(r.known(back), s);
    // A plain title is not live: another screen with the same routes and another title stays another screen.
    const other = read(A(title('Settings') + firstScreenful + tabs + `<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,1200][200,1300]" clickable="false" enabled="true"/>`));
    assert.notEqual(r.known(other), s);
  });

  it('the same title in the same named container is the same screen, however its routes were read (a screen that keeps animating)', () => {
    const r = rec();
    const box = (inner: string) => `<android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" resource-id="ControlsView" bounds="[0,200][1080,2000]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout>`;
    const s = r.record(read(A(title('Controls') + box(button('Slider', 'slider', 400) + button('Stepper', 'stepper', 600) + button('Switch', 'sw', 800)))), []);
    const midAnimation = read(A(title('Controls') + box(button('Page 1 of 10', 'pager', 1000) + button('Increment', 'inc', 1200))));
    assert.equal(r.known(midAnimation), s);
  });

  it('a route label\u2019s "(+N similar rows)" never gets into a screen title', () => {
    const r = rec();
    r.record(read(A(title('Maps') + button('Home', 'home', 400))), []);
    const s = r.record(read(A(title('Maps') + button('Close', 'close', 400) + button('Share', 'share', 600))), [{ label: 'Heilbronner Straße, 53 min (+1 similar rows)', locator: { using: 'id', value: 'row' } }]);
    assert.equal(s.title, 'Maps (Heilbronner Straße, 53 min)');
  });

  it('a home screen read with one route more is the same screen: rows a menu added do not count, and is not recorded twice with a suffix', () => {
    const m = fresh();
    const r = rec(m);
    const tabBar = `<com.google.android.material.bottomnavigation.BottomNavigationView class="com.google.android.material.bottomnavigation.BottomNavigationView" package="com.example.app" bounds="[0,2100][1080,2340]" clickable="false" enabled="true">${button('Home', 'tab_home', 2120)}${button('Cards', 'tab_cards', 2120)}${button('More', 'tab_more', 2120)}</com.google.android.material.bottomnavigation.BottomNavigationView>`;
    const own = button('Statements', 'statements', 400) + button('Help', 'help', 600);
    const s = r.record(read(A(title('Welcome, Pat') + own + tabBar)), []);
    // The crawl expanded a list of this screen as a menu: its rows were added to the stored routes.
    for (const k of [1, 2, 3, 4]) s.navigation.push({ label: `Account ${k}`, locator: { using: 'id', value: `acc${k}` }, menuOf: 'Account 0' });
    const again = read(A(title('Welcome, Pat') + own + button('Offers', 'offers', 800) + tabBar));
    assert.notEqual(again.sig, s.signature);
    assert.equal(r.known(again), s);
    assert.equal(m.screens.length, 1);
  });
});

describe('collapseAlike: untapped controls that differ only by a number are one entry', async () => {
  const { collapseAlike } = await import('../src/api/map-recorder.js');
  const unknown = (label: string) => ({ label, kind: 'unknown' as const, reason: `"${label}": a button whose effect is not known; recorded, not tapped (write paths not allowed for this session)` });

  it('labelled buttons collapse although each reason quotes its own label', () => {
    const years = Array.from({ length: 20 }, (_, i) => unknown(`Go to year ${2001 + i}`));
    const out = collapseAlike([unknown('Help'), ...years]);
    assert.deepEqual(out.map((n) => n.label), ['Help', 'Go to year 2001 (+19 similar)']);
    assert.match(out[1].reason, /^"Go to year 2001": a button whose effect is not known/);
  });

  it('controls of another kind or left for another reason stay apart, and so do fields', () => {
    const list = [
      unknown('Page 1'), unknown('Page 2'),
      { label: 'Page 3', kind: 'action' as const, reason: '"Page 3" may change data (write paths not allowed for this session)' },
      { label: 'Page 4', kind: 'unknown' as const, reason: 'not tappable' },
      ...[1, 2, 3].map((i) => ({ label: `Line ${i}`, kind: 'input' as const, reason: 'a text field: typing is never done without the user' })),
    ];
    assert.deepEqual(collapseAlike(list).map((n) => n.label), list.map((n) => n.label));
  });
});

describe('a screen with no title of its own', () => {
  it('is named after the route that reached it, and still recognised as the untitled screen it is', async () => {
    const { titleFromRoute } = await import('../src/api/map-recorder.js');
    const m = fresh();
    const rec = createRecorder({ manifest: m, platform: 'android', allowWritePaths: false, domains: null, inApp: () => true });
    // Only control texts on it: a chip (a clickable container with its text in a child) and a Back button.
    const chip = (t: string, id: string) => `<android.view.View class="android.view.View" package="com.example.app" resource-id="com.example.app:id/${id}" bounds="[20,1800][400,1900]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${t}" bounds="[40,1820][380,1880]" clickable="false" enabled="true"/></android.view.View>`;
    const chat = read(A(chip('Check my orders', 'chip.orders') + button('Back', 'back', 80)));
    const step = { label: 'Chat with us Our assistant, available every day', locator: { using: 'id' as const, value: 'com.example.app:id/help.chat' } };
    const s = rec.record(chat, [step]);
    assert.equal(s.title, 'Chat with us Our assistant, available…');
    assert.equal(s.rawTitle, '(untitled screen)');
    assert.equal(rec.known(chat), s);
    assert.equal(titleFromRoute('Short label'), 'Short label');
    // At the start screen there is no route: it stays untitled.
    assert.equal(createRecorder({ manifest: fresh(), platform: 'android', allowWritePaths: false, domains: null, inApp: () => true }).record(chat, []).title, '(untitled screen)');
  });
});
