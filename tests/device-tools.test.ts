/**
 * Device tool handlers against a stub API (tests/api/devices.test.ts covers the live API itself).
 * Regression target — debug-mode intake (3 notes, 2 sessions, 13 wasted calls): idle emulator/simulator
 * templates are not devices, so list_devices returned 0 and agents guessed template names from test history.
 *  - list_virtual_device_templates reads /api/v2/virtual-devices/load and normalises both record schemas seen live
 *    (imageName on one platform version; only a "ModelKey[...]" name on another)
 *  - each template carries a usable deviceQuery (contains(@name) when the name is known, else @model)
 *  - list_devices says why an @emulator='true' query found nothing
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { registerDeviceTools } from '../src/tools/device-tools.js';
import { normalizeVirtualDevice, disambiguateByVersion } from '../src/api/virtual-devices.js';
import { startStubApi, connectTools, accountInfo, reply, type StubApi, type ToolClient, type StubRequest } from './helpers/offline.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCertificate } from '../src/tools/device-tools.js';
import { rememberMinSdk, clearMinSdkMemoryForTests } from '../src/utils/app-min-sdk.js';

const TEMPLATES = [
  // Newer schema: exact template name
  { id: 1, imageName: 'iPhone 17-English', os: 'IOS', deviceModel: 'iPhone 17', osVersion: '27.0', category: 'PHONE', screenWidth: 1179, screenHeight: 2556, status: 'AVAILABLE' },
  // Older schema: only a ModelKey debug string
  { id: 2, name: 'ModelKey[osVersion=15, model=Samsung S25]', os: 'ANDROID', deviceModel: 'Samsung S25', osVersion: '15', category: 'PHONE', status: 'UNAVAILABLE' },
  { id: 3, name: 'ModelKey[osVersion=26.3.1, model=iPhone 17e]', os: 'IOS', deviceModel: 'iPhone 17e', osVersion: '26.3.1', category: 'PHONE', status: 'AVAILABLE' },
];

// A full page that comes back identical for every `skip`, with no totalCount — the worst case for the paging loop.
const FULL_PAGE = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, name: 'ModelKey[x]', os: 'ANDROID', deviceModel: `M${i}` }));
let ignoreSkip = false;
let devicesFixture: unknown[] = [];
let runningFixture: unknown[] | 'fail' = [];
let reservationsFixture: unknown[] = [];
let sessionsFixture: unknown = [];
let extraHandler: ((req: StubRequest) => unknown) | null = null;

let api: StubApi;
let tools: ToolClient;

beforeAll(async () => {
  api = await startStubApi((req) => {
    if (extraHandler) { const r = extraHandler(req); if (r !== undefined) return r; }
    if (req.path === '/api/v1/users/my-account-info') return accountInfo('User', 'Default');
    if (req.path === '/api/v2/virtual-devices/load') {
      if (ignoreSkip) return { data: FULL_PAGE };
      const q = JSON.parse(req.query.get('jsonQuery') ?? '{}');
      return { data: TEMPLATES.slice(q.skip, q.skip + q.take), totalCount: TEMPLATES.length };
    }
    if (req.path === '/api/v1/devices') return { status: 'SUCCESS', data: devicesFixture, code: 'OK' };
    if (req.path === '/api/v2/test-requests/running') return runningFixture === 'fail' ? { other: true } : { runningTestRequests: runningFixture };
    if (req.path === '/api/v1/device-reservations') return { status: 'SUCCESS', data: reservationsFixture, code: 'OK' };
    if (req.path === '/api/v2/sessions') return sessionsFixture;
    return undefined;
  });
  tools = await connectTools(registerDeviceTools);
});
afterAll(async () => { await tools.close(); await api.close(); });

describe('list_virtual_device_templates', () => {
  it('normalises both schemas and builds a deviceQuery for each', async () => {
    const j = await tools.callJson('list_virtual_device_templates', {});
    const t = j.templates as Array<Record<string, unknown>>;
    assert.equal(t.length, 3);
    const named = t.find((x) => x.id === 1)!;
    assert.equal(named.templateName, 'iPhone 17-English');
    assert.equal(named.os, 'iOS');
    assert.equal(named.screen, '1179x2556');
    assert.equal(named.deviceQuery, "@os='ios' and @emulator='true' and contains(@name,'iPhone 17-English')");
    const modelKey = t.find((x) => x.id === 2)!;
    assert.equal(modelKey.templateName, null, 'a ModelKey[...] string is not a template name');
    assert.equal(modelKey.deviceQuery, "@os='android' and @emulator='true' and @model='Samsung S25'");
  });

  it('sends no server-side sort or selector (the field names differ between platform versions)', async () => {
    await tools.callJson('list_virtual_device_templates', {});
    const q = JSON.parse(api.requests.filter((r) => r.path === '/api/v2/virtual-devices/load').at(-1)!.query.get('jsonQuery')!);
    assert.equal('sort' in q, false);
    assert.equal('select' in q, false);
  });

  it('filters by os, status and nameContains client-side', async () => {
    const ios = await tools.callJson('list_virtual_device_templates', { os: 'iOS', status: 'AVAILABLE' });
    assert.deepEqual((ios.templates as Array<{ id: number }>).map((x) => x.id).sort(), [1, 3]);
    const byName = await tools.callJson('list_virtual_device_templates', { nameContains: 'english' });
    assert.deepEqual((byName.templates as Array<{ id: number }>).map((x) => x.id), [1]);
    const byModel = await tools.callJson('list_virtual_device_templates', { nameContains: 's25' });
    assert.deepEqual((byModel.templates as Array<{ id: number }>).map((x) => x.id), [2]);
  });

  it('normalizeVirtualDevice keeps a real name when imageName is absent, and escapes apostrophes in the query', () => {
    assert.equal(normalizeVirtualDevice({ id: 9, name: 'Pixel 9-French', os: 'ANDROID', deviceModel: 'Pixel 9' }).templateName, 'Pixel 9-French');
    const quoted = normalizeVirtualDevice({ id: 10, imageName: "Joe's Pixel", os: 'ANDROID', deviceModel: "O'Brien 9" });
    assert.equal(quoted.deviceQuery, "@os='android' and @emulator='true' and contains(@name,'Joe\\'s Pixel')");
    assert.equal(normalizeVirtualDevice({ id: 11, name: 'ModelKey[x]', os: 'IOS', deviceModel: "O'Brien 9" }).deviceQuery, "@os='ios' and @emulator='true' and @model='O\\'Brien 9'");
  });

  it('templates that share a model get @version; a unique one is unchanged', () => {
    const t = [
      normalizeVirtualDevice({ id: 1, name: 'ModelKey[a]', os: 'ANDROID', deviceModel: 'pixel_4', osVersion: '13' }),
      normalizeVirtualDevice({ id: 2, name: 'ModelKey[b]', os: 'ANDROID', deviceModel: 'pixel_4', osVersion: '12' }),
      normalizeVirtualDevice({ id: 3, name: 'ModelKey[c]', os: 'ANDROID', deviceModel: 'pixel_7', osVersion: '14' }),
    ];
    const out = disambiguateByVersion(t);
    assert.equal(out[0].deviceQuery, "@os='android' and @emulator='true' and @model='pixel_4' and @version='13'");
    assert.equal(out[1].deviceQuery, "@os='android' and @emulator='true' and @model='pixel_4' and @version='12'");
    assert.equal(out[2].deviceQuery, "@os='android' and @emulator='true' and @model='pixel_7'");
    assert.ok(out.every((x) => !x.ambiguousQuery), 'every query is unique — nothing flagged');
  });

  it('flags a query that still matches another template (no osVersion, or same model + version)', () => {
    const t = [
      normalizeVirtualDevice({ id: 1, name: 'ModelKey[a]', os: 'ANDROID', deviceModel: 'pixel_4', osVersion: '13' }),
      normalizeVirtualDevice({ id: 2, name: 'ModelKey[b]', os: 'ANDROID', deviceModel: 'pixel_4' }),
      normalizeVirtualDevice({ id: 3, name: 'ModelKey[c]', os: 'ANDROID', deviceModel: 'pixel_6', osVersion: '14' }),
      normalizeVirtualDevice({ id: 4, name: 'ModelKey[d]', os: 'ANDROID', deviceModel: 'pixel_6', osVersion: '14' }),
    ];
    const out = disambiguateByVersion(t);
    assert.equal(out[0].ambiguousQuery, undefined, 'the versioned pixel_4 query is unique');
    assert.equal(out[1].ambiguousQuery, true);
    assert.match(out[1].queryNote!, /No OS version/);
    assert.equal(out[1].deviceQuery, "@os='android' and @emulator='true' and @model='pixel_4'");
    assert.equal(out[2].ambiguousQuery, true);
    assert.equal(out[3].ambiguousQuery, true);
    assert.match(out[2].queryNote!, /same model and OS version/);
  });

  it('flags a template whose name is a substring of another template name on the same OS (contains(@name) matches both)', () => {
    const out = disambiguateByVersion([
      normalizeVirtualDevice({ id: 1, imageName: 'iPhone 15', os: 'IOS', deviceModel: 'iPhone 15', osVersion: '17' }),
      normalizeVirtualDevice({ id: 2, imageName: 'iPhone 15 Pro', os: 'IOS', deviceModel: 'iPhone 15 Pro', osVersion: '17' }),
      normalizeVirtualDevice({ id: 3, imageName: 'iPhone 15', os: 'ANDROID', deviceModel: 'x', osVersion: '14' }),
    ]);
    assert.equal(out[0].ambiguousQuery, true);
    assert.match(out[0].queryNote!, /"iPhone 15 Pro"/);
    assert.equal(out[1].ambiguousQuery, undefined, 'the longer name is matched only by its own query');
    assert.equal(out[2].ambiguousQuery, undefined, 'another OS is a different query');
  });

  it('stops paging when a page brings no new ids (a platform that ignores skip)', async () => {
    ignoreSkip = true;
    api.requests.length = 0;
    try {
      const j = await tools.callJson('list_virtual_device_templates', { maxResults: 500 });
      assert.equal(j.total, 500, 'the 500 rows are returned once, not MAX_PAGES times');
      assert.equal(api.requests.filter((r) => r.path === '/api/v2/virtual-devices/load').length, 2, 'one page, one duplicate page, then stop');
    } finally {
      ignoreSkip = false;
    }
  });
});

describe('list_devices with an emulator query', () => {
  it('explains that idle templates are not devices when nothing is found', async () => {
    const j = await tools.callJson('list_devices', { query: "@os='android' and @emulator='true'" });
    assert.match(String(j.note), /list_virtual_device_templates/);
    const plain = await tools.callJson('list_devices', { query: "@os='android'" });
    assert.equal('note' in plain, false);
  });
});

describe('find_available_device skips devices marked do-not-use', () => {
  afterAll(() => { devicesFixture = []; });

  it('passes over a tagged device and a device whose name says so, and reports how many were skipped', async () => {
    devicesFixture = [{ id: 1, deviceName: 'iPad A', deviceOs: 'iOS', osVersion: '17.0', manufacturer: 'Apple', model: 'iPhone', modelName: 'iPhone', tags: ['Team_X', 'DoNotTake'], displayStatus: 'Available', region: 'US1', agentName: 'a', bluetooth: null }, { id: 2, deviceName: 'iPhone DO NOT USE', deviceOs: 'iOS', osVersion: '17.0', manufacturer: 'Apple', model: 'iPhone', modelName: 'iPhone', tags: [], displayStatus: 'Available', region: 'US1', agentName: 'a', bluetooth: null }, { id: 3, udid: 'LAB01SER9X', deviceName: 'iPhone C', deviceOs: 'iOS', osVersion: '17.0', manufacturer: 'Apple', model: 'iPhone', modelName: 'iPhone', tags: ['POC'], displayStatus: 'Available', region: 'US1', agentName: 'a', bluetooth: null }];
    const j = await tools.callJson('find_available_device', { os: 'iOS', preferRegions: [] });
    assert.equal((j.device as { id: number }).id, 3);
    assert.equal((j.device as { serialNumber: string }).serialNumber, 'LAB01SER9X', 'the serial a crawl pins with @serialnumber');
    assert.equal(j.skippedDoNotUse, 2);
  });

  it('falls back to a do-not-use device only when nothing else is free, with a warning', async () => {
    devicesFixture = [{ id: 1, deviceName: 'iPhone A', deviceOs: 'iOS', osVersion: '17.0', manufacturer: 'Apple', model: 'iPhone', modelName: 'iPhone', tags: ['DONTTAKE'], displayStatus: 'Available', region: 'US1', agentName: 'a', bluetooth: null }];
    const j = await tools.callJson('find_available_device', { os: 'iOS', preferRegions: [] });
    assert.equal((j.device as { id: number }).id, 1);
    assert.match(String(j.doNotUseWarning), /set aside by another team/);
  });

  it('an OCCUPIED tag is a do-not-use mark too', async () => {
    devicesFixture = [{ id: 1, deviceName: 'Galaxy A', deviceOs: 'Android', osVersion: '9.0', manufacturer: 'Samsung', model: 'A8', modelName: 'A8', tags: ['OCCUPIED', 'INTERNAL_TESTING'], displayStatus: 'Available', region: 'US1', agentName: 'a', bluetooth: null }, { id: 2, deviceName: 'Galaxy B', deviceOs: 'Android', osVersion: '12.0', manufacturer: 'Samsung', model: 'S20', modelName: 'S20', tags: [], displayStatus: 'Available', region: 'US1', agentName: 'a', bluetooth: null }];
    const j = await tools.callJson('find_available_device', { os: 'Android', preferRegions: [] });
    assert.equal((j.device as { id: number }).id, 2);
    assert.equal(j.skippedDoNotUse, 1);
  });

  it('skips a phone the lab monitor flagged ("acknowledged…" name) and counts it apart', async () => {
    const base = { deviceOs: 'Android', osVersion: '14.0', manufacturer: 'Samsung', model: 'S23', modelName: 'S23', displayStatus: 'Available', region: 'US1', agentName: 'a', bluetooth: null };
    devicesFixture = [{ id: 1, deviceName: 'acknowledged - Galaxy S23', tags: [], ...base }, { id: 2, deviceName: 'Galaxy S23 DoNotTake', tags: [], ...base }, { id: 3, deviceName: 'Galaxy S23', tags: [], ...base }];
    const j = await tools.callJson('find_available_device', { os: 'Android', preferRegions: [] });
    assert.equal((j.device as { id: number }).id, 3);
    assert.equal(j.skippedLabFlagged, 1);
    assert.equal(j.skippedDoNotUse, 1);
  });

  it('with only skipped phones free, a set-aside phone comes before a flagged one; a flagged one is named as such', async () => {
    const base = { deviceOs: 'Android', osVersion: '14.0', manufacturer: 'Samsung', model: 'S23', modelName: 'S23', displayStatus: 'Available', agentName: 'a', bluetooth: null };
    // The flagged phone is in the preferred region; the set-aside one is not, and still wins.
    devicesFixture = [{ id: 1, deviceName: 'Acknowledged Galaxy', tags: [], region: 'US1', ...base }, { id: 2, deviceName: 'Galaxy', tags: ['DoNotTake'], region: 'EU1', ...base }];
    let j = await tools.callJson('find_available_device', { os: 'Android', preferRegions: ['US1'] });
    assert.equal((j.device as { id: number }).id, 2);
    assert.match(String(j.doNotUseWarning), /set aside by another team/);
    devicesFixture = [devicesFixture[0]];
    j = await tools.callJson('find_available_device', { os: 'Android', preferRegions: [] });
    assert.equal((j.device as { id: number }).id, 1);
    assert.equal(j.labFlagged, true);
    assert.match(String(j.doNotUseWarning), /monitor flagged it as possibly faulty/);
  });

  it('a name that only contains "acknowledged" later is not flagged', async () => {
    devicesFixture = [{ id: 1, deviceName: 'Galaxy acknowledged', deviceOs: 'Android', osVersion: '14.0', manufacturer: 'Samsung', model: 'S23', modelName: 'S23', tags: [], displayStatus: 'Available', region: 'US1', agentName: 'a', bluetooth: null }];
    const j = await tools.callJson('find_available_device', { os: 'Android', preferRegions: [] });
    assert.equal(j.skippedLabFlagged, undefined);
    assert.equal(j.doNotUseWarning, undefined);
  });

  it('includeDoNotUse: true considers them like any other device', async () => {
    devicesFixture = [{ id: 1, deviceName: 'iPad A', deviceOs: 'iOS', osVersion: '17.0', manufacturer: 'Apple', model: 'iPhone', modelName: 'iPhone', tags: ['DoNotTake'], displayStatus: 'Available', region: 'US1', agentName: 'a', bluetooth: null }, { id: 3, deviceName: 'iPhone C', deviceOs: 'iOS', osVersion: '17.0', manufacturer: 'Apple', model: 'iPhone', modelName: 'iPhone', tags: [], displayStatus: 'Available', region: 'US1', agentName: 'a', bluetooth: null }];
    const j = await tools.callJson('find_available_device', { os: 'iOS', preferRegions: [], includeDoNotUse: true });
    assert.equal((j.device as { id: number }).id, 1);
    assert.equal(j.skippedDoNotUse, undefined);
  });
});

describe('find_available_device for a build with a known minimum Android', () => {
  const phone = (id: number, osVersion: string) => ({ id, udid: `SER${id}`, deviceName: `Phone ${id}`, deviceOs: 'Android', osVersion, manufacturer: 'Acme', model: 'P', modelName: 'P', tags: [], displayStatus: 'Available', region: 'US1', agentName: 'a', bluetooth: null });
  afterAll(() => { devicesFixture = []; clearMinSdkMemoryForTests(); });

  it('the JSON answer says how to pin the device', async () => {
    devicesFixture = [phone(1, '14.0')];
    const j = await tools.callJson('find_available_device', { os: 'Android', preferRegions: [] });
    assert.equal((j.device as { pinQuery: string }).pinQuery, "@serialnumber='SER1'");
  });

  it('applicationId leaves out devices below what a failed install showed, and says so; an unknown build changes nothing', async () => {
    devicesFixture = [phone(1, '14.0'), phone(2, '15.0')];
    const before = await tools.callJson('find_available_device', { os: 'Android', preferRegions: [], applicationId: 77 });
    assert.equal((before.device as { id: number }).id, 1);
    assert.equal(before.minOsNote, undefined);
    // The failed install of build 77 on this cloud: needs SDK 35 (Android 15).
    rememberMinSdk(api.baseUrl, 77, 35, { packageName: 'com.example.shop' });
    const j = await tools.callJson('find_available_device', { os: 'Android', preferRegions: [], applicationId: 77 });
    assert.equal((j.device as { id: number }).id, 2);
    assert.equal(j.alternativesAvailable, 0);
    assert.match(String(j.minOsNote), /this build needs Android 15 \(SDK 35\) or newer \(learned from a failed install on \d{4}-\d\d-\d\d\)/);
    // Another build of the same cloud is not affected.
    assert.equal(((await tools.callJson('find_available_device', { os: 'Android', preferRegions: [], applicationId: 78 })).device as { id: number }).id, 1);
    devicesFixture = [phone(1, '14.0')];
    const none = await tools.callJson('find_available_device', { os: 'Android', preferRegions: [], applicationId: 77 });
    assert.equal(none.found, false);
    assert.match(String(none.minOsNote), /Android 15/);
  });
});

describe('release_orphaned_sessions — a device running a test is busy, not orphaned', () => {
  afterAll(() => { devicesFixture = []; runningFixture = []; });
  const LONG = (id: string, name: string) => ({ id, deviceName: name, deviceOs: 'Android', osVersion: '13.0', displayStatus: 'In Use', statusAgeInMinutes: '3090', currentUser: 'ci', agentName: 'a', agentIp: '1', tags: [] });

  it('lists a long-"In Use" device with a running test as busy and never offers it for release', async () => {
    devicesFixture = [LONG('1', 'Vivo CI'), LONG('2', 'Pixel Forgotten')];
    runningFixture = [{ id: 7, name: 'ci test', status: 'RUNNING', deviceName: 'Vivo CI', startedAt: Date.now() - 120_000 }];
    const r = await tools.call('release_orphaned_sessions', { maxAgeHours: 4 });
    assert.match(r.text, /Devices that would be released:\n {2}• Pixel Forgotten/);
    assert.match(r.text, /Busy, NOT orphaned[\s\S]*Vivo CI/);
    assert.doesNotMatch(r.text.split('Busy, NOT orphaned')[0], /Vivo CI/);
  });

  it('matches by device ID: of two devices with the same name, only the one running a test is busy', async () => {
    devicesFixture = [{ ...LONG('11', 'Galaxy S22'), udid: 'UDID-11' }, { ...LONG('12', 'Galaxy S22'), udid: 'UDID-12' }];
    // Live record shape: deviceId is the device record's id, deviceUid its serial.
    runningFixture = [{ id: 8, name: 'ci', status: 'RUNNING', deviceName: 'Galaxy S22', deviceId: 11, deviceUid: 'UDID-11', startedAt: Date.now() - 60_000 }];
    const j = await tools.callJson('release_orphaned_sessions', { maxAgeHours: 4, confirmDeletion: true });
    assert.deepEqual((j.busy as Array<{ id: string }>).map((b) => b.id), ['11']);
    assert.deepEqual((j.results as Array<{ id: string }>).map((x) => x.id), ['12'], 'only the real orphan is released');
  });

  it('falls back to the serial when a running record has no deviceId', async () => {
    devicesFixture = [{ ...LONG('21', 'Pixel A'), udid: 'SER-21' }, { ...LONG('22', 'Pixel B'), udid: 'SER-22' }];
    runningFixture = [{ id: 9, name: 'ci', status: 'RUNNING', deviceName: 'renamed', deviceUid: 'SER-22', startedAt: Date.now() }];
    const r = await tools.call('release_orphaned_sessions', { maxAgeHours: 4 });
    assert.match(r.text, /Devices that would be released:\n {2}• Pixel A/);
    assert.match(r.text, /Busy, NOT orphaned[\s\S]*Pixel B/);
  });

  it('a device reserved right now, or held by a user with a live manual session, is busy, not orphaned', async () => {
    const now = Date.now();
    devicesFixture = [{ ...LONG('31', 'Reserved Phone'), udid: 'R-31' }, { ...LONG('32', 'Manual Phone'), udid: 'R-32', currentUser: 'tester' }, LONG('33', 'Forgotten Phone')];
    runningFixture = [];
    reservationsFixture = [{ reservationId: 1, deviceID: 31, deviceUid: 'R-31', username: 'ana', project: 'Default', reservationStart: new Date(now - 3_600_000).toISOString(), reservationEnd: new Date(now + 3_600_000).toISOString() }];
    sessionsFixture = [{ sessionID: '', id: 5, name: 'web', username: 'tester', productName: 'Manual For Web', lastAliveTime: now - 60_000 }];
    try {
      const r = await tools.call('release_orphaned_sessions', { maxAgeHours: 4, dryRun: true });
      assert.match(r.text, /Devices that would be released:\n {2}• Forgotten Phone/);
      const released = r.text.split('Busy, NOT orphaned')[0];
      assert.doesNotMatch(released, /Reserved Phone|Manual Phone/);
      assert.match(r.text, /Reserved Phone .* reserved by ana until/);
      assert.match(r.text, /Manual Phone .* tester has a live Manual For Web session/);
      assert.match(r.text, /dryRun is set: to release, call again WITHOUT dryRun and with confirmDeletion: true/);
    } finally { reservationsFixture = []; sessionsFixture = []; }
  });

  it('warns when the running-test list cannot be read, and still previews', async () => {
    devicesFixture = [LONG('2', 'Pixel Forgotten')];
    runningFixture = 'fail';
    const r = await tools.call('release_orphaned_sessions', { maxAgeHours: 4 });
    assert.match(r.text, /Pixel Forgotten/);
    assert.match(r.text, /Could not read the running-test list/);
  });
});

describe('get_device_health_summary — the status buckets add up to the total', () => {
  afterAll(() => { devicesFixture = []; });
  it('counts In Use and other statuses (Error, Unauthorized) explicitly', async () => {
    const d = (id: string, status: string) => ({ id, deviceName: `D${id}`, deviceOs: 'Android', osVersion: '13.0', displayStatus: status, statusAgeInMinutes: '5', agentName: 'a', agentIp: '1', tags: [] });
    devicesFixture = [d('1', 'Available'), d('2', 'Offline'), d('3', 'In Use'), d('4', 'Error'), d('5', 'Unauthorized'), d('6', 'Reserved')];
    const j = await tools.callJson('get_device_health_summary', {});
    assert.equal(j.available, 1); assert.equal(j.offline, 1); assert.equal(j.reserved, 1); assert.equal(j.inUse, 1); assert.equal(j.other, 2);
    assert.equal((j.available as number) + (j.offline as number) + (j.reserved as number) + (j.inUse as number) + (j.other as number), j.analyzed);
    assert.deepEqual(j.byStatus, { Available: 1, Offline: 1, 'In Use': 1, Error: 1, Unauthorized: 1, Reserved: 1 });
    const h = await tools.call('get_device_health_summary', { outputFormat: 'human' });
    assert.match(h.text, /In Use: +1/);
    assert.match(h.text, /Other: +2 \(error 1, unauthorized 1\)/);
  });
});

/**
 * device_maintenance, as the platform answers (Cloud Admin): install-certs takes multipart field `file`;
 * UIAutomator?disable=true makes session starts fail until disable=false; the cleanup route takes the UDID and the
 * device shows "Cleanup" for ~15 s. Project roles get 403 on all three.
 */
describe('device_maintenance', () => {
  const PEM = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ\n-----END CERTIFICATE-----';
  let certs: string[] = [];
  let statuses: string[] = [];
  let os = 'Android';
  const udid = 'LAB-01-UDID';
  beforeAll(() => {
    process.env.DEVICE_CLEANUP_WATCH_MS = '600';
    extraHandler = (req) => {
      if (req.path === '/api/v1/devices/42' && req.method === 'GET') {
        const status = statuses.length > 1 ? statuses.shift()! : (statuses[0] ?? 'Available');
        return { status: 'SUCCESS', data: { id: '42', deviceName: 'Pixel Test', deviceOs: os, udid, displayStatus: status, currentUser: 'None' }, code: 'OK' };
      }
      if (req.path === '/api/v1/devices/42/cacerts') return { status: 'SUCCESS', data: certs, code: 'OK' };
      if (req.path === '/api/v1/devices/42/install-certs') {
        if (!/name="file"; filename="[^"]+\.crt"/.test(req.raw)) return reply(400, { status: 'ERROR', message: 'no file' });
        certs = [...certs, 'Test CA', 'Test CA'];
        return { status: 'SUCCESS', code: 'OK' };
      }
      if (req.path === '/api/v1/devices/42/UIAutomator') return { status: 'SUCCESS', code: 'OK' };
      if (req.path === `/api/v1/devices/${udid}/cleanup`) { statuses = ['Cleanup', 'Cleanup', 'Available']; return { status: 'SUCCESS', code: 'OK' }; }
      return undefined;
    };
  });
  afterAll(() => { extraHandler = null; delete process.env.DEVICE_CLEANUP_WATCH_MS; });
  const posts = () => api.requests.filter((r) => r.method === 'POST').map((r) => r.url);

  it('previews every change and sends nothing without confirmChange', async () => {
    api.requests.length = 0;
    for (const action of ['install_ca_certificate', 'disable_uiautomator', 'start_cleanup']) {
      const r = await tools.call('device_maintenance', { deviceId: '42', action, certificatePem: action === 'install_ca_certificate' ? PEM : undefined });
      assert.notEqual(r.res.isError, true, r.text);
      assert.match(r.text, /Safety guard triggered\. No change was made/);
      assert.doesNotMatch(r.text, /used by None/, 'the platform writes None for a free device');
    }
    assert.deepEqual(posts(), []);
  });

  it('installs a certificate as multipart field "file" and names what is new on the device', async () => {
    certs = ['System CA'];
    const r = await tools.call('device_maintenance', { deviceId: '42', action: 'install_ca_certificate', certificatePem: PEM, confirmChange: true });
    assert.notEqual(r.res.isError, true, r.text);
    assert.match(r.text, /installed on Pixel Test/);
    assert.match(r.text, /New on the device: Test CA\./, 'listed twice by the platform, named once');
    assert.match(r.text, /removes every user-installed certificate/);
  });

  it('refuses a private key, a non-certificate and an iOS device', () => {
    assert.match((readCertificate(undefined, `-----BEGIN PRIVATE KEY-----
abc
-----END PRIVATE KEY-----
${PEM}`) as { error: string }).error, /PRIVATE KEY/);
    assert.match((readCertificate(undefined, 'hello') as { error: string }).error, /not a certificate/);
    assert.match((readCertificate(undefined, undefined) as { error: string }).error, /exactly one/);
    const dir = mkdtempSync(join(tmpdir(), 'cert-'));
    writeFileSync(join(dir, 'proxy.pem'), PEM);
    assert.equal((readCertificate(join(dir, 'proxy.pem'), undefined) as { fileName: string }).fileName, 'proxy.pem');
  });

  it('install and UIAutomator are Android only', async () => {
    os = 'iOS';
    try {
      const r = await tools.call('device_maintenance', { deviceId: '42', action: 'disable_uiautomator', confirmChange: true });
      assert.equal(r.res.isError, true);
      assert.match(r.text, /Android devices only/);
    } finally { os = 'Android'; }
  });

  it('UIAutomator: disable sends disable=true and says how to give it back; enable needs no confirmation', async () => {
    api.requests.length = 0;
    const off = await tools.call('device_maintenance', { deviceId: '42', action: 'disable_uiautomator', confirmChange: true });
    assert.match(off.text, /enable_uiautomator/);
    const on = await tools.call('device_maintenance', { deviceId: '42', action: 'enable_uiautomator' });
    assert.match(on.text, /back with the platform/);
    assert.deepEqual(posts(), ['/api/v1/devices/42/UIAutomator?disable=true', '/api/v1/devices/42/UIAutomator?disable=false']);
  });

  it('cleanup is started by UDID and the status change is reported', async () => {
    statuses = ['Available'];
    const r = await tools.call('device_maintenance', { deviceId: '42', action: 'start_cleanup', confirmChange: true });
    assert.notEqual(r.res.isError, true, r.text);
    assert.ok(posts().includes(`/api/v1/devices/${udid}/cleanup`));
    assert.match(r.text, /Available \(0 s\) → Cleanup .* → Available/);
    assert.match(r.text, /cleanup ran and the device is back/);
  });
});
