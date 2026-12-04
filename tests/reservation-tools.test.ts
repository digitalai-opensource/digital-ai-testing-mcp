/**
 * Reservation tool handlers against a stub API.
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { registerReservationTools, realNote } from '../src/tools/reservation-tools.js';
import { startStubApi, connectTools, type StubApi, type ToolClient } from './helpers/offline.js';

let api: StubApi;
let tools: ToolClient;
const row = (id: number, reservationNotes: unknown) => ({ reservationId: id, deviceUid: `d${id}`, username: 'ana', project: 'Default', reservationStart: '2026-12-01T10:00:00Z', reservationEnd: '2026-12-01T11:00:00Z', reservationNotes });

beforeAll(async () => {
  api = await startStubApi((req) => {
    if (req.path === '/api/v1/device-reservations') return { status: 'SUCCESS', code: 200, data: [row(1, 'null'), row(2, ''), row(3, null), row(4, 'smoke run')] };
    return undefined;
  });
  tools = await connectTools(registerReservationTools);
});
afterAll(async () => { await tools.close(); await api.close(); });

describe('list_reservations notes', () => {
  it('a note sent as "null", "" or null is no note', async () => {
    const r = await tools.callJson('list_reservations', {});
    const list = r.reservations as Array<Record<string, unknown>>;
    assert.deepEqual(list.map((x) => x.notes), [undefined, undefined, undefined, 'smoke run']);
    assert.ok(list.slice(0, 3).every((x) => !('notes' in x)));
    const text = (await tools.call('list_reservations', { outputFormat: 'human' })).text;
    assert.doesNotMatch(text, /Notes: null/);
    assert.match(text, /Notes: smoke run/);
  });

  it('realNote', () => {
    assert.equal(realNote(' NULL '), undefined);
    assert.equal(realNote('keep'), 'keep');
  });
});
