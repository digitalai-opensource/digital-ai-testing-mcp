/**
 * Test debugging, repair and confirm: an approved repair recorded in the map (src/utils/map-repair.ts), the guard on a
 * repaired test against the file before it (src/utils/repair-guard.ts). Pure; the tool paths are in
 * tests/exploration-flows.test.ts and tests/test-debug-tools.test.ts.
 */
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { applyLocatorRepair, applyRouteRepair, findMovedScreen } from '../src/utils/map-repair.js';
import { repairGuardIssues } from '../src/utils/repair-guard.js';

const id = (v: string) => ({ using: 'id' as const, value: v });
const map = () => ({
  app: { platform: 'android', appId: 'org.example.reader', appReleaseVersion: '3.14', appBuildVersion: '1' }, device: { name: 'P', os: 'Android', version: '13' },
  startedAt: '', stoppedBecause: 'finished', taps: 2, notes: [] as string[],
  screens: [
    { title: 'Welcome', signature: 'w', foreground: null, path: [], elements: 4, assertable: [], notVisited: [], navigation: [{ label: 'GET STARTED', locator: id('org.example.reader:id/get_started'), leadsTo: 'Library' }] },
    { title: 'Library', signature: 'l', foreground: null, path: [{ label: 'GET STARTED', locator: id('org.example.reader:id/get_started') }], elements: 9, notVisited: [],
      assertable: [{ label: 'Library', locator: { using: 'xpath' as const, value: "//*[@text='Library']" } }], navigation: [] },
  ],
  acceptedFlows: [{ id: 'open-library', title: 'Open Library', acceptedAt: '' }] as Array<{ id: string; title: string; acceptedAt: string; repairs?: unknown[] }>,
});
const NEW = { using: 'xpath' as const, value: "//*[@clickable='true'][.//*[@text='GET STARTED']]" };

describe('an approved repair recorded in the map', () => {
  it('replaces the locator everywhere the map uses it, keeps the repair on the flow, and moves the map to the new build', () => {
    const m = map();
    const r = applyLocatorRepair(m as never, 'open-library', [{ from: id('org.example.reader:id/get_started'), to: NEW, label: 'GET STARTED' }], { report: '#12345678', verdict: 'app-changed', build: { appReleaseVersion: '4.0', appBuildVersion: '2' }, now: new Date('2030-01-01T00:00:00Z') });
    assert.equal(r.replaced, 2, 'the route step and the control on its screen');
    assert.equal(m.screens[1].path[0].locator.value, NEW.value);
    assert.equal(m.screens[0].navigation[0].locator.value, NEW.value);
    assert.deepEqual(m.acceptedFlows[0].repairs, [{ at: '2030-01-01T00:00:00.000Z', report: '#12345678', verdict: 'app-changed', build: '4.0/2', change: `"GET STARTED" id=org.example.reader:id/get_started → xpath=${NEW.value}` }]);
    assert.equal(m.app.appReleaseVersion, '4.0');
    assert.ok(m.notes.some((n) => /Repaired for build 4\.0\/2/.test(n)));
  });

  it('refuses a flow nobody accepted, a locator the map does not hold, and a change that changes nothing', () => {
    assert.throws(() => applyLocatorRepair(map() as never, 'open-settings', [{ from: id('x'), to: NEW }], {}), /not accepted/);
    assert.throws(() => applyLocatorRepair(map() as never, 'open-library', [{ from: id('org.example.reader:id/nope'), to: NEW }], {}), /holds no locator/);
    assert.throws(() => applyLocatorRepair(map() as never, 'open-library', [{ from: id('org.example.reader:id/get_started'), to: id('org.example.reader:id/get_started') }], {}), /keeps the same locator/);
  });
});

describe('a screen that moved in a new build: found by what it is, and only its route replaced', () => {
  const x = (v: string) => ({ using: 'xpath' as const, value: `//*[@text='${v}']` });
  const step = (l: string) => ({ label: l, locator: x(l) });
  const screen = (title: string, path: string[], o: { nav?: Array<[string, string?]>; checks?: string[]; fields?: string[] } = {}) => ({
    title, signature: title, foreground: null, elements: 9, path: path.map(step),
    navigation: (o.nav ?? []).map(([l, to]) => ({ label: l, locator: x(l), ...(to ? { leadsTo: to } : {}) })),
    assertable: (o.checks ?? []).map((c) => ({ label: c, locator: x(c) })),
    notVisited: (o.fields ?? []).map((f) => ({ label: f, kind: 'input' as const, reason: 'a field', locator: x(f), field: f })),
  });
  const base = (screens: Array<ReturnType<typeof screen>>, build: string) => ({ app: { platform: 'android', appId: 'org.example.shop', appReleaseVersion: build, appBuildVersion: '1' }, device: { name: 'P', os: 'Android', version: '13' }, startedAt: '', stoppedBecause: 'finished', taps: 3, notes: [] as string[], screens });
  const ADDRESS = { checks: ['Delivery address', 'Street', 'City'], fields: ['Street', 'City', 'Postcode'] };
  // Before: Profile > Address (and an Edit screen behind it). After: Address sits under Settings > Account; Profile has
  // an "Address book" with other contents, the trap a step-by-step repair falls into.
  const before = () => ({ ...base([
    screen('Home', [], { nav: [['Profile', 'Profile']] }),
    screen('Profile', ['Profile'], { nav: [['Address', 'Address']], checks: ['Profile'] }),
    screen('Address', ['Profile', 'Address'], { ...ADDRESS, nav: [['Edit', 'Edit address']] }),
    screen('Edit address', ['Profile', 'Address', 'Edit'], { checks: ['Edit address'] }),
  ], '1.0'), acceptedFlows: [{ id: 'open-address', title: 'Open Address', acceptedAt: '' }] as Array<{ id: string; title: string; acceptedAt: string; repairs?: unknown[] }> });
  const after = (title = 'Address') => base([
    screen('Home', [], { nav: [['Profile', 'Profile'], ['Settings', 'Settings']] }),
    screen('Profile', ['Profile'], { nav: [['Address book', 'Address book']], checks: ['Profile'] }),
    screen('Address book', ['Profile', 'Address book'], { checks: ['Address book', 'Saved addresses'] }),
    screen('Settings', ['Settings'], { nav: [['Account', 'Account']] }),
    screen('Account', ['Settings', 'Account'], { nav: [['Address', title]] }),
    screen(title, ['Settings', 'Account', 'Address'], ADDRESS),
  ], '2.0');

  it('finds the screen by its title in the new map, never the look-alike "Address book"', () => {
    const r = findMovedScreen(before() as never, after() as never, 'Address');
    assert.ok(r && 'screen' in r);
    assert.equal(r.matchedBy, 'title');
    assert.deepEqual(r.newPath.map((s) => s.label), ['Settings', 'Account', 'Address']);
  });

  it('a renamed screen is found by what it holds (its checks and fields)', () => {
    const r = findMovedScreen(before() as never, after('Delivery details') as never, 'Address');
    assert.ok(r && 'screen' in r, JSON.stringify(r));
    assert.equal(r.matchedBy, 'contents');
    assert.equal(r.screen.title, 'Delivery details');
  });

  it('nothing alike → null; two alike → the user chooses', () => {
    const gone = base([screen('Home', []), screen('Profile', ['Profile'], { checks: ['Profile'] })], '2.0');
    assert.equal(findMovedScreen(before() as never, gone as never, 'Address'), null);
    const twice = after();
    twice.screens.push(screen('Address', ['Help', 'Address'], ADDRESS));
    const r = findMovedScreen(before() as never, twice as never, 'Address');
    assert.ok(r && 'candidates' in r && r.candidates.length === 2, JSON.stringify(r));
  });

  it('replaces the route of the screen and of every screen behind it, and leaves what it checks alone', () => {
    const m = before();
    const found = findMovedScreen(m as never, after() as never, 'Address') as { newPath: Array<{ label: string; locator: { using: 'xpath'; value: string } }> };
    const r = applyRouteRepair(m as never, 'open-address', 'Address', found.newPath, { report: '#12345678', verdict: 'app-changed', build: { appReleaseVersion: '2.0', appBuildVersion: '1' }, now: new Date('2030-01-01T00:00:00Z') });
    assert.equal(r.moved, 2, 'Address and Edit address');
    assert.deepEqual(m.screens[2].path.map((s) => s.label), ['Settings', 'Account', 'Address']);
    assert.deepEqual(m.screens[3].path.map((s) => s.label), ['Settings', 'Account', 'Address', 'Edit']);
    assert.deepEqual(m.screens[2].assertable.map((a) => a.label), ADDRESS.checks, 'the checks stay');
    assert.equal(m.screens[1].navigation[0].leadsTo, undefined, 'the old control no longer leads there');
    assert.match((m.screens[1].navigation[0] as { note?: string }).note ?? '', /moved/);
    assert.equal((m.acceptedFlows[0].repairs as Array<{ change: string }>)[0].change, 'route to "Address": Profile > Address → Settings > Account > Address');
    assert.equal(m.app.appReleaseVersion, '2.0');
    assert.throws(() => applyRouteRepair(m as never, 'open-address', 'Address', found.newPath, {}), /already Settings > Account > Address/);
    assert.throws(() => applyRouteRepair(before() as never, 'open-settings', 'Address', found.newPath, {}), /not accepted/);
  });
});

describe('the guard on a repaired test', () => {
  const before = [
    '    def test_open_library(self):',
    '        """Use case: Let a new user reach the library',
    '',
    '        Expected outcome: the Library screen is shown ("Library" is visible).',
    '        """',
    '        self.find(By.ID, "org.example.reader:id/get_started").click()  # Tap "GET STARTED" -> expect: the Library screen',
    '        self.find(By.XPATH, "//*[@text=\'Library\']")  # Check: "Library" is shown, which proves the Library screen opened (waits until visible)',
    '        assert self.find(By.ID, "org.example.reader:id/count").text == "3 books"',
  ].join('\n');

  it('a changed locator alone passes', () => {
    const after = before.replace('By.ID, "org.example.reader:id/get_started"', 'By.XPATH, "//*[@clickable=\'true\'][.//*[@text=\'GET STARTED\']]"');
    assert.deepEqual(repairGuardIssues(before, after), []);
    // A generated check whose locator changed but whose stated intent did not still passes.
    const relocated = before.replace(`self.find(By.XPATH, "//*[@text='Library']")  # Check`, `self.find(By.ID, "org.example.reader:id/library_title")  # Check`);
    assert.deepEqual(repairGuardIssues(before, relocated), []);
  });

  it('blocks a removed check, a changed expected value, a reworded use case, and a new skip', () => {
    const noCheck = before.split('\n').filter((l) => !/# Check:/.test(l)).join('\n');
    assert.match(repairGuardIssues(before, noCheck).map((i) => i.label).join(','), /check removed or changed/);
    const looser = before.replace('== "3 books"', 'in ("3 books", "4 books")');
    assert.match(repairGuardIssues(before, looser).map((i) => i.label).join(','), /assertion removed or changed/);
    const reworded = before.replace('Use case: Let a new user reach the library', 'Use case: Open the app');
    assert.match(repairGuardIssues(before, reworded).map((i) => i.label).join(','), /intent changed/);
    const skipped = before.replace('    def test_open_library', '    @unittest.skip("flaky")\n    def test_open_library');
    assert.match(repairGuardIssues(before, skipped).map((i) => i.label).join(','), /skip added/);
    assert.ok(repairGuardIssues(before, looser).every((i) => i.severity === 'high'));
  });

  it('warns about new exception handling around the steps', () => {
    const wrapped = before.replace('        assert self.find', '        try:\n            assert self.find').replace('== "3 books"', '== "3 books"\n        except Exception:\n            pass');
    const issues = repairGuardIssues(before, wrapped);
    assert.ok(issues.some((i) => i.label === 'new exception handling' && i.severity === 'warn'), JSON.stringify(issues));
  });
});
