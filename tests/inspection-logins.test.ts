/**
 * Guided sessions type logins from the saved test logins (3.0, owner decision a password is never asked for
 * or taken from the chat). The checks happen before any device call, so no stub phone is needed.
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { connectTools, type ToolClient } from './helpers/offline.js';
import { registerInspectionTools } from '../src/tools/inspection-tools.js';
import { resetClient } from '../src/api/client.js';

let tools: ToolClient;
beforeAll(async () => {
  resetClient('https://unreachable.invalid', 'aut_1_harness_key', 'harness');
  tools = await connectTools(registerInspectionTools);
});
afterAll(async () => { await tools.close(); });

describe('type_into_element with a saved test login', () => {
  it('takes text, or testLogin + part, never both and never neither', async () => {
    const both = await tools.call('type_into_element', { handle: 'H1', strategy: 'id', selector: 'pw', text: 'x', testLogin: 'daibank', part: 'password' });
    assert.equal(both.res.isError, true);
    assert.match(both.text, /not both and not neither/);
    const neither = await tools.call('type_into_element', { handle: 'H1', strategy: 'id', selector: 'pw' });
    assert.equal(neither.res.isError, true);
    const noPart = await tools.call('type_into_element', { handle: 'H1', strategy: 'id', selector: 'pw', testLogin: 'daibank' });
    assert.match(noPart.text, /needs part/);
  });

  it('a login that cannot be read is an error that says how to fix it, and nothing is typed', async () => {
    // vitest runs with MCP_CREDENTIAL_STORE=off: the saved logins cannot be read.
    const r = await tools.call('type_into_element', { handle: 'H1', strategy: 'id', selector: 'pw', testLogin: 'daibank', part: 'password' });
    assert.equal(r.res.isError, true);
    assert.match(r.text, /credential store is switched off.*Nothing was typed/s);
  });

  it('the descriptions tell the agent never to ask for or type a chat password', async () => {
    const list = await tools.client.listTools();
    const typeTool = list.tools.find((t) => t.name === 'type_into_element')!;
    assert.match(typeTool.description ?? '', /Never ask for a password in the chat, and never type one the user wrote in the chat/);
    assert.ok('testLogin' in (typeTool.inputSchema.properties ?? {}));
    assert.match(list.tools.find((t) => t.name === 'start_inspection_session')!.description ?? '', /testLogin \+ part/);
  });
});
