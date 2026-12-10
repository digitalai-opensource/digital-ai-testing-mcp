/**
 * app_map_status while a crawl runs and when it lists the saved maps.
 *  - waitSeconds waits for a new screen (or the end), not for every tap: returning on each tap count made one crawl
 *    cost 40–150 status calls
 *  - copies of one version in different repository builds (two projects) each get their own "use this": a project key
 *    was pointed at the map of another project's copy
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStubApi, connectTools, accountInfo, reply, type StubApi, type ToolClient } from './helpers/offline.js';
import assert from 'node:assert/strict';
import { progressMilestone, waitForMilestone, bestMaps, notTappedWords, untapped, compactManifest, registerExplorationTools, type MapEntry } from '../src/tools/exploration-tools.js';

describe('app_map_status waitSeconds', () => {
  it('the milestone is the screen count during the crawl, the whole line before it', () => {
    assert.equal(progressMilestone('12 screen(s), 50 tap(s): following "Pay" on "Home"'), '12 screen(s)');
    assert.equal(progressMilestone('12 screen(s), 51 tap(s): relaunching the app to replay "Bills"'), '12 screen(s)');
    assert.equal(progressMilestone('session started on Pixel 7'), 'session started on Pixel 7');
  });

  it('new taps on the same screens do not end the wait; a new screen or the end does', async () => {
    const job = { status: 'running', progress: '3 screen(s), 10 tap(s): following "A"' };
    let t = 0;
    const taps = setInterval(() => { t++; job.progress = `3 screen(s), ${10 + t} tap(s): following "B${t}"`; }, 5);
    let started = Date.now();
    await waitForMilestone(() => job, 120, 5);
    assert.ok(Date.now() - started >= 100, 'waited the whole time while only taps changed (the clock moves in ~15 ms steps on Windows)');
    assert.ok(t > 3, 'the taps did change meanwhile');
    clearInterval(taps);

    setTimeout(() => { job.progress = '4 screen(s), 30 tap(s): "C" leads to "Bills"'; }, 20);
    started = Date.now();
    await waitForMilestone(() => job, 2000, 5, 0);
    assert.ok(Date.now() - started < 1000, 'a new screen ends the wait');

    // Before the minimum wait a new screen does not end it: the next call waits for several screens, not one.
    setTimeout(() => { job.progress = '5 screen(s), 31 tap(s): "D" leads to "Cards"'; }, 10);
    started = Date.now();
    await waitForMilestone(() => job, 2000, 5, 300);
    const took = Date.now() - started;
    assert.ok(took >= 280 && took < 1000, `a screen at 10 ms ends the wait only after the 300 ms minimum (took ${took} ms)`);

    // The default minimum is 80% of the wait (at most 48 s): a screen at 10 ms of a 1 s wait answers after ~800 ms.
    setTimeout(() => { job.progress = '6 screen(s), 32 tap(s): "E" leads to "Loans"'; }, 10);
    started = Date.now();
    await waitForMilestone(() => job, 1000, 5);
    const tookDefault = Date.now() - started;
    assert.ok(tookDefault >= 760 && tookDefault < 990, `default minimum is 80% of the wait (took ${tookDefault} ms)`);

    setTimeout(() => { job.status = 'done'; }, 20);
    started = Date.now();
    await waitForMilestone(() => job, 2000, 5);
    assert.ok(Date.now() - started < 1000, 'the end of the run ends the wait');
  });
});

describe('app_map_status: which map to use', () => {
  const map = (jobId: string, repositoryId: number | undefined, screens: number, accepted: number, date: string): MapEntry => ({
    jobId, appId: 'com.bank.app', platform: 'android', build: '2.0.4/6', ...(repositoryId ? { repositoryId } : {}),
    source: 'exploration', date, screens, accepted, routesLeft: 0, status: 'done',
  });

  it('one app gets ONE pick: of two repository copies, the one the active project holds', () => {
    const maps = [
      map('grid-copy', 200, 20, 0, '2026-12-04T00:35'),
      map('default-copy', 100, 40, 3, '2026-12-03T23:20'),
      map('default-older', 100, 39, 2, '2026-12-03T23:00'),
    ];
    // Which copy the project holds is not known: the map with the accepted flows.
    assert.deepEqual([...bestMaps(maps).keys()], ['default-copy']);
    // Known: another project's copy is never the one to use, whatever it holds.
    const held = new Map([['grid-copy', true], ['default-copy', false], ['default-older', false]]);
    assert.deepEqual([...bestMaps(maps, held).keys()], ['grid-copy']);
  });

  it('a map whose build is not known is never "of this build", and never wins over a map of a known build', () => {
    const guided: MapEntry = { ...map('guided-big', undefined, 60, 0, '2026-12-05'), build: 'unknown', source: 'inspection' };
    const best = bestMaps([guided, map('known-flows', 100, 15, 3, '2026-12-03'), map('known-other', 100, 30, 0, '2026-12-04')]);
    assert.deepEqual([...best.keys()], ['known-flows']);
    // Without accepted flows a known build still comes first, with more screens or not.
    assert.deepEqual([...bestMaps([guided, map('known-small', 100, 4, 0, '2026-12-01')]).keys()], ['known-small']);
    // Only maps of an unknown build: one is picked, and its reason does not claim a build.
    const alone = bestMaps([guided, { ...guided, jobId: 'guided-small', screens: 5, date: '2026-12-06' }]);
    assert.deepEqual([...alone.keys()], ['guided-big']);
    assert.match(alone.get('guided-big')!, /of this app \(its build is not known\)/);
    assert.doesNotMatch(alone.get('guided-big')!, /of this build/);
  });

  it('maps of one repository build still share one pick', () => {
    const best = bestMaps([map('newer-small', 100, 4, 0, '2026-12-04'), map('older-full', 100, 28, 0, '2026-12-03')]);
    assert.deepEqual([...best.keys()], ['older-full']);
  });

  it('among maps with accepted flows the newest wins, and the reason names the others', () => {
    const best = bestMaps([
      map('newest-none', 100, 30, 0, '2026-12-04T03:00'),
      map('newer-three', 100, 15, 3, '2026-12-04T02:00'),
      map('older-one', 100, 40, 1, '2026-12-04T01:00'),
    ]);
    assert.deepEqual([...best.keys()], ['newer-three']);
    assert.match(best.get('newer-three')!, /older-one also holds 1/);
  });
});

describe('app_map_status: which repository copy the active project holds', () => {
  let stub: StubApi; let t: ToolClient;
  let appsAnswer: unknown = [];
  const dir = mkdtempSync(join(tmpdir(), 'dai-status-'));
  const saved = process.env.MCP_EXPLORATION_DIR;
  const manifest = (repositoryId: number | undefined, accepted: number, finishedAt: string, appId = 'com.bank.app') => ({
    ...(repositoryId ? {} : { source: 'inspection' }),
    app: { platform: 'android', appId, ...(repositoryId ? { version: '2.0.4', repositoryId } : {}) }, device: { name: 'Pixel', os: 'Android', version: '14' },
    startedAt: finishedAt, finishedAt, stoppedBecause: 'finished', taps: 3, notes: [],
    acceptedFlows: Array.from({ length: accepted }, (_, i) => ({ id: `open-${i}` })),
    screens: [{ signature: 'a', title: 'Home', foreground: null, path: [], elements: 5, assertable: [], navigation: [], notVisited: [] }],
  });
  beforeAll(async () => {
    process.env.MCP_EXPLORATION_DIR = dir;
    // The default project's copy (100) holds the accepted flows; the Grid project's copy (200) has none.
    writeFileSync(join(dir, 'explore-default1.json'), JSON.stringify(manifest(100, 3, '2026-12-03T23:20:00Z')));
    writeFileSync(join(dir, 'explore-grid1.json'), JSON.stringify(manifest(200, 0, '2026-12-04T00:35:00Z')));
    // One app with many maps: 2 of the build this project holds (300), 12 of another project's (400), 5 guided sessions.
    writeFileSync(join(dir, 'explore-held1.json'), JSON.stringify(manifest(300, 2, '2026-12-01T10:00:00Z', 'com.many.maps')));
    writeFileSync(join(dir, 'explore-held2.json'), JSON.stringify(manifest(300, 0, '2026-12-02T10:00:00Z', 'com.many.maps')));
    for (let i = 0; i < 12; i++) writeFileSync(join(dir, `explore-else${i}.json`), JSON.stringify(manifest(400, i === 0 ? 4 : 0, `2026-12-03T${10 + i}:00:00Z`, 'com.many.maps')));
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `map-guided${i}.json`), JSON.stringify(manifest(undefined, 0, `2026-12-04T1${i}:00:00Z`, 'com.many.maps')));
    stub = await startStubApi((req) => (req.path === '/api/v1/applications/4040' ? reply(403, { message: 'The application does not exist.' })
      : req.path === '/api/v1/applications' ? (req.query.get('packageName') === 'com.many.maps' ? [{ id: 300, packageName: 'com.many.maps', osType: 'ANDROID' }] : appsAnswer)
      : req.path === '/api/v1/users/my-account-info' ? accountInfo('User', 'Grid Project') : undefined));
    t = await connectTools(registerExplorationTools);
  });
  afterAll(async () => { await t.close(); await stub.close(); if (saved === undefined) delete process.env.MCP_EXPLORATION_DIR; else process.env.MCP_EXPLORATION_DIR = saved; rmSync(dir, { recursive: true, force: true }); });

  it('screen: one screen of a saved map in full, by its title or a part of it; several or none list the titles', async () => {
    const screens = ['Home', 'Pay Bills', 'Pay Someone', 'Statements'].map((title, k) => ({
      signature: `s${k}`, title, foreground: null, path: k ? [{ label: 'Menu', locator: { using: 'id', value: 'menu' } }] : [], elements: 5,
      assertable: [{ using: 'id', value: `t${k}` }], navigation: [{ label: `Go ${k}`, locator: { using: 'id', value: `go${k}` }, leadsTo: 'Home' }],
      notVisited: [{ label: 'Delete payee', kind: 'destructive', reason: 'deletes data: never tapped', locator: { using: 'id', value: 'del' } }],
    }));
    writeFileSync(join(dir, 'explore-big1.json'), JSON.stringify({ ...manifest(500, 0, '2026-12-05T10:00:00Z', 'com.big.app'), screens }));
    const one = await t.call('app_map_status', { jobId: 'explore-big1', screen: 'statements', outputFormat: 'json' });
    const s = (JSON.parse(one.text) as { screen: { title: string; navigation: unknown[]; notVisited: Array<{ label: string; reason: string }> } }).screen;
    assert.equal(s.title, 'Statements');
    assert.equal(s.navigation.length, 1);
    assert.deepEqual(s.notVisited.map((n) => [n.label, n.reason]), [['Delete payee', 'deletes data: never tapped']]);
    const human = await t.call('app_map_status', { jobId: 'explore-big1', screen: 'Pay Bills', outputFormat: 'human' });
    assert.match(human.text, /Pay Bills in explore-big1: reached by Menu; 1 route\(s\), 1 check\(s\)/);
    const many = await t.call('app_map_status', { jobId: 'explore-big1', screen: 'pay' });
    assert.equal(many.res.isError, true);
    assert.match(many.text, /"pay" is part of 2 screen titles: "Pay Bills", "Pay Someone"/);
    const none = await t.call('app_map_status', { jobId: 'explore-big1', screen: 'Cards' });
    assert.match(none.text, /No screen of this map is titled "Cards"\. Its screens: "Home", "Pay Bills", "Pay Someone", "Statements"/);
    const noJob = await t.call('app_map_status', { screen: 'Home' });
    assert.match(noJob.text, /screen needs jobId/);
  });

  it("marks the held copy, and only its map keeps \"use this\"", async () => {
    appsAnswer = [{ id: 200, packageName: 'com.bank.app', osType: 'ANDROID', releaseVersion: '2.0.4' }];
    const r = await t.call('app_map_status', { app: 'com.bank.app', detail: 'full', outputFormat: 'json' });
    const maps = JSON.parse(r.text).maps as Array<{ jobId: string; useThis: boolean; inThisProject?: boolean }>;
    const grid = maps.find((m) => m.jobId === 'explore-grid1')!;
    const other = maps.find((m) => m.jobId === 'explore-default1')!;
    assert.equal(grid.inThisProject, true);
    assert.equal(grid.useThis, true);
    assert.equal(other.inThisProject, false);
    assert.equal(other.useThis, false, "another project's copy is never the one to use");
    const human = await t.call('app_map_status', { app: 'com.bank.app', detail: 'full', outputFormat: 'human' });
    assert.match(human.text, /explore-grid1 \[use this one[^\n]*\(repository id 200, in this project\)/);
    assert.match(human.text, /explore-default1: [^\n]*\(repository id 100, NOT in this project\)/);
    assert.match(human.text, /this project holds repository id 200; use a map of it/);
  });

  it('lists the maps of the build this project holds, counts the others, and marks exactly one map to use', async () => {
    const r = await t.call('app_map_status', { app: 'com.many.maps' });
    const j = JSON.parse(r.text) as { maps: Array<{ jobId: string; useThis: boolean; useThisBecause?: string }>; notListed: Array<{ of: string; maps: number }>; listAll: string; notes: string[] };
    assert.deepEqual(j.maps.map((m) => m.jobId).sort(), ['explore-held1', 'explore-held2']);
    // The map of another project's build holds more accepted flows, and the guided maps are newer: neither is the pick.
    assert.deepEqual(j.maps.filter((m) => m.useThis).map((m) => m.jobId), ['explore-held1']);
    assert.match(j.maps.find((m) => m.useThis)!.useThisBecause!, /accepted flow/);
    assert.deepEqual(j.notListed.map((n) => [n.of, n.maps]), [['build unknown', 5], ["repository id 400 (another project's build)", 12]]);
    assert.match(j.listAll, /detail: "full"/);
    // The sentence that names the build this project holds is in the JSON answer too, not only in the text form.
    assert.match(j.notes.join(' '), /this project holds repository id 300; use a map of it/);
    assert.ok(r.text.length < 1_800, `the short list was ${r.text.length} characters`);
    const human = await t.call('app_map_status', { app: 'com.many.maps', outputFormat: 'human' });
    assert.match(human.text, /Not listed: 5 map\(s\) of build unknown, 12 map\(s\) of repository id 400 \(another project's build\)\. app_map_status app: "com\.many\.maps" detail: "full" lists them all\./);
    assert.doesNotMatch(human.text, /explore-else3/);
    const full = JSON.parse((await t.call('app_map_status', { app: 'com.many.maps', detail: 'full' })).text) as { maps: Array<{ useThis: boolean }>; notListed?: unknown };
    assert.equal(full.maps.length, 19);
    assert.equal(full.maps.filter((m) => m.useThis).length, 1, 'still one map to use when every map is listed');
    assert.equal(full.notListed, undefined);
  });

  it('a failed lookup marks no copy as this project\'s: both are listed, one pick, and the answer says to check the repository id', async () => {
    appsAnswer = reply(400, { message: 'boom' });
    const r = await t.call('app_map_status', { app: 'com.bank.app', outputFormat: 'json' });
    const j = JSON.parse(r.text) as { maps: Array<{ jobId: string; useThis: boolean; inThisProject?: boolean }>; notes: string[] };
    assert.deepEqual(j.maps.map((m) => [m.jobId, m.useThis, m.inThisProject]).sort(), [['explore-default1', true, undefined], ['explore-grid1', false, undefined]]);
    assert.match(j.notes.join(' '), /use one whose repository id this project holds/);
  });

  it('start_app_exploration: a build the project cannot read is one statement, without the failed call\'s name or the platform\'s "does not exist"', async () => {
    const r = await t.call('start_app_exploration', { platform: 'android', appId: 4040 });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /^Error: Application 4040 was not found in this project \(it may be deleted or assigned to another project\)/);
    assert.match(r.text, /ASK THE USER[\s\S]*Ask the user which app to explore; no other app is used in its place\./);
    assert.doesNotMatch(r.text, /getApplicationInfo failed|does not exist|API Error|was not found:/);
  });
});

describe('app_map_status: why a control was not tapped', () => {
  const nv = (label: string, kind: string, reason: string, locator?: { using: string; value: string }) => ({ label, kind, reason, ...(locator ? { locator } : {}) }) as never;

  it('gives the map\'s own reason, and "may change data" only for a read-only run that said so', () => {
    const link = nv('Partner Site', 'action', '"Partner Site" is an advertisement or a link to another web site, outside the app: not mapped');
    assert.equal(notTappedWords(link, true), 'an advertisement or a link to another web site, outside the app: not mapped');
    assert.equal(notTappedWords(link, false), 'an advertisement or a link to another web site, outside the app: not mapped');
    assert.equal(notTappedWords(nv('Remember me', 'action', 'a switch or check box changes a setting'), true), 'a switch or check box changes a setting');
    const write = nv('Pay', 'action', '"Pay" may change data (write paths not allowed for this session)');
    assert.equal(notTappedWords(write, false), 'may change data: not tapped');
    assert.doesNotMatch(notTappedWords(write, true), /may change data/);
    // An older map without reasons: the kind, but never "may change data" where write paths were allowed.
    assert.doesNotMatch(notTappedWords(nv('Save', 'action', ''), true), /may change data/);
    assert.equal(notTappedWords(nv('Amount', 'input', 'a text field'), true), 'text field');
  });

  it('the login\'s own submit control is not listed as untapped on the login screen', () => {
    const submit = { using: 'id', value: 'com.bank.app:id/sign_in' };
    const login = { signature: 'l', title: 'Sign in', foreground: null, path: [], elements: 6, assertable: [], navigation: [], login: 'done',
      loginLocators: { user: { using: 'id', value: 'u' }, password: { using: 'id', value: 'p' }, submit },
      notVisited: [nv('Sign In', 'unknown', '"Sign In": a button whose effect is not known; recorded, not tapped (write paths not allowed for this session)', submit), nv('Forgot password', 'unknown', '', { using: 'id', value: 'forgot' })] };
    assert.deepEqual(untapped(login as never).map((n) => n.label), ['Forgot password']);
    // The login held the button by its text, the untapped entry holds it by id: still the same control.
    const byText = { ...login, loginLocators: { ...login.loginLocators, submit: { using: 'xpath', value: "//*[@text='Sign In']" } } };
    assert.deepEqual(untapped(byText as never).map((n) => n.label), ['Forgot password']);
    const m = { app: { platform: 'android', appId: 'com.bank.app' }, device: { name: 'Pixel', os: 'Android', version: '14' }, startedAt: '', stoppedBecause: 'finished', taps: 1, notes: [], screens: [login] };
    const shown = compactManifest(m as never) as { screens: Array<{ notVisited: string[] }> };
    assert.deepEqual(shown.screens[0].notVisited, ['Forgot password (effect not known: not tapped)']);
  });
});
