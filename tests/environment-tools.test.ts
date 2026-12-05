/**
 * switch_environment / list_environments handlers (profile aliases resolve by DETECTED role, not profile name).
 *  - "admin" matching a same-named profile that is not Cloud Admin says so and points at the "cloud admin" alias
 * tests/access-level.test.ts covers the role resolver itself.
 */
import { describe, it, beforeAll, afterAll, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { setAccessLevelOverrideForTests } from '../src/utils/access-level.js';
import { registerMetaTools } from '../src/tools/meta-tools.js';
import { startStubApi, connectTools, accountInfo, type StubApi, type ToolClient } from './helpers/offline.js';

const PROFILE_VARS = ['DAI_PROFILE_ADMIN_URL', 'DAI_PROFILE_ADMIN_KEY', 'DAI_PROFILE_GRIDUSER_URL', 'DAI_PROFILE_GRIDUSER_KEY', 'DAI_PROFILE_USER_URL', 'DAI_PROFILE_USER_KEY', 'DAI_PROFILE_TRIAL_URL', 'DAI_PROFILE_TRIAL_KEY'];
const ORIGINAL = Object.fromEntries(PROFILE_VARS.map((k) => [k, process.env[k]]));
let api: StubApi;
let tools: ToolClient;

beforeAll(async () => {
  // The role is answered per credential, as the platform does: the admin key is a Project Admin, the others Project Users.
  api = await startStubApi((req) => {
    if (req.path !== '/api/v1/users/my-account-info') return undefined;
    const sent = `${req.headers.authorization ?? ''} ${req.headers['x-api-key'] ?? ''}`;
    if (sent.includes('grid_user')) return accountInfo('User', 'Mobile-Grid-Test');
    if (sent.includes('trial_user')) return accountInfo('User', 'Demo Project');
    return sent.includes('project_admin') ? accountInfo('ProjectAdmin', 'Mobile QA') : accountInfo('User', 'Mobile QA');
  });
  // A profile literally named "admin" (as in the dev .env), holding a Project Admin key, and two Project User profiles.
  process.env.DAI_PROFILE_ADMIN_URL = api.baseUrl;
  process.env.DAI_PROFILE_ADMIN_KEY = 'aut_1_project_admin_key';
  process.env.DAI_PROFILE_GRIDUSER_URL = api.baseUrl;
  process.env.DAI_PROFILE_GRIDUSER_KEY = 'aut_1_grid_user_key';
  process.env.DAI_PROFILE_USER_URL = api.baseUrl;
  process.env.DAI_PROFILE_USER_KEY = 'aut_1_plain_user_key';
  // A project whose own name holds a word people add when they ask ("project").
  process.env.DAI_PROFILE_TRIAL_URL = api.baseUrl;
  process.env.DAI_PROFILE_TRIAL_KEY = 'aut_1_trial_user_key';
  tools = await connectTools(registerMetaTools);
});
afterAll(async () => {
  for (const [k, v] of Object.entries(ORIGINAL)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  await tools.close();
  await api.close();
});
afterEach(() => setAccessLevelOverrideForTests(null));

/** The profile names a "Multiple project profiles found: …" answer lists, sorted. */
const listed = (text: string) => { assert.match(text, /^Multiple project profiles found: /); return [...text.split("?")[0].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort(); };

describe('switch_environment', () => {
  it('"admin" matching a same-named Project Admin profile says so', async () => {
    setAccessLevelOverrideForTests('project-admin');
    const { text } = await tools.call('switch_environment', { profileName: 'admin' });
    assert.match(text, /Switched from .* to "admin"/);
    assert.match(text, /matched a profile by that exact name, which is not Cloud Admin.*switch_environment\("cloud admin"\)/);
  });
});

describe('switch_environment by project name', () => {
  it('"my Mobile-Grid-Test profile" switches to the one profile on that project; a project two profiles share is asked', async () => {
    setAccessLevelOverrideForTests(null);
    const one = await tools.call('switch_environment', { profileName: 'my Mobile-Grid-Test profile' });
    assert.match(one.text, /"griduser"/);
    assert.doesNotMatch(one.text, /not found/);
    const two = await tools.call('switch_environment', { profileName: 'mobile qa' });
    assert.match(two.text, /Several profiles work on project Mobile QA: "admin" .*"user"/);
    const none = await tools.call('switch_environment', { profileName: 'Nowhere' });
    assert.match(none.text, /not found.*project Mobile-Grid-Test/);
  });

  it('a project the ACTIVE profile already works on answers "Already on", without asking which profile', async () => {
    setAccessLevelOverrideForTests(null);
    await tools.call('switch_environment', { profileName: 'user' });
    const r = await tools.call('switch_environment', { profileName: 'Mobile QA' });
    assert.match(r.text, /Already on "user".*Nothing changed/);
    assert.doesNotMatch(r.text, /Several profiles/);
    await tools.call('switch_environment', { profileName: 'griduser' });
  });

  it('a project whose own name holds "project" is found by its name, by the name without the word, and with filler words', async () => {
    setAccessLevelOverrideForTests(null);
    for (const asked of ['Demo Project', 'demo', 'the Demo Project profile', 'my demo project']) {
      const r = await tools.call('switch_environment', { profileName: asked });
      assert.match(r.text, /"trial"/, `${asked}: ${r.text}`);
      assert.doesNotMatch(r.text, /not found/, asked);
      await tools.call('switch_environment', { profileName: 'griduser' });
    }
  });
});

describe('switch_environment to the profile already active', () => {
  it('answers "Already on" instead of "Switched from X to X"', async () => {
    setAccessLevelOverrideForTests('project-admin');
    await tools.call('switch_environment', { profileName: 'admin' });
    const { text } = await tools.call('switch_environment', { profileName: 'admin' });
    assert.match(text, /^Already on "admin"/);
    assert.doesNotMatch(text, /Switched from/);
  });
});

describe('switch_environment role aliases narrow by the DETECTED role', () => {
  it('"project admin" goes straight to the one Project Admin profile; "project user" and "project" still ask', async () => {
    setAccessLevelOverrideForTests(null);
    const admin = await tools.call('switch_environment', { profileName: 'project admin' });
    assert.match(admin.text, /"admin"/);
    assert.doesNotMatch(admin.text, /Multiple project profiles/);
    assert.doesNotMatch(admin.text, /griduser/);

    const users = await tools.call('switch_environment', { profileName: 'project user' });
    // The order follows how the OS lists environment variables (sorted on Windows, as set on Linux): compare as sets.
    assert.deepEqual(listed(users.text), ["griduser", "trial", "user"]);
    assert.doesNotMatch(users.text, /"admin"/);

    const any = await tools.call('switch_environment', { profileName: 'project' });
    assert.deepEqual(listed(any.text), ["admin", "griduser", "trial", "user"]);
  });
});

describe('check_connectivity example prompts (a bare list was summarised away)', () => {
  it('are an instruction to show them, include the usage prompt only for a Cloud Admin, and appear once per run', async () => {
    const { connectivityExamples, resetConnectivityExamplesForTests } = await import('../src/tools/meta-tools.js');
    resetConnectivityExamplesForTests();
    const first = connectivityExamples('Admin');
    assert.match(first.join('\n'), /Show the user these example prompts as a short list, word for word/);
    assert.match(first.join('\n'), /usage summary for project/);
    const later = connectivityExamples('Admin').join('\n');
    assert.ok(!/usage summary for project/.test(later), 'the list itself is shown once');
    assert.match(later, /Example prompts were shown on the first check_connectivity of this server run/, 'later calls say so in one line');
    resetConnectivityExamplesForTests();
    assert.doesNotMatch(connectivityExamples('User').join('\n'), /usage summary/);
    resetConnectivityExamplesForTests();
  });
});

describe('adding a profile is described for THIS install', () => {
  it('local installs get the setup add command; Docker gets the environment variables', async () => {
    const { addProfileHint, addAdminProfileHint } = await import('../src/api/client.js');
    const saved = process.env.MCP_DEPLOYMENT_MODE;
    try {
      process.env.MCP_DEPLOYMENT_MODE = 'local';
      assert.match(addAdminProfileHint(), /setup add admin`.*asks for the key/);
      assert.doesNotMatch(addAdminProfileHint(), /\.env|DAI_PROFILE_/);
      process.env.MCP_DEPLOYMENT_MODE = 'docker';
      assert.match(addProfileHint('qa-user'), /DAI_PROFILE_QA_USER_URL \/ DAI_PROFILE_QA_USER_KEY/);
    } finally {
      if (saved === undefined) delete process.env.MCP_DEPLOYMENT_MODE; else process.env.MCP_DEPLOYMENT_MODE = saved;
    }
  });
});
