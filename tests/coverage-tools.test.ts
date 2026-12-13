/**
 * Coverage tool handlers against a stub API.
 *  - get_regional_test_coverage counts Offline and Error apart (it once added Error devices to "offline")
 *  - get_device_coverage_summary names the untested models even when its model list is cut to 20
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { registerCoverageTools } from '../src/tools/coverage-tools.js';
import { startStubApi, connectTools, type StubApi, type ToolClient } from './helpers/offline.js';

// 25 tested models with 2 devices each, plus one untested model with a single device (so it is never in the top 20).
const devices = [
  ...Array.from({ length: 50 }, (_, i) => ({
    id: i, deviceOs: i % 2 ? 'iOS' : 'Android', model: `Model ${Math.floor(i / 2)}`, manufacturer: 'Acme', region: 'US1',
    displayStatus: i < 3 ? 'Offline' : i < 5 ? 'Error' : i < 8 ? 'In Use' : 'Available',
  })),
  { id: 99, deviceOs: 'Android', model: 'Lonely Phone', manufacturer: 'Acme', region: 'US1', displayStatus: 'Available' },
];

let api: StubApi;
let tools: ToolClient;
beforeAll(async () => {
  api = await startStubApi((req) => {
    if (req.path === '/api/v1/devices') return { status: 'SUCCESS', code: 'OK', data: devices };
    if (req.path === '/reporter/api/tests/grouped') {
      const key = (req.json.groupBy as string[])[0];
      if (key === 'device.os') return { count: 2, data: [{ 'device.os': 'Android', _count_: 1 }, { 'device.os': 'iOS', _count_: 1 }] };
      return { count: 25, data: Array.from({ length: 25 }, (_, i) => ({ 'device.model': `Model ${i}`, _count_: 1 })) };
    }
    return undefined;
  });
  tools = await connectTools(registerCoverageTools);
});
afterAll(async () => { await tools.close(); await api.close(); });

describe('get_regional_test_coverage', () => {
  it('counts Offline and Error devices apart', async () => {
    const j = await tools.callJson('get_regional_test_coverage');
    const us1 = (j.regions as Array<Record<string, number>>)[0];
    assert.equal(us1.offline, 3);
    assert.equal(us1.error, 2);
    assert.equal(us1.inUse, 3);
    const { text } = await tools.call('get_regional_test_coverage', { outputFormat: 'human' });
    assert.match(text, /Error/);
  });
});

describe('get_device_coverage_summary', () => {
  it('names the untested model although the model list is cut to 20', async () => {
    const j = await tools.callJson('get_device_coverage_summary');
    assert.equal(j.byModelTruncated, true);
    assert.equal(j.untestedModelCount, 1);
    assert.deepEqual(j.untestedModels, [{ model: 'Lonely Phone', inventoryCount: 1 }]);
    assert.ok(!(j.byModel as Array<{ model: string }>).some((m) => m.model === 'Lonely Phone'));
    const { text } = await tools.call('get_device_coverage_summary', { outputFormat: 'human' });
    assert.match(text, /no test history \(1\): Lonely Phone \(1\)/);
  });
});
