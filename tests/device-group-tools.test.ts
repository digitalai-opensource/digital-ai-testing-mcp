/**
 * Device group membership and project assignment against a stub API that answers like the platform:
 *  - a path that ends in "/" matches no route: 404 "No static resource …" (every add/remove/assign call sent one,
 *    so adding devices to a group failed on every call);
 *  - the project assignment reads deviceGroupId from the query string only (400 "Required long parameter
 *    'deviceGroupId' is not present" when it is in a body);
 *  - membership changes read deviceIdList from the query string.
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { registerDeviceGroupTools } from '../src/tools/device-group-tools.js';
import { startStubApi, connectTools, accountInfo, reply, type StubApi, type ToolClient } from './helpers/offline.js';

let api: StubApi;
let tools: ToolClient;

beforeAll(async () => {
  api = await startStubApi((req) => {
    if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default');
    if (req.path.endsWith('/')) return reply(404, { message: `No static resource ${req.path.slice(1, -1)}.` });
    if (req.path === '/api/v1/device-groups/42/devices' && (req.method === 'PUT' || req.method === 'DELETE')) {
      if (!req.query.get('deviceIdList')) return reply(400, { message: "Required parameter 'deviceIdList' is not present" });
      return { status: 'SUCCESS', code: 'OK' };
    }
    if (req.path === '/api/v1/projects/7/device-groups' && (req.method === 'PUT' || req.method === 'DELETE')) {
      if (!req.query.get('deviceGroupId')) return reply(400, { message: "Required long parameter 'deviceGroupId' is not present" });
      return { status: 'SUCCESS', code: 'OK' };
    }
    return undefined;
  });
  tools = await connectTools(registerDeviceGroupTools);
});

afterAll(async () => {
  await tools?.close();
  await api?.close();
});

const sent = (method: string, path: string) => api.requests.filter((r) => r.method === method && r.path === path);

describe('device group membership and project assignment reach the platform routes', () => {
  it('add_devices_to_group sends the device ids in the query string, to a path with no trailing slash', async () => {
    const { res, text } = await tools.call('add_devices_to_group', { groupId: '42', deviceIds: ['1001', '1002'] });
    assert.ok(!res.isError, text);
    const put = sent('PUT', '/api/v1/device-groups/42/devices');
    assert.equal(put.length, 1);
    assert.equal(put[0].query.get('deviceIdList'), '1001,1002');
  });

  it('remove_devices_from_group does the same once confirmed', async () => {
    const { res, text } = await tools.call('remove_devices_from_group', { groupId: '42', deviceIds: ['1001'], confirmDeletion: true });
    assert.ok(!res.isError, text);
    const del = sent('DELETE', '/api/v1/device-groups/42/devices');
    assert.equal(del.length, 1);
    assert.equal(del[0].query.get('deviceIdList'), '1001');
  });

  it('assign_group_to_project sends the group id in the query string', async () => {
    const { res, text } = await tools.call('assign_group_to_project', { projectId: '7', deviceGroupId: '42' });
    assert.ok(!res.isError, text);
    const put = sent('PUT', '/api/v1/projects/7/device-groups');
    assert.equal(put.length, 1);
    assert.equal(put[0].query.get('deviceGroupId'), '42');
  });

  it('no call of these tools ends its path in a slash', () => {
    const slashed = api.requests.filter((r) => r.path !== '/' && r.path.endsWith('/'));
    assert.deepEqual(slashed.map((r) => `${r.method} ${r.path}`), []);
  });
});
