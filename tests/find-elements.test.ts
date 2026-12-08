/**
 * find_elements enrichment cap. Each detailed element costs ~8 requests; with no cap, 48 iOS home-screen icons took
 * 80–160 s live, past the ~60 s MCP client timeout. Matches beyond the cap come back as IDs only.
 */
import { describe, it, beforeAll, afterAll, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { resetClient } from '../src/api/client.js';
import { registerSession, setFindTimeoutsForTests, reportDeleteReason, findAttributeBudgetMs, GRID_FIND_BUDGET_MS, findElements, permissionsRefusal, gridFindQueueSizeForTests } from '../src/api/webdriver.js';
import { registerInspectionTools } from '../src/tools/inspection-tools.js';
import type { InspectionSession } from '../src/types/digital-ai.js';
import { androidNodesByBounds, sourceNodeFor } from '../src/utils/source-attributes.js';

const MATCHES = 30;
const attrHits = new Set<string>();
// The Appium Grid session (sid-jwp): its attribute reads take 40 ms each and are counted while in flight.
let jwpInFlight = 0;
let jwpMaxInFlight = 0;
// A Grid session that answers ONE command at a time, 40 ms each, as the Appium Grid does (sid-serial).
let serialBusy: Promise<void> = Promise.resolve();
// The order its commands arrived in: F = a find, R = an attribute read.
let serialOrder = '';
// A Grid session whose page source can be read (sid-src): six matches, and how many reads each one took.
const SRC_BOUNDS: Record<string, string> = { 1: '[0,0][100,50]', 2: '[0,50][100,100]', 3: '[0,100][100,150]', 4: '[0,150][100,200]', 5: '[0,200][100,300]', 6: '[5,5][6,6]' };
const SRC_XML = `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">
  <android.widget.FrameLayout bounds="[0,0][100,400]" class="android.widget.FrameLayout" clickable="false" enabled="true">
    <android.widget.TextView bounds="[0,0][100,50]" class="android.widget.TextView" clickable="false" enabled="true" text="Tom &amp; Co" resource-id="com.acme:id/title" />
    <android.widget.Button bounds="[0,50][100,100]" class="android.widget.Button" clickable="true" enabled="true" text="Pay" content-desc="Pay now" />
    <android.widget.Button bounds="[0,100][100,150]" class="android.widget.Button" clickable="true" enabled="false" text="Later" />
    <android.view.View bounds="[0,150][100,200]" class="android.view.View" clickable="true" enabled="true" text="Row" />
    <android.view.View bounds="[0,150][100,200]" class="android.view.View" clickable="true" enabled="true" text="Row" />
    <android.widget.LinearLayout bounds="[0,200][100,300]" class="android.widget.LinearLayout" clickable="false" enabled="true">
      <android.widget.EditText bounds="[0,200][100,300]" class="android.widget.EditText" clickable="true" enabled="true" text="Amount" />
    </android.widget.LinearLayout>
  </android.widget.FrameLayout>
</hierarchy>`;
const srcReads = new Map<string, string[]>();
let srcSourceReads = 0;
let server: http.Server;
let client: Client;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      res.setHeader('Content-Type', 'application/json');
      if (url.includes('/sid-serial/')) {
        serialOrder += url.endsWith('/elements') ? 'F' : 'R';
        const turn = serialBusy.then(() => new Promise<void>((r) => setTimeout(r, 40)));
        serialBusy = turn;
        return void turn.then(() => {
          if (!url.endsWith('/elements')) return res.end(JSON.stringify({ status: 0, value: url.endsWith('/class') ? 'android.widget.Button' : null }));
          if (body.includes('boom')) { res.statusCode = 500; return res.end(JSON.stringify({ status: 13, value: { message: 'An unknown server-side error occurred' } })); }
          res.end(JSON.stringify({ status: 0, value: [{ ELEMENT: '1' }] }));
        });
      }
      if (url.includes('/sid-src/')) {
        if (url.endsWith('/elements')) return void res.end(JSON.stringify({ status: 0, value: Object.keys(SRC_BOUNDS).map((id) => ({ ELEMENT: id })) }));
        if (url.endsWith('/source')) { srcSourceReads++; return void res.end(JSON.stringify({ status: 0, value: SRC_XML })); }
        const read = url.match(/\/element\/([^/]+)\/attribute\/([^/?]+)/);
        if (read) {
          srcReads.set(read[1], [...(srcReads.get(read[1]) ?? []), read[2]]);
          return void res.end(JSON.stringify({ status: 0, value: read[2] === 'bounds' ? SRC_BOUNDS[read[1]] : read[2] === 'class' ? 'android.widget.EditText' : `read-${read[2]}` }));
        }
      }
      if (url.includes('/sid-jwp/')) {
        if (url.endsWith('/elements')) return void res.end(JSON.stringify({ status: 0, value: Array.from({ length: 120 }, (_, i) => ({ ELEMENT: String(i + 1) })) }));
        jwpMaxInFlight = Math.max(jwpMaxInFlight, ++jwpInFlight);
        return void setTimeout(() => { jwpInFlight--; res.end(JSON.stringify({ status: 0, value: url.endsWith('/class') ? 'android.widget.TextView' : null })); }, 40);
      }
      if (url.endsWith('/elements')) {
        return void res.end(JSON.stringify({ value: Array.from({ length: MATCHES }, (_, i) => ({ 'element-6066-11e4-a52e-4f735466cecf': `el-${i + 1}` })) }));
      }
      const attr = url.match(/\/element\/([^/]+)\/attribute\/([^/?]+)/);
      if (attr) {
        attrHits.add(attr[1]);
        return void res.end(JSON.stringify({ value: attr[2] === 'text' ? `text of ${attr[1]}` : attr[2] === 'clickable' ? 'true' : null }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  resetClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'aut_1_find_test', 'find');
  const mcp = new McpServer({ name: 's', version: '0' });
  registerInspectionTools(mcp);
  client = new Client({ name: 'c', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(b), client.connect(a)]);
  registerSession({
    handle: 'FIND0001', gridSessionId: 'sid-find', reportTestId: 0, reportUrl: '', cloudViewLink: null, deviceUDID: 'X',
    deviceName: 'Galaxy S10', deviceModel: 'Galaxy S10', deviceOs: 'Android', deviceVersion: '12', appPackage: '',
    startedAt: Date.now(), lastUsedAt: Date.now(), canDeleteReport: true, sessionFormat: 'w3c', platform: 'android',
  } as InspectionSession);
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => attrHits.clear());

async function find(args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name: 'find_elements', arguments: { handle: 'FIND0001', strategy: 'class name', selector: 'android.widget.TextView', ...args } })) as { content: Array<{ text?: string }>; isError?: boolean };
  return res.content.map((c) => c.text ?? '').join('');
}

describe('find_elements enrichment cap', () => {
  it('details only the first 20 matches by default and lists the rest by elementId', async () => {
    const text = await find();
    assert.equal(attrHits.size, 20);
    assert.ok(attrHits.has('el-1') && attrHits.has('el-20') && !attrHits.has('el-21'));
    assert.match(text, /Found 30 elements/);
    assert.match(text, /text of el-20/);
    assert.match(text, /Attributes shown for 20 of 30/);
    assert.match(text, /21\. el-21/);
    assert.match(text, /30\. el-30/);
  });

  it('maxResults raises or lowers the cap', async () => {
    await find({ maxResults: 5 });
    assert.equal(attrHits.size, 5);
    attrHits.clear();
    const text = await find({ maxResults: 30 });
    assert.equal(attrHits.size, 30);
    assert.doesNotMatch(text, /Attributes shown for/);
  });
});

// ── Element tools against a scripted phone ───────────────────────────────────────────────────────────────────────────
// An Android id the app sets itself ("login.username", a Compose testTag) is not found by the id strategy on Appium
// Server but is by @resource-id; a find may list one element twice; a native find can time out right after a screen
// change and answer on a retry; an iOS system alert is not in the page source; app_control version reads the phone.
describe('element tools on a scripted phone', () => {
  let phone: http.Server;
  let tools: Client;
  let slowCalls = 0;
  const finds: string[] = [];
  const W3C = 'element-6066-11e4-a52e-4f735466cecf';
  const answer = (using: string, value: string): string[] => {
    if (using === 'xpath' && value === "//*[@resource-id='login.username']") return ['el-user'];
    if (using === 'id' && value === 'tab.home') return ['el-a', 'el-a', 'el-b'];
    if (using === 'id' && value === 'slow.once') return ['el-s'];
    return [];
  };

  beforeAll(async () => {
    phone = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const url = req.url ?? '';
        const json = body ? JSON.parse(body) as Record<string, unknown> : {};
        res.setHeader('Content-Type', 'application/json');
        const send = (value: unknown, status = 200) => { res.statusCode = status; res.end(JSON.stringify({ value })); };
        if (url.endsWith('/appium/settings')) return send(null, 500); // no inline attributes: every attribute is read
        if (/\/elements?$/.test(url)) {
          const using = String(json.using); const value = String(json.value);
          finds.push(`${using}=${value}`);
          const ids = answer(using, value);
          const reply = () => (url.endsWith('/elements') ? send(ids.map((id) => ({ [W3C]: id })))
            : ids.length ? send({ [W3C]: ids[0] }) : send({ error: 'no such element', message: 'An element could not be located on the page' }, 404));
          if ((value === 'slow.once' && slowCalls++ === 0) || value === 'slow.always') return void setTimeout(reply, 400);
          return reply();
        }
        if (/\/element\/[^/]+\/(click|value|clear)$/.test(url)) return send(null);
        const attr = url.match(/\/element\/([^/]+)\/attribute\/([^/?]+)/);
        if (attr) {
          const a = attr[2];
          return send(a === 'class' ? 'android.view.View' : a === 'resource-id' ? (attr[1] === 'el-user' ? 'login.username' : 'tab.home')
            : a === 'bounds' ? '[0,2200][540,2340]' : a === 'clickable' || a === 'enabled' ? 'true' : null);
        }
        if (url.endsWith('/window/rect')) return send({ x: 0, y: 0, width: 1080, height: 2340 });
        if (url.endsWith('/source')) return send('<AppiumAUT><XCUIElementTypeApplication name="Maps"><XCUIElementTypeButton name="Search" label="Search" x="0" y="0" width="10" height="10"/></XCUIElementTypeApplication></AppiumAUT>');
        if (url.endsWith('/screenshot')) return send('iVBORw0KGgo=');
        if (url.endsWith('/alert/text')) return url.includes('sid-ios') ? send('Allow "Maps" to use your location?') : send({ error: 'no such alert', message: 'no such alert' }, 404);
        if (url.endsWith('/execute/sync')) {
          const script = String(json.script);
          if (script === 'mobile: alert') return send(['Allow Once', 'Allow While Using App', 'Don\'t Allow']);
          // Apple's own apps are only in the system list.
          if (script === 'mobile: listApps') {
            const system = (json.args as Array<{ applicationType?: string }>)[0]?.applicationType === 'System';
            return send(system ? { 'com.apple.Maps': { CFBundleShortVersionString: '26.5', CFBundleVersion: '2265' } } : { 'com.example.maps': { CFBundleShortVersionString: '2.4.1', CFBundleVersion: '311' } });
          }
          if (script === 'mobile: isAppInstalled') return send((json.args as Array<{ bundleId: string }>)[0].bundleId !== 'com.other');
          if (script === 'mobile: shell') return send('Packages:\n  Package [com.example.bank] (abc):\n    versionCode=42 minSdk=24 targetSdk=34\n    versionName=2.0.4\n');
        }
        send({ error: 'unknown command', message: `no route ${url}` }, 404);
      });
    });
    await new Promise<void>((r) => phone.listen(0, '127.0.0.1', r));
    resetClient(`http://127.0.0.1:${(phone.address() as AddressInfo).port}`, 'aut_1_find_test', 'find');
    const mcp = new McpServer({ name: 's', version: '0' });
    registerInspectionTools(mcp);
    tools = new Client({ name: 'c', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(b), tools.connect(a)]);
    const base = { reportTestId: 0, reportUrl: '', cloudViewLink: null, deviceUDID: 'X', deviceName: 'Phone', deviceModel: 'Phone',
      deviceVersion: '14', startedAt: Date.now(), lastUsedAt: Date.now(), canDeleteReport: true, sessionFormat: 'w3c' };
    registerSession({ ...base, handle: 'AND00001', gridSessionId: 'sid-and', deviceOs: 'Android', appPackage: 'com.example.bank', platform: 'android' } as InspectionSession);
    registerSession({ ...base, handle: 'IOS00001', gridSessionId: 'sid-ios', deviceOs: 'iOS', appPackage: 'com.example.maps', platform: 'ios' } as InspectionSession);
  });
  afterAll(async () => {
    setFindTimeoutsForTests(null);
    await new Promise<void>((r) => phone.close(() => r()));
  });
  beforeEach(() => { finds.length = 0; });

  async function call(name: string, args: Record<string, unknown>) {
    const res = (await tools.callTool({ name, arguments: args })) as { content: Array<{ text?: string }>; isError?: boolean };
    return { text: res.content.map((c) => c.text ?? '').join('\n'), isError: res.isError };
  }

  it('find_elements retries a bare Android id by @resource-id and says to use that form in tests', async () => {
    const r = await call('find_elements', { handle: 'AND00001', strategy: 'id', selector: 'login.username' });
    assert.ok(!r.isError);
    assert.deepEqual(finds, ['id=login.username', "xpath=//*[@resource-id='login.username']"]);
    assert.match(r.text, /Found by @resource-id/);
    assert.match(r.text, /xpath \/\/\*\[@resource-id='login\.username'\]/);
    assert.match(r.text, /new UiSelector\(\)\.resourceId\("login\.username"\)/);
    assert.match(r.text, /el-user/);
  });

  it('tap, type and clear by a bare Android id find the element by attribute and say so', async () => {
    for (const [name, extra] of [['tap_element', {}], ['type_into_element', { text: 'alex' }], ['clear_element', {}]] as const) {
      finds.length = 0;
      const r = await call(name, { handle: 'AND00001', strategy: 'id', selector: 'login.username', ...extra });
      assert.ok(!r.isError, `${name}: ${r.text}`);
      assert.deepEqual(finds, ['id=login.username', "xpath=//*[@resource-id='login.username']"], name);
      assert.match(r.text, /Found by @resource-id/, name);
    }
  });

  it('a package id that finds nothing is not retried; a bare id that finds nothing either way says both were tried', async () => {
    const pkg = await call('tap_element', { handle: 'AND00001', strategy: 'id', selector: 'com.example.bank:id/missing' });
    assert.ok(pkg.isError);
    assert.deepEqual(finds, ['id=com.example.bank:id/missing']);
    const bare = await call('tap_element', { handle: 'AND00001', strategy: 'id', selector: 'nothing.here' });
    assert.ok(bare.isError);
    assert.match(bare.text, /nor by xpath \/\/\*\[@resource-id='nothing\.here'\]/);
  });

  it('scroll_to_element searches a bare Android id by attribute from the start', async () => {
    const r = await call('scroll_to_element', { handle: 'AND00001', strategy: 'id', selector: 'login.username' });
    assert.ok(!r.isError, r.text);
    assert.deepEqual(finds, ["xpath=//*[@resource-id='login.username']"]);
    assert.match(r.text, /Searched by @resource-id/);
  });

  it('one element reference listed twice is one element; equal type, id and bounds are named as one control', async () => {
    const r = await call('find_elements', { handle: 'AND00001', strategy: 'id', selector: 'tab.home' });
    assert.match(r.text, /Found 2 elements/);
    assert.match(r.text, /Elements 1 \/ 2 have the same type, id, text and bounds/);
  });

  it('a native find that times out is retried once', async () => {
    setFindTimeoutsForTests({ first: 150, retry: 2_000 });
    try {
      const r = await call('find_elements', { handle: 'AND00001', strategy: 'id', selector: 'slow.once' });
      assert.ok(!r.isError, r.text);
      assert.deepEqual(finds, ['id=slow.once', 'id=slow.once']);
      assert.match(r.text, /el-s/);
    } finally {
      setFindTimeoutsForTests(null);
    }
  });

  it('on the Appium Grid a find that times out is not retried (the Grid would queue the retry behind it)', async () => {
    registerSession({
      handle: 'GRIDSLOW', gridSessionId: 'sid-and', reportTestId: 0, reportUrl: '', cloudViewLink: null, deviceUDID: 'Z',
      deviceName: 'Galaxy S20', deviceModel: 'Galaxy S20', deviceOs: 'Android', deviceVersion: '12', appPackage: '',
      startedAt: Date.now(), lastUsedAt: Date.now(), canDeleteReport: true, sessionFormat: 'jwp', platform: 'android',
    } as InspectionSession);
    setFindTimeoutsForTests({ first: 2_000, retry: 2_000, grid: 150 });
    finds.length = 0;
    try {
      const r = await call('find_elements', { handle: 'GRIDSLOW', strategy: 'id', selector: 'slow.always' });
      assert.ok(r.isError);
      assert.deepEqual(finds, ['id=slow.always'], 'one find, no retry');
      assert.match(r.text, /Appium Grid did not answer the find within 0 s: a selector matching many elements/);
    } finally {
      setFindTimeoutsForTests(null);
    }
  });

  it('get_element_tree and take_inspection_screenshot report an iOS system alert that is not in the page source', async () => {
    const tree = await call('get_element_tree', { handle: 'IOS00001' });
    assert.match(tree.text, /A system alert is open over the app: "Allow "Maps" to use your location\?"/);
    assert.match(tree.text, /"Allow Once", "Allow While Using App", "Don't Allow"/);
    assert.match(tree.text, /accept_alert" and buttonLabel "Allow Once"/);
    assert.match(tree.text, /Search/);
    const shot = await call('take_inspection_screenshot', { handle: 'IOS00001' });
    assert.match(shot.text, /A system alert is open over the app/);
    const android = await call('take_inspection_screenshot', { handle: 'AND00001' });
    assert.doesNotMatch(android.text, /system alert/);
  });

  it('app_control version reads the installed version on Android (dumpsys) and iOS (listApps)', async () => {
    const a = await call('app_control', { handle: 'AND00001', action: 'version' });
    assert.ok(!a.isError, a.text);
    assert.match(a.text, /com\.example\.bank installed on this device: version 2\.0\.4 \(versionCode 42\)/);
    const i = await call('app_control', { handle: 'IOS00001', action: 'version', packageName: 'com.example.maps' });
    assert.match(i.text, /version 2\.4\.1 \(build 311\)/);
    const system = await call('app_control', { handle: 'IOS00001', action: 'version', packageName: 'com.apple.Maps' });
    assert.ok(!system.isError, system.text);
    assert.match(system.text, /version 26\.5 \(build 2265\)/, 'an Apple app is found in the system list');
    const missing = await call('app_control', { handle: 'IOS00001', action: 'version', packageName: 'com.other' });
    assert.ok(missing.isError);
    assert.match(missing.text, /com\.other is not installed on this iPhone/);
  });
});

describe('a session report the platform refuses to delete', () => {
  it('a 403 names the project setting a Cloud Admin turns on, not a missing Cloud Admin role', () => {
    const why = reportDeleteReason('Digital.ai API Error [403]: You have no permission to delete tests. This may require Cloud Admin access.');
    assert.match(why, /allow users to delete tests/);
    assert.match(why, /The report stays; a Cloud Admin can delete it/);
    assert.doesNotMatch(why, /may require Cloud Admin access/);
    assert.match(reportDeleteReason('400 TestTransactionServer'), /performance transaction/);
    assert.equal(reportDeleteReason('network down'), 'network down');
  });
});

describe('find attribute budget', () => {
  it('an Appium Grid find stops reading attributes after 12 s (its commands run one after another), others after 35 s', () => {
    // Three parallel finds on one Grid session all hit the 20 s find timeout while one find read attributes for 35 s.
    assert.equal(findAttributeBudgetMs('jwp'), GRID_FIND_BUDGET_MS);
    assert.equal(GRID_FIND_BUDGET_MS, 12_000);
    assert.equal(findAttributeBudgetMs('w3c'), 35_000);
    assert.equal(findAttributeBudgetMs('jwp', 5_000), 5_000, "a caller's own budget wins");
  });

  it('on the Grid the budget holds: one read at a time, the deadline checked before each, a cut element left bare', async () => {
    // Reads sent together queue up on the Grid: a live find of 123 matches detailed 4 elements in 53 s on a 12 s budget.
    registerSession({
      handle: 'GRIDFIND', gridSessionId: 'sid-jwp', reportTestId: 0, reportUrl: '', cloudViewLink: null, deviceUDID: 'Y',
      deviceName: 'Galaxy S20', deviceModel: 'Galaxy S20', deviceOs: 'Android', deviceVersion: '12', appPackage: '',
      startedAt: Date.now(), lastUsedAt: Date.now(), canDeleteReport: true, sessionFormat: 'jwp', platform: 'android',
    } as InspectionSession);
    resetClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'aut_1_find_test', 'find');
    jwpMaxInFlight = 0;
    const t0 = Date.now();
    const els = await findElements('GRIDFIND', 'xpath', '//*', { budgetMs: 600 });
    const took = Date.now() - t0;
    assert.equal(els.length, 120);
    assert.equal(jwpMaxInFlight, 1, 'never two reads at once');
    assert.ok(took < 600 + 300, `took ${took} ms on a 600 ms budget`);
    const done = els.filter((e) => e.enriched);
    assert.ok(done.length >= 1 && done.length < 20, `${done.length} detailed`);
    assert.ok(done.every((e) => e.className === 'android.widget.TextView'), 'a detailed element has all its reads');
  });

  const gridSession = (handle: string) => registerSession({
    handle, gridSessionId: 'sid-serial', reportTestId: 0, reportUrl: '', cloudViewLink: null, deviceUDID: 'Q',
    deviceName: 'Galaxy S20', deviceModel: 'Galaxy S20', deviceOs: 'Android', deviceVersion: '12', appPackage: '',
    startedAt: Date.now(), lastUsedAt: Date.now(), canDeleteReport: true, sessionFormat: 'jwp', platform: 'android',
  } as InspectionSession);

  it('finds sent together on one Grid session run one after the other, each with its own budget', async () => {
    // Three finds at once each answered "Attributes shown for 0 of 1": their reads queued behind each other on the Grid
    // while one budget clock ran for all. The proof is the ORDER the Grid saw, not a clock (a loaded machine stretched
    // the 40 ms answers past a tight budget and failed this test): each find and its reads arrive before the next find.
    gridSession('GRIDQ001');
    resetClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'aut_1_find_test', 'find');
    serialOrder = '';
    const three = await Promise.all([1, 2, 3].map(() => findElements('GRIDQ001', 'id', 'login', { budgetMs: 10_000 })));
    assert.deepEqual(three.map((els) => els[0].className), ['android.widget.Button', 'android.widget.Button', 'android.widget.Button']);
    assert.match(serialOrder, /^(FR+){3}$/, `a find never started inside another find's reads: ${serialOrder}`);
    assert.equal(gridFindQueueSizeForTests(), 0, 'the queue entry goes when the finds are done');
  });

  it('a find that fails does not hold up the finds behind it', async () => {
    gridSession('GRIDQ002');
    const [bad, good] = await Promise.allSettled([findElements('GRIDQ002', 'id', 'boom'), findElements('GRIDQ002', 'id', 'login', { budgetMs: 10_000 })]);
    assert.equal(bad.status, 'rejected');
    assert.equal(good.status === 'fulfilled' && good.value[0].enriched, true);
    assert.equal(gridFindQueueSizeForTests(), 0);
  });

  it('a Grid find always details its first match, however short the budget, and says why the rest of a list is not detailed', async () => {
    // Seven reads of one element took longer than the whole budget: a find sent alone answered "0 of 1".
    gridSession('GRIDQ003');
    setFindTimeoutsForTests({ gridBudget: 1 });
    try {
      const one = await find({ handle: 'GRIDQ003', strategy: 'id', selector: 'login' });
      assert.match(one, /type: +Button/);
      assert.doesNotMatch(one, /Attributes shown for 0 of/);
      const many = await find({ handle: 'GRIDFIND', strategy: 'xpath', selector: '//*' });
      assert.match(many, /Attributes shown for 1 of 120/);
      assert.match(many, /On the Appium Grid every command takes about a second, so the time budget ends before a long list is read: a narrower selector gets every match detailed\./);
    } finally {
      setFindTimeoutsForTests(null);
    }
    assert.doesNotMatch(await find(), /On the Appium Grid/);
  });

  it('on the Grid, Android attributes come from ONE page-source read: one read per match, two when its bounds are shared, all of them only when the source cannot tell', async () => {
    registerSession({
      handle: 'GRIDSRC1', gridSessionId: 'sid-src', reportTestId: 0, reportUrl: '', cloudViewLink: null, deviceUDID: 'S',
      deviceName: 'Galaxy S20', deviceModel: 'Galaxy S20', deviceOs: 'Android', deviceVersion: '12', appPackage: '',
      startedAt: Date.now(), lastUsedAt: Date.now(), canDeleteReport: true, sessionFormat: 'jwp', platform: 'android',
    } as InspectionSession);
    srcReads.clear();
    srcSourceReads = 0;
    const els = await findElements('GRIDSRC1', 'xpath', '//*', { budgetMs: 10_000 });
    assert.equal(srcSourceReads, 1, 'the page source is read once for the whole find');
    assert.equal(els.every((e) => e.enriched), true);
    assert.deepEqual([els[0].className, els[0].resourceId, els[0].text, els[0].clickable, els[0].enabled, els[0].bounds],
      ['android.widget.TextView', 'com.acme:id/title', 'Tom & Co', false, true, '[0,0][100,50]']);
    assert.deepEqual([els[1].text, els[1].contentDesc, els[1].clickable], ['Pay', 'Pay now', true]);
    assert.equal(els[2].enabled, false);
    // Two nodes that are the same in everything shown: either is the element.
    assert.equal(els[3].text, 'Row');
    for (const id of ['1', '2', '3', '4']) assert.deepEqual(srcReads.get(id), ['bounds'], `element ${id}`);
    // A container and its only child share their bounds: the class tells them apart.
    assert.deepEqual(srcReads.get('5'), ['bounds', 'class']);
    assert.deepEqual([els[4].className, els[4].text], ['android.widget.EditText', 'Amount']);
    // Bounds the page source does not hold (the screen moved on): the element's own attributes are read.
    assert.equal(srcReads.get('6')!.length, 1 + 7);
    assert.equal(els[5].text, 'read-text');
  });
});

describe('element attributes from an Android page source', () => {
  it('groups nodes by bounds, decodes values, and reads an absent or empty attribute as none', () => {
    const nodes = androidNodesByBounds(SRC_XML);
    assert.equal(nodes.get('[0,0][100,50]')![0].text, 'Tom & Co');
    assert.equal(nodes.get('[0,0][100,50]')![0].contentDesc, null);
    assert.equal(nodes.get('[0,150][100,200]')!.length, 2);
    assert.equal(nodes.has('[9,9][9,9]'), false);
  });
  it('one node, or several alike, settle it; nodes that differ name the attribute to read next, and only one that tells them apart', () => {
    const nodes = androidNodesByBounds(SRC_XML
      + '<a.B bounds="[1,1][2,2]" class="a.B" text="x" /><a.B bounds="[1,1][2,2]" class="a.B" text="y" />'
      + '<a.C bounds="[3,3][4,4]" class="a.C" /><a.C bounds="[3,3][4,4]" class="a.C" resource-id="android:id/content" />');
    const node = (r: ReturnType<typeof sourceNodeFor>) => r as { text: string | null; clickable: boolean | null; resourceId: string | null };
    assert.equal(node(sourceNodeFor(nodes, '[0,50][100,100]')).text, 'Pay');
    assert.equal(node(sourceNodeFor(nodes, '[0,150][100,200]')).text, 'Row');
    assert.deepEqual(sourceNodeFor(nodes, '[0,200][100,300]'), { read: 'class' });
    assert.equal(node(sourceNodeFor(nodes, '[0,200][100,300]', { class: 'android.widget.LinearLayout' })).clickable, false);
    // Same class, different text: the class is not asked for, the text is.
    assert.deepEqual(sourceNodeFor(nodes, '[1,1][2,2]'), { read: 'text' });
    assert.equal(node(sourceNodeFor(nodes, '[1,1][2,2]', { text: 'y' })).text, 'y');
    // Nested containers of one class: the id settles it, and an empty id read from the element means "none".
    assert.deepEqual(sourceNodeFor(nodes, '[3,3][4,4]'), { read: 'resource-id' });
    assert.equal(node(sourceNodeFor(nodes, '[3,3][4,4]', { 'resource-id': '' })).resourceId, null);
    assert.equal(node(sourceNodeFor(nodes, '[3,3][4,4]', { 'resource-id': 'android:id/content' })).resourceId, 'android:id/content');
    // Nothing fits: the screen moved on since the source was read.
    assert.equal(sourceNodeFor(nodes, '[0,200][100,300]', { class: 'android.widget.Other' }), undefined);
    assert.equal(sourceNodeFor(nodes, null), undefined);
    assert.equal(sourceNodeFor(nodes, '[7,7][8,8]'), undefined);
  });
});

describe('app permissions on a session that cannot change them', () => {
  it('an Android session on the Appium Grid is told about the Grid, not about iOS', () => {
    const grid = permissionsRefusal({ platform: 'android', sessionFormat: 'jwp' }) ?? '';
    assert.match(grid, /This session is on an Appium Grid project; permissions need an Appium Server project\. A permission dialog on screen is a normal element: find and tap it\./);
    assert.doesNotMatch(grid, /iOS|alert/);
  });

  it('an iOS session is told about alerts only; Android on Appium Server is not refused', () => {
    const ios = permissionsRefusal({ platform: 'ios', sessionFormat: 'w3c' }) ?? '';
    assert.match(ios, /device_control accept_alert \/ dismiss_alert/);
    assert.doesNotMatch(ios, /Android|Appium Grid/);
    assert.equal(permissionsRefusal({ platform: 'android', sessionFormat: 'w3c' }), null);
  });
});
