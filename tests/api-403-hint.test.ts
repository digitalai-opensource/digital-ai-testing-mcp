/**
 * The access hint on a 403: given when the platform refuses access, left out when the 403 says the thing does not exist
 * (an unknown application id answers 403 "does not exist"; a hint would send even a Cloud Admin to switch profiles).
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { startStubApi, reply, type StubApi } from './helpers/offline.js';
import { apiGet } from '../src/api/client.js';

let api: StubApi;
beforeAll(async () => {
  api = await startStubApi((req) => {
    if (req.path === '/api/v1/applications/1') return reply(403, { message: 'The application does not exist' });
    if (req.path === '/api/v2/license') return reply(403, { message: 'Forbidden' });
    return undefined;
  });
});
afterAll(async () => { await api.close(); });

describe('the 403 access hint', () => {
  it('is left out when the 403 says the thing does not exist', async () => {
    const e = await apiGet('/api/v1/applications/1').then(() => null, (x: Error) => x);
    assert.match(e!.message, /\[403\]: The application does not exist/);
    assert.doesNotMatch(e!.message, /Cloud Admin/);
  });
  it('is given for a refusal of access', async () => {
    const e = await apiGet('/api/v2/license').then(() => null, (x: Error) => x);
    assert.match(e!.message, /This may require Cloud Admin access/);
  });
});
