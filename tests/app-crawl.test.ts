import { describe, it, expect, vi, beforeEach, assert } from 'vitest';

// The crawler against a scripted phone: no network, no device.
// script: an optional scripted app (a tap changes what the next read shows); without it the phone shows one screen.
const phone: { reads: number; failAfter: number; failMessage?: string; ios: boolean; iosApps?: Record<string, string>; script?: { source: () => string; tap: (locator: string) => void; back: () => void; swipe?: (fromY: number, toY: number) => void; find?: (locator: string) => boolean; pkg?: () => string }; lastFind?: string } = { reads: 0, failAfter: Infinity, ios: false };
const home = `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">
<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Home" bounds="[40,100][600,180]" clickable="false" enabled="true"/>
<android.widget.Button class="android.widget.Button" package="com.example.app" text="Accounts" resource-id="com.example.app:id/accounts" bounds="[40,400][1040,520]" clickable="true" enabled="true"/>
<android.widget.Button class="android.widget.Button" package="com.example.app" text="Settings" resource-id="com.example.app:id/settings" bounds="[40,600][1040,720]" clickable="true" enabled="true"/>
</android.widget.FrameLayout></hierarchy>`;

const iosHome = `<?xml version="1.0"?><AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Example" label="Example" enabled="true" visible="true" x="0" y="0" width="390" height="844">
<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" name="Home" label="Home" enabled="true" visible="true" x="20" y="60" width="200" height="40"/>
<XCUIElementTypeButton type="XCUIElementTypeButton" name="accounts" label="Accounts" enabled="true" visible="true" x="20" y="300" width="350" height="50"/>
</XCUIElementTypeApplication></AppiumAUT>`;

vi.mock('../src/api/webdriver.js', () => ({
  createInspectionSession: vi.fn(async () => ({ handle: 'h1', deviceName: 'Test Phone', deviceOs: 'Android', deviceVersion: '14', deviceUDID: 'SER1', sessionFormat: 'w3c' })),
  quitInspectionSession: vi.fn(async () => undefined),
  getPageSource: vi.fn(async () => {
    phone.reads++;
    if (phone.reads > phone.failAfter) throw new Error(phone.failMessage ?? 'socket hang up');
    if (phone.script) return phone.script.source();
    return phone.ios ? iosHome : home;
  }),
  findFirstElementId: vi.fn(async (_h: string, _u: string, value: string) => { phone.lastFind = value; return phone.script?.find && !phone.script.find(value) ? null : 'el-1'; }),
  swipeScreen: vi.fn(async (_h: string, _x: number, fromY: number, _x2: number, toY: number) => { phone.script?.swipe?.(fromY, toY); return 'w3c-actions'; }),
  tapElement: vi.fn(async () => { if (phone.script) phone.script.tap(phone.lastFind ?? ''); else phone.failAfter = phone.reads; }),
  typeIntoElement: vi.fn(async () => undefined),
  clearElement: vi.fn(async () => undefined),
  pressBack: vi.fn(async () => { phone.script?.back(); }),
  launchApp: vi.fn(async () => undefined),
  appControl: vi.fn(async () => undefined),
  getForegroundActivity: vi.fn(async () => '.MainActivity'),
  getForegroundPackage: vi.fn(async () => phone.script?.pkg?.() ?? 'com.example.app'),
  getForegroundBundleId: vi.fn(async () => 'com.example.app'),
  adbShell: vi.fn(async (_h: string, cmd: string) => (cmd === 'pm' ? 'package:/data/app/base.apk' : '')),
  getAlertInfo: vi.fn(async () => { throw new Error('no alert'); }),
  handleAlert: vi.fn(async () => undefined),
  installedAppVersion: vi.fn(async (_h: string, appId: string) => {
    if (phone.iosApps === undefined) throw new Error('mobile: listApps failed');
    const v = phone.iosApps[appId];
    if (!v) throw new Error(`${appId} is not installed on this iPhone (mobile: isAppInstalled).`);
    return { name: v, code: '7', source: 'mobile: listApps' };
  }),
}));

const { exploreApp } = await import('../src/api/app-crawl.js');

describe('a phone that stops answering mid-run', () => {
  beforeEach(() => { phone.reads = 0; phone.failAfter = Infinity; phone.failMessage = undefined; phone.ios = false; });

  it('keeps what was mapped, says why it stopped, and leaves the rest to a resume on another phone', async () => {
    const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 10, maxMinutes: 5, maxDepth: 4, allowWritePaths: true }, () => undefined, new AbortController().signal);
    expect(m.screens.length).toBe(1);
    expect(m.stoppedBecause).toMatch(/phone did not respond after 1 screen/);
    expect(m.stoppedBecause).toMatch(/resumeFrom continues on another phone/);
    expect(m.notes.some((n) => /The run ended early on Test Phone/.test(n))).toBe(true);
    expect(m.frontier?.length ?? 0).toBeGreaterThan(0);
    const { TROUBLED_PHONE_NOTE } = await import('../src/api/app-crawl.js');
    expect(m.notes.some((n) => TROUBLED_PHONE_NOTE.test(n)), 'a resume of this map asks for another phone').toBe(true);
    expect(TROUBLED_PHONE_NOTE.test('The run ended early on Pixel: timeout. The phone stopped answering; a resume uses another phone.'), 'maps saved with the earlier wording still count').toBe(true);
  }, 60_000);

  it('an app that stops running mid-run: the map is kept and a resume asks for another phone; the message is cut at a word', async () => {
    phone.failMessage = `The application under test with bundle id 'com.example.app' is not running, possibly crashed ${'and the driver says more about it '.repeat(12)}`;
    const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 10, maxMinutes: 5, maxDepth: 4, allowWritePaths: true }, () => undefined, new AbortController().signal);
    expect(m.stoppedBecause).toMatch(/the app stopped running \(it may have crashed\) on Test Phone after 1 screen/);
    expect(m.stoppedBecause).toMatch(/resumeFrom continues on another phone/);
    const { TROUBLED_PHONE_NOTE } = await import('../src/api/app-crawl.js');
    const note = m.notes.find((n) => /the app stopped running/.test(n)) ?? '';
    expect(TROUBLED_PHONE_NOTE.test(note), 'a resume of this map asks for another phone').toBe(true);
    expect(note).toMatch(/Driver message: .* [A-Za-z]+…$/);
  }, 60_000);

  it('clipAtWord never cuts inside a word', async () => {
    const { clipAtWord } = await import('../src/api/app-crawl.js');
    expect(clipAtWord('short', 20)).toBe('short');
    expect(clipAtWord('the phone stopped answering the request', 20)).toBe('the phone stopped…');
  });

  it('a phone that never answers at all is still an error (nothing to keep)', async () => {
    phone.failAfter = 0;
    await expect(exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 10, maxMinutes: 5, maxDepth: 4, allowWritePaths: true }, () => undefined, new AbortController().signal)).rejects.toThrow(/could not be read twice/);
  }, 60_000);
});

describe('a session start the platform could not prepare', () => {
  beforeEach(() => { phone.reads = 0; phone.failAfter = Infinity; phone.ios = false; phone.script = undefined; });
  const target = { platform: 'android' as const, appId: 'com.example.app', installed: true };
  const limits = { maxScreens: 1, maxMinutes: 5, maxDepth: 1, allowWritePaths: false };

  it('is tried once more, and the map says the first start failed', async () => {
    const { createInspectionSession } = await import('../src/api/webdriver.js');
    vi.mocked(createInspectionSession).mockRejectedValueOnce(new Error('Session creation failed: HTTP 500: failed to prepare the Android session.'));
    const said: string[] = [];
    const m = await exploreApp(target, limits, (t) => { said.push(t); }, new AbortController().signal);
    expect(m.screens.length).toBe(1);
    expect(m.notes.some((n) => /first session start failed with a platform error \(Session creation failed: HTTP 500: failed to prepare the Android session\.\); the second start worked/.test(n))).toBe(true);
    expect(said.some((t) => /trying once more/.test(t))).toBe(true);
  }, 60_000);

  it('a second failure says it happened twice and names another phone as the way out', async () => {
    const { createInspectionSession } = await import('../src/api/webdriver.js');
    vi.mocked(createInspectionSession)
      .mockRejectedValueOnce(new Error('Session creation failed: HTTP 500: failed to prepare the Android session.'))
      .mockRejectedValueOnce(new Error('Session creation failed: HTTP 502: bad gateway'));
    await expect(exploreApp(target, limits, () => undefined, new AbortController().signal)).rejects.toThrow(/HTTP 502[\s\S]*could not prepare a phone twice in a row: try another phone \(deviceQuery/);
  }, 60_000);

  it('a failure with a known cause is not retried', async () => {
    const { createInspectionSession } = await import('../src/api/webdriver.js');
    vi.mocked(createInspectionSession).mockClear();
    vi.mocked(createInspectionSession).mockRejectedValueOnce(new Error('Session creation failed: HTTP 500: No available device matching the query'));
    await expect(exploreApp(target, limits, () => undefined, new AbortController().signal)).rejects.toThrow(/no phone matched/);
    expect(vi.mocked(createInspectionSession)).toHaveBeenCalledTimes(1);
  }, 60_000);
});

describe('an iOS app already on the phone (Appium Server)', () => {
  beforeEach(() => { phone.reads = 0; phone.failAfter = Infinity; phone.ios = true; phone.script = undefined; });

  it("records the installed version from the phone's app list", async () => {
    phone.iosApps = { 'com.example.app': '4.2.1' };
    const m = await exploreApp({ platform: 'ios', appId: 'com.example.app', installed: true }, { maxScreens: 1, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, () => undefined, new AbortController().signal);
    assert.equal(m.app.version, '4.2.1');
    assert.ok(!m.notes.some((n) => /could not be read/.test(n)), m.notes.join(' | '));
    phone.iosApps = undefined;
  }, 60_000);

  it('stops when the app is not installed on the phone, and notes a version it could not read', async () => {
    phone.iosApps = {};
    const m = await exploreApp({ platform: 'ios', appId: 'com.example.app', installed: true }, { maxScreens: 1, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, () => undefined, new AbortController().signal);
    assert.match(m.stoppedBecause, /not installed on Test Phone/);
    assert.equal(m.screens.length, 0);
    phone.iosApps = undefined;
    const n = await exploreApp({ platform: 'ios', appId: 'com.example.app', installed: true }, { maxScreens: 1, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, () => undefined, new AbortController().signal);
    assert.ok(n.notes.some((x) => /installed version could not be read from the iPhone \(mobile: listApps failed\)/.test(x)), n.notes.join(' | '));
  }, 60_000);
});

describe('a resume judges stored routes by today\u2019s rules before following any', () => {
  beforeEach(() => { phone.reads = 0; phone.failAfter = Infinity; phone.ios = false; });

  it('an App Store page and a Get route from an older map are noted, never queued, never reached', async () => {
    const prev = {
      app: { platform: 'ios', appId: 'com.example.app', source: 'installed' }, device: { name: 'Old Phone', os: 'Android', version: '14' },
      startedAt: '2026-11-29T00:00:00Z', stoppedBecause: 'stopped short', taps: 3, notes: ['The installed version could not be read from the iPhone: the manifest names no version.'], runs: 1,
      screens: [
        { title: 'Old store page', signature: 'old-store', path: [{ label: 'App Store' }], navigation: [
          { label: 'Get', locator: { using: 'accessibility id', value: 'ProductPageExtension.offerButton[state=get]' } },
          { label: 'Artwork', locator: { using: 'accessibility id', value: 'ProductPageExtension.shelfItem.productTopLockup[id=x]' } },
        ], notVisited: [] },
        { title: 'Old other', signature: 'old-other', path: [{ label: 'More' }], navigation: [
          { label: 'Install', locator: { using: 'accessibility id', value: 'installButton' } },
          { label: 'View in App Store', locator: { using: 'accessibility id', value: 'storeLink' } },
        ], notVisited: [] },
      ],
    };
    // The phone then fails at once: a stored route that is still open would be tried (and fail); none may be.
    phone.ios = true;
    const m = await exploreApp({ platform: 'ios', appId: 'com.example.app', installed: true }, { maxScreens: 10, maxMinutes: 5, maxDepth: 4, allowWritePaths: true, resume: prev as never }, () => undefined, new AbortController().signal);
    const notes = m.screens.filter((s) => s.signature.startsWith('old-')).flatMap((s) => s.navigation.map((n) => n.note ?? ''));
    assert.equal(notes.length, 4);
    for (const n of notes) assert.match(n, /^not tapped: /);
    assert.match(notes[0], /App Store page/);
    assert.ok(!(m.frontier ?? []).some((f) => f.screen.startsWith('Old')));
    assert.equal(new Set(m.notes).size, m.notes.length, 'no note twice');
  }, 60_000);
});

describe('a form is never committed, and a resume never replays a commit', async () => {
  const { resumableRoutes, unsafePath, unsafeStep } = await import('../src/api/app-crawl.js');
  const { parseScreen, candidateTaps, backControl, classifyTap } = await import('../src/utils/app-exploration.js');
  const { findFirstElementId } = await import('../src/api/webdriver.js');
  beforeEach(() => { phone.reads = 0; phone.failAfter = Infinity; phone.ios = false; vi.mocked(findFirstElementId).mockClear(); });

  // The details screen the run reached: Close and Done in the navigation bar, the address in a text field, a switch.
  const details = `<?xml version="1.0"?><AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Maps" label="Maps" enabled="true" visible="true" x="0" y="0" width="375" height="667">
<XCUIElementTypeNavigationBar type="XCUIElementTypeNavigationBar" name="EditShortcutView" enabled="true" visible="true" x="0" y="0" width="375" height="56">
<XCUIElementTypeButton type="XCUIElementTypeButton" name="Close" label="Close" enabled="true" visible="true" x="16" y="10" width="36" height="36"/>
<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" name="Details" label="Details" enabled="true" visible="true" x="150" y="10" width="80" height="36"/>
<XCUIElementTypeButton type="XCUIElementTypeButton" name="Done" label="Done" enabled="true" visible="true" x="320" y="10" width="40" height="36"/>
</XCUIElementTypeNavigationBar>
<XCUIElementTypeTextField type="XCUIElementTypeTextField" name="street" label="Street" value="Main Street 1" enabled="true" visible="true" x="16" y="120" width="340" height="44"/>
<XCUIElementTypeSwitch type="XCUIElementTypeSwitch" name="Create a Contact Card" label="Create a Contact Card" value="0" enabled="true" visible="true" x="16" y="300" width="340" height="44"/>
</XCUIElementTypeApplication></AppiumAUT>`;

  it('Done on a screen with a form is not a route and not the way back; Close is', () => {
    const els = parseScreen(details, 'ios');
    const { taps, unvisited } = candidateTaps(els, true);
    assert.ok(!taps.some((t) => t.element.text === 'Done' || t.element.description === 'Done'), 'Done is never a route, write paths or not');
    assert.match(unvisited.find((u) => /Done/.test(u.reason))!.reason, /saves what the form holds/);
    const back = backControl(els)!;
    assert.equal(back.text ?? back.description ?? back.id, 'Close');
    // Without a form, Done is still a way to close a sheet; on an editor screen (EditShortcutView) it saves, fields or not.
    const noFields = details.replace(/<XCUIElementTypeTextField[^>]*\/>\n<XCUIElementTypeSwitch[^>]*\/>/, '');
    const sheet = parseScreen(noFields.replace('EditShortcutView', 'PlaceCardView'), 'ios');
    assert.ok(candidateTaps(sheet, false).taps.some((t) => /Done/.test(t.element.text ?? t.element.description ?? '')));
    assert.ok(!candidateTaps(parseScreen(noFields, 'ios'), true).taps.some((t) => /Done/.test(t.element.text ?? t.element.description ?? '')), 'an editor screen saves with Done');
  });

  it('Create on a form is a commit too, and "Create …" is a write read-only', () => {
    const guide = parseScreen(details.replace('name="Done" label="Done"', 'name="Create" label="Create"'), 'ios');
    assert.ok(!candidateTaps(guide, true).taps.some((t) => /Create$/.test(t.element.text ?? t.element.description ?? '')));
    assert.equal(classifyTap({ type: 'XCUIElementTypeButton', text: 'Create Guide', id: null, clickable: true, enabled: true } as never, false).kind, 'action');
    assert.notEqual(classifyTap({ type: 'XCUIElementTypeButton', text: 'New Guide', id: null, clickable: true, enabled: true } as never, false).kind, 'action');
  });

  it('a checkable control that is not a switch or check box is not called one (it was "a switch or check box" for "Start")', () => {
    const chip = classifyTap({ type: 'android.widget.Button', text: 'Start', id: null, clickable: true, enabled: true, checkable: true } as never, true);
    assert.deepEqual([chip.kind, /switch or check box/.test(chip.reason), /turns on or off/.test(chip.reason)], ['action', false, true]);
    const sw = classifyTap({ type: 'android.widget.Switch', text: 'Wi-Fi', id: null, clickable: true, enabled: true, checkable: true } as never, true);
    assert.equal(sw.reason, 'a switch or check box changes a setting');
  });

  it('a row whose centre lies on a write tile is not tapped; one whose centre is a gap is (favourites row)', () => {
    const row = (tileX: number) => `<?xml version="1.0"?><AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Maps" label="Maps" enabled="true" visible="true" x="0" y="0" width="375" height="667">
<XCUIElementTypeTable type="XCUIElementTypeTable" enabled="true" visible="true" x="0" y="190" width="375" height="400">
<XCUIElementTypeCell type="XCUIElementTypeCell" name="ShortcutsRowTableViewCell" label="Favorites" enabled="true" visible="true" x="0" y="200" width="375" height="100">
<XCUIElementTypeButton type="XCUIElementTypeButton" name="ShortcutTile" label="Home, Add" enabled="true" visible="true" x="${tileX}" y="210" width="90" height="80"/>
</XCUIElementTypeCell>
</XCUIElementTypeTable>
<XCUIElementTypeButton type="XCUIElementTypeButton" name="More" label="More" enabled="true" visible="true" x="300" y="150" width="60" height="30"/>
</XCUIElementTypeApplication></AppiumAUT>`;
    const onTile = candidateTaps(parseScreen(row(140), 'ios'), false);
    assert.ok(!onTile.taps.some((t) => t.element.id === 'ShortcutsRowTableViewCell'), 'centre (187, 250) is on the Add tile');
    assert.match(onTile.unvisited.find((u) => u.element.id === 'ShortcutsRowTableViewCell')!.reason, /centre is on "Home, Add"/);
    assert.ok(onTile.taps.some((t) => t.element.text === 'More' || t.element.description === 'More'));
    // Read-only: a row that HOLDS a write control is not tapped either, even when its centre misses it (a maps app's
    // "Home · Set home" row opened the set-a-place screen).
    const offTile = candidateTaps(parseScreen(row(10), 'ios'), false);
    assert.ok(!offTile.taps.some((t) => t.element.id === 'ShortcutsRowTableViewCell'), 'read-only: the row holds the Add tile');
    assert.match(offTile.unvisited.find((u) => u.element.id === 'ShortcutsRowTableViewCell')!.reason, /holds "Home, Add"/);
    // With write paths allowed the tile is a route of its own and the row is tapped.
    const written = candidateTaps(parseScreen(row(10), 'ios'), true);
    assert.ok(written.taps.some((t) => t.element.id === 'ShortcutsRowTableViewCell'), 'write paths on: the row is tapped');
  });

  it('a read-only crawl leaves a row holding a "Set home" button, a "Saved trips" heading is no write message, and "Save changes" commits', async () => {
    const { dataChange, isCommitLabel, candidateTaps, parseScreen } = await import('../src/utils/app-exploration.js');
    const page = `<?xml version="1.0"?><hierarchy rotation="0">
<android.widget.FrameLayout package="com.example.maps" class="android.widget.FrameLayout" bounds="[0,0][1080,2000]" clickable="false" enabled="true">
<android.view.ViewGroup package="com.example.maps" class="android.view.ViewGroup" resource-id="com.example.maps:id/place_row" bounds="[0,400][1080,560]" clickable="true" enabled="true">
<android.widget.TextView package="com.example.maps" class="android.widget.TextView" text="Home" bounds="[40,420][400,470]" clickable="false" enabled="true"/>
<android.widget.Button package="com.example.maps" class="android.widget.Button" text="Set home" bounds="[800,430][1040,530]" clickable="true" enabled="true"/>
</android.view.ViewGroup>
<android.widget.TextView package="com.example.maps" class="android.widget.TextView" text="View history" bounds="[40,700][1040,800]" clickable="true" enabled="true"/>
</android.widget.FrameLayout></hierarchy>`;
    const c = candidateTaps(parseScreen(page, 'android'), false);
    assert.ok(!c.taps.some((t) => t.element.id === 'com.example.maps:id/place_row'), 'the row that holds Set home');
    assert.ok(c.taps.some((t) => t.element.text === 'View history'));
    const el = (text: string) => ({ type: 'android.widget.TextView', text, clickable: false, enabled: true, innerParts: [] }) as never;
    assert.equal(dataChange([el('Your lists')], [el('Your lists'), el('Saved trips')]), null);
    assert.match(dataChange([el('Your lists')], [el('Your lists'), el('Saved to Your lists')]) ?? '', /Saved to Your lists/);
    assert.match(dataChange([el('Inbox')], [el('Inbox'), el('Message sent')]) ?? '', /Message sent/);
    assert.ok(isCommitLabel('Save changes') && isCommitLabel('Update password') && isCommitLabel('Done'));
    assert.ok(!isCommitLabel('Save changes to your profile now please'), 'a sentence is no commit button');
  });

  it('add / pin tiles are write paths: not followed read-only; "Pinned" is navigation', () => {
    const tile = (label: string) => classifyTap({ type: 'XCUIElementTypeButton', text: label, id: 'PinnedTile', clickable: true, enabled: true, inList: true } as never, false).kind;
    assert.equal(tile('Home, Add'), 'action');
    assert.equal(tile('Pin'), 'action');
    assert.equal(tile('Add to Library'), 'action');
    assert.equal(tile('Pinned'), 'navigation');
    assert.equal(tile('Saved Places'), 'navigation');
    assert.equal(tile('Work, Add Main Street 1, Close by Add'), 'action');
    assert.equal(tile('Edit list Favorites Private · 0 places'), 'action');
    assert.equal(tile('+ Add'), 'action');
    // The verbs inside prose are not the control's action.
    assert.equal(tile('The Infatuation 20 of our favorite spots for small plates'), 'navigation');
    assert.equal(tile('Favorites, 0 places Edit image Favorites 0 places'), 'navigation');
    assert.equal(tile('Address'), 'navigation');
    // An id names the action wherever the verb sits in it; other words that start like a verb do not count.
    const byId = (id: string) => classifyTap({ type: 'XCUIElementTypeButton', text: 'Nearby Transit', id, clickable: true, enabled: true, inList: true } as never, false).kind;
    assert.equal(byId('MultiTextView-PinButton'), 'action');
    assert.equal(byId('ActionRowItemTypeAddToFavorites'), 'action');
    assert.equal(byId('LibraryListLinkCell.Pinned'), 'navigation');
    assert.equal(byId('AddressCell'), 'navigation');
  });

  it('an id several tiles share is narrowed by the label, so a tap never lands on the first tile (live: "Nearby Transit" opened "Home, Add")', async () => {
    const { locatorFor } = await import('../src/utils/app-exploration.js');
    const tiles = `<?xml version="1.0"?><AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Maps" label="Maps" enabled="true" visible="true" x="0" y="0" width="375" height="667">
<XCUIElementTypeButton type="XCUIElementTypeButton" name="PinnedTile" label="Home, Add" enabled="true" visible="true" x="10" y="100" width="80" height="80"/>
<XCUIElementTypeButton type="XCUIElementTypeButton" name="PinnedTile" label="Nearby Transit" enabled="true" visible="true" x="100" y="100" width="80" height="80"/>
<XCUIElementTypeButton type="XCUIElementTypeButton" name="PinnedTile" enabled="true" visible="true" x="190" y="100" width="80" height="80"/>
<XCUIElementTypeButton type="XCUIElementTypeButton" name="profile" label="profile" enabled="true" visible="true" x="300" y="20" width="40" height="40"/>
</XCUIElementTypeApplication></AppiumAUT>`;
    const els = parseScreen(tiles, 'ios');
    const by = (label: string) => els.find((e) => (e.text ?? e.description) === label)!;
    assert.deepEqual(locatorFor(by('Home, Add'), 'ios', els), { using: 'accessibility id', value: 'PinnedTile' }, 'the first one may keep the plain id');
    assert.deepEqual(locatorFor(by('Nearby Transit'), 'ios', els), { using: 'xpath', value: "//*[@name='PinnedTile' and @label='Nearby Transit']" });
    assert.equal(locatorFor(els.find((e) => e.id === 'PinnedTile' && !e.text && !e.description)!, 'ios', els), null, 'no label: no locator, so it is never tapped');
    assert.deepEqual(locatorFor(by('profile'), 'ios', els), { using: 'accessibility id', value: 'profile' });
    // A map made before this fix: the route shares its locator with the untapped "Home, Add" → not followed.
    const from = { notVisited: [{ label: 'Home, Add', kind: 'action', reason: 'may change data', locator: { using: 'accessibility id', value: 'PinnedTile' } }] };
    assert.match(unsafeStep({ label: 'Nearby Transit', locator: { using: 'accessibility id', value: 'PinnedTile' } }, from as never, false)!, /also finds "Home, Add"/);
  });

  // The stored D1 map: start → "Home, Add" → picker → an address → details (a form) → "Done" → the next screen.
  const step = (label: string, value: string) => ({ label, locator: { using: 'accessibility id', value } });
  const d1 = {
    app: { platform: 'ios', appId: 'com.example.app', source: 'installed' }, device: { name: 'Old Phone', os: 'iOS', version: '26.5', serial: 'OLD' },
    startedAt: '2026-11-30T08:41:25Z', stoppedBecause: 'stopped short', taps: 27, notes: [], runs: 1, settings: { allowWritePaths: false, maxDepth: 6 },
    screens: [
      { title: 'Maps', signature: 'm0', foreground: null, path: [], elements: 9, assertable: [], navigation: [{ label: 'Home, Add', locator: { using: 'accessibility id', value: 'PinnedTile' }, leadsTo: 'Picker' }, { label: 'Places', locator: { using: 'accessibility id', value: 'places' } }], notVisited: [{ label: 'Apple Maps', kind: 'input', reason: 'a text field', locator: { using: 'accessibility id', value: 'MapsSearchTextField' } }] },
      { title: 'Picker', signature: 'm1', foreground: null, path: [step('Home, Add', 'PinnedTile')], elements: 9, assertable: [], navigation: [{ label: 'Main Street 1', locator: { using: 'xpath', value: "//*[@label='Main Street 1']" }, leadsTo: 'Details' }, { label: 'pin', locator: { using: 'accessibility id', value: 'pin' } }], notVisited: [] },
      { title: 'Details', signature: 'm2', foreground: null, path: [step('Home, Add', 'PinnedTile'), { label: 'Main Street 1', locator: { using: 'xpath', value: "//*[@label='Main Street 1']" } }], elements: 9, assertable: [], navigation: [{ label: 'Done', locator: { using: 'accessibility id', value: 'Done' }, leadsTo: 'Work, Add' }, { label: 'Address', locator: { using: 'accessibility id', value: 'address' } }], notVisited: [{ label: 'Main Street 1', kind: 'input', reason: 'a text field: typing is never done without the user', locator: { using: 'accessibility id', value: 'street' } }, { label: 'Create a Contact Card', kind: 'action', reason: 'a switch or check box changes a setting' }] },
      { title: 'Work, Add', signature: 'm3', foreground: null, path: [step('Home, Add', 'PinnedTile'), { label: 'Main Street 1', locator: { using: 'xpath', value: "//*[@label='Main Street 1']" } }, step('Done', 'Done')], elements: 9, assertable: [], navigation: [{ label: 'Info', locator: { using: 'accessibility id', value: 'info' } }], notVisited: [] },
    ],
  };

  it('stored screens behind "Home, Add" (read-only) or behind Done on a form are not resumable', () => {
    assert.deepEqual(resumableRoutes(d1 as never, false).map((r) => r.label), ['Places']);
    // With write paths the add flow may be entered, but the screen behind the form's Done still may not be replayed.
    assert.deepEqual(resumableRoutes(d1 as never, true).map((r) => r.label), ['Places', 'pin', 'Address']);
    assert.match(unsafePath(d1 as never, d1.screens[3] as never, true)!, /reached only through "Done" \("Done" on a screen with a form saves what the form holds\)/);
  });

  it('a read-only resume of that map marks those routes and never looks for Done or the add tile', async () => {
    phone.ios = true;
    const m = await exploreApp({ platform: 'ios', appId: 'com.example.app', installed: true }, { maxScreens: 10, maxMinutes: 5, maxDepth: 6, allowWritePaths: false, resume: structuredClone(d1) as never }, () => undefined, new AbortController().signal);
    const work = m.screens.find((s) => s.title === 'Work, Add')!;
    assert.match(work.navigation[0].note!, /^not tapped: its screen is reached only through "Home, Add"/);
    const details2 = m.screens.find((s) => s.title === 'Details')!;
    assert.match(details2.navigation.find((n) => n.label === 'Address')!.note!, /^not tapped: /);
    const looked = vi.mocked(findFirstElementId).mock.calls.map((c) => String(c[2]));
    assert.ok(!looked.includes('Done') && !looked.includes('PinnedTile'), `never looked for: ${looked.join(', ')}`);
    assert.ok(!(m.frontier ?? []).some((f) => ['Picker', 'Details', 'Work, Add'].includes(f.screen)));
  }, 60_000);
});

describe('routes skipped as unreachable stay open', async () => {
  const { resumableRoutes } = await import('../src/api/app-crawl.js');
  const screen = (title: string, navigation: unknown[], login?: string) => ({ title, signature: title, path: [], navigation, notVisited: [], ...(login ? { login } : {}) });
  it('counts never-tried and unreachable routes, never followed, noted, store or login-screen routes', () => {
    const m = { app: { platform: 'ios' }, screens: [
      screen('Home', [
        { label: 'Orders', locator: { using: 'accessibility id', value: 'orders' } },
        { label: 'Offers', locator: { using: 'accessibility id', value: 'offers' }, note: 'its screen could not be reached again by the stored route' },
        // A way back leads to a screen already mapped: no route left to explore.
        { label: 'Back', locator: { using: 'accessibility id', value: 'Back' } },
        { label: 'Close', locator: { using: 'accessibility id', value: 'close' }, note: 'its screen could not be reached again by the stored route' },
        { label: '', locator: { using: 'accessibility id', value: 'navBackButton' } },
        { label: 'Profile', locator: { using: 'accessibility id', value: 'profile' }, leadsTo: 'Profile' },
        { label: 'Same', locator: { using: 'accessibility id', value: 'same' }, note: 'stays on this screen' },
        { label: 'Get', locator: { using: 'accessibility id', value: 'getButton' } },
        { label: 'App Store', locator: { using: 'accessibility id', value: 'ActionRowItemTypeApp' } },
      ]),
      screen('Store', [{ label: 'Artwork', locator: { using: 'accessibility id', value: 'ProductPageExtension.shelfItem.productMediaItem[id=1]' } }]),
      screen('Login', [{ label: 'Help', locator: { using: 'accessibility id', value: 'help' } }], 'done'),
    ] };
    assert.deepEqual(resumableRoutes(m as never).map((r) => r.label), ['Orders', 'Offers']);
  });
});

describe('progress while a run is under way', () => {
  it('moves with every tap and route, not only when a screen is recorded', async () => {
    const lines: string[] = [];
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
    phone.script = {
      // Every route stays on the start screen: no new screen is ever recorded after it.
      source: () => A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Home" bounds="[40,100][600,180]" clickable="false" enabled="true"/><android.widget.Button class="android.widget.Button" package="com.example.app" text="Help" resource-id="com.example.app:id/help" bounds="[40,400][1040,520]" clickable="true" enabled="true"/><android.widget.Button class="android.widget.Button" package="com.example.app" text="More" resource-id="com.example.app:id/more" bounds="[40,600][1040,720]" clickable="true" enabled="true"/>`),
      tap: () => undefined, back: () => undefined,
    };
    try {
      await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 5, maxMinutes: 5, maxDepth: 2, allowWritePaths: false }, (t) => lines.push(t), new AbortController().signal);
    } finally { phone.script = undefined; }
    assert.ok(lines.some((l) => l.includes('1 screen(s), 0 tap(s): following "Help" on "Home"')), lines.join(' | '));
    assert.ok(lines.some((l) => l.includes('1 screen(s), 1 tap(s)')), lines.join(' | '));
    assert.ok(lines.some((l) => /"More" on "Home": stays on this screen/.test(l)), lines.join(' | '));
    assert.ok(lines.some((l) => l.includes('2 tap(s)')), 'the tap count rises without a new screen');
  }, 60_000);
});

describe('a screen with an indicator that never stops (a spinning activity indicator)', () => {
  it('is settled once the rest of it stays the same, even when each read of the screen is slow', async () => {
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    let at = 'home';
    const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}<android.widget.ProgressBar class="android.widget.ProgressBar" package="com.example.app" bounds="[500,2000][580,2080]" clickable="false" enabled="true"/></android.widget.FrameLayout></hierarchy>`;
    const t = (x: string) => `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${x}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>`;
    phone.script = {
      // Each read takes 2.2 s (a slow phone's page source): four equal reads do not fit in the settle limit.
      source: (async () => { await new Promise((r) => setTimeout(r, 2200)); return at === 'home' ? A(t('Home') + `<android.widget.Button class="android.widget.Button" package="com.example.app" text="Help" resource-id="com.example.app:id/help" bounds="[40,400][1040,520]" clickable="true" enabled="true"/>`) : A(t('Indicators')); }) as unknown as () => string,
      tap: () => { at = 'indicators'; }, back: () => { at = 'home'; },
    };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 5, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, () => undefined, new AbortController().signal);
      const help = m.screens[0].navigation.find((n) => n.label === 'Help')!;
      assert.equal(help.leadsTo, 'Indicators');
      assert.ok(!/kept changing/.test(help.note ?? ''), help.note);
      assert.equal(m.screens.find((s) => s.title === 'Indicators')?.unstable, undefined);
    } finally { phone.script = undefined; }
  }, 120_000);
});

describe('the change guard: a read-only run sees a write by its effect', async () => {
  const { dataChange, parseScreen, classifyTap } = await import('../src/utils/app-exploration.js');
  const { unsafeStep, resumableRoutes } = await import('../src/api/app-crawl.js');
  const el = (text: string, extra: Record<string, unknown> = {}) => ({ type: 'android.widget.Button', id: 'tile', text, description: null, innerText: null, innerParts: [], clickable: true, enabled: true, checkable: false, password: false, bounds: [0, 0, 10, 10], depth: 1, path: '', inList: false, inNavigation: null, ...extra }) as never;

  it('labels that gain or lose a state word are a change; live content and reordered rows are not', () => {
    assert.match(dataChange([el('Home, Add')], [el('Home, Main Street 1')])!, /"Home, Add" became "Home, Main Street 1"/);
    assert.ok(dataChange([el('Add to Library')], [el('In Your Library')]));
    assert.ok(dataChange([el('Follow')], [el('Following')]));
    assert.ok(dataChange([el('Notifications, Off')], [el('Notifications, On')]));
    assert.equal(dataChange([el('Jägerallee, Walk, 7 min')], [el('Jägerallee, Walk, 8 min')]), null, 'numbers change by themselves');
    assert.equal(dataChange([el('Pinned')], [el('Recently Viewed')]), null, 'another row moved into the place');
    assert.equal(dataChange([el('Checking')], [el('Checking')]), null);
    assert.equal(dataChange([el('Shop Cyber Monday deals Up to 45% off kitchen essentials')], [el("It's Cyber Monday! Last day to save! Shop now")]), null, 'a rotating banner is content');
    assert.equal(dataChange([el('m.youtube.com')], [el('m.youtube.com/feed/library')]), null, 'an address bar is where the page is');
    assert.equal(dataChange([el('Install on more devices')], [el('Install')]), null, '"on" inside a phrase is not a state');
    assert.ok(dataChange([el('Wi-Fi, Off')], [el('Wi-Fi, On')]), 'on / off as a value of their own still are');
    assert.ok(dataChange([el('Reminders off')], [el('Reminders on')]));
  });

  it('a calendar day cell that another month put in its place is not a switch that flipped', () => {
    const day = (text: string, on: boolean) => el(text, { type: 'android.view.View', id: null, checkable: true, checked: on });
    assert.equal(dataChange([day('Heute, Samstag, 12. Dezember 2026', true)], [day('Donnerstag, 12. November 2026', false)]), null);
    const sw = (text: string, on: boolean) => el(text, { checkable: true, checked: on, clickable: false });
    assert.ok(dataChange([sw('Off', false)], [sw('On', true)]), 'a switch whose own text is its state is still one switch');
  });

  it('a calendar grid is found by its layout in any language; its mode and month controls are not followed', async () => {
    const { candidateTaps, calendarGrid } = await import('../src/utils/app-exploration.js');
    const cells = Array.from({ length: 28 }, (_, i) => el(`Tag ${i + 1}. Dezember 2026`, {
      type: 'android.view.View', id: null, checkable: true, checked: i === 11,
      bounds: [(i % 7) * 100, 500 + Math.floor(i / 7) * 100, (i % 7) * 100 + 90, 590 + Math.floor(i / 7) * 100],
    }));
    const mode = el('In den Texteingabemodus wechseln', { id: null, bounds: [600, 100, 700, 200] });
    const header = el('Dezember 2026 Zur Jahresauswahl wechseln', { id: null, bounds: [0, 300, 300, 380] });
    const cancel = el('Cancel', { id: 'app:id/cancel', bounds: [400, 1000, 500, 1080] });
    const screen = [...cells, mode, header, cancel];
    assert.ok(calendarGrid(screen));
    const { taps, unvisited } = candidateTaps(screen, true);
    assert.deepEqual(taps.map((t) => t.element.text), ['Cancel']);
    assert.match(unvisited.find((u) => u.element === mode)!.reason, /same date picker another way/);
    assert.ok(unvisited.some((u) => u.element === header));
    // A statement list carries a date on every row, one per row: not a calendar.
    const list = Array.from({ length: 25 }, (_, i) => el(`Statement ${i + 1} Nov 2026`, { inList: true, bounds: [0, i * 100, 1000, i * 100 + 90] }));
    assert.equal(calendarGrid(list), null);
  });

  it('a switch that flipped, and a message a write leaves, are changes', () => {
    const sw = (on: boolean) => el('Wi-Fi', { checkable: true, checked: on, clickable: false });
    assert.match(dataChange([sw(false)], [sw(true)])!, /switch "Wi-Fi" turned on/);
    assert.match(dataChange([el('Checking')], [el('Checking'), el('Added to Library · Undo', { id: 'snackbar' })])!, /the app showed "Added to Library/);
  });

  it('the label counts even when the control has an Android resource id (the label was erased before the word check)', () => {
    const withId = (text: string, id: string) => classifyTap(el(text, { id, inList: true }), false).kind;
    assert.equal(withId('Delete', 'com.example.app:id/btn'), 'destructive');
    assert.equal(withId('Use Quick Share to share files with people nearby. Tap to change', 'android:id/title'), 'action');
    assert.equal(withId('Save', 'com.example.app:id/primary'), 'action');
    assert.equal(withId('Display', 'android:id/title'), 'navigation');
    assert.equal(withId('CLEAR', 'com.android.settings:id/clear_history'), 'destructive', 'a read-only run cleared a search history');
    // The id's own words still count ("logoutButton").
    assert.equal(withId('', 'com.example.app:id/logoutButton'), 'destructive');
  });

  it('a row that holds a switch it cannot tap on its own is a write read-only (the row flips it)', () => {
    const xml = `<hierarchy><android.widget.LinearLayout class="android.widget.LinearLayout" package="p" bounds="[0,100][1080,250]" clickable="true" enabled="true">
<android.widget.TextView class="android.widget.TextView" package="p" text="Dark theme" bounds="[40,120][700,200]" clickable="false" enabled="true"/>
<android.widget.Switch class="android.widget.Switch" package="p" checkable="true" checked="false" bounds="[900,130][1040,220]" clickable="false" enabled="true"/>
</android.widget.LinearLayout></hierarchy>`;
    const els = parseScreen(xml, 'android');
    const row = els.find((e) => e.clickable)!;
    assert.equal(row.toggles, true);
    assert.equal(els.find((e) => e.checkable)!.checked, false);
    assert.equal(classifyTap(row, false).kind, 'action');
    // The switch can be tapped on its own too (Samsung): the row still flips it.
    const samsung = parseScreen(xml.replace('checkable="true" checked="false" bounds="[900,130][1040,220]" clickable="false"', 'checkable="true" checked="false" bounds="[900,130][1040,220]" clickable="true"'), 'android');
    assert.equal(classifyTap(samsung.find((e) => e.clickable && !e.checkable)!, false).kind, 'action');
  });

  it('a route whose tap changed the app is recorded, reported, never followed read-only, and its screens are not resumed', async () => {
    let at = 'home'; let wrote = false;
    const screen = () => at === 'home'
      ? `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">
<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Home" bounds="[40,100][600,180]" clickable="false" enabled="true"/>
<androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" bounds="[0,380][1080,560]" clickable="false" enabled="true">
<android.widget.Button class="android.widget.Button" package="com.example.app" text="Offers" resource-id="com.example.app:id/offers" bounds="[40,400][1040,520]" clickable="true" enabled="true"/>
</androidx.recyclerview.widget.RecyclerView>
<android.widget.Button class="android.widget.Button" package="com.example.app" text="${wrote ? 'Reminders, On' : 'Reminders, Off'}" resource-id="com.example.app:id/reminders" bounds="[40,600][1040,720]" clickable="false" enabled="true"/>
</android.widget.FrameLayout></hierarchy>`
      : `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">
<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Offers" bounds="[40,100][600,180]" clickable="false" enabled="true"/>
<androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" bounds="[0,380][1080,560]" clickable="false" enabled="true">
<android.widget.Button class="android.widget.Button" package="com.example.app" text="Details" resource-id="com.example.app:id/details" bounds="[40,400][1040,520]" clickable="true" enabled="true"/>
</androidx.recyclerview.widget.RecyclerView>
</android.widget.FrameLayout></hierarchy>`;
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    // Opening "Offers" quietly turns a reminder on (an app that subscribes the user on first view).
    phone.script = { source: screen, tap: (loc) => { if (/offers/.test(loc)) { at = 'offers'; wrote = true; } else if (/details/.test(loc)) at = 'details'; }, back: () => { at = at === 'details' ? 'offers' : 'home'; } };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 10, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, () => undefined, new AbortController().signal);
      const home = m.screens[0];
      const offers = home.navigation.find((n) => n.label === 'Offers')!;
      assert.match(offers.changedData ?? '', /"Reminders, Off" became "Reminders, On"/);
      assert.deepEqual(m.dataChanges?.map((c) => c.route), ['Offers']);
      assert.ok(m.notes.some((n) => /Following "Offers" on ".*" changed the app.*read-only run/.test(n)));
      assert.match(unsafeStep({ label: 'Offers', locator: offers.locator }, home, false) ?? '', /following it changed the app/);
      assert.equal(unsafeStep({ label: 'Offers', locator: offers.locator }, home, true), undefined, 'with write paths the route stays allowed');
      // The Offers screen's own routes (beyond the depth limit) are not resumed: they lie behind the write.
      assert.deepEqual(resumableRoutes(m, false).filter((r) => r.screen !== home.title), []);
    } finally { phone.script = undefined; }
  }, 60_000);
});

describe('menus: rows of one template that lead to different screens are all followed', async () => {
  const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
  const row = (y: number, text: string) => `<android.widget.LinearLayout class="android.widget.LinearLayout" package="com.example.app" resource-id="com.example.app:id/row" bounds="[0,${y}][1080,${y + 150}]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${text}" bounds="[40,${y + 20}][900,${y + 120}]" clickable="false" enabled="true"/></android.widget.LinearLayout>`;
  const list = (items: string[]) => A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Home" bounds="[40,100][600,180]" clickable="false" enabled="true"/><androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" bounds="[0,300][1080,1500]" clickable="false" enabled="true">${items.map((t, i) => row(300 + i * 160, t)).join('')}</androidx.recyclerview.widget.RecyclerView>`);
  const run = async (items: string[], page: (name: string) => string, maxDepth = 1) => {
    let at = 'home';
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => (at === 'home' ? list(items) : page(at)),
      tap: (loc) => { const hit = items.find((t) => loc.includes(`'${t}'`)) ?? (/@resource-id=|:id\/row$/.test(loc) ? items[0] : undefined); if (hit) at = hit; },
      back: () => { at = 'home'; },
    };
    try { return await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 10, maxMinutes: 5, maxDepth, allowWritePaths: false }, () => undefined, new AbortController().signal); } finally { phone.script = undefined; }
  };

  it('a menu (each row opens another kind of screen) has every row followed', async () => {
    // Each page has its own structure: a different number of elements.
    const page = (name: string) => A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${name}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>${Array.from({ length: ['Network', 'Display', 'Sound', 'Battery'].indexOf(name) + 1 }, (_, i) => `<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,${300 + i * 100}][200,${380 + i * 100}]" clickable="false" enabled="true"/>`).join('')}`);
    const m = await run(['Network', 'Display', 'Sound', 'Battery'], page);
    assert.deepEqual(m.screens.map((s) => s.title).sort(), ['Battery', 'Display', 'Home', 'Network', 'Sound']);
    assert.ok(m.notes.some((n) => /its list is a menu/.test(n)));
  }, 60_000);

  it('a menu whose first rows all stay put is still found: up to three rows are probed', async () => {
    // Wifi and Mobile change nothing in the app (they open other apps on the real phone); Display and Sound are screens.
    const page = (name: string) => (name === 'Wifi' || name === 'Mobile' ? list(['Wifi', 'Mobile', 'Display', 'Sound', 'About']) : A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${name}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>${Array.from({ length: ['Display', 'Sound', 'About'].indexOf(name) + 1 }, (_, i) => `<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,${300 + i * 100}][200,${380 + i * 100}]" clickable="false" enabled="true"/>`).join('')}`));
    const m = await run(['Wifi', 'Mobile', 'Display', 'Sound', 'About'], page);
    assert.deepEqual(m.screens.map((s) => s.title).sort(), ['About', 'Display', 'Home', 'Sound']);
  }, 60_000);

  it('a menu whose first row leads nowhere is still found (Samsung Settings: the first row opened another app)', async () => {
    const page = (name: string) => (name === 'Wellbeing' ? list(['Wellbeing', 'Display', 'Sound']) : A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${name}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>${Array.from({ length: ['Display', 'Sound'].indexOf(name) + 1 }, (_, i) => `<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,${300 + i * 100}][200,${380 + i * 100}]" clickable="false" enabled="true"/>`).join('')}`));
    const m = await run(['Wellbeing', 'Display', 'Sound'], page);
    assert.deepEqual(m.screens.map((s) => s.title).sort(), ['Display', 'Home', 'Sound']);
  }, 60_000);

  it('a list of similar items (every row opens the same kind of screen) stays collapsed after the probe', async () => {
    const page = (name: string) => A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Price" bounds="[40,100][600,180]" clickable="false" enabled="true"/><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${name}" bounds="[40,300][600,380]" clickable="false" enabled="true"/>`);
    const m = await run(['Shoe', 'Hat', 'Scarf', 'Glove'], page);
    assert.equal(m.screens.length, 2, m.screens.map((s) => s.title).join(', '));
    assert.ok(!m.notes.some((n) => /its list is a menu/.test(n)));
  }, 60_000);

  it('rows that open detail screens of one kind (each titled by its row, with few routes) stay collapsed: one sample row', async () => {
    // A transaction list: each detail screen is titled by its merchant and has one or two routes, the first one more.
    const btn = (y: number, text: string) => `<android.widget.Button class="android.widget.Button" package="com.example.app" text="${text}" bounds="[40,${y}][1040,${y + 100}]" clickable="true" enabled="true"/>`;
    const page = (name: string) => A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${name}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>${name === 'Uber' ? btn(300, 'Help') : ''}${btn(500, 'Details')}`);
    const m = await run(['Uber', 'Blue Bottle', 'Target', 'Shake Shack'], page);
    assert.deepEqual(m.screens.map((s) => s.title).sort(), ['Blue Bottle', 'Home', 'Uber']);
    assert.ok(!m.notes.some((n) => /its list is a menu/.test(n)));
  }, 60_000);

  it('detail screens whose only route is Back are one kind when they hold the same controls; Back is never followed as a route', async () => {
    // As DAI Bank's transactions: a Back button and "Questions about this transaction?" (not tapped read-only).
    const page = (name: string) => A(`<android.view.View class="android.view.View" package="com.example.app" content-desc="Back" bounds="[0,80][120,200]" clickable="true" enabled="true"/><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${name}" bounds="[140,100][600,180]" clickable="false" enabled="true"/>${name === 'Uber' ? '<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Pending" bounds="[40,300][600,380]" clickable="false" enabled="true"/>' : ''}<android.widget.Button class="android.widget.Button" package="com.example.app" text="Questions about this transaction?" bounds="[40,500][1040,600]" clickable="true" enabled="true"/>`);
    const m = await run(['Uber', 'Blue Bottle', 'Target', 'Shake Shack'], page, 2);
    assert.deepEqual(m.screens.map((s) => s.title).sort(), ['Blue Bottle', 'Home', 'Uber']);
    assert.ok(!m.notes.some((n) => /its list is a menu/.test(n)));
    for (const sc of m.screens.filter((x) => x.title !== 'Home')) {
      const back = sc.navigation.find((n) => n.label === 'Back');
      assert.equal(back?.note, 'the way back', sc.title);
      assert.equal(back?.leadsTo, undefined, sc.title);
    }
  }, 60_000);

  it('a list judged a menu by its first row is a list after all once 3 rows led to screens of one kind: the rest are not followed', async () => {
    // The first row opens a screen unlike the others (an offer); every other row opens an order's detail screen.
    const page = (name: string) => A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${name}" bounds="[40,100][600,180]" clickable="false" enabled="true"/><android.widget.Button class="android.widget.Button" package="com.example.app" text="${name === 'Offer' ? 'Offer terms' : 'Ask about this order'}" bounds="[40,500][1040,600]" clickable="true" enabled="true"/>`);
    const m = await run(['Offer', 'Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot'], page);
    assert.ok(m.notes.some((n) => /its list is a menu/.test(n)), m.notes.join(' | '));
    assert.deepEqual(m.screens.map((s) => s.title).sort(), ['Alpha', 'Bravo', 'Charlie', 'Home', 'Offer']);
    const home = m.screens.find((s) => s.title === 'Home')!;
    for (const name of ['Delta', 'Echo', 'Foxtrot']) assert.match(home.navigation.find((n) => n.label === name)?.note ?? '', /a row of a list \(3 rows of it led to screens of one kind\)/, name);
    assert.ok(m.notes.some((n) => /3 rows of its list led to screens of one kind .*the other 3 are rows of that list/.test(n)), m.notes.join(' | '));
    // Rows left that way are not what a resume follows.
    assert.equal(m.frontier, undefined);
  }, 60_000);
});

describe('a tap that types into a field is a state of the screen, never a screen of its own', () => {
  it('the route is noted, no second screen is recorded, and the app is relaunched so nothing typed stays', async () => {
    const { launchApp } = await import('../src/api/webdriver.js');
    const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
    const text = (t: string, y: number) => `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${t}" bounds="[40,${y}][600,${y + 80}]" clickable="false" enabled="true"/>`;
    const btn = (t: string, id: string, y: number) => `<android.widget.Button class="android.widget.Button" package="com.example.app" text="${t}" resource-id="com.example.app:id/${id}" bounds="[40,${y}][1040,${y + 100}]" clickable="true" enabled="true"/>`;
    let at = 'home'; let amount = '';
    const form = () => A(`${text('Send money', 100)}<android.widget.EditText class="android.widget.EditText" package="com.example.app" resource-id="com.example.app:id/amount" text="${amount}" bounds="[40,300][1040,420]" clickable="true" enabled="true"/>${btn('Max', 'max', 500)}${btn('History', 'history', 700)}`);
    vi.mocked(launchApp).mockImplementation(async () => { at = 'home'; amount = ''; return undefined as never; });
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => (at === 'home' ? form() : A(`${text('History', 100)}${text('Nothing yet', 300)}`)),
      tap: (loc) => { if (/:id\/max$/.test(loc)) amount = '500.00'; else if (/:id\/history$/.test(loc)) at = 'history'; },
      back: () => { at = 'home'; },
    };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 10, maxMinutes: 5, maxDepth: 2, allowWritePaths: true }, () => undefined, new AbortController().signal);
      assert.deepEqual(m.screens.map((s) => s.title).sort(), ['History', 'Send money']);
      const max = m.screens.find((s) => s.title === 'Send money')!.navigation.find((n) => n.label === 'Max')!;
      assert.match(max.note ?? '', /^types into the field "amount"/);
      assert.equal(max.leadsTo, undefined);
      assert.ok(m.notes.some((n) => /Tapping "Max" on "Send money" typed into the field "amount" \(it then showed "500\.00"\)/.test(n)), m.notes.join(' | '));
      assert.equal(amount, '', 'the app was relaunched: nothing typed stays in the form');
      assert.equal(m.frontier, undefined);
    } finally { phone.script = undefined; vi.mocked(launchApp).mockImplementation(async () => undefined as never); }
  }, 60_000);
});

describe('below the fold: a list of one kind of untapped control, and rows listed under a generated id', () => {
  const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
  const title = (t: string) => `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${t}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>`;

  it('a year list the crawl may not tap is read one page down, noted as more of the same, and kept as one entry with a count', async () => {
    const years = Array.from({ length: 40 }, (_, i) => `Go to year ${2001 + i}`);
    let at = 'home'; let top = 0;
    const box = (slot: number, t: string) => `<android.widget.CheckBox class="android.widget.CheckBox" package="com.example.app" text="${t}" checkable="true" checked="false" bounds="[0,${300 + slot * 250}][1080,${500 + slot * 250}]" clickable="true" enabled="true"/>`;
    const home = () => A(`${title('Pick a year')}<android.widget.Button class="android.widget.Button" package="com.example.app" text="About" resource-id="com.example.app:id/about" bounds="[640,100][1040,180]" clickable="true" enabled="true"/><androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" scrollable="true" bounds="[0,280][1080,1900]" clickable="false" enabled="true">${years.slice(top, top + 6).map((t, i) => box(i, t)).join('')}</androidx.recyclerview.widget.RecyclerView>`);
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => (at === 'home' ? home() : A(`${title('About')}${title('Version 1').replace('[40,100][600,180]', '[40,300][600,380]')}`)),
      tap: (loc) => { if (/:id\/about$/.test(loc)) at = 'about'; },
      back: () => { at = 'home'; },
      swipe: (fromY, toY) => { if (at === 'home') top = Math.max(0, Math.min(years.length - 6, top + (fromY > toY ? 5 : -5))); },
    };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 10, maxMinutes: 5, maxDepth: 2, allowWritePaths: false }, () => undefined, new AbortController().signal);
      const screen = m.screens.find((s) => s.title === 'Pick a year')!;
      assert.equal(screen.pages, 1, 'one page below the first, not the whole list');
      assert.deepEqual(screen.notVisited.map((n) => n.label), ['Go to year 2001 (+5 similar)']);
      assert.ok(m.notes.some((n) => /"Pick a year": its list goes on with more controls like "Go to year 20\d\d" .*more of the same, not read further/.test(n)), m.notes.join(' | '));
      assert.equal(top, 0, 'the list is back at its top');
    } finally { phone.script = undefined; }
  }, 120_000);

  it('a row cut by the fold, first listed under its generated id, gets its words when it is drawn in full: no route is a raw id', async () => {
    const names = ['North', 'South', 'East', 'West', 'Upper', 'Lower', 'Inner', 'Outer'];
    const idOf = (i: number) => `item.${String(i).repeat(8)}-aaaa-4bbb-8ccc-${String(i).repeat(12)}`;
    let at = 'home'; let top = 0;
    // 4 rows on screen; while more rows follow, the last one is cut by the fold and shows no words.
    const cut = (slot: number) => slot === 3 && top + 4 < names.length;
    const row = (slot: number) => `<android.view.View class="android.view.View" package="com.example.app" resource-id="${idOf(top + slot)}" bounds="[0,${300 + slot * 400}][1080,${650 + slot * 400}]" clickable="true" enabled="true">${cut(slot) ? '' : `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${names[top + slot]}" bounds="[40,${320 + slot * 400}][900,${600 + slot * 400}]" clickable="false" enabled="true"/>`}</android.view.View>`;
    const home = () => A(`${title('Home')}<android.view.View class="android.view.View" package="com.example.app" scrollable="true" bounds="[0,280][1080,1900]" clickable="false" enabled="true">${[0, 1, 2, 3].map(row).join('')}</android.view.View>`);
    // Each row opens another kind of screen (a menu), so every row is followed and stays in the map.
    const page = (name: string) => A(`${title(name)}${Array.from({ length: names.indexOf(name) + 1 }, (_, i) => `<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,${300 + i * 50}][200,${340 + i * 50}]" clickable="false" enabled="true"/>`).join('')}`);
    const shown = (loc: string) => { const byWords = names.findIndex((t) => loc.includes(`'${t}'`)); const i = byWords >= 0 ? byWords : names.findIndex((_, k) => loc.includes(idOf(k))); return i >= top && i < top + 4 && (byWords < 0 || !cut(i - top)) ? i : -1; };
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => (at === 'home' ? home() : page(at)),
      find: (loc) => at !== 'home' || shown(loc) >= 0,
      tap: (loc) => { const i = shown(loc); if (at === 'home' && i >= 0) at = names[i]; },
      back: () => { at = 'home'; },
      swipe: (fromY, toY) => { if (at === 'home') top = Math.max(0, Math.min(names.length - 4, top + (fromY > toY ? 3 : -3))); },
    };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 20, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, () => undefined, new AbortController().signal);
      const home1 = m.screens.find((s) => s.title === 'Home')!;
      const routes = home1.navigation.map((n) => n.label.replace(/ \(\+\d+ similar rows\)$/, ''));
      assert.deepEqual([...routes].sort(), [...names].sort(), 'each row once, under its words');
      for (const n of home1.navigation) assert.notMatch(n.locator?.value ?? '', /aaaa-4bbb/, `${n.label} is located by its words`);
      assert.deepEqual(m.screens.map((s) => s.title).filter((t) => t !== 'Home').sort(), [...names].sort());
    } finally { phone.script = undefined; }
  }, 180_000);
});

describe('long lists are scrolled: rows below the fold are mapped and reached again', () => {
  const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
  const row = (slot: number, text: string) => `<android.widget.LinearLayout class="android.widget.LinearLayout" package="com.example.app" resource-id="com.example.app:id/row" bounds="[0,${300 + slot * 400}][1080,${300 + slot * 400 + 350}]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${text}" bounds="[40,${320 + slot * 400}][900,${600 + slot * 400}]" clickable="false" enabled="true"/></android.widget.LinearLayout>`;
  // 12 rows, 4 on screen at a time; a swipe moves 3 rows.
  const run = async (names: string[], page: (name: string) => string) => {
    let at = 'home'; let top = 0;
    const shown = () => names.slice(top, top + 4);
    const home = () => A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Home" bounds="[40,100][600,180]" clickable="false" enabled="true"/><androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" scrollable="true" bounds="[0,280][1080,1900]" clickable="false" enabled="true">${shown().map((t, i) => row(i, t)).join('')}</androidx.recyclerview.widget.RecyclerView>`);
    const named = (loc: string) => names.find((t) => loc.includes(`'${t}'`)) ?? (/:id\/row$/.test(loc) ? shown()[0] : undefined);
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => (at === 'home' ? home() : page(at)),
      find: (loc) => at !== 'home' || !named(loc) || shown().includes(named(loc)!),
      tap: (loc) => { const hit = named(loc); if (hit && shown().includes(hit)) at = hit; },
      back: () => { at = 'home'; },
      swipe: (fromY, toY) => { if (at === 'home') top = Math.max(0, Math.min(names.length - 4, top + (fromY > toY ? 3 : -3))); },
    };
    try { return await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 20, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, () => undefined, new AbortController().signal); } finally { phone.script = undefined; }
  };

  it('a long menu: every row is mapped, including the ones below the fold', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `Menu${i + 1}`);
    const page = (name: string) => A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${name}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>${Array.from({ length: names.indexOf(name) + 1 }, (_, i) => `<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,${300 + i * 50}][200,${340 + i * 50}]" clickable="false" enabled="true"/>`).join('')}`);
    const m = await run(names, page);
    assert.deepEqual(m.screens.map((s) => s.title).filter((t) => t !== 'Home').sort(), [...names].sort());
    const home = m.screens.find((s) => s.title === 'Home')!;
    assert.ok((home.pages ?? 0) >= 2, `pages ${home.pages}`);
    const deep = m.screens.find((s) => s.title === 'Menu12')!;
    assert.ok((deep.path[0].scrollPage ?? 0) >= 2, 'the route remembers the page it was found on');
  }, 120_000);

  it('a phone that refuses swipes is still mapped (the visible rows), with a note (the phone answered 400)', async () => {
    const { swipeScreen } = await import('../src/api/webdriver.js');
    vi.mocked(swipeScreen).mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 400'), { response: { data: { value: { message: 'Request failed with status code 400' } } } }));
    const names = Array.from({ length: 12 }, (_, i) => `Menu${i + 1}`);
    const page = (name: string) => A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${name}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>${Array.from({ length: names.indexOf(name) + 1 }, (_, i) => `<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,${300 + i * 50}][200,${340 + i * 50}]" clickable="false" enabled="true"/>`).join('')}`);
    const m = await run(names, page);
    assert.ok(m.screens.length >= 5, `${m.screens.length} screens`);
    assert.ok(m.notes.some((n) => /refused a swipe/.test(n)), m.notes.join(' | '));
    assert.notMatch(m.stoppedBecause, /stopped answering/);
  }, 120_000);

  it('a long list of similar items stays collapsed (one item mapped)', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `Item${i + 1}`);
    const page = (name: string) => A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Price" bounds="[40,100][600,180]" clickable="false" enabled="true"/><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${name}" bounds="[40,300][600,380]" clickable="false" enabled="true"/>`);
    const m = await run(names, page);
    assert.equal(m.screens.length, 2, m.screens.map((s) => s.title).join(', '));
    // Two pages of only more rows of that list, 10 rows read: the rest is not read (a run read two such lists 8 pages deep).
    const home = m.screens.find((s) => s.title === 'Home')!;
    assert.equal(home.pages, 2);
    assert.ok(m.notes.some((n) => /"Home": its list goes on with more rows like "Item1" \(10 read by page 2\)/.test(n)), m.notes.join(' | '));
  }, 120_000);
});

describe('web pages stay on the app\u2019s sites', async () => {
  const { pageHost, siteOf, hostAllowed } = await import('../src/utils/app-exploration.js');
  it('reads the host from an address bar, finds the site, matches subdomains', () => {
    const bar = (text: string) => [{ type: 'android.widget.EditText', id: 'com.android.chrome:id/url_bar', text, description: null } as never];
    assert.equal(pageHost(bar('https://help.example.com/faq?x=1')), 'help.example.com');
    assert.equal(pageHost(bar('m.youtube.com/feed/library')), 'm.youtube.com');
    assert.equal(pageHost(bar('Search or type web address')), null);
    assert.equal(siteOf('help.example.com'), 'example.com');
    assert.equal(siteOf('shop.example.co.uk'), 'example.co.uk');
    assert.ok(hostAllowed('help.example.com', ['example.com']));
    assert.ok(hostAllowed('example.com', ['example.com']));
    assert.ok(!hostAllowed('badexample.com', ['example.com']), 'a different domain that ends the same way');
    assert.ok(!hostAllowed('m.facebook.com', ['example.com']));
    assert.ok(hostAllowed('m.facebook.com', ['*']));
  });

  it('a link to another site is recorded, not followed; the app\u2019s own subdomains are', async () => {
    const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
    const page = (title: string, url: string, extra = '') => A(`<android.widget.EditText class="android.widget.EditText" package="com.example.app" resource-id="com.example.app:id/url_bar" text="${url}" bounds="[0,0][1080,90]" clickable="false" enabled="true"/><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${title}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>${extra}`);
    const link = (y: number, text: string) => `<android.widget.LinearLayout class="android.widget.LinearLayout" package="com.example.app" resource-id="com.example.app:id/link_${text.toLowerCase()}" bounds="[0,${y}][1080,${y + 150}]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${text}" bounds="[40,${y + 20}][900,${y + 120}]" clickable="false" enabled="true"/></android.widget.LinearLayout>`;
    const list = (items: string[]) => `<androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" bounds="[0,300][1080,1500]" clickable="false" enabled="true">${items.map((t, i) => link(300 + i * 160, t)).join('')}</androidx.recyclerview.widget.RecyclerView>`;
    const screens: Record<string, string> = {
      home: page('Example', 'www.example.com', list(['Help', 'Facebook'])),
      Help: page('Help Center', 'help.example.com/faq', '<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,300][200,380]" clickable="false" enabled="true"/>'),
      Facebook: page('Facebook', 'm.facebook.com/example', '<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,300][200,380]" clickable="false" enabled="true"/><android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,400][200,480]" clickable="false" enabled="true"/>'),
    };
    let at = 'home';
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = { source: () => screens[at], tap: (loc) => { if (/link_help/.test(loc)) at = 'Help'; else if (/link_facebook/.test(loc)) at = 'Facebook'; }, back: () => { at = 'home'; } };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 10, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, () => undefined, new AbortController().signal);
      assert.deepEqual(m.settings?.allowedDomains, ['example.com'], 'the first site the app showed');
      assert.ok(m.screens.some((s) => s.title === 'Help Center'), 'a subdomain of the app\u2019s site is followed');
      assert.ok(!m.screens.some((s) => s.title === 'Facebook'));
      const fb = m.screens[0].navigation.find((n) => /Facebook/.test(n.label))!;
      assert.match(fb.note ?? '', /opens m\.facebook\.com: outside the allowed domains \(example\.com\), not followed/);
    } finally { phone.script = undefined; }
  }, 60_000);
});

describe('start and other-app recovery', () => {
  const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
  const loginScreen = A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Banking" bounds="[40,100][600,180]" clickable="false" enabled="true"/><android.widget.EditText class="android.widget.EditText" package="com.example.app" text="Username" bounds="[40,300][1040,400]" clickable="true" enabled="true"/><android.widget.EditText class="android.widget.EditText" package="com.example.app" text="Password" password="true" bounds="[40,450][1040,550]" clickable="true" enabled="true"/><android.widget.Button class="android.widget.Button" package="com.example.app" text="Sign In" bounds="[40,600][1040,700]" clickable="true" enabled="true"/>`);

  it('an app that opens on a blank splash and then shows its login stops at the login, as a login', async () => {
    let reads = 0;
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = { source: () => (++reads <= 4 ? A('') : loginScreen), tap: () => undefined, back: () => undefined };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 5, maxMinutes: 5, maxDepth: 2, allowWritePaths: false }, () => undefined, new AbortController().signal);
      assert.match(m.stoppedBecause, /a login screen/);
      assert.equal(m.screens[0].login, 'needed');
    } finally { phone.script = undefined; }
  }, 60_000);

  // Jetpack Compose with testTagsAsResourceId: the testTag IS the whole resource-id. Appium's "id" strategy does not find
  // such an id (id=login.username → nothing, //*[@resource-id='login.username'] → the field), so a crawl
  // that located the login fields by "id" could not log in and stopped asking for a login it had been given.
  const tagged = (field: string, extra = '') => `resource-id="login.${field}" ${extra}`;
  const taggedLogin = A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Banking" bounds="[40,100][600,180]" clickable="false" enabled="true"/><android.widget.EditText class="android.widget.EditText" package="com.example.app" ${tagged('username')} text="" bounds="[40,300][1040,400]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Username" bounds="[60,310][400,350]" clickable="false" enabled="true"/></android.widget.EditText><android.widget.EditText class="android.widget.EditText" package="com.example.app" ${tagged('password', 'password="true"')} text="" bounds="[40,450][1040,550]" clickable="true" enabled="true"/><android.widget.Button class="android.widget.Button" package="com.example.app" ${tagged('submit')} text="Sign In" bounds="[40,600][1040,700]" clickable="false" enabled="false"/>`);
  const behindLogin = A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Accounts" bounds="[40,100][600,180]" clickable="false" enabled="true"/>`);
  const bareIdNotFound = (value: string) => !/^login\./.test(value);

  it('logs in on a screen whose fields carry Compose testTags as bare resource-ids', async () => {
    let at = 'login';
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = { source: () => (at === 'login' ? taggedLogin : behindLogin), find: bareIdNotFound, tap: (loc) => { if (/login\.submit/.test(loc)) at = 'home'; }, back: () => undefined };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 5, maxMinutes: 5, maxDepth: 1, allowWritePaths: false, login: { username: 'u', password: 'p', source: 'the saved test login t' } }, () => undefined, new AbortController().signal);
      assert.notMatch(m.stoppedBecause, /login screen/, m.stoppedBecause);
      assert.equal(m.screens[0].login, 'done');
      assert.ok(m.screens.some((s) => s.title === 'Accounts'), 'the screen behind the login is mapped');
      assert.deepEqual(m.screens[0].loginLocators?.user, { using: 'xpath', value: "//*[@resource-id='login.username']" });
    } finally { phone.script = undefined; }
  }, 60_000);

  it('a login that was given but could not be entered says so, and does not ask for a login', async () => {
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = { source: () => taggedLogin, find: () => false, tap: () => undefined, back: () => undefined };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 5, maxMinutes: 5, maxDepth: 1, allowWritePaths: false, login: { username: 'u', password: 'p', source: 'the saved test login t' } }, () => undefined, new AbortController().signal);
      assert.match(m.stoppedBecause, /the test login \(the saved test login t\) could not be entered/);
      assert.notMatch(m.stoppedBecause, /without a test login/);
      assert.ok(!m.notes.some((n) => /Give a test login/.test(n)), m.notes.join(' | '));
    } finally { phone.script = undefined; }
  }, 60_000);

  it('a route that opens another app is left with Back, not a relaunch that keeps the other app in front', async () => {
    const row = (y: number, text: string, id: string) => `<android.widget.LinearLayout class="android.widget.LinearLayout" package="com.example.app" resource-id="com.example.app:id/${id}" bounds="[0,${y}][1080,${y + 150}]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${text}" bounds="[40,${y + 20}][900,${y + 120}]" clickable="false" enabled="true"/></android.widget.LinearLayout>`;
    const home = A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Home" bounds="[40,100][600,180]" clickable="false" enabled="true"/><androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" bounds="[0,300][1080,1500]" clickable="false" enabled="true">${row(300, 'Services', 'services')}${row(460, 'Display', 'display')}</androidx.recyclerview.widget.RecyclerView>`);
    const display = A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Display" bounds="[40,100][600,180]" clickable="false" enabled="true"/>`);
    let at = 'home';
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    const { launchApp } = await import('../src/api/webdriver.js');
    vi.mocked(launchApp).mockClear();
    phone.script = {
      source: () => (at === 'display' ? display : home),
      pkg: () => (at === 'other' ? 'com.other.app' : 'com.example.app'),
      tap: (loc) => { if (/services/.test(loc)) at = 'other'; else if (/display/.test(loc)) at = 'display'; },
      back: () => { at = 'home'; },
    };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 5, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, () => undefined, new AbortController().signal);
      const nav = m.screens[0].navigation;
      assert.match(nav.find((n) => /Services/.test(n.label))!.note ?? '', /opens another app \(com\.other\.app\)/);
      assert.ok(m.screens.some((s) => s.title === 'Display'), 'the next row is still followed');
      assert.ok(!m.notes.some((n) => /could not be reached again/.test(n)), m.notes.join(' | '));
      assert.equal(vi.mocked(launchApp).mock.calls.length, 1, 'only the launch at the start: no relaunch');
    } finally { phone.script = undefined; }
  }, 60_000);
});

describe('an app that does not come back to the front after a relaunch', () => {
  it('ends the run as a phone problem, map kept, not as a route that could not be reached', async () => {
    const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
    const row =(y: number, text: string, id: string) => `<android.widget.LinearLayout class="android.widget.LinearLayout" package="com.example.app" resource-id="com.example.app:id/${id}" bounds="[0,${y}][1080,${y + 150}]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${text}" bounds="[40,${y + 20}][900,${y + 120}]" clickable="false" enabled="true"/></android.widget.LinearLayout>`;
    const home = A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Home" bounds="[40,100][600,180]" clickable="false" enabled="true"/><androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" bounds="[0,300][1080,1500]" clickable="false" enabled="true">${row(300, 'Display', 'display')}${row(460, 'Sound', 'sound')}</androidx.recyclerview.widget.RecyclerView>`);
    const display = A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Display" bounds="[40,100][600,180]" clickable="false" enabled="true"/><android.widget.Switch class="android.widget.Switch" package="com.example.app" resource-id="com.example.app:id/dark" bounds="[40,300][600,380]" clickable="true" enabled="true" checkable="true"/>`);
    const launcher = `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.android.launcher" bounds="[0,0][1080,2340]" clickable="false" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.android.launcher" text="Phone" bounds="[40,2000][200,2100]" clickable="true" enabled="true"/></android.widget.FrameLayout></hierarchy>`;
    let at = 'home';
    let launches = 0;
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    const { launchApp } = await import('../src/api/webdriver.js');
    vi.mocked(launchApp).mockImplementation(async () => { launches++; at = launches > 1 ? 'launcher' : 'home'; return undefined as never; });
    phone.script = {
      source: () => (at === 'display' ? display : at === 'launcher' ? launcher : home),
      pkg: () => (at === 'launcher' ? 'com.android.launcher' : 'com.example.app'),
      tap: (loc) => { if (/display/.test(loc)) at = 'display'; },
      back: () => { /* the Display screen ignores Back */ },
    };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 5, maxMinutes: 5, maxDepth: 2, allowWritePaths: false }, () => undefined, new AbortController().signal);
      assert.match(m.stoppedBecause, /the app did not come to the front on .* after a relaunch/);
      assert.ok(m.notes.some((n) => /did not come to the front after a relaunch \(the phone showed com\.android\.launcher\)/.test(n)), m.notes.join(' | '));
      assert.ok(!m.notes.some((n) => /could not be reached again/.test(n)), 'no route is blamed');
      assert.ok(m.screens.length >= 1, 'what was mapped is kept');
    } finally { phone.script = undefined; vi.mocked(launchApp).mockReset(); vi.mocked(launchApp).mockImplementation(async () => undefined as never); }
  }, 120_000);
});

describe('a start screen whose title is live content (Google Maps names it after a place)', () => {
  it('is recognised after a relaunch by its activity, so its routes are followed', async () => {
    const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
    const title = (t: string) => `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${t}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>`;
    const tab = (id: string, label: string, x: number) => `<android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" content-desc="${label}" resource-id="com.example.app:id/${id}" bounds="[${x},2140][${x + 360},2340]" clickable="true" enabled="true"/>`;
    const tabs = `<com.google.android.material.bottomnavigation.BottomNavigationView class="com.google.android.material.bottomnavigation.BottomNavigationView" package="com.example.app" bounds="[0,2140][1080,2340]" clickable="false" enabled="true">${tab('nav_explore', 'Explore', 0)}${tab('nav_you', 'You', 360)}${tab('nav_more', 'Contribute', 720)}</com.google.android.material.bottomnavigation.BottomNavigationView>`;
    const places = ['Slough', 'Farnham Common', 'Windsor'];
    let at = 'start', launches = 0;
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    const { launchApp } = await import('../src/api/webdriver.js');
    // Every launch opens the start screen under another place name, with different live rows.
    vi.mocked(launchApp).mockImplementation(async () => { launches++; at = 'start'; return undefined as never; });
    phone.script = {
      source: () => at === 'start'
        ? A(title(places[launches % 3]) + `<androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" bounds="[0,560][1080,1300]" clickable="false" enabled="true">${Array.from({ length: 2 }, (_, k) => `<android.widget.LinearLayout class="android.widget.LinearLayout" package="com.example.app" resource-id="com.example.app:id/${places[launches % 3].replace(/\W/g, '')}_${k}" bounds="[0,${600 + k * 200}][1080,${780 + k * 200}]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${['Lunch', 'Coffee'][k]} near ${places[launches % 3]}" bounds="[40,${620 + k * 200}][900,${760 + k * 200}]" clickable="false" enabled="true"/></android.widget.LinearLayout>`).join('')}</androidx.recyclerview.widget.RecyclerView>` + tabs)
        : A(title(at === 'you' ? 'Your places' : 'Contribute') + `<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" resource-id="com.example.app:id/${at}_art" bounds="[40,300][600,900]" clickable="false" enabled="true"/>`),
      tap: (loc) => { if (/nav_you/.test(loc)) at = 'you'; else if (/nav_more/.test(loc)) at = 'more'; },
      back: () => { /* the tab screens ignore Back: only a relaunch returns */ },
    };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 5, maxMinutes: 5, maxDepth: 2, allowWritePaths: false }, () => undefined, new AbortController().signal);
      const titles = m.screens.map((s) => s.title);
      // Before: the relaunched start screen (another place name, other rows) was not the start screen, so only the first
      // tab was mapped.
      assert.ok(titles.includes('Your places') && titles.includes('Contribute'), `both tabs are mapped after relaunches: ${titles.join(', ')}`);
    } finally { phone.script = undefined; vi.mocked(launchApp).mockReset(); vi.mocked(launchApp).mockImplementation(async () => undefined as never); }
  }, 120_000);
});

describe('the region of a new exploration', async () => {
  const { createInspectionSession } = await import('../src/api/webdriver.js');
  beforeEach(() => { phone.reads = 0; phone.failAfter = Infinity; phone.ios = false; phone.script = undefined; vi.mocked(createInspectionSession).mockClear(); });

  it('is passed to the session when no device query is given (a region alone narrows the phones)', async () => {
    await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true, region: 'EU1' }, { maxScreens: 1, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, () => undefined, new AbortController().signal);
    const asked = vi.mocked(createInspectionSession).mock.calls[0][0] as { region?: string; deviceQuery?: string };
    assert.equal(asked.region, 'EU1');
    assert.equal(asked.deviceQuery, undefined);
  }, 60_000);
});

describe('the build on the phone is the build named', async () => {
  const { createInspectionSession, adbShell } = await import('../src/api/webdriver.js');
  beforeEach(() => { phone.reads = 0; phone.failAfter = Infinity; phone.ios = false; phone.script = undefined; vi.mocked(createInspectionSession).mockClear(); });
  const target = { platform: 'android' as const, appId: 'com.example.app', appReleaseVersion: '2.0', appBuildVersion: '2', repositoryId: 7 };
  const limits = { maxScreens: 1, maxMinutes: 5, maxDepth: 1, allowWritePaths: false };

  it('a repository build is installed fresh (noReset false); an installed app keeps its data', async () => {
    await exploreApp(target, limits, () => undefined, new AbortController().signal);
    assert.equal((vi.mocked(createInspectionSession).mock.calls[0][0] as { noReset?: boolean }).noReset, false);
    vi.mocked(createInspectionSession).mockClear();
    await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, limits, () => undefined, new AbortController().signal);
    assert.equal((vi.mocked(createInspectionSession).mock.calls[0][0] as { noReset?: boolean }).noReset, true);
  }, 60_000);

  it('an older copy left on the phone stops the run before anything is mapped (live: 1.0 mapped as 2.0)', async () => {
    vi.mocked(adbShell).mockImplementationOnce(async () => 'Packages:\n    versionCode=1 minSdk=26 targetSdk=37\n    versionName=1.0\n');
    const m = await exploreApp(target, limits, () => undefined, new AbortController().signal);
    assert.match(m.stoppedBecause, /runs com\.example\.app version 1\.0 \(build 1\), not the requested 2\.0 \(build 2\)/);
    assert.equal(m.screens.length, 0);
  }, 60_000);
});

describe('routes of an app with a login start on the screen behind the login', async () => {
  const { unsafePath, screenAtPath } = await import('../src/api/app-crawl.js');
  const id = (value: string) => ({ using: 'id' as const, value });
  // The login screen and the start screen both have an empty route; the login screen is recorded first.
  const bank = {
    app: { platform: 'android', appId: 'com.example.app' }, device: { name: 'Phone', os: 'Android', version: '14' }, startedAt: '', stoppedBecause: '', taps: 3, notes: [],
    screens: [
      { title: 'Sign in', signature: 'l', foreground: null, path: [], elements: 5, assertable: [], navigation: [], notVisited: [{ label: 'User name', kind: 'input', reason: 'a text field' }], login: 'done' },
      { title: 'Home', signature: 'h', foreground: null, path: [], elements: 9, assertable: [], scrollArea: [0, 200, 1080, 2000], notVisited: [],
        navigation: [{ label: 'Alerts', locator: id('alerts'), leadsTo: 'Alerts', changedData: 'the switch "Alerts" turned on' }, { label: 'Done', locator: id('done'), leadsTo: 'Summary' }] },
      { title: 'Alerts', signature: 'a', foreground: null, path: [{ label: 'Alerts', locator: id('alerts') }], elements: 4, assertable: [], navigation: [{ label: 'History', locator: id('history') }], notVisited: [] },
      { title: 'Summary', signature: 's', foreground: null, path: [{ label: 'Done', locator: id('done') }], elements: 4, assertable: [], navigation: [], notVisited: [] },
    ],
  };

  it('a route that changed data on the start screen keeps the screen behind it out of a read-only resume', () => {
    assert.equal(screenAtPath(bank as never, [])?.title, 'Home');
    assert.match(unsafePath(bank as never, bank.screens[2] as never, false)!, /reached only through "Alerts" [(]following it changed the app/);
  });

  it('the login form is not taken for a form the start screen commits', () => {
    assert.equal(unsafePath(bank as never, bank.screens[3] as never, false), undefined);
  });
});

describe('waiting never piles listeners on the run signal', async () => {
  const { sleep } = await import('../src/api/app-crawl.js');
  const { getEventListeners } = await import('node:events');

  it('a wait that ends removes its abort listener; a cancelled run rejects at once', async () => {
    const run = new AbortController();
    for (let i = 0; i < 50; i++) await sleep(0, run.signal);
    assert.equal(getEventListeners(run.signal, 'abort').length, 0, 'a long run waits thousands of times on one signal');
    const waiting = sleep(60_000, run.signal);
    run.abort();
    await expect(waiting).rejects.toThrow(/cancelled/);
    await expect(sleep(60_000, run.signal), 'already cancelled: no wait at all').rejects.toThrow(/cancelled/);
  });
});

describe('a resumed run scans below the fold only on the screen itself', () => {
  const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
  const title = (t: string) => `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${t}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>`;
  const button = (id: string, t: string, y: number) => `<android.widget.Button class="android.widget.Button" package="com.example.app" text="${t}" resource-id="com.example.app:id/${id}" bounds="[40,${y}][1040,${y + 120}]" clickable="true" enabled="true"/>`;
  const row = (slot: number, text: string) => `<android.widget.LinearLayout class="android.widget.LinearLayout" package="com.example.app" resource-id="com.example.app:id/row" bounds="[0,${300 + slot * 400}][1080,${300 + slot * 400 + 350}]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${text}" bounds="[40,${320 + slot * 400}][900,${600 + slot * 400}]" clickable="false" enabled="true"/></android.widget.LinearLayout>`;
  const id = (value: string) => ({ using: 'id' as const, value });

  it('the screen in front at the start of a resume is never scrolled and filed under another screen', async () => {
    // The start screen changes when swiped (a promotion carousel); the Catalog behind it is a long list.
    const items = Array.from({ length: 8 }, (_, i) => `Item${i + 1}`);
    let at = 'home'; let promo = 1; let top = 0;
    const shown = () => items.slice(top, top + 4);
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => (at === 'home'
        ? A(title('Home') + button('catalog', 'Catalog', 400) + button('promo', `Promo ${promo}`, 600))
        : A(`${title('Catalog')}<androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" scrollable="true" bounds="[0,280][1080,1900]" clickable="false" enabled="true">${shown().map((t, i) => row(i, t)).join('')}</androidx.recyclerview.widget.RecyclerView>`)),
      tap: (loc) => { if (at === 'home' && /catalog/.test(loc)) at = 'catalog'; },
      back: () => { at = 'home'; },
      swipe: (fromY, toY) => { if (at === 'home') promo += fromY > toY ? 1 : -1; else top = Math.max(0, Math.min(items.length - 4, top + (fromY > toY ? 3 : -3))); },
    };
    // A map from a guided session: the user opened the Catalog; nothing below its fold was read (no `pages`).
    const prev = {
      app: { platform: 'android', appId: 'com.example.app', source: 'installed' }, device: { name: 'Old Phone', os: 'Android', version: '14' },
      startedAt: '2026-01-01T00:00:00Z', stoppedBecause: 'a guided session', taps: 1, notes: [], runs: 1, source: 'inspection',
      screens: [
        { title: 'Home', signature: 'stored-home', foreground: '.MainActivity', path: [], elements: 4, assertable: [], notVisited: [],
          navigation: [{ label: 'Catalog', locator: id('com.example.app:id/catalog'), leadsTo: 'Catalog', by: 'user' }, { label: 'Promo 1', locator: id('com.example.app:id/promo'), note: 'stays on this screen' }] },
        { title: 'Catalog', signature: 'stored-catalog', foreground: '.MainActivity', path: [{ label: 'Catalog', locator: id('com.example.app:id/catalog') }], elements: 6, assertable: [], notVisited: [],
          scrollArea: [0, 280, 1080, 1900], navigation: [{ label: 'Item1 (+3 similar rows)', locator: id('com.example.app:id/row') }] },
      ],
    };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 10, maxMinutes: 5, maxDepth: 1, allowWritePaths: true, resume: prev as never }, () => undefined, new AbortController().signal);
      const catalog = m.screens.find((s) => s.title === 'Catalog')!;
      const labels = catalog.navigation.flatMap((n) => [n.label, ...(n.rows ?? []).map((r) => r.label)]);
      assert.ok(!labels.some((l) => /^Promo/.test(l)), `the start screen's content was filed under Catalog: ${labels.join(', ')}`);
      assert.equal(promo, 1, 'the start screen was never swiped');
      assert.ok((catalog.pages ?? 0) >= 1, `the Catalog itself was scanned once the run got there (pages ${catalog.pages})`);
      assert.ok(labels.includes('Item8'), `its own rows below the fold are mapped: ${labels.join(', ')}`);
    } finally { phone.script = undefined; }
  }, 120_000);

  it('a form taller than the screen: fields and the submit below the fold keep their own locator and the page they are on', async () => {
    const field = (idName: string | null, y: number) => `<android.widget.EditText class="android.widget.EditText" package="com.example.app" text="" ${idName ? `resource-id="com.example.app:id/${idName}" ` : ''}bounds="[40,${y}][1040,${y + 120}]" clickable="true" enabled="true"/>`;
    let page = 0;
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => A(`${title('Transfer')}<android.widget.ScrollView class="android.widget.ScrollView" package="com.example.app" scrollable="true" bounds="[0,280][1080,1900]" clickable="false" enabled="true">${page === 0
        ? field('amount', 400) + button('help', 'Help', 700)
        : field('memo', 400) + field(null, 600) + button('submit', 'Submit', 900)}</android.widget.ScrollView>`),
      tap: () => undefined,
      back: () => undefined,
      swipe: (fromY, toY) => { page = fromY > toY ? 1 : 0; },
    };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 3, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, () => undefined, new AbortController().signal);
      const form = m.screens[0];
      const memo = form.notVisited.find((n) => n.locator?.value === 'com.example.app:id/memo');
      assert.equal(memo?.scrollPage, 1, JSON.stringify(form.notVisited));
      const submit = form.notVisited.find((n) => n.label === 'Submit')!;
      assert.equal(submit.scrollPage, 1);
      assert.equal(submit.locator?.value, 'com.example.app:id/submit');
      assert.equal(form.notVisited.find((n) => n.locator?.value === 'com.example.app:id/amount')?.scrollPage, undefined, 'the first screenful needs no scroll');
      // A field with no id and no caption could only be found by its place among the fields of that page: no locator.
      const nameless = form.notVisited.filter((n) => n.kind === 'input' && n.scrollPage === 1 && !n.locator);
      assert.equal(nameless.length, 1, JSON.stringify(form.notVisited));
    } finally { phone.script = undefined; }
  }, 120_000);
});

describe('the app’s structure before its content', () => {
  const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
  const title = (t: string) => `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${t}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>`;
  const row = (slot: number, text: string) => `<android.widget.LinearLayout class="android.widget.LinearLayout" package="com.example.app" resource-id="com.example.app:id/card" bounds="[0,${300 + slot * 400}][1080,${650 + slot * 400}]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${text}" bounds="[40,${320 + slot * 400}][900,${600 + slot * 400}]" clickable="false" enabled="true"/></android.widget.LinearLayout>`;
  const tabs = `<com.google.android.material.bottomnavigation.BottomNavigationView class="com.google.android.material.bottomnavigation.BottomNavigationView" package="com.example.app" bounds="[0,2140][1080,2340]" clickable="false" enabled="true">
    <android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" content-desc="Saved" resource-id="com.example.app:id/nav_saved" bounds="[0,2140][540,2340]" clickable="true" enabled="true"/>
    <android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" content-desc="Search" resource-id="com.example.app:id/nav_search" bounds="[540,2140][1080,2340]" clickable="true" enabled="true"/>
  </com.google.android.material.bottomnavigation.BottomNavigationView>`;
  const link = (n: number) => `<android.widget.Button class="android.widget.Button" package="com.example.app" text="See also ${n + 1}" resource-id="com.example.app:id/link" bounds="[40,600][1040,720]" clickable="true" enabled="true"/>`;

  it('a feed of articles that each link to the next no longer uses up the budget before the tabs are mapped', async () => {
    // Home: a feed (list rows) drawn BEFORE the bottom tabs; every article links to another, without end.
    const stack: string[] = ['home'];
    const at = () => stack[stack.length - 1];
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => {
        const s = at();
        if (s === 'home') return A(title('Home') + `<androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" bounds="[0,280][1080,2100]" clickable="false" enabled="true">${row(0, 'Story one') + row(1, 'Story two')}</androidx.recyclerview.widget.RecyclerView>` + tabs);
        if (s === 'saved') return A(title('Saved articles') + tabs);
        if (s === 'search') return A(title('Search articles') + `<android.widget.EditText class="android.widget.EditText" package="com.example.app" resource-id="com.example.app:id/search_box" text="" bounds="[40,300][1040,420]" clickable="true" enabled="true"/>` + tabs);
        const n = Number(s.slice(1));
        // Each article is laid out differently (its own figures), so the chain never repeats a screen.
        return A(title(`Article ${n}`) + link(n) + Array.from({ length: n }, (_, k) => `<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" resource-id="com.example.app:id/figure_${n}_${k}" bounds="[40,${800 + k * 90}][200,${880 + k * 90}]" clickable="false" enabled="true"/>`).join(''));
      },
      tap: (loc) => {
        const s = at();
        if (/nav_saved/.test(loc)) stack.push('saved');
        else if (/nav_search/.test(loc)) stack.push('search');
        else if (s === 'home' && /card|Story/.test(loc)) stack.push('a1');
        else if (/^a\d+$/.test(s) && /link|See also/.test(loc)) stack.push(`a${Number(s.slice(1)) + 1}`);
      },
      back: () => { if (stack.length > 1) stack.pop(); },
    };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 5, maxMinutes: 5, maxDepth: 8, allowWritePaths: true }, () => undefined, new AbortController().signal);
      const titles = m.screens.map((s) => s.title);
      assert.ok(titles.includes('Saved articles') && titles.includes('Search articles'), `the tabs are mapped within the budget: ${titles.join(', ')}`);
      assert.ok(titles.indexOf('Saved articles') < titles.indexOf('Article 1') || !titles.includes('Article 1'), `tabs before content: ${titles.join(', ')}`);
      // The rest of the chain is left for a resume, not lost.
      assert.ok((m.frontier ?? []).length > 0 || titles.includes('Article 1'), 'content still reachable');
    } finally { phone.script = undefined; }
  }, 120_000);

  it('the way past a welcome screen is marked as shown once, on the route and on every screen behind it', async () => {
    const stack: string[] = ['welcome'];
    const at = () => stack[stack.length - 1];
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    const skip = '<android.widget.Button class="android.widget.Button" package="com.example.app" text="Skip" resource-id="com.example.app:id/skip" bounds="[40,2000][500,2100]" clickable="true" enabled="true"/>';
    phone.script = {
      source: () => {
        const s = at();
        if (s === 'welcome') return A(title('Follow your curiosity') + skip);
        if (s === 'home') return A(title('Home') + tabs);
        if (s === 'saved') return A(title('Saved articles') + row(0, 'A saved story') + tabs);
        return A(title('Search articles') + '<android.widget.EditText class="android.widget.EditText" package="com.example.app" resource-id="com.example.app:id/search_box" text="" bounds="[40,300][1040,420]" clickable="true" enabled="true"/>' + tabs);
      },
      tap: (loc) => {
        if (/skip/i.test(loc)) stack.splice(0, stack.length, 'home');
        else if (/nav_saved/.test(loc)) stack.push('saved');
        else if (/nav_search/.test(loc)) stack.push('search');
      },
      back: () => { if (stack.length > 1) stack.pop(); },
    };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 4, maxMinutes: 5, maxDepth: 4, allowWritePaths: true }, () => undefined, new AbortController().signal);
      const welcome = m.screens.find((s) => s.title === 'Follow your curiosity')!;
      assert.equal(welcome.navigation.find((n) => n.label === 'Skip')?.once, true, 'the route is marked');
      const saved = m.screens.find((s) => s.title === 'Saved articles');
      assert.ok(saved, `mapped: ${m.screens.map((s) => s.title).join(', ')}`);
      assert.deepEqual(saved!.path.map((st) => [st.label, !!st.once]), [['Skip', true], ['Saved', false]], 'the step behind it is not');
    } finally { phone.script = undefined; }
  }, 120_000);
});

describe('a resume that allows write paths where the earlier run did not', async () => {
  const { reopenForWrites, resumableRoutes } = await import('../src/api/app-crawl.js');
  const id = (value: string) => ({ using: 'id' as const, value });
  const map = () => ({
    app: { platform: 'android', appId: 'com.example.app' }, device: { name: 'P', os: 'Android', version: '14' }, startedAt: '', stoppedBecause: 'finished', taps: 1, notes: [],
    settings: { allowWritePaths: false, maxDepth: 6 },
    screens: [{ title: 'Permission', signature: 'p', foreground: null, path: [], elements: 4, assertable: [], navigation: [] as Array<{ label: string }>,
      notVisited: [
        { label: 'YES', kind: 'unknown', reason: '"YES": a button whose effect is not known; recorded, not tapped (write paths not allowed for this session)', locator: id('android:id/button1') },
        { label: 'Save', kind: 'action', reason: '"Save" may change data (write paths not allowed for this session)', locator: id('com.example.app:id/save') },
        { label: 'Delete', kind: 'destructive', reason: '"Delete" may delete or end something: needs the user’s confirmation each time', locator: id('com.example.app:id/delete') },
        { label: 'Wi-Fi', kind: 'action', reason: 'a switch or check box changes a setting', locator: id('com.example.app:id/wifi') },
        { label: 'Name', kind: 'input', reason: 'a text field: typing is never done without the user', locator: id('com.example.app:id/name') },
      ] }],
  });

  it('follows what was skipped only because write paths were not allowed; destructive controls, switches and fields stay as they are', () => {
    const m = map();
    assert.equal(resumableRoutes(m as never, true).length, 0, 'nothing left for a resume before');
    assert.equal(reopenForWrites(m as never, true), 2);
    assert.deepEqual(m.screens[0].navigation.map((n) => n.label), ['YES', 'Save']);
    assert.deepEqual(m.screens[0].notVisited.map((n) => n.label), ['Delete', 'Wi-Fi', 'Name']);
    // Reopened is not the same as followed: "Save" on a screen with a text field commits the form, which no run taps.
    assert.deepEqual(resumableRoutes(m as never, true).map((r) => r.label), ['YES']);
  });

  it('a reopened row of a list of options stays marked as selecting, so a later read-only run refuses it', async () => {
    const { unsafeStep } = await import('../src/api/app-crawl.js');
    const m = map();
    m.screens[0].notVisited = [{ label: 'By car', kind: 'action', reason: '"By car" is a row of a list of options with one selected: tapping it selects an option and changes a setting (write paths not allowed for this session)', locator: id('com.example.app:id/option') }];
    assert.equal(reopenForWrites(m as never, true), 1);
    const [route] = m.screens[0].navigation as Array<{ label: string; selects?: true }>;
    assert.equal(route.selects, true);
    assert.match(unsafeStep({ label: 'By car', locator: id('com.example.app:id/option') }, m.screens[0] as never, false) ?? '', /selects an option/);
  });

  it('changes nothing read-only, or when the earlier run already allowed write paths', () => {
    assert.equal(reopenForWrites(map() as never, false), 0);
    const m = map(); m.settings.allowWritePaths = true;
    assert.equal(reopenForWrites(m as never, true), 0);
  });
});

describe('a source-gap run on a banking app (made-up data): cancel controls, Compose lists, a scrolled list, a long map', async () => {
  const { classifyTap, parseScreen, candidateTaps, screenSignature, scrolledView, rowIdOf, dataChange } = await import('../src/utils/app-exploration.js');
  const { compactManifest } = await import('../src/tools/exploration-tools.js');
  const el = (text: string | null, id: string | null, extra: Record<string, unknown> = {}) => ({ type: 'android.view.View', id, text, description: null, innerText: null, innerParts: [], clickable: true, enabled: true, checkable: false, password: false, bounds: [0, 0, 100, 100], depth: 3, path: 'x', inList: false, inNavigation: null, ...extra }) as never;

  it('"Cancel card" and a row whose subtitle cancels something ask the user each time, write paths or not', () => {
    for (const writes of [true, false]) {
      assert.equal(classifyTap(el('Cancel card', 'cards.cancel'), writes).kind, 'destructive');
      assert.equal(classifyTap(el('Terminate subscription', null), writes).kind, 'destructive');
      const row = el(null, 'cards.reportLost', { innerText: 'Report lost or stolen Cancel this card and send a replacement', innerParts: ['Report lost or stolen', 'Cancel this card and send a replacement'] });
      assert.equal(classifyTap(row, writes).kind, 'destructive');
    }
    // A dialog's own Cancel is the way out, whatever its id says; "Close menu" is navigation.
    assert.equal(classifyTap(el('Cancel', 'dialog_cancel'), true).kind, 'navigation');
    assert.equal(classifyTap(el('Close menu', null), true).kind, 'navigation');
  });

  it('"Hide balances" and "Lock card" change a kept setting: writes, never tapped read-only', () => {
    for (const [label, id] of [['Hide balances', 'home.hideBalances'], ['Lock card', 'cards.lockToggle'], ['Freeze card', null], ['Turn off alerts', null]] as const) {
      assert.equal(classifyTap(el(label, id), false).kind, 'action', label);
      assert.match(classifyTap(el(label, id), true).reason, /may lead to a write path/, label);
    }
    assert.equal(classifyTap(el('Show more', null), false).kind, 'navigation');
  });

  it('a balance label that turns from Hide to Show is display state, not a change of the app; the control stays a write read-only', async () => {
    const screen = (label: string) => [el(label, 'home.hideBalances')];
    assert.equal(dataChange(screen('Hide balances'), screen('Show balances')), null);
    const { classifyTap } = await import('../src/utils/app-exploration.js');
    assert.equal(classifyTap(screen('Hide balances')[0], false).kind, 'action', 'read-only never taps it');
  });

  const C = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.bank.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">
<android.view.View class="android.view.View" package="com.bank.app" resource-id="statement.back" content-desc="Back" bounds="[0,80][120,200]" clickable="true" enabled="true"/>
<android.view.View class="android.view.View" package="com.bank.app" scrollable="true" bounds="[0,220][1080,2200]" clickable="false" enabled="true">${inner}</android.view.View>
</android.widget.FrameLayout></hierarchy>`;
  const uuid = (i: number) => `3f2a${String(i).padStart(4, '0')}-a742-413d-af0a-027c9b99b5${String(i).padStart(2, '0')}`;
  const text = (t: string, x: number, y: number) => `<android.widget.TextView class="android.widget.TextView" package="com.bank.app" text="${t}" bounds="[${x},${y}][${x + 600},${y + 50}]" clickable="false" enabled="true"/>`;
  const tx = (i: number, slot: number, name: string, pending = false) => `<android.view.View class="android.view.View" package="com.bank.app" resource-id="tx.${uuid(i)}" bounds="[0,${400 + slot * 150}][1080,${530 + slot * 150}]" clickable="true" enabled="true">${text(name, 40, 410 + slot * 150)}${pending ? text('Pending', 40, 470 + slot * 150) : ''}${text(`-$${i}.25`, 800, 410 + slot * 150)}</android.view.View>`;
  const names = ['Corner Cafe', 'Grocer', 'Fuel Stop', 'Book Shop', 'Pharmacy', 'Bakery', 'Cinema', 'Pizza Place', 'Hardware', 'Florist', 'Taxi', 'Gym'];
  const title = '<android.widget.TextView class="android.widget.TextView" package="com.bank.app" resource-id="statement.title" text="November statement" bounds="[40,240][900,320]" clickable="false" enabled="true"/>';
  const statement = (top: number) => C(`${top === 0 ? title : ''}${names.slice(top, top + 10).map((n, s) => tx(top + s, s, n, (top + s) % 4 === 0)).join('')}`);

  it('rows of a Compose list (ids that differ only by a uuid) are one template: one route, the rest collapsed', () => {
    assert.equal(rowIdOf(`tx.${uuid(3)}`), rowIdOf(`tx.${uuid(7)}`));
    assert.equal(rowIdOf('statements.Checking.2026-11'), rowIdOf('statements.Checking.2026-10'));
    assert.notEqual(rowIdOf('statements.Checking.2026-11'), rowIdOf('statements.Savings.2026-11'));
    const els = parseScreen(statement(0), 'android');
    const { taps } = candidateTaps(els, true);
    const rows = taps.filter((t) => /^tx\./.test(t.element.id ?? ''));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].collapsed, 9);
    // Controls with their own ids are never grouped.
    assert.ok(taps.some((t) => t.element.id === 'statement.back'));
  });

  it('a short list that does not scroll is a list too when its ids differ only by a uuid (a two-row statement)', () => {
    const still = (inner: string) => C('').replace(/<android\.view\.View [^>]*scrollable="true"[^>]*><\/android\.view\.View>/, inner);
    const els = parseScreen(still([tx(1, 0, 'Interest'), tx(2, 1, 'Transfer')].join('')), 'android');
    assert.equal(candidateTaps(els, true).taps.filter((t) => /^tx\./.test(t.element.id ?? '')).length, 1);
    // A two-row and a five-row statement have the same signature.
    assert.equal(screenSignature(els, '.Main'), screenSignature(parseScreen(still(names.slice(0, 5).map((n, s) => tx(s + 10, s, n)).join('')), 'android'), '.Main'));
    // Plain ids without a number outside a scroll view are separate controls.
    const two = parseScreen(still('<android.view.View class="android.view.View" package="com.bank.app" resource-id="home.transfer" text="Transfer" bounds="[0,400][500,500]" clickable="true" enabled="true"/><android.view.View class="android.view.View" package="com.bank.app" resource-id="home.deposit" text="Deposit" bounds="[500,400][1000,500]" clickable="true" enabled="true"/>'), 'android');
    assert.equal(candidateTaps(two, true).taps.filter((t) => /^home\./.test(t.element.id ?? '')).length, 2);
  });

  it('two months of one statement are one screen: the width of a title is its content', () => {
    const month = (t: string, w: number) => C('').replace('</android.widget.FrameLayout>', `<android.widget.TextView class="android.widget.TextView" package="com.bank.app" text="${t}" bounds="[40,240][${40 + w},320]" clickable="false" enabled="true"/></android.widget.FrameLayout>`);
    assert.equal(screenSignature(parseScreen(month('October 2026 statement', 610), 'android'), '.Main'), screenSignature(parseScreen(month('November 2026 statement', 690), 'android'), '.Main'));
  });

  it('rows without ids that share their parent and hold the same kinds of elements are one template too (three or more)', () => {
    const row = (slot: number, t: string) => `<android.view.View class="android.view.View" package="com.bank.app" bounds="[0,${400 + slot * 150}][1080,${530 + slot * 150}]" clickable="true" enabled="true">${text(t, 40, 410 + slot * 150)}</android.view.View>`;
    const three = parseScreen(C(['Alpha', 'Beta', 'Gamma'].map((t, i) => row(i, t)).join('')), 'android');
    assert.equal(candidateTaps(three, true).taps.filter((t) => !t.element.id).length, 1);
    const two = parseScreen(C(['Alpha', 'Beta'].map((t, i) => row(i, t)).join('')), 'android');
    assert.equal(candidateTaps(two, true).taps.filter((t) => !t.element.id).length, 2, 'two buttons are not a list');
  });

  it('the same statement scrolled is the same screen; another list is not', () => {
    const a = parseScreen(statement(0), 'android');
    const b = parseScreen(statement(2), 'android');
    assert.ok(scrolledView(a, b));
    // Rows that came into view, with an optional "Pending" line, do not change the signature.
    assert.equal(screenSignature(parseScreen(C(names.slice(0, 5).map((n, s) => tx(s, s, n, s === 0)).join('')), 'android'), '.Main'), screenSignature(parseScreen(C(names.slice(3, 9).map((n, s) => tx(s + 3, s, n, s === 2)).join('')), 'android'), '.Main'));
    const other = parseScreen(C(['Mon', 'Tue', 'Wed', 'Thu'].map((d, s) => tx(50 + s, s, d)).join('')), 'android');
    assert.equal(scrolledView(a, other), false);
  });

  it('a crawl taps a few rows of a statement, not every one, and a row tap that only scrolls is no new screen', async () => {
    let top = 0;
    let taps = 0;
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => statement(top),
      find: () => true,
      // A row low on the screen scrolls the list instead of opening anything.
      tap: (loc) => { taps++; if (/tx\./.test(loc)) top = 2; },
      back: () => undefined,
      swipe: (fromY, toY) => { top = fromY > toY ? 2 : 0; },
      pkg: () => 'com.bank.app',
    };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.bank.app', installed: true }, { maxScreens: 10, maxMinutes: 5, maxDepth: 2, allowWritePaths: true }, () => undefined, new AbortController().signal);
      assert.equal(m.screens.length, 1, m.screens.map((s) => s.title).join(', '));
      const rowTaps = m.screens[0].navigation.filter((n) => n.note === 'stays on this screen' && n.locator?.value.includes('tx.'));
      // The first row and up to three probes (rows that stay put tell nothing), never all twelve.
      assert.ok(rowTaps.length >= 1 && rowTaps.length <= 4, `${rowTaps.length} row taps`);
      assert.ok(taps <= 7, `${taps} taps in all`);
    } finally { phone.script = undefined; }
  }, 120_000);

  it('the status of a long map is cut per screen and says how much was left out; detail full is the whole map', () => {
    const nav = Array.from({ length: 40 }, (_, i) => ({ label: `Row ${i}`, locator: { using: 'xpath', value: `//*[@resource-id='r${i}']` } }));
    const m = { app: { platform: 'android', appId: 'com.bank.app' }, device: { name: 'P', os: 'Android', version: '14' }, startedAt: 'x', stoppedBecause: 'time', taps: 1, notes: [], screens: [{ title: 'S', signature: 's', path: [], navigation: nav, notVisited: [], assertable: nav }], frontier: nav.map((n) => ({ screen: 'S', label: n.label })) };
    const c = compactManifest(m as never) as { screens: Array<{ navigation: unknown[]; navigationMore?: number; assertable: unknown[] }>; frontier: unknown[]; frontierMore?: number; fullMap: string };
    assert.equal(c.screens[0].navigation.length, 15);
    assert.equal(c.screens[0].navigationMore, 25);
    assert.equal(c.screens[0].assertable.length, 8);
    assert.equal(c.frontier.length, 20);
    assert.equal(c.frontierMore, 20);
    assert.match(c.fullMap, /detail: "full"/);
    assert.ok(JSON.stringify(c).length < JSON.stringify(m).length / 2);
  });

  it('a 40-screen map stays under the total budget as a digest, with destructive controls and masked e-mail addresses', () => {
    const nav = Array.from({ length: 15 }, (_, i) => ({ label: `Statement row with a long label ${i}`, leadsTo: `Detail ${i}`, locator: { using: 'xpath', value: `//*[@resource-id='com.bank.app:id/row_${i}'][.//*[@text='Statement row with a long label ${i}']]` } }));
    const screens = Array.from({ length: 40 }, (_, i) => ({
      title: i === 3 ? 'person@example.com' : `Screen ${i}`, signature: `s${i}`,
      path: Array.from({ length: Math.min(i, 4) }, (_, j) => ({ label: `Step ${j}`, locator: nav[j].locator })),
      navigation: nav, assertable: nav, notVisited: [{ label: 'Log Out', kind: 'destructive', locator: nav[0].locator }, ...nav.slice(0, 7).map((n) => ({ ...n, kind: 'unknown' }))],
    }));
    const m = { app: { platform: 'android', appId: 'com.bank.app' }, device: { name: 'P', os: 'Android', version: '14' }, startedAt: 'x', stoppedBecause: 'budget', taps: 80, notes: [], screens, frontier: [] };
    assert.ok(JSON.stringify(compactManifest(m as never, Number.MAX_SAFE_INTEGER)).length > 50_000, 'the per-screen caps alone are far over');
    const c = compactManifest(m as never) as { screens: Array<{ title: string; destructiveNotTapped?: string[]; routes: number }>; screensMore?: number; fullMap: string };
    const size = JSON.stringify(c).length;
    assert.ok(size <= 20_000, `${size} characters`);
    assert.equal(c.screens[0].routes, 15);
    assert.deepEqual(c.screens[0].destructiveNotTapped, ['Log Out']);
    assert.equal(c.screens.length + (c.screensMore ?? 0), 40);
    assert.match(c.fullMap, /detail: "full"/);
    assert.ok(!JSON.stringify(c).includes('person@example.com'), 'the e-mail address is masked');
  });
});

describe('a crawl login that does not get past the login screen says why', () => {
  it('quotes the message the app shows, never a field, with e-mail addresses masked', async () => {
    const { loginMessage } = await import('../src/api/app-crawl.js');
    const { parseScreen } = await import('../src/utils/app-exploration.js');
    const xml = (msg: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">
<android.widget.EditText class="android.widget.EditText" package="com.example.app" text="wrong.user@example.com" bounds="[40,300][1040,400]" clickable="true" enabled="true"/>
<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${msg}" bounds="[40,500][1040,560]" clickable="false" enabled="true"/>
</android.widget.FrameLayout></hierarchy>`;
    assert.equal(loginMessage(parseScreen(xml('Invalid credentials for wrong.user@example.com'), 'android')), 'the app said "Invalid credentials for <e-mail>"');
    assert.equal(loginMessage(parseScreen(xml('Welcome back'), 'android')), '');
  });
});


describe('iOS: the start list after a relaunch is known by its routes’ ids', () => {
  // UICatalog on iOS 16.2: the start list, read while still being drawn after a relaunch, had no title (the first
  // row titled it) and other labels than the stored ones; every route behind it was reported unreachable.
  const rows = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'];
  const IOS = (inner: string) => `<?xml version="1.0"?><AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Catalog" label="Catalog" enabled="true" visible="true" x="0" y="0" width="390" height="844">${inner}</XCUIElementTypeApplication></AppiumAUT>`;
  const cell = (i: number, id: string, label: string) => `<XCUIElementTypeCell type="XCUIElementTypeCell" name="${id}" label="${label}" enabled="true" visible="true" x="0" y="${150 + i * 90}" width="390" height="80"/>`;
  // Read while still being drawn after a relaunch: no title yet (the first row's text titles it) and shorter labels.
  const drawing = (i: number, id: string) => `<XCUIElementTypeCell type="XCUIElementTypeCell" name="${id}" label="${id.toUpperCase()}" enabled="true" visible="true" x="0" y="${150 + i * 90}" width="390" height="80"><XCUIElementTypeStaticText type="XCUIElementTypeStaticText" name="${id.toUpperCase()}" label="${id.toUpperCase()}" enabled="true" visible="true" x="20" y="${160 + i * 90}" width="200" height="40"/></XCUIElementTypeCell>`;
  const start = (relaunched: boolean) => (relaunched
    ? IOS(rows.map((r, i) => drawing(i, r)).join('')).replace('name="Catalog" label="Catalog"', 'name="" label=""')
    : IOS(`<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" name="Catalog" label="Catalog" enabled="true" visible="true" x="20" y="60" width="200" height="40"/>${rows.map((r, i) => cell(i, r, `${r.toUpperCase()} Uses of the ${r} control chevron`)).join('')}`));
  // A detail screen with no way back in the app: the crawl relaunches to reach the start list again.
  const detail = (r: string) => IOS(`<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" name="${r} page" label="${r} page" enabled="true" visible="true" x="20" y="60" width="300" height="40"/>${Array.from({ length: rows.indexOf(r) + 1 }, (_, i) => `<XCUIElementTypeImage type="XCUIElementTypeImage" name="pic${i}" enabled="true" visible="true" x="20" y="${200 + i * 60}" width="100" height="50"/>`).join('')}`);

  it('every row of the start list is followed, none reported unreachable', async () => {
    const { launchApp } = await import('../src/api/webdriver.js');
    let at = 'start', relaunched = false;
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = true; phone.iosApps = { 'com.example.app': '1.0' };
    phone.script = {
      source: () => (at === 'start' ? start(relaunched) : detail(at)),
      tap: (loc) => { if (at === 'start' && rows.includes(loc)) at = loc; },
      back: () => undefined,
    };
    let launches = 0;
    vi.mocked(launchApp).mockImplementation(async () => { at = 'start'; relaunched = ++launches > 1; return undefined as never; });
    try {
      const m = await exploreApp({ platform: 'ios', appId: 'com.example.app', installed: true }, { maxScreens: 20, maxMinutes: 5, maxDepth: 1, allowWritePaths: true }, () => undefined, new AbortController().signal);
      assert.equal(m.screens.length, rows.length + 1, `${m.stoppedBecause} || ${m.screens.map((x) => x.title).join(', ')} || ${m.notes.join(' | ')}`);
      assert.ok(!m.notes.some((n) => /could not be reached again/.test(n)), m.notes.join(' | '));
    } finally { phone.script = undefined; phone.ios = false; phone.iosApps = undefined; vi.mocked(launchApp).mockImplementation(async () => undefined as never); }
  }, 120_000);
});


describe('crawl order: a screen’s own actions before its list rows; rows that change nothing are not all tapped', () => {
  const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
  const title = (t: string) => `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${t}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>`;
  const row = (slot: number, text: string) => `<android.widget.LinearLayout class="android.widget.LinearLayout" package="com.example.app" resource-id="com.example.app:id/row" bounds="[0,${300 + slot * 150}][1080,${300 + slot * 150 + 140}]" clickable="true" enabled="true"><android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${text}" bounds="[40,${310 + slot * 150}][900,${420 + slot * 150}]" clickable="false" enabled="true"/></android.widget.LinearLayout>`;
  const run = async (names: string[], extra: string, page: (name: string) => string | null, maxScreens: number) => {
    let at = 'home';
    const home = () => A(`${title('Home')}<androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" bounds="[0,280][1080,1850]" clickable="false" enabled="true">${names.map((t, i) => row(i, t)).join('')}</androidx.recyclerview.widget.RecyclerView>${extra}`);
    const named = (loc: string) => names.find((t) => loc.includes(`'${t}'`)) ?? (/:id\/row'?\]?$/.test(loc) ? names[0] : /settings/.test(loc) ? 'Settings' : undefined);
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => (at === 'home' ? home() : page(at)!),
      tap: (loc) => { const hit = named(loc); if (at === 'home' && hit && page(hit) !== null) at = hit; },
      back: () => { at = 'home'; },
    };
    try { return await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, () => undefined, new AbortController().signal); } finally { phone.script = undefined; }
  };

  it('the screen\u2019s own button is followed before its long list is read below the fold', async () => {
    // 12 similar items, 4 on screen at a time; a swipe moves 3 rows. A Settings button above the list.
    const names = Array.from({ length: 12 }, (_, i) => `Item${i + 1}`);
    let at = 'home'; let top = 0;
    const shown = () => names.slice(top, top + 4);
    const settings = '<android.widget.Button class="android.widget.Button" package="com.example.app" text="Settings" resource-id="com.example.app:id/settings" bounds="[40,200][1040,270]" clickable="true" enabled="true"/>';
    const home = () => A(`${title('Home')}${settings}<androidx.recyclerview.widget.RecyclerView class="androidx.recyclerview.widget.RecyclerView" package="com.example.app" scrollable="true" bounds="[0,280][1080,1900]" clickable="false" enabled="true">${shown().map((t, i) => row(i, t)).join('')}</androidx.recyclerview.widget.RecyclerView>`);
    const named = (loc: string) => (/settings/.test(loc) ? 'Settings' : names.find((t) => loc.includes(`'${t}'`)) ?? (/:id\/row/.test(loc) ? shown()[0] : undefined));
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => (at === 'home' ? home() : A(`${title(at === 'Settings' ? 'Settings' : 'Price')}<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${at}" bounds="[40,300][600,380]" clickable="false" enabled="true"/>`)),
      find: (loc) => at !== 'home' || !named(loc) || named(loc) === 'Settings' || shown().includes(named(loc)!),
      tap: (loc) => { const hit = named(loc); if (at === 'home' && hit && (hit === 'Settings' || shown().includes(hit))) at = hit; },
      back: () => { at = 'home'; },
      swipe: (fromY, toY) => { if (at === 'home') top = Math.max(0, Math.min(names.length - 4, top + (fromY > toY ? 3 : -3))); },
    };
    const ticks: string[] = [];
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 20, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, (t) => ticks.push(t), new AbortController().signal);
      const followed = ticks.findIndex((t) => /following "Settings"/.test(t));
      const scanned = ticks.findIndex((t) => /reading "Home" below the fold/.test(t));
      assert.ok(followed >= 0 && scanned >= 0 && followed < scanned, `Settings at ${followed}, scan at ${scanned}`);
      assert.ok(m.screens.some((x) => x.title === 'Settings'));
      assert.ok((m.screens.find((x) => x.title === 'Home')!.pages ?? 0) >= 2, 'the list is still read below the fold');
    } finally { phone.script = undefined; }
  }, 120_000);

  it('a menu whose rows stay on the screen: after 3 such rows the rest are noted, not tapped', async () => {
    const names = Array.from({ length: 10 }, (_, i) => `Menu${i + 1}`);
    // Menu1 and Menu2 open screens of two kinds (a menu); Menu3 … Menu10 change nothing.
    const page = (n: string) => (n === 'Menu1' ? A(`${title('First')}<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,300][200,340]" clickable="false" enabled="true"/>`)
      : n === 'Menu2' ? A(`${title('Second')}${Array.from({ length: 4 }, (_, i) => `<android.widget.CheckBox class="android.widget.CheckBox" package="com.example.app" bounds="[40,${300 + i * 80}][200,${360 + i * 80}]" clickable="false" enabled="true"/>`).join('')}`)
      : null);
    const { tapElement } = await import('../src/api/webdriver.js');
    vi.mocked(tapElement).mockClear();
    const m = await run(names, '', page, 20);
    const home = m.screens.find((s) => s.title === 'Home')!;
    const skipped = home.navigation.filter((n) => /rows of this list before it stayed/.test(n.note ?? ''));
    assert.equal(skipped.length, 5, home.navigation.map((n) => `${n.label}: ${n.leadsTo ?? n.note}`).join(' | '));
    assert.ok(m.notes.some((n) => /3 rows of its list in a row stayed on the screen .* the other 5 were not tapped/.test(n)), m.notes.join(' | '));
  }, 120_000);

  it('a list (not a menu) whose rows each stay on the screen: after 3 the rest is not probed, and a note says so', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `Item${i + 1}`);
    const m = await run(names, '', () => null, 20);
    const home = m.screens.find((s) => s.title === 'Home')!;
    const stayed = home.navigation.filter((n) => n.note === 'stays on this screen');
    assert.equal(stayed.length, 3, home.navigation.map((n) => `${n.label}: ${n.leadsTo ?? n.note}`).join(' | '));
    assert.ok(m.notes.some((n) => /3 rows of its list in a row stayed on the screen .* the other 5 were not tapped/.test(n)), m.notes.join(' | '));
  }, 120_000);
});

describe('crawl order: cards that show a value come after the screen’s own buttons', () => {
  it('the Transfer button is followed before the account cards', async () => {
    const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
    const text = (t: string, y: number) => `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${t}" bounds="[60,${y}][900,${y + 40}]" clickable="false" enabled="true"/>`;
    const card = (slot: number, name: string, digits: string, amount: string) => `<android.view.View class="android.view.View" package="com.example.app" bounds="[0,${300 + slot * 250}][1080,${520 + slot * 250}]" clickable="true" enabled="true">${text(name, 310 + slot * 250)}${text(`••${digits}`, 360 + slot * 250)}${text(`Available ${amount}`, 410 + slot * 250)}</android.view.View>`;
    const cards = [['Checking', '0954', '$1,000.00'], ['Savings', '1188', '$5,250.10'], ['Credit', '7781', '$320.00']];
    const home = () => A(`${text('Welcome', 100)}${cards.map(([n, d, a], i) => card(i, n, d, a)).join('')}<android.widget.Button class="android.widget.Button" package="com.example.app" text="Transfer" resource-id="com.example.app:id/transfer" bounds="[40,1200][1040,1300]" clickable="true" enabled="true"/>`);
    let at = 'home';
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => (at === 'home' ? home() : A(text(at, 100))),
      tap: (loc) => { if (at !== 'home') return; if (/transfer/.test(loc)) at = 'Transfer screen'; else { const c = cards.find(([n]) => loc.includes(`'${n}'`)); if (c) at = `${c[0]} account`; } },
      back: () => { at = 'home'; },
    };
    const ticks: string[] = [];
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 20, maxMinutes: 5, maxDepth: 1, allowWritePaths: true }, (t) => ticks.push(t), new AbortController().signal);
      const transfer = ticks.findIndex((t) => /following "Transfer"/.test(t));
      const firstCard = ticks.findIndex((t) => /following "Checking/.test(t));
      assert.ok(transfer >= 0 && firstCard >= 0 && transfer < firstCard, `Transfer at ${transfer}, first card at ${firstCard}`);
      assert.ok(m.screens.some((s) => s.title === 'Checking account'));
    } finally { phone.script = undefined; }
  }, 120_000);
});

describe('progress text never shows an e-mail address', () => {
  it('a screen titled with the signed-in address is masked in every progress line and the stop reason', async () => {
    // A text that is only the address is never a title (screenTitle); one that holds it can be.
    const xml = home.replace('text="Home"', 'text="Signed in as pat@example.com"');
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = { source: () => xml, tap: () => undefined, back: () => undefined };
    const ticks: string[] = [];
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 1, maxMinutes: 5, maxDepth: 1, allowWritePaths: false }, (t) => ticks.push(t), new AbortController().signal);
      assert.ok(ticks.some((t) => /<email>/.test(t)), ticks.join(' | '));
      assert.ok(!ticks.some((t) => /pat@example\.com/.test(t)), ticks.join(' | '));
      assert.notMatch(m.stoppedBecause, /@example\.com/);
    } finally { phone.script = undefined; }
  }, 60_000);
});

describe('a screen that never settles is replayed once, not once per route', () => {
  it('after one replay of its route, its remaining routes are noted and left for a resume', async () => {
    const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
    const title = (t: string) => `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${t}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>`;
    const btn = (t: string, id: string, y: number) => `<android.widget.Button class="android.widget.Button" package="com.example.app" text="${t}" resource-id="com.example.app:id/${id}" bounds="[40,${y}][1040,${y + 100}]" clickable="true" enabled="true"/>`;
    let at = 'home'; let flicker = 0;
    // The recorder screen draws a level meter that comes and goes on every read: its structure never settles.
    const recorder = () => A(`${title('Recorder')}${btn('Mode A', 'alpha', 400)}${btn('Mode B', 'beta', 600)}${btn('Mode C', 'gamma', 800)}${flicker++ % 2 ? '<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,1000][300,1100]" clickable="false" enabled="true"/>' : ''}`);
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => (at === 'home' ? A(title('Home') + btn('Recorder', 'rec', 400)) : at === 'rec' ? recorder() : A(title('Mode page'))),
      tap: (loc) => { if (at === 'home' && /:id\/rec$/.test(loc)) at = 'rec'; else if (at === 'rec' && /:id\/(alpha|beta|gamma)$/.test(loc)) at = 'mode'; },
      // Back from a mode page does not return to the recorder (it goes home): every further route needs a replay.
      back: () => { at = 'home'; },
    };
    const { appControl } = await import('../src/api/webdriver.js');
    vi.mocked(appControl).mockClear();
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 20, maxMinutes: 5, maxDepth: 2, allowWritePaths: true }, () => undefined, new AbortController().signal);
      const rec = m.screens.find((s) => s.title === 'Recorder')!;
      assert.ok(rec?.unstable, m.screens.map((s) => s.title).join(', '));
      // Each relaunch terminates the app first.
      const relaunches = vi.mocked(appControl).mock.calls.filter((c) => c[1] === 'terminate').length;
      assert.equal(relaunches, 1, rec.navigation.map((n) => `${n.label}: ${n.leadsTo ?? n.note}`).join(' | '));
      assert.match(rec.navigation.find((n) => n.label === 'Mode C')?.note ?? '', /could not be reached again/, rec.navigation.map((n) => `${n.label}: ${n.leadsTo ?? n.note}`).join(' | ') + ' || ' + m.notes.join(' | '));
      assert.ok(m.notes.some((n) => /keeps changing \(it never settled\).*after one replay of its route/.test(n)), m.notes.join(' | '));
      assert.ok((m.frontier ?? []).some((f) => f.label === 'Mode C'), 'a resume tries it again');
    } finally { phone.script = undefined; }
  }, 180_000);
});

describe('a list of options with one selected (a preferences screen): choosing a row is a write', () => {
  const names = ['By car', 'On foot', 'By bus', 'By bike'];
  let chosen = 'On foot';
  // Cells that share one id; the chosen one has value "checked" and a check-mark image inside.
  const source = () => `<?xml version="1.0"?><AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Example" label="Example" enabled="true" visible="true" x="0" y="0" width="390" height="844">
<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" name="Preferences" label="Preferences" enabled="true" visible="true" x="20" y="60" width="200" height="40"/>
<XCUIElementTypeTable type="XCUIElementTypeTable" enabled="true" visible="true" x="0" y="120" width="390" height="600">${names.map((t, i) => `<XCUIElementTypeCell type="XCUIElementTypeCell" name="optionCell" label="${t}"${t === chosen ? ' value="checked"' : ''} enabled="true" visible="true" x="0" y="${120 + i * 50}" width="390" height="50">${t === chosen ? `<XCUIElementTypeImage type="XCUIElementTypeImage" name="checkmark" label="selected" value="checked" enabled="true" visible="true" x="340" y="${130 + i * 50}" width="24" height="24"/>` : ''}</XCUIElementTypeCell>`).join('')}</XCUIElementTypeTable>
</XCUIElementTypeApplication></AppiumAUT>`;
  const run = async (allowWritePaths: boolean, resume?: unknown) => {
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = true;
    phone.script = {
      source,
      tap: (loc) => { const hit = names.find((t) => loc.includes(`'${t}'`)) ?? (loc === 'optionCell' ? names[0] : undefined); if (hit) chosen = hit; },
      back: () => undefined,
    };
    try { return await exploreApp({ platform: 'ios', appId: 'com.example.app' }, { maxScreens: 5, maxMinutes: 5, maxDepth: 2, allowWritePaths, ...(resume ? { resume: resume as never } : {}) }, () => undefined, new AbortController().signal); } finally { phone.script = undefined; phone.ios = false; }
  };

  it('read-only: no row is tapped and each is listed as selecting an option; a stored route to a row is refused on a resume', async () => {
    const { unsafeStep } = await import('../src/api/app-crawl.js');
    chosen = 'On foot';
    const m = await run(false);
    assert.equal(m.taps, 0);
    assert.equal(chosen, 'On foot', 'the setting is as it was');
    const screen = m.screens[0];
    assert.equal(screen.navigation.length, 0);
    assert.deepEqual(screen.notVisited.map((n) => n.label), names);
    for (const n of screen.notVisited) { assert.equal(n.kind, 'action'); assert.match(n.reason, /selects an option/); }
    // A map made before options were recognised holds the list as a route: a read-only resume reads the screen and leaves it.
    const old = structuredClone(m);
    old.screens[0].notVisited = [];
    old.screens[0].navigation = [{ label: 'By car (+3 similar rows)', locator: { using: 'accessibility id', value: 'optionCell' } }];
    const resumed = await run(false, old);
    assert.equal(chosen, 'On foot');
    assert.equal(resumed.taps, 0);
    assert.match(resumed.screens[0].navigation[0].note ?? '', /^not tapped: it selects an option/);
    // A route a run with write paths marked as selecting is refused read-only by the stored-route check too.
    const stored = { navigation: [{ label: 'By car', locator: { using: 'accessibility id', value: 'optionCell' }, selects: true }], notVisited: [] } as never;
    assert.match(unsafeStep({ label: 'By car', locator: { using: 'accessibility id', value: 'optionCell' } }, stored, false) ?? '', /selects an option/);
    assert.equal(unsafeStep({ label: 'By car', locator: { using: 'accessibility id', value: 'optionCell' } }, stored, true), undefined);
  }, 120_000);

  it('with write paths the rows are followed, marked as selecting, and the moved mark is recorded as a data change', async () => {
    chosen = 'On foot';
    const m = await run(true);
    const first = m.screens[0].navigation[0];
    assert.equal(first.label, 'By car (+3 similar rows)');
    assert.equal(first.selects, true);
    assert.equal(first.changedData, 'the selection moved from "On foot" to "By car"');
    assert.ok((m.dataChanges ?? []).some((d) => d.route === first.label && /selection moved/.test(d.change)), JSON.stringify(m.dataChanges));
    assert.ok(m.taps >= 1);
  }, 120_000);
});

describe('a route already followed from a screen of the same kind is covered, not followed again', async () => {
  const { coveredByKind, judgeStored, resumableRoutes } = await import('../src/api/app-crawl.js');
  const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
  const t = (x: string) => `<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="${x}" bounds="[40,100][600,180]" clickable="false" enabled="true"/>`;
  const b = (x: string, id: string, y: number) => `<android.widget.Button class="android.widget.Button" package="com.example.app" text="${x}" resource-id="com.example.app:id/${id}" bounds="[40,${y}][1040,${y + 100}]" clickable="true" enabled="true"/>`;

  it('two accounts of one template: the second account’s Details and Statements are noted as covered, not left as routes', async () => {
    // A made-up shop app: two order screens of one template, each with "Details" (a sheet) and "Track".
    const pages: Record<string, string> = {
      home: A(t('Your orders') + b('Order for Alex', 'order_alex', 400) + b('Order for Sam', 'order_sam', 600)),
      alex: A(t('Order for Alex') + b('Details', 'details', 400) + b('Track', 'track', 600)),
      sam: A(t('Order for Sam') + b('Details', 'details', 400) + b('Track', 'track', 600)),
      details: A(t('Order details') + '<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,300][600,900]" clickable="false" enabled="true"/>'),
      track: A(t('Tracking') + '<android.widget.ImageView class="android.widget.ImageView" package="com.example.app" bounds="[40,300][700,900]" clickable="false" enabled="true"/>'),
    };
    const stack = ['home'];
    const taps: string[] = [];
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = {
      source: () => pages[stack[stack.length - 1]],
      tap: (loc) => { taps.push(loc); const to = /order_alex/.test(loc) ? 'alex' : /order_sam/.test(loc) ? 'sam' : /details/.test(loc) ? 'details' : /track/.test(loc) ? 'track' : undefined; if (to) stack.push(to); },
      back: () => { if (stack.length > 1) stack.pop(); },
    };
    try {
      const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 10, maxMinutes: 5, maxDepth: 3, allowWritePaths: true }, () => undefined, new AbortController().signal);
      assert.deepEqual(m.screens.map((s) => s.title).sort(), ['Order details', 'Order for Alex', 'Order for Sam', 'Tracking', 'Your orders']);
      const sam = m.screens.find((s) => s.title === 'Order for Sam')!;
      assert.equal(sam.navigation.find((n) => n.label === 'Details')?.note, 'same as on "Order for Alex": leads to "Order details"');
      assert.equal(sam.navigation.find((n) => n.label === 'Track')?.note, 'same as on "Order for Alex": leads to "Tracking"');
      assert.equal(taps.filter((x) => /details/.test(x)).length, 1, 'Details was tapped once, from the first order');
      assert.equal(m.frontier, undefined);
      assert.deepEqual(resumableRoutes(m), []);
      assert.match(m.stoppedBecause, /^finished/);
    } finally { phone.script = undefined; }
  }, 60_000);

  // A stored map shaped like a run that ran out of time: the same route left open on four detail screens of one kind.
  const route = (label: string, value: string, extra: Record<string, unknown> = {}) => ({ label, locator: { using: 'id', value }, ...extra });
  const detail = (title: string, followed: boolean, pending = false) => ({
    title, signature: `sig-${title}`, foreground: '.Main', elements: 35, path: [route(title, `row.${title}`)],
    navigation: [route('Questions about this order?', 'detail.questions', followed ? { leadsTo: 'Help chat' } : {}), route('Back', 'topBar.back', { note: 'the way back' })],
    notVisited: pending ? [{ label: 'Pending', kind: 'unknown', reason: 'a control whose effect is not known' }] : [],
  });
  const stored = () => ({
    app: { platform: 'android', appId: 'com.example.app' }, device: { name: 'Phone', os: 'Android', version: '14' }, startedAt: '', taps: 0, notes: [],
    stoppedBecause: 'the time budget (30 min) was reached', settings: { allowWritePaths: true, maxDepth: 4 },
    screens: [
      { title: 'Home', signature: 'home', foreground: '.Main', elements: 50, path: [], navigation: [], notVisited: [] },
      detail('Coffee Shop', true, true), detail('Pizza Place', true),
      { title: 'Help chat', signature: 'chat', foreground: '.Main', elements: 30, path: [], navigation: [], notVisited: [] },
      detail('Book Store', false), detail('Grocer', false, true), detail('Bakery', false), detail('Taxi', false),
      // Another kind of screen with the same label: not covered by the detail screens.
      { title: 'Settings', signature: 'settings', foreground: '.Main', elements: 80, path: [], navigation: [route('Questions about this order?', 'settings.q'), route('Language', 'settings.lang'), route('Privacy', 'settings.privacy')], notVisited: [{ label: 'Name', kind: 'input', reason: 'a text field' }] },
    ],
    frontier: ['Book Store', 'Grocer', 'Bakery', 'Taxi'].map((screen) => ({ screen, label: 'Questions about this order?' })),
  });

  it('judgeStored marks a saved map’s covered routes, so they are no routes left (4 left at the time limit before)', () => {
    const m = judgeStored(stored() as never);
    for (const name of ['Book Store', 'Grocer', 'Bakery', 'Taxi']) {
      const s = m.screens.find((x) => x.title === name)!;
      assert.equal(s.navigation[0].note, 'same as on "Coffee Shop": leads to "Help chat"', name);
    }
    assert.deepEqual([...new Set(resumableRoutes(m).map((r) => r.screen))], ['Settings'], 'another kind of screen keeps its routes');
    assert.match(m.stoppedBecause, /stopped short: 3 route\(s\) left .*\(the run listed 4; 4 were already followed from a screen of the same kind or under another label\)/);
  });

  it('the same route open on four screens of one kind, none followed yet, is ONE route left (a run listed four)', () => {
    const m = stored() as never as Parameters<typeof coveredByKind>[0];
    for (const x of m.screens) for (const n of x.navigation) delete (n as { leadsTo?: string }).leadsTo;
    // As the run listed it: the route on every detail screen, and the other screen's three.
    m.frontier = [...['Coffee Shop', 'Pizza Place', 'Book Store', 'Grocer', 'Bakery', 'Taxi'].map((screen) => ({ screen, label: 'Questions about this order?' })),
      ...['Questions about this order?', 'Language', 'Privacy'].map((label) => ({ screen: 'Settings', label }))];
    const open = resumableRoutes(judgeStored(m)).filter((r) => r.label === 'Questions about this order?');
    assert.deepEqual(open.map((r) => r.screen), ['Coffee Shop', 'Settings'], 'one for the detail screens, one for the other kind');
    assert.match(m.stoppedBecause, /stopped short: 4 route\(s\) left .*the run listed 9; 5 are the same route as one still open \(followed once\)/);
  });

  it('a control read in two states, and one list row shown on two screens, are covered by the followed one', async () => {
    const { sameControlFollowed } = await import('../src/api/app-crawl.js');
    const rowXpath = "//*[starts-with(@resource-id,'com.example.app:id/tx.')][.//*[@text='Coffee' or @content-desc='Coffee']]";
    const m = {
      app: { platform: 'android', appId: 'com.example.app' }, device: { name: 'Phone', os: 'Android', version: '14' }, startedAt: '', taps: 0, notes: [],
      stoppedBecause: 'the time budget (30 min) was reached', settings: { allowWritePaths: false, maxDepth: 4 },
      screens: [
        { title: 'Home', signature: 'home', foreground: '.Main', elements: 50, path: [], notVisited: [], navigation: [
          route('Card ••4097 Balance $412.37', 'home.card', { leadsTo: 'Card' }),
          route('Card ••4097 Balance $••••••', 'home.card'),
          { label: 'Coffee Pending -$6.45', locator: { using: 'xpath', value: rowXpath } },
        ] },
        { title: 'Card', signature: 'card', foreground: '.Main', elements: 50, path: [route('Card', 'home.card')], notVisited: [], navigation: [
          { label: 'Coffee Pending -$6.45 $1,000.00 (+4 similar rows)', locator: { using: 'xpath', value: rowXpath }, template: 'row:tx', leadsTo: 'Coffee' },
          route('Details', 'account.details'),
        ] },
        { title: 'Coffee', signature: 'coffee', foreground: '.Main', elements: 30, path: [], navigation: [], notVisited: [] },
        { title: 'Savings', signature: 'savings', foreground: '.Main', elements: 50, path: [], notVisited: [], navigation: [route('Details', 'account.details')] },
      ],
    } as never as Parameters<typeof coveredByKind>[0];
    const home = m.screens[0];
    assert.deepEqual(sameControlFollowed(m, home, home.navigation[1]), { on: 'Home', leadsTo: 'Card' }, 'the masked state of the card row');
    assert.deepEqual(sameControlFollowed(m, home, home.navigation[2]), { on: 'Card', leadsTo: 'Coffee' }, 'the same row on another screen');
    // An id alone across screens is not the same control: each account's Details opens its own details.
    assert.equal(sameControlFollowed(m, m.screens[3], m.screens[3].navigation[0]), undefined);
    // Left open: Details, once (two accounts' screens are of one kind: following it on one covers the other).
    assert.deepEqual(resumableRoutes(m).map((r) => `${r.screen}: ${r.label}`), ['Card: Details']);
  });

  it('list rows, tabs, the way back and a route that reached no mapped screen are never covered', () => {
    const m = stored() as never as Parameters<typeof coveredByKind>[0];
    const s = m.screens.find((x) => x.title === 'Book Store')!;
    assert.equal(coveredByKind(m, s, { ...s.navigation[0], template: 'row:x' }), undefined);
    assert.equal(coveredByKind(m, s, { ...s.navigation[0], tab: true }), undefined);
    assert.equal(coveredByKind(m, s, s.navigation[1]), undefined);
    m.screens = m.screens.filter((x) => x.title !== 'Help chat');
    assert.equal(coveredByKind(m, s, s.navigation[0]), undefined);
  });
});

describe('a resume after a run that ended on a troubled phone', async () => {
  const { createInspectionSession } = await import('../src/api/webdriver.js');
  beforeEach(() => { phone.reads = 0; phone.failAfter = Infinity; phone.ios = false; phone.script = undefined; vi.mocked(createInspectionSession).mockClear(); });
  const earlier = () => ({
    app: { platform: 'android', appId: 'com.example.app', source: 'installed' }, device: { name: 'Old Phone', os: 'Android', version: '13', serial: 'BAD1' },
    startedAt: '', taps: 0, stoppedBecause: 'the phone did not respond after 1 screen(s)', screens: [],
    notes: ['The run ended early on Old Phone: timeout. The phone did not respond; a resume uses another phone.'],
  });

  it('says it waits for another phone (not the earlier one first) and leaves that phone out of the query', async () => {
    const said: string[] = [];
    await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 1, maxMinutes: 5, maxDepth: 1, allowWritePaths: false, resume: earlier() as never }, (x) => said.push(x), new AbortController().signal);
    const start = said.find((l) => /starting a session/.test(l)) ?? '';
    assert.notMatch(start, /the earlier run's Old Phone first/);
    assert.match(start, /any free Android phone \(not the earlier run's Old Phone/);
    const asked = vi.mocked(createInspectionSession).mock.calls[0][0] as { deviceQuery?: string; excludeSerials?: string[] };
    assert.equal(asked.deviceQuery, undefined, 'the default query, so the learned OS minimums still apply');
    assert.deepEqual(asked.excludeSerials, ['BAD1']);
  }, 60_000);

  it('the earlier phone is asked for first when it was not the trouble', async () => {
    const said: string[] = [];
    await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 1, maxMinutes: 5, maxDepth: 1, allowWritePaths: false, resume: { ...earlier(), notes: [] } as never }, (x) => said.push(x), new AbortController().signal);
    assert.ok(said.some((l) => /\(the earlier run's Old Phone first\)/.test(l)), said.join(' | '));
    assert.equal((vi.mocked(createInspectionSession).mock.calls[0][0] as { deviceQuery?: string }).deviceQuery, "@serialnumber='BAD1'");
  }, 60_000);

  it('a start without the troubled phone that cannot be made falls back to any phone', async () => {
    vi.mocked(createInspectionSession).mockRejectedValueOnce(new Error('Session creation failed: HTTP 500: No available device matching the query'));
    const m = await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 1, maxMinutes: 5, maxDepth: 1, allowWritePaths: false, resume: earlier() as never }, () => undefined, new AbortController().signal);
    assert.equal((vi.mocked(createInspectionSession).mock.calls[1][0] as { deviceQuery?: string }).deviceQuery, undefined);
    assert.ok(m.notes.some((n) => /A phone other than the earlier run's Old Phone could not be started/.test(n)), m.notes.join(' | '));
    assert.equal((vi.mocked(createInspectionSession).mock.calls[1][0] as { excludeSerials?: string[] }).excludeSerials, undefined);
  }, 60_000);
});

describe('progress never ends with a bare colon', () => {
  it('a tap before any activity is named (the login submit) prints the counts alone', async () => {
    const A = (inner: string) => `<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`;
    const login = A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Banking" bounds="[40,100][600,180]" clickable="false" enabled="true"/><android.widget.EditText class="android.widget.EditText" package="com.example.app" resource-id="com.example.app:id/user" text="Username" bounds="[40,300][1040,400]" clickable="true" enabled="true"/><android.widget.EditText class="android.widget.EditText" package="com.example.app" resource-id="com.example.app:id/pass" text="Password" password="true" bounds="[40,450][1040,550]" clickable="true" enabled="true"/><android.widget.Button class="android.widget.Button" package="com.example.app" resource-id="com.example.app:id/signin" text="Sign In" bounds="[40,600][1040,700]" clickable="true" enabled="true"/>`);
    const home = A(`<android.widget.TextView class="android.widget.TextView" package="com.example.app" text="Accounts" bounds="[40,100][600,180]" clickable="false" enabled="true"/>`);
    let at = 'login';
    const lines: string[] = [];
    phone.reads = 0; phone.failAfter = Infinity; phone.ios = false;
    phone.script = { source: () => (at === 'login' ? login : home), tap: (loc) => { if (/signin/.test(loc)) at = 'home'; }, back: () => undefined };
    try {
      await exploreApp({ platform: 'android', appId: 'com.example.app', installed: true }, { maxScreens: 5, maxMinutes: 5, maxDepth: 1, allowWritePaths: false, login: { username: 'u', password: 'p', source: 'the saved test login t' } }, (x) => lines.push(x), new AbortController().signal);
    } finally { phone.script = undefined; }
    assert.ok(lines.some((l) => /^\d+ screen\(s\), 1 tap\(s\)$/.test(l)), lines.join(' | '));
    assert.ok(!lines.some((l) => /:\s*$/.test(l)), lines.join(' | '));
  }, 60_000);
});
