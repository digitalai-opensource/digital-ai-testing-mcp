/**
 * find_unhealthy_devices — the pure analysis (src/utils/device-health.ts) and the handler against a stub API.
 * Source of the idea: dai-continuous-testing/ddm_concept. the same day: 622 runs in
 * 72 h analysed in ~6 s; the reporter's device.serialNumber equals the device record's udid; tagging applied and removed;
 * the platform rejects tags with characters other than letters, digits and underscores.
 */
import { describe, it, beforeAll, afterAll, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { analyzeDeviceHealth, type RunRecord } from '../src/utils/device-health.js';
import { registerHealthTools } from '../src/tools/health-tools.js';
import { startStubApi, connectTools, accountInfo, type StubApi, type ToolClient } from './helpers/offline.js';

const NOW = Date.now();
const run = (serial: string | null, name: string, status: string, minutesAgo: number, extra: Partial<RunRecord> = {}): RunRecord => ({
  serial, name, status, start_time: new Date(NOW - minutesAgo * 60_000).toISOString(),
  deviceName: serial ? `Device ${serial}` : null, deviceOs: 'Android', cause: null, errorCategory: null, ...extra,
});

describe('analyzeDeviceHealth', () => {
  const records = [
    // BAD: fails login (which passes on GOOD) three times, once on infrastructure
    run('BAD', 'login', 'Failed', 1, { cause: 'no such element', errorCategory: 'assertion' }),
    run('BAD', 'login', 'Failed', 2, { cause: 'no such element', errorCategory: 'assertion' }),
    run('BAD', 'checkout', 'Error', 3, { cause: 'Could not find a connected Android device', errorCategory: 'device' }),
    run('BAD', 'search', 'Passed', 4),
    run('GOOD', 'login', 'Passed', 5),
    run('GOOD', 'checkout', 'Passed', 6),
    run('GOOD', 'search', 'Failed', 7, { cause: 'timeout', errorCategory: 'script' }),
    run('FEW', 'login', 'Failed', 8, { errorCategory: 'assertion' }),
    run(null, 'web smoke', 'Failed', 9),
  ];
  const { devices, baselineFailRatio, runsWithoutDevice } = analyzeDeviceHealth(records, { minRuns: 3, failRatioThreshold: 0.5 });
  const bad = devices.find((d) => d.serial === 'BAD')!;

  it('computes ratio, infrastructure share, categories and top causes per device', () => {
    assert.equal(bad.runs, 4);
    assert.equal(bad.failures, 3);
    assert.equal(bad.failRatio, 0.75);
    assert.equal(bad.infraShare, 0.333);
    assert.deepEqual(bad.categories, { assertion: 2, device: 1 });
    assert.deepEqual(bad.topCauses[0], { cause: 'no such element', count: 2 });
  });

  it('names tests that fail here but pass on another device', () => {
    assert.deepEqual(bad.failsOnlyHere.sort(), ['checkout', 'login']);
  });

  it('flags by ratio (with enough runs) and lists flagged devices first', () => {
    assert.equal(devices[0].serial, 'BAD');
    assert.equal(bad.flagged, true);
    assert.match(bad.reasons.join(' '), /fail ratio 75%/);
    assert.equal(devices.find((d) => d.serial === 'GOOD')!.flagged, false, '1 of 3 is under the threshold');
    const few = devices.find((d) => d.serial === 'FEW')!;
    assert.equal(few.failRatio, 1);
    assert.equal(few.flagged, false, 'one run is not enough evidence');
  });

  it('an unflagged device with fails-only-here tests says why', () => {
    const few = devices.find((d) => d.serial === 'FEW')!;
    assert.deepEqual(few.failsOnlyHere, ['login']);
    assert.match(few.notFlaggedBecause!, /1 run\(s\).*minRuns/);
    const oneFailure = analyzeDeviceHealth([
      run('X', 'login', 'Failed', 1), run('X', 'a', 'Passed', 2), run('X', 'b', 'Passed', 3), run('Y', 'login', 'Passed', 4),
    ], { minRuns: 3, failRatioThreshold: 0.9 }).devices.find((d) => d.serial === 'X')!;
    assert.equal(oneFailure.flagged, false);
    assert.match(oneFailure.notFlaggedBecause!, /only 1 failure.*at least 2 failures/);
    assert.equal(bad.notFlaggedBecause, undefined, 'flagged devices carry no such note');
  });

  it('a flaky test that passes and fails on every device flags none of them', () => {
    const flaky = ['A', 'B'].flatMap((s) => [run(s, 'flaky', 'Passed', 1), run(s, 'flaky', 'Failed', 2), run(s, 'ok', 'Passed', 3)]);
    const out = analyzeDeviceHealth(flaky, { minRuns: 3, failRatioThreshold: 0.5 });
    for (const d of out.devices) {
      assert.deepEqual(d.failsOnlyHere, [], d.serial);
      assert.equal(d.flagged, false, d.serial);
    }
  });

  it('a high fail ratio made of app or test failures does not flag the device', () => {
    const refused = 'Failed to install application: INSTALL_FAILED_OLDER_SDK: Requires newer sdk version #35 (current version is #33)';
    const out = analyzeDeviceHealth([
      // APP: 10 of 12 failed, every failure the app's (a build the phone's Android cannot take).
      ...Array.from({ length: 10 }, (_, i) => run('APP', `install ${i}`, 'Failed', i + 1, { cause: refused, errorCategory: 'application' })),
      run('APP', 'other a', 'Passed', 20), run('APP', 'other b', 'Passed', 21),
      // MIXED: same ratio, but 2 of 10 failures are the device's: a material share, still flagged.
      ...Array.from({ length: 8 }, (_, i) => run('MIXED', `check ${i}`, 'Failed', i + 1, { cause: 'expected 1 but was 2', errorCategory: 'assertion' })),
      ...Array.from({ length: 2 }, (_, i) => run('MIXED', `lost ${i}`, 'Error', i + 1, { cause: 'device disconnected', errorCategory: 'device' })),
      run('MIXED', 'other a', 'Passed', 20), run('MIXED', 'other b', 'Passed', 21),
      // ONE: over the threshold with a single run, and no test of it passed elsewhere.
      run('ONE', 'solo', 'Failed', 1, { errorCategory: 'device' }),
    ], { minRuns: 3, failRatioThreshold: 0.5 }).devices;
    const app = out.find((d) => d.serial === 'APP')!;
    assert.equal(app.flagged, false);
    assert.deepEqual(app.reasons, []);
    assert.equal(app.infraShare, 0);
    assert.match(app.notFlaggedBecause!, /fail ratio 83% is over the threshold, but 10 of 10 failures are classified application . assertion . script/);
    assert.match(app.topCauses[0].cause, /current version is #33/, 'a real sample of the cause, not the group key');
    const mixed = out.find((d) => d.serial === 'MIXED')!;
    assert.equal(mixed.flagged, true);
    assert.match(mixed.reasons.join(' '), /fail ratio 83%/);
    assert.match(out.find((d) => d.serial === 'ONE')!.notFlaggedBecause!, /only 1 run\(s\): the fail ratio counts from 3 runs/);
  });

  it('quotes each top cause short', () => {
    const long = `Cannot start the application. Original error: ${'the element was not found on the screen '.repeat(12)}`;
    const d = analyzeDeviceHealth([run('L', 'a', 'Failed', 1, { cause: long }), run('L', 'b', 'Failed', 2, { cause: long }), run('L', 'c', 'Failed', 3, { cause: long })],
      { minRuns: 3, failRatioThreshold: 0.5 }).devices[0];
    assert.equal(d.topCauses[0].count, 3);
    assert.ok(d.topCauses[0].cause.length <= 121, `${d.topCauses[0].cause.length} characters`);
    assert.match(d.topCauses[0].cause, /^the element was not found.*…$/);
  });

  it('skips runs without a device and reports the baseline over device runs', () => {
    assert.equal(runsWithoutDevice, 1);
    assert.equal(baselineFailRatio, 0.625); // 5 of the 8 device runs
  });
});

describe('find_unhealthy_devices handler', () => {
  let api: StubApi;
  let tools: ToolClient;
  const ROWS = [
    ...[1, 2, 3].map((m) => ({ name: 'login', status: 'Failed', start_time: new Date(NOW - m * 60_000).toISOString(), 'device.serialNumber': 'ABC123', 'device.name': 'Pixel', cause: 'no such element', errorCategory: 'assertion' })),
    { name: 'login', status: 'Passed', start_time: new Date(NOW - 4 * 60_000).toISOString(), 'device.serialNumber': 'XYZ', 'device.name': 'Galaxy' },
    // Outside a 24 h window — must not be counted, and the scan stops at it (sorted data).
    { name: 'login', status: 'Failed', start_time: new Date(NOW - 48 * 3600_000).toISOString(), 'device.serialNumber': 'XYZ' },
  ];

  beforeAll(async () => {
    api = await startStubApi((req) => {
      if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default');
      if (req.path === '/reporter/api/tests/list') return { count: null, data: (req.json.page ?? 1) === 1 ? ROWS : [] };
      if (req.path === '/api/v1/devices') return { status: 'SUCCESS', data: [{ id: '77', udid: 'abc123', deviceName: 'Pixel', displayStatus: 'Available', region: 'US1', tags: [] }], code: 'OK' };
      if (req.method === 'PUT' && req.path === '/api/v1/devices/77/tags/dirty') return { status: 'SUCCESS' };
      return undefined;
    });
    tools = await connectTools(registerHealthTools);
  });
  afterAll(async () => { await tools.close(); await api.close(); });
  beforeEach(() => { api.requests.length = 0; });

  it('flags the device, maps its serial to the device record, and respects the window', async () => {
    const j = await tools.callJson('find_unhealthy_devices', {});
    assert.equal(j.runsAnalysed, 4);
    const d = (j.devices as Array<Record<string, unknown>>)[0];
    assert.equal(d.serial, 'ABC123');
    assert.equal(d.flagged, true);
    assert.equal(d.deviceId, '77', 'serial matched case-insensitively to udid');
    assert.equal(d.status, 'Available');
    assert.deepEqual(d.failsOnlyHere, ['login']);
    const listCall = api.requests.find((r) => r.path === '/reporter/api/tests/list')!.json;
    assert.deepEqual(listCall.keys, ['device.serialNumber', 'device.name', 'device.os', 'cause', 'errorCategory']);
  });

  it('says how many devices there are and whether the list was cut', async () => {
    const all = await tools.callJson('find_unhealthy_devices', {});
    assert.equal(all.devicesTotal, 2);
    assert.equal(all.truncated, false);
    const cut = await tools.callJson('find_unhealthy_devices', { maxResults: 1 });
    assert.equal((cut.devices as unknown[]).length, 1);
    assert.equal(cut.devicesTotal, 2);
    assert.equal(cut.truncated, true);
    const text = await tools.call('find_unhealthy_devices', { maxResults: 1, outputFormat: 'human' });
    assert.match(text.text, /1 of 2 devices shown \(maxResults\)/);
  });

  it('tag alone previews and changes nothing', async () => {
    const j = await tools.callJson('find_unhealthy_devices', { tag: 'dirty' });
    const tagging = j.tagging as { applied: boolean; note: string };
    assert.equal(tagging.applied, false);
    assert.match(tagging.note, /would be tagged "dirty" \(ABC123\)/);
    assert.equal(api.requests.some((r) => r.method === 'PUT'), false);
  });

  it('tag + confirmTagging tags the flagged devices', async () => {
    const j = await tools.callJson('find_unhealthy_devices', { tag: 'dirty', confirmTagging: true });
    const tagging = j.tagging as { applied: boolean; results: Array<{ ok: boolean }> };
    assert.equal(tagging.applied, true);
    assert.deepEqual(tagging.results.map((r) => r.ok), [true]);
    assert.ok(api.requests.some((r) => r.method === 'PUT' && r.path === '/api/v1/devices/77/tags/dirty'));
  });

  it('rejects a tag the platform would refuse', async () => {
    const { res, text } = await tools.call('find_unhealthy_devices', { tag: 'mcp-verify' });
    assert.equal(res.isError, true);
    assert.match(text, /letters, digits and underscores/);
  });
});

describe('get_license_utilization', () => {
  let api: StubApi;
  let tools: ToolClient;
  beforeAll(async () => {
    const device = (id: number, displayStatus: string) => ({ id, udid: `U${id}`, deviceName: `D${id}`, deviceOs: 'Android', displayStatus, currentStatus: 'online' });
    api = await startStubApi((req) => {
      if (req.path === '/api/v2/license') return { dedicatedDevices: 10, sharedDevices: 0, virtualDevices: 0, browsers: 5 };
      if (req.path === '/api/v2/sessions') return [];
      if (req.path === '/api/v1/devices') {
        return { status: 'SUCCESS', code: 'OK', data: [device(1, 'Available'), device(2, 'Available'), device(3, 'In Use'), device(4, 'Offline'), device(5, 'Offline'), device(6, 'Error'), device(7, 'Unauthorized')] };
      }
      return undefined;
    });
    tools = await connectTools(registerHealthTools);
  });
  afterAll(async () => { await tools.close(); await api.close(); });

  it('puts every device in one bucket: offline is Offline only, and the rest is named', async () => {
    const j = await tools.callJson('get_license_utilization', {});
    const d = j.devices as Record<string, unknown>;
    assert.equal(d.total, 7);
    assert.equal(d.inUse, 1);
    assert.equal(d.available, 2);
    assert.equal(d.offline, 2, 'Error devices are not counted as offline (they were: 31 against 26 in the health summary)');
    assert.equal(d.other, 2);
    assert.deepEqual(d.otherByStatus, { Error: 1, Unauthorized: 1 });
    assert.equal((d.inUse as number) + (d.available as number) + (d.offline as number) + (d.other as number), d.total);
  });

  it('the text answer shows the same buckets: Offline alone, and the other statuses by name', async () => {
    const r = await tools.call('get_license_utilization', { outputFormat: 'human' });
    assert.match(r.text, /Offline:\s+2\n/);
    assert.match(r.text, /Other:\s+2 \(Error 1, Unauthorized 1\)/);
    assert.doesNotMatch(r.text, /Offline \/ Error/, 'the Offline line no longer holds Error devices');
  });
});
