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
import { registerSession, setFindTimeoutsForTests, reportDeleteReason, findAttributeBudgetMs, GRID_FIND_BUDGET_MS, findElements } from '../src/api/webdriver.js';
import { registerInspectionTools } from '../src/tools/inspection-tools.js';
import type { InspectionSession } from '../src/types/digital-ai.js';

const MATCHES = 30;
const attrHits = new Set<string>();
// The Appium Grid session (sid-jwp): its attribute reads take 40 ms each and are counted while in flight.
let jwpInFlight = 0;
let jwpMaxInFlight = 0;
let server: http.Server;
let client: Client;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const url = req.url ?? '';
      res.setHeader('Content-Type', 'application/json');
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
});
