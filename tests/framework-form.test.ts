/**
 * The framework question as a form (MCP elicitation), against the real entry point over stdio: a client that declares
 * forms but leaves the form unanswered is waited for once (MCP_FORM_TIMEOUT_MS), and later calls in the session go to
 * the agent straight away. Headless agents declare forms and never answer them: each call waited ten minutes.
 */
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { startStubApi, accountInfo } from './helpers/offline.js';

const ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.ts');
const TSX_LOADER = import.meta.resolve('tsx');

describe('the framework form nobody answers', () => {
  it('is waited for once; the next call goes to the agent at once', async () => {
    const api = await startStubApi((req) => (req.path === '/api/v1/users/my-account-info' ? accountInfo('User', 'Team A') : undefined));
    const cwd = mkdtempSync(join(tmpdir(), 'dai-form-'));
    const store = mkdtempSync(join(tmpdir(), 'dai-form-store-'));
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) { if (v !== undefined && !/^(DIGITAL_AI_|DAI_PROFILE_|MCP_)/.test(k)) env[k] = v; }
    Object.assign(env, { MCP_UPDATE_CHECK: 'false', MCP_DEBUG_MODE: 'false', MCP_CREDENTIAL_STORE: 'off', MCP_FORM_TIMEOUT_MS: '1500', MCP_FRAMEWORK_CHOICE_DIR: store, DIGITAL_AI_BASE_URL: api.baseUrl, DIGITAL_AI_ACCESS_KEY: 'aut_1_form' });
    const client = new Client({ name: 'form-test', version: '1.0.0' }, { capabilities: { elicitation: {} } });
    // Declares forms, never answers one.
    client.setRequestHandler(ElicitRequestSchema, () => new Promise(() => undefined));
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', TSX_LOADER, ENTRY], env, cwd, stderr: 'ignore' }));
    try {
      const call = async () => {
        const t0 = Date.now();
        const r = (await client.callTool({ name: 'get_test_boilerplate', arguments: { platform: 'android' } })) as { content: Array<{ text?: string }> };
        return { ms: Date.now() - t0, text: r.content.map((c) => c.text ?? '').join('\n') };
      };
      const first = await call();
      assert.match(first.text, /choose_framework/);
      assert.ok(first.ms >= 1400, `the form is waited for once (${first.ms} ms)`);
      // The wait is explained, with the two settings for runs that have no user.
      assert.match(first.text, /nobody answered it within 1\.5 s[\s\S]*MCP_FORM_TIMEOUT_MS[\s\S]*MCP_FRAMEWORK_CHOICE=trust-caller/);
      const second = await call();
      assert.match(second.text, /choose_framework/);
      // No form this time, and the answer says why: the client is remembered by name and version.
      assert.match(second.text, /form was not shown: this client \(form-test 1\.0\.0\) did not answer it on \d{4}-\d{2}-\d{2}/);
      // A new session of the same client (a new server process) does not wait either.
      const again = new Client({ name: 'form-test', version: '1.0.0' }, { capabilities: { elicitation: {} } });
      again.setRequestHandler(ElicitRequestSchema, () => new Promise(() => undefined));
      await again.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', TSX_LOADER, ENTRY], env, cwd, stderr: 'ignore' }));
      try {
        const t0 = Date.now();
        const r = (await again.callTool({ name: 'get_test_boilerplate', arguments: { platform: 'android' } })) as { content: Array<{ text?: string }> };
        assert.match(r.content.map((c) => c.text ?? '').join('\n'), /form was not shown: this client \(form-test 1\.0\.0\)/);
        assert.ok(Date.now() - t0 < 1400, 'no wait in the next session');
      } finally { await again.close(); }
      assert.ok(second.ms < 1400, `no second wait in this session (${second.ms} ms)`);
    } finally {
      await client.close(); await api.close();
      rmSync(cwd, { recursive: true, force: true }); rmSync(store, { recursive: true, force: true });
    }
  }, 60_000);
});
