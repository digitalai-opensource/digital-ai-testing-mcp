/**
 * Exploration maps kept with the tests: exported safely, read back, compared (src/utils/exploration-files.ts),
 * and through the tools: app_map_flows / get_test_boilerplate read a map file, app_map_compare compares.
 */
import { describe, it, assert, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportManifest, parseExplorationFile, compareManifests, generatedId } from '../src/utils/exploration-files.js';
import type { Manifest } from '../src/api/app-crawl.js';
import { connectTools, type ToolClient } from './helpers/offline.js';
import { registerExplorationTools, setExplorationRootsProvider } from '../src/tools/exploration-tools.js';
import { pathToFileURL } from 'node:url';

const loc = (v: string) => ({ using: 'xpath' as const, value: `//*[@text='${v}']` });
const screen = (title: string, path: string[], nav: string[], extra: Partial<Manifest['screens'][number]> = {}): Manifest['screens'][number] => ({
  signature: title, title, foreground: null, path: path.map((p) => ({ label: p, locator: loc(p) })), elements: 10, assertable: [{ label: title, locator: loc(title) }],
  navigation: nav.map((n) => ({ label: n, locator: loc(n) })), notVisited: [], ...extra,
});
const base = (screens: Manifest['screens'], extra: Partial<Manifest> = {}): Manifest => ({
  app: { platform: 'android', appId: 'com.acme.shop', version: '1.0' }, device: { name: 'Pixel 8', os: 'Android', version: '14', serial: 'P8' },
  startedAt: '2026-11-28T10:00:00Z', stoppedBecause: 'finished', taps: 5, notes: [], screens, ...extra,
});

describe('exportManifest / parseExplorationFile', () => {
  it('writes the job id and masks e-mail addresses; reads the map back', () => {
    const m = base([screen('jane.doe@example.com', [], ['Orders'])]);
    const file = exportManifest(m, 'explore-abc123', new Date('2026-11-28T12:00:00Z'));
    assert.equal(file.jobId, 'explore-abc123');
    assert.equal(file.screens[0].title, '<email>');
    assert.notMatch(JSON.stringify(file), /jane\.doe@example\.com/);
    assert.equal(m.screens[0].title, 'jane.doe@example.com', 'the original map is not changed');
    const back = parseExplorationFile(JSON.stringify(file), 'x.json');
    assert.equal(back.jobId, 'explore-abc123');
    assert.equal(back.manifest.screens.length, 1);
    assert.equal((back.manifest as unknown as Record<string, unknown>).jobId, undefined);
  });
  it('reads a bare Android id (a Compose testTag) of an older map as an attribute xpath; package ids and iOS stay as they are', () => {
    const id = (value: string) => ({ using: 'id' as const, value });
    const m = base([screen('Sign in', [], [], {
      navigation: [{ label: 'Forgot?', locator: id('login.forgot') }, { label: 'Help', locator: id('com.acme.shop:id/help') }],
      loginLocators: { user: id('login.username'), password: id('login.password'), submit: id('login.submit') },
    })]);
    const back = parseExplorationFile(JSON.stringify({ ...m, jobId: 'map-a1' }), 'x.json').manifest.screens[0];
    assert.deepEqual(back.loginLocators?.user, { using: 'xpath', value: "//*[@resource-id='login.username']" });
    assert.deepEqual(back.navigation[0].locator, { using: 'xpath', value: "//*[@resource-id='login.forgot']" });
    assert.deepEqual(back.navigation[1].locator, id('com.acme.shop:id/help'));
    const ios = parseExplorationFile(JSON.stringify({ ...m, app: { ...m.app, platform: 'ios' }, jobId: 'map-a2' }), 'x.json').manifest.screens[0];
    assert.deepEqual(ios.navigation[0].locator, id('login.forgot'));
  });
  it('refuses a file that is not a map, and one that names no exploration', () => {
    assert.throws(() => parseExplorationFile('{"a":1}', 'x.json'), /not an exploration map/);
    assert.throws(() => parseExplorationFile(JSON.stringify(base([])), 'map.json'), /names no exploration/);
    assert.equal(parseExplorationFile(JSON.stringify(base([])), 'exploration/explore-q1w2.json').jobId, 'explore-q1w2');
  });
});

describe('compareManifests', () => {
  const before = base([
    screen('Home', [], ['Orders', 'Cart', 'Help']),
    screen('Orders', ['Orders'], ['Back']),
    screen('Cart', ['Cart'], ['Back'], { notVisited: [{ label: 'Quantity', kind: 'input', reason: '', locator: loc('qty') }, { label: 'Checkout', kind: 'action', reason: '', locator: { using: 'id', value: 'btn_checkout' } }, { label: 'Ship to', field: 'Ship to', kind: 'choice', reason: '', locator: loc('ship'), options: ['Home', 'Work'] }] }),
    screen('Help', ['Help'], ['Back']),
  ], { acceptedFlows: [{ id: 'open-orders', title: 'Open Orders', acceptedAt: '' }, { id: 'submit-cart', title: 'Fill and submit Cart', acceptedAt: '' }, { id: 'open-help', title: 'Open Help', acceptedAt: '' }] });
  const after = base([
    screen('Home', [], ['Orders', 'Cart', 'Wishlist']),
    screen('Orders', ['Orders'], ['Back']),
    screen('Cart', ['Cart'], ['Back'], { notVisited: [{ label: 'Quantity', kind: 'input', reason: '', locator: loc('qty') }, { label: 'Coupon', kind: 'input', reason: '', locator: loc('coupon') }, { label: 'Checkout', kind: 'action', reason: '', locator: { using: 'id', value: 'checkout_button' } }, { label: 'Ship to', field: 'Ship to', kind: 'choice', reason: '', locator: loc('ship'), options: ['Home', 'Work', 'Pickup point'] }] }),
    screen('Wishlist', ['Wishlist'], ['Back']),
  ], { app: { platform: 'android', appId: 'com.acme.shop', version: '1.1' } });

  it('lists new and missing screens, changed routes, locators, fields and options', () => {
    const c = compareManifests(before, 'explore-old1', after, 'explore-new1');
    assert.deepEqual(c.screensAdded, ['Wishlist']);
    assert.deepEqual(c.screensGone, ['Help']);
    const home = c.changed.find((x) => x.screen === 'Home')!;
    assert.deepEqual(home.routesAdded, ['Wishlist']);
    assert.deepEqual(home.routesGone, ['Help']);
    const cart = c.changed.find((x) => x.screen === 'Cart')!;
    assert.deepEqual(cart.locatorsChanged, [{ label: 'Checkout', before: 'btn_checkout', after: 'checkout_button' }]);
    assert.deepEqual(cart.fieldsAdded, ['Coupon']);
    assert.deepEqual(cart.optionsChanged, [{ field: 'Ship to', added: ['Pickup point'], gone: [] }]);
    assert.equal(c.sameDevice, true);
  });
  it('names the accepted flows that need a look, and why', () => {
    const c = compareManifests(before, 'explore-old1', after, 'explore-new1');
    const ids = c.flowsAffected.map((f) => f.id).sort();
    assert.deepEqual(ids, ['open-help', 'submit-cart']);
    assert.match(c.flowsAffected.find((f) => f.id === 'submit-cart')!.why, /Checkout/);
    assert.match(c.flowsAffected.find((f) => f.id === 'open-help')!.why, /not in the new map/);
  });
  it('a screen behind a route the new run left to follow is "not reached", not gone, and its flow is unverified', () => {
    const stopped = { ...after, frontier: [{ screen: 'Home', label: 'Help' }] };
    const c = compareManifests(before, 'explore-old1', stopped, 'explore-new1');
    assert.deepEqual(c.screensGone, []);
    assert.deepEqual(c.screensNotReached, ['Help']);
    assert.deepEqual(c.flowsUnverified.map((f) => f.id), ['open-help']);
    assert.ok(!c.flowsAffected.some((f) => f.id === 'open-help'));
  });
  it('refuses two different apps and says when the phones differ', () => {
    assert.throws(() => compareManifests(before, 'a', { ...after, app: { platform: 'android', appId: 'com.other' } }, 'b'), /different apps/);
    const c = compareManifests(before, 'a', { ...after, device: { name: 'Galaxy S22', os: 'Android', version: '13', serial: 'S22' } }, 'b');
    assert.match(c.notes.join(' '), /different phones/);
  });
  it('an id made anew on every run is not a locator change: such pairs are counted, not listed, and no flow is affected by them', () => {
    const id = (value: string) => ({ using: 'id' as const, value });
    const rows = (run: string) => base([
      screen('Home', [], [], { navigation: [
        { label: 'Coffee shop', locator: id(`com.acme.shop:id/tx.${run}-0000-4000-8000-000000000001`) },
        { label: 'Book store', locator: { using: 'xpath', value: `//*[@resource-id='tx.${run}-0000-4000-8000-000000000002']` } },
        { label: 'Orders', locator: id(run === 'aaaaaaaa' ? 'orders_tab' : 'orders_button') },
      ] }),
      screen('Coffee shop', ['Coffee shop'], ['Back']),
    ], { acceptedFlows: [{ id: 'open-coffee-shop', title: 'Open Coffee shop', acceptedAt: '' }] });
    const c = compareManifests(rows('aaaaaaaa'), 'explore-old1', rows('bbbbbbbb'), 'explore-new1');
    assert.deepEqual(c.changed.find((x) => x.screen === 'Home')!.locatorsChanged.map((l) => l.label), ['Orders'], 'a real change is still listed');
    assert.equal(c.generatedIdsIgnored, 2);
    assert.deepEqual(c.flowsAffected, []);
    assert.ok(generatedId('tx.0f8fad5b-d9cb-469f-a165-70867728950e') && generatedId('row_1733400000123') && generatedId('cell-9f86d081884c7d65'));
    assert.ok(!generatedId('com.acme.shop:id/btn_checkout') && !generatedId("//*[@text='Checking ••0954']") && !generatedId('accessibility_feedback'));
  });
});

describe('tools read a map file and compare', () => {
  let tools: ToolClient;
  const dir = mkdtempSync(join(tmpdir(), 'dai-mapfile-'));
  const project = mkdtempSync(join(tmpdir(), 'dai-project-'));
  const saved = { dir: process.env.MCP_EXPLORATION_DIR, mode: process.env.MCP_DEPLOYMENT_MODE };
  beforeAll(async () => {
    process.env.MCP_EXPLORATION_DIR = dir;
    process.env.MCP_DEPLOYMENT_MODE = 'local';
    mkdirSync(join(project, 'exploration'));
    writeFileSync(join(project, 'exploration', 'explore-old1.json'), JSON.stringify(exportManifest(base([screen('Home', [], ['Orders']), screen('Orders', ['Orders'], ['Back'])]), 'explore-old1')));
    writeFileSync(join(dir, 'explore-new1.json'), JSON.stringify(base([screen('Home', [], ['Orders', 'Deals']), screen('Orders', ['Orders'], ['Back']), screen('Deals', ['Deals'], ['Back'])])));
    tools = await connectTools(registerExplorationTools);
  });
  afterAll(async () => {
    await tools.close();
    for (const [k, v] of [['MCP_EXPLORATION_DIR', saved.dir], ['MCP_DEPLOYMENT_MODE', saved.mode]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true });
  });
  it('app_map_flows lists and accepts from a project map file, and writes the choice back to it', async () => {
    const file = join(project, 'exploration', 'explore-old1.json');
    const list = await tools.call('app_map_flows', { explorationFile: file });
    assert.match(list.text, /open-orders/);
    await tools.call('app_map_flows', { explorationFile: file, accept: ['open-orders'] });
    const back = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(back.acceptedFlows.map((f: { id: string }) => f.id), ['open-orders']);
    assert.equal(back.jobId, 'explore-old1');
  });
  it('app_map_compare compares a map file with a saved exploration', async () => {
    const r = await tools.call('app_map_compare', { beforeFile: join(project, 'exploration', 'explore-old1.json'), after: 'explore-new1', outputFormat: 'human' });
    assert.match(r.text, /New screens: Deals/);
    assert.match(r.text, /Home: routes added Deals/);
    assert.notMatch(r.text, /generated anew/, 'no line about generated ids when none was ignored');
  });
  it('reads a RELATIVE map path from the client workspace folder', async () => {
    setExplorationRootsProvider(async () => [pathToFileURL(join(tmpdir(), 'dai-no-such-root')).href, pathToFileURL(project).href]);
    try {
      const r = await tools.call('app_map_flows', { explorationFile: 'exploration/explore-old1.json' });
      assert.ok(!r.res.isError, r.text);
      assert.match(r.text, /open-orders/);
    } finally { setExplorationRootsProvider(null); }
  });
  it('a relative path no workspace folder holds is refused with what to do', async () => {
    const r = await tools.call('app_map_flows', { explorationFile: 'exploration/explore-old1.json' });
    assert.ok(r.res.isError);
    assert.match(r.text, /must be an absolute path\. A relative path is read from the client's workspace folder, and none holds exploration\/explore-old1\.json: give the full path/);
  });
  it('says where to look when neither a saved run nor a file is given', async () => {
    const r = await tools.call('app_map_flows', { jobId: 'explore-gone99' });
    assert.match(r.text, /pass explorationFile = the exploration\/explore-gone99\.json saved with them/);
  });
});
void vi;

describe('an exported map never rewrites a locator', () => {
  const mail = 'jane.doe@example.com';
  const byMail = { using: 'xpath' as const, value: `//*[@text='${mail}']` };

  it('masks the address in titles, labels and notes; a locator that holds one is taken out, never changed', () => {
    const account = screen('Account', ['Account'], ['Orders'], {
      assertable: [{ label: mail, locator: byMail }, { label: 'Account', locator: loc('Account') }],
      navigation: [{ label: mail, locator: byMail }, { label: 'Orders', locator: loc('Orders'), rows: [{ label: mail, locator: byMail }, { label: 'Returns', locator: loc('Returns') }] }],
      notVisited: [{ label: mail, kind: 'action', reason: 'x', locator: byMail }, { label: 'Save', kind: 'action', reason: 'x', locator: loc('Save') }],
    });
    const behind = screen('Profile', [mail], ['Back']);
    const m = base([screen('Home', [], ['Account']), account, behind], { notes: [`Signed in as ${mail}`] });
    const file = exportManifest(m, 'explore-abc123');
    assert.notMatch(JSON.stringify(file), /jane\.doe@example\.com/);
    assert.notMatch(JSON.stringify(file.screens.flatMap((s) => [s.assertable, s.navigation, s.notVisited, s.path])).replace(/"label":"[^"]*"/g, ''), /<email>/, 'no locator holds the mask');
    const out = file.screens[1];
    assert.deepEqual(out.assertable.map((a) => a.label), ['Account'], 'a check on the address is dropped');
    assert.deepEqual(out.navigation.map((n) => [n.label, n.locator?.value ?? null]), [['<email>', null], ['Orders', "//*[@text='Orders']"]], 'the control is still listed, without a locator');
    assert.deepEqual(out.navigation[1].rows!.map((r) => r.label), ['Returns']);
    assert.deepEqual(out.notVisited.map((n) => [n.label, !!n.locator]), [['<email>', false], ['Save', true]]);
    // A screen whose route passes through such a control has no usable route in the file.
    assert.equal(file.screens[2].noRoute, true);
    assert.deepEqual(file.screens[2].path, []);
    assert.equal(file.notes[0], 'Signed in as <email>');
    assert.equal(m.screens[1].navigation[0].locator?.value, byMail.value, 'the original map is not changed');
  });
});

describe('accepting flows from a project map file keeps the server’s own copy', () => {
  let tools: ToolClient;
  const dir = mkdtempSync(join(tmpdir(), 'dai-mapown-'));
  const project = mkdtempSync(join(tmpdir(), 'dai-project-own-'));
  const saved = { dir: process.env.MCP_EXPLORATION_DIR, mode: process.env.MCP_DEPLOYMENT_MODE };
  const mail = 'jane.doe@example.com';
  const own = base([screen('Home', [], ['Orders']), screen('Orders', ['Orders'], ['Back'], { assertable: [{ label: mail, locator: { using: 'xpath', value: `//*[@text='${mail}']` } }] })]);
  const file = join(project, 'explore-own1.json');
  beforeAll(async () => {
    process.env.MCP_EXPLORATION_DIR = dir;
    process.env.MCP_DEPLOYMENT_MODE = 'local';
    writeFileSync(join(dir, 'explore-own1.json'), JSON.stringify(own));
    writeFileSync(file, JSON.stringify(exportManifest(own, 'explore-own1')));
    tools = await connectTools(registerExplorationTools);
  });
  afterAll(async () => {
    await tools.close();
    for (const [k, v] of [['MCP_EXPLORATION_DIR', saved.dir], ['MCP_DEPLOYMENT_MODE', saved.mode]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true });
  });

  it('the server copy takes the choice and keeps its locators; the answer names the project file it updated', async () => {
    const r = await tools.call('app_map_flows', { explorationFile: file, accept: ['open-orders'], outputFormat: 'human' });
    assert.match(r.text, /The map file in the project was updated with the accepted flows: /);
    assert.ok(r.text.includes(file), r.text);
    const server = JSON.parse(readFileSync(join(dir, 'explore-own1.json'), 'utf8'));
    assert.deepEqual(server.acceptedFlows.map((f: { id: string }) => f.id), ['open-orders']);
    assert.equal(server.screens[1].assertable[0].locator.value, `//*[@text='${mail}']`, 'not replaced by the exported (masked) map');
    const exported = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(exported.acceptedFlows.map((f: { id: string }) => f.id), ['open-orders']);
    assert.notMatch(JSON.stringify(exported), /jane\.doe@example\.com/);
  });
});

describe('what the tools show of a saved map holds no e-mail address', () => {
  let tools: ToolClient;
  const dir = mkdtempSync(join(tmpdir(), 'dai-mapshown-'));
  const saved = { dir: process.env.MCP_EXPLORATION_DIR, mode: process.env.MCP_DEPLOYMENT_MODE };
  const mail = 'jane.doe@example.com';
  const byMail = { using: 'xpath' as const, value: `//*[@text='${mail}']` };
  // The account screen is titled with the signed-in address, and a row found by that address leads to Profile.
  const own = base([
    screen('Home', [], ['Account', 'Orders']),
    screen(mail, ['Account'], ['Profile'], { assertable: [{ label: mail, locator: byMail }], navigation: [{ label: mail, locator: byMail }] }),
    { ...screen('Profile', [], ['Back']), path: [{ label: 'Account', locator: loc('Account') }, { label: mail, locator: byMail }] },
    screen('Orders', ['Orders'], ['Back']),
  ], { notes: [`Signed in as ${mail}`] });
  beforeAll(async () => {
    process.env.MCP_EXPLORATION_DIR = dir;
    process.env.MCP_DEPLOYMENT_MODE = 'local';
    writeFileSync(join(dir, 'explore-shown1.json'), JSON.stringify(own));
    tools = await connectTools(registerExplorationTools);
  });
  afterAll(async () => {
    await tools.close();
    for (const [k, v] of [['MCP_EXPLORATION_DIR', saved.dir], ['MCP_DEPLOYMENT_MODE', saved.mode]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true });
  });

  it('app_map_status detail "full": every text masked, no locator holds the address, and the saved map is not changed', async () => {
    for (const outputFormat of ['json', 'human']) {
      const r = await tools.call('app_map_status', { jobId: 'explore-shown1', detail: 'full', outputFormat });
      assert.notMatch(r.text, /jane\.doe/, outputFormat);
      assert.match(r.text, /<email>/, outputFormat);
    }
    const server = JSON.parse(readFileSync(join(dir, 'explore-shown1.json'), 'utf8'));
    assert.equal(server.screens[1].title, mail, 'the saved map keeps what was recorded: a resume replays its locators');
    assert.equal(server.screens[1].navigation[0].locator.value, byMail.value);
  });

  it('app_map_flows: titles and steps masked, no locator with the address, and a flow id that does not spell the address out', async () => {
    for (const args of [{ outputFormat: 'json' }, { outputFormat: 'json', detail: 'full' }, { outputFormat: 'human' }]) {
      const r = await tools.call('app_map_flows', { jobId: 'explore-shown1', ...args });
      assert.notMatch(r.text, /jane[.-]doe/, JSON.stringify(args));
      assert.match(r.text, /open-email\b/, JSON.stringify(args));
      assert.match(r.text, /open-orders\b/, JSON.stringify(args));
    }
  });

  it('a flow accepted under an id made from the address keeps that id, so the acceptance still matches', async () => {
    const { proposeFlows } = await import('../src/utils/exploration-flows.js');
    const before = { ...own, acceptedFlows: [{ id: 'open-jane-doe-example-com', title: `Open ${mail}`, acceptedAt: '2026-01-01T00:00:00Z' }] };
    assert.ok(proposeFlows(before).some((f) => f.id === 'open-jane-doe-example-com'));
    assert.ok(proposeFlows(own).some((f) => f.id === 'open-email'));
  });

  it('tests from the map: a flow that needs a control found by the address is not written, and no kept flow holds the address', async () => {
    const { codegenInput, proposeFlows } = await import('../src/utils/exploration-flows.js');
    const ids = proposeFlows(own).map((f) => f.id);
    const ci = codegenInput(own, ids);
    assert.deepEqual(ci.flows.map((f) => f.id).sort(), ['open-email', 'open-orders']);
    assert.match(ci.skipped.join('\n'), /open-profile \(a step is found by an e-mail address the app showed/);
    assert.notMatch(JSON.stringify(ci.flows), /jane\.doe/);
    // The account screen is still opened by a test, but never checked by the address it shows.
    assert.equal(ci.flows.find((f) => f.id === 'open-email')!.check, undefined);
  });
});

describe('maps per app and build: found without an id', () => {
  let tools: ToolClient;
  const dir = mkdtempSync(join(tmpdir(), 'dai-maps-per-build-'));
  const saved = process.env.MCP_EXPLORATION_DIR;
  const at = (iso: string, build: string, screens: Manifest['screens'], extra: Partial<Manifest> = {}) =>
    base(screens, { app: { platform: 'android', appId: 'com.acme.shop', appReleaseVersion: build, appBuildVersion: '7' }, finishedAt: iso, ...extra });
  beforeAll(async () => {
    process.env.MCP_EXPLORATION_DIR = dir;
    writeFileSync(join(dir, 'explore-old1.json'), JSON.stringify(at('2026-11-01T10:00:00Z', '1.0', [screen('Home', [], ['Orders']), screen('Orders', ['Orders'], ['Back'])], { acceptedFlows: [{ id: 'open-orders', title: 'Open Orders', acceptedAt: '' }] })));
    writeFileSync(join(dir, 'explore-old2.json'), JSON.stringify(at('2026-11-02T10:00:00Z', '1.0', [screen('Home', [], ['Orders'])])));
    writeFileSync(join(dir, 'map-new1.json'), JSON.stringify(at('2026-11-20T10:00:00Z', '2.0', [screen('Home', [], ['Orders', 'Deals']), screen('Orders', ['Orders'], ['Back']), screen('Deals', ['Deals'], ['Back'])], { source: 'inspection' })));
    writeFileSync(join(dir, 'explore-other1.json'), JSON.stringify(base([screen('Start', [], [])], { app: { platform: 'android', appId: 'org.other', version: '3' }, finishedAt: '2026-11-25T10:00:00Z' })));
    tools = await connectTools(registerExplorationTools);
  });
  afterAll(async () => { await tools.close(); if (saved === undefined) delete process.env.MCP_EXPLORATION_DIR; else process.env.MCP_EXPLORATION_DIR = saved; rmSync(dir, { recursive: true, force: true }); });

  it('app_map_status without jobId lists the maps per app, newest first, and marks the ONE map to use for the app, with why', async () => {
    const r = await tools.call('app_map_status', { app: 'com.acme.shop', outputFormat: 'human' });
    assert.match(r.text, /^com\.acme\.shop \(android\):/);
    assert.match(r.text, /map-new1: build 2\.0\/7, guided session, 2026-11-20 10:00, 3 screen\(s\)/);
    assert.equal(r.text.match(/\[use this one/g)?.length, 1, 'one map to use for the app, not one per build');
    // The older map of build 1.0 holds the accepted flows (and more screens): it is the one to use, not the newest.
    assert.match(r.text, /explore-old1 \[use this one: it holds the 1 accepted flow\(s\) of this build\]: build 1\.0\/7, exploration, 2026-11-01 10:00, 2 screen\(s\), 1 accepted flow\(s\)/);
    assert.match(r.text, /explore-old2: build 1\.0\/7/);
    const json = await tools.call('app_map_status', { app: 'com.acme.shop' });
    const entry = (JSON.parse(json.text) as { maps: Array<{ jobId: string; useThis: boolean; useThisBecause?: string }> }).maps.find((e) => e.jobId === 'explore-old1')!;
    assert.equal(entry.useThis, true);
    assert.match(entry.useThisBecause ?? '', /accepted flow/);
    assert.ok(r.text.indexOf('map-new1') < r.text.indexOf('explore-old2'), 'newest first');
    assert.match(r.text, /Several builds are mapped: app_map_compare/);
    assert.notMatch(r.text, /org\.other/, 'filtered to the app asked for');
    const all = await tools.call('app_map_status', { outputFormat: 'human' });
    assert.match(all.text, /org\.other \(android\):/);
  });

  it('app_map_compare with only the newer map compares it with the newest map of another build', async () => {
    const r = await tools.call('app_map_compare', { after: 'map-new1', outputFormat: 'human' });
    assert.notEqual(r.res.isError, true, r.text);
    assert.match(r.text, /^Compared with explore-old2, the newest map of build 1\.0\/7 \(chosen because before was not given\)\./);
    assert.match(r.text, /New screens: Orders, Deals./);
  });

  it('says so when no other build of the app is mapped', async () => {
    const r = await tools.call('app_map_compare', { after: 'explore-other1' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /no other build of org\.other is mapped here/);
  });
});
