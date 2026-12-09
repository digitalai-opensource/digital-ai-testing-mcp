/**
 * `digital-ai-testing-mcp setup` (src/cli/setup.ts). Commands run in-process with a scripted SetupIO, a fake keychain
 * and a temp store folder; the credential check is stubbed, except in the verifyCredential cases (local stub API) and
 * the two child-process cases, which start the real entry point the way `npx … setup` does. No test touches the real
 * OS keychain or a real tenant.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runSetupCli, type SetupIO } from '../src/cli/setup.js';
import { verifyCredential, type CredentialCheck } from '../src/api/access-level.js';
import { clearAccessInfoCache } from '../src/utils/access-level.js';
import { keychainAccount, setKeychainForTests, type Keychain } from '../src/utils/credential-store.js';
import { startStubApi, accountInfo, reply } from './helpers/offline.js';
import { resolveAppLogin } from '../src/utils/app-logins.js';

const KEY = 'aut_1_setupCliTestKey';
const KEY2 = 'aut_1_setupCliSecondKey';
const URL_A = 'https://tenant.example.com';

const CLOUD_ADMIN: CredentialCheck = { ok: true, info: { level: 'cloud-admin', role: 'Admin', source: 'role' } };
const PROJECT_USER: CredentialCheck = { ok: true, info: { level: 'project-user', role: 'User', projectName: 'Mobile QA', source: 'role' } };

function fakeKeychain(): Keychain & { entries: Record<string, string> } {
  const entries: Record<string, string> = {};
  return {
    entries,
    get: (a) => entries[a] ?? null,
    set: (a, s) => void (entries[a] = s),
    delete: (a) => {
      const had = a in entries;
      delete entries[a];
      return had;
    },
  };
}

interface Script {
  answers?: string[];
  secrets?: string[];
  stdin?: string;
  interactive?: boolean;
  verify?: (url: string, key: string) => Promise<CredentialCheck>;
}

function scripted(s: Script = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const answers = [...(s.answers ?? [])];
  const secrets = [...(s.secrets ?? [])];
  const verifyCalls: string[] = [];
  const io: SetupIO = {
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    ask: async (q) => {
      asked.push(q);
      // The optional data-folder question of the guided add: skipped unless a test scripts an answer for it.
      if (answers.length === 0 && /^Data folder/.test(q)) return '';
      if (answers.length === 0) throw new Error(`unexpected question: ${q}`);
      return answers.shift()!;
    },
    askSecret: async (q) => {
      asked.push(q);
      return secrets.shift() ?? '';
    },
    readStdin: async () => s.stdin ?? '',
    interactive: s.interactive ?? false,
    verify: async (url, key) => {
      verifyCalls.push(url);
      return (s.verify ?? (async () => CLOUD_ADMIN))(url, key);
    },
    // An empty home: no AI client is "installed", so `add` never offers to edit a real configuration file.
    clients: { platform: process.platform, env: {}, home: join(dir, 'home'), execPath: process.execPath, exists: existsSync },
  };
  return { io, out, err, asked, verifyCalls, all: () => [...out, ...err].join('\n') };
}

let dir: string;
let kc: ReturnType<typeof fakeKeychain>;
const saved: Record<string, string | undefined> = {};
// The store sits at its DEFAULT location (APPDATA / XDG_CONFIG_HOME pointed at a temp folder), as for a customer, so
// keychain accounts are plain profile names. The MCP_CREDENTIAL_STORE_DIR naming has its own test.
const storeFile = () => join(dir, 'digital-ai-testing', 'profiles.json');
// The creation stamp is checked by its own test; the shape tests compare the rest.
const unstamp = (o: Record<string, unknown> | undefined) => {
  if (!o || typeof o !== 'object') return o;
  for (const e of Object.values(o)) if (e && typeof e === 'object') { delete (e as Record<string, unknown>).createdAt; delete (e as Record<string, unknown>).createdBy; }
  return o;
};
const readFileStamped = () => JSON.parse(readFileSync(storeFile(), 'utf8'));
const readFile = () => { const d = readFileStamped(); unstamp(d.profiles); unstamp(d.appLogins); return d; };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dai-setup-cli-'));
  for (const k of ['MCP_CREDENTIAL_STORE', 'MCP_CREDENTIAL_STORE_DIR', 'APPDATA', 'XDG_CONFIG_HOME', 'MCP_EXPLORATION_DIR']) saved[k] = process.env[k];
  process.env.MCP_CREDENTIAL_STORE = 'on';
  delete process.env.MCP_CREDENTIAL_STORE_DIR;
  delete process.env.MCP_EXPLORATION_DIR; // vitest sets it (a setting from before 3.0 that doctor would name)
  process.env.APPDATA = dir;
  process.env.XDG_CONFIG_HOME = dir;
  mkdirSync(dirname(storeFile()), { recursive: true });
  kc = fakeKeychain();
  setKeychainForTests(kc);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setKeychainForTests(undefined);
  rmSync(dir, { recursive: true, force: true });
});

const add = (args: string[], s: Script = {}) => {
  const t = scripted({ stdin: KEY, ...s });
  return runSetupCli(['add', ...args], t.io).then((code) => ({ code, ...t }));
};

describe('setup cleanup and the creation stamp', () => {
  const listing = (extra: Record<string, string>) => { Object.assign(kc.entries, extra); kc.list = () => Object.keys(kc.entries); };
  it('stamps entries setup saves, and a replaced entry keeps its first date', async () => {
    await add(['team', '--url', URL_A, '--key-stdin']);
    const first = readFileStamped().profiles.team;
    expect(first.createdBy).toBe('setup');
    expect(Date.parse(first.createdAt)).toBeGreaterThan(0);
    await add(['team', '--url', URL_A, '--key-stdin', '--yes']);
    expect(readFileStamped().profiles.team.createdAt).toBe(first.createdAt);
  });
  it('doctor names keychain entries no profiles file accounts for; cleanup removes them one by one, never a known one', async () => {
    await add(['team', '--url', URL_A, '--key-stdin']);
    listing({ 'old-profile': 'x', 'app-login:shop@c:\\gone\\store': 'y' });
    const doc = scripted();
    await runSetupCli(['doctor', '--offline'], doc.io);
    expect(doc.all()).toMatch(/WARNING: 2 OS keychain entries .*"old-profile".*"app-login:shop@c:\\gone\\store".*cleanup/);
    expect(doc.all().split('\n').find((l) => l.includes('WARNING'))).not.toMatch(/"team"/);
    const t = scripted({ interactive: true, answers: ['y', 'n'] });
    expect(await runSetupCli(['cleanup'], t.io)).toBe(0);
    expect(Object.keys(kc.entries).sort()).toEqual(['app-login:shop@c:\\gone\\store', 'team']);
    expect(t.all()).toMatch(/1 removed, 1 kept/);
    expect(t.all()).not.toMatch(/\bx\b|\by\b(?!\])/);
  });
  it('says so when the keychain cannot list its entries, and when there is nothing to remove', async () => {
    const none = scripted();
    expect(await runSetupCli(['cleanup'], none.io)).not.toBe(0);
    expect(none.all()).toMatch(/cannot list its entries/);
    kc.list = () => [];
    const empty = scripted();
    expect(await runSetupCli(['cleanup'], empty.io)).toBe(0);
    expect(empty.all()).toMatch(/No leftover entries/);
  });
});

describe('setup add', () => {
  it('saves the key in the OS keychain by default, makes the first profile the default, never prints the key', async () => {
    const r = await add(['--url', URL_A, '--key-stdin']);
    expect(r.code).toBe(0);
    expect(readFile()).toEqual({ version: 1, profiles: { admin: { url: URL_A, keyStore: 'os' } }, default: 'admin' });
    expect(kc.entries).toEqual({ admin: KEY });
    expect(r.all()).toContain('Key:      the OS keychain (service "digital-ai-testing-mcp", account "admin")');
    expect(r.all()).toContain('Default:  yes — the server starts on "admin"');
    expect(r.all()).not.toContain(KEY);
  });

  it('--plain-file keeps the key in the file and nothing in the keychain', async () => {
    const r = await add(['team', '--url', URL_A + '/', '--key-stdin', '--plain-file']);
    expect(r.code).toBe(0);
    expect(readFile().profiles).toEqual({ team: { url: URL_A, key: KEY } });
    expect(kc.entries).toEqual({});
  });

  it('interactive: adds https://, hides the key, suggests a name from the project', async () => {
    const r = await add([], { interactive: true, stdin: undefined, answers: ['tenant.example.com', ''], secrets: [KEY], verify: async () => PROJECT_USER });
    expect(r.code).toBe(0);
    expect(r.asked).toEqual([
      'Digital.ai Testing URL (e.g. https://yourcompany.experitest.com): ',
      'Access key (input hidden): ',
      'Profile name [mobile-qa]: ',
      'Data folder (full path; Enter to skip): ',
    ]);
    expect(readFile()).toMatchObject({ default: 'mobile-qa', profiles: { 'mobile-qa': { url: URL_A, keyStore: 'os' } } });
    expect(r.out).toContain('OK — Project User of project "Mobile QA".');
  });

  it('words the role for a person, and flags a Cloud-Admin-sounding name on a project key', async () => {
    const admin = await add(['team', '--url', URL_A, '--key-stdin']);
    expect(admin.out).toContain('OK — Cloud Admin.');

    const PROJECT_ADMIN: CredentialCheck = { ok: true, info: { level: 'project-admin', role: 'ProjectAdmin', projectName: 'Mobile QA', source: 'role' } };
    const misnamed = await add(['admin', '--url', URL_A, '--key-stdin'], { verify: async () => PROJECT_ADMIN });
    expect(misnamed.code).toBe(0); // a notice, not a refusal
    expect(misnamed.out).toContain('OK — Project Admin of project "Mobile QA".');
    expect(misnamed.out).toContain(
      'Note: "admin" holds a Project Admin key. switch_environment("admin") always picks this profile; ask for "cloud admin" to reach a Cloud Admin profile.'
    );

    const fine = await add(['cloud', '--url', URL_A, '--key-stdin']); // a real Cloud Admin key: no note
    expect(fine.all()).not.toContain('Note:');
    const projectNamed = await add(['qa', '--url', URL_A, '--key-stdin'], { verify: async () => PROJECT_ADMIN });
    expect(projectNamed.all()).not.toContain('Note:');
  });

  it('interactive: a URL typo is shown as typed and asked again; three misses end without saving', async () => {
    const retried = await add([], {
      interactive: true,
      stdin: undefined,
      answers: ['node dist/index.js setup remove admin', 'tenant.example.com', ''],
      secrets: [KEY],
    });
    expect(retried.code).toBe(0);
    expect(retried.err[0]).toBe(
      '"node dist/index.js setup remove admin" is not a URL. Enter the address you open the Digital.ai Testing portal with, e.g. https://yourcompany.experitest.com'
    );
    expect(readFile().profiles.admin.url).toBe(URL_A);

    rmSync(storeFile());
    const gaveUp = await add([], { interactive: true, stdin: undefined, answers: ['a b', 'ftp://x', 'c d'] });
    expect(gaveUp.code).toBe(2);
    expect(gaveUp.err.at(-1)).toMatch(/^"c d" is not a URL\. Nothing was saved\./);
    expect(existsSync(storeFile())).toBe(false);
  });

  it('interactive: an empty key (Ctrl+V in Windows PowerShell pastes nothing) is asked again with the right-click hint', async () => {
    const retried = await add([], { interactive: true, stdin: undefined, answers: ['tenant.example.com', ''], secrets: ['', KEY] });
    expect(retried.code).toBe(0);
    expect(retried.asked.filter((q) => q.startsWith('Access key'))).toHaveLength(2);
    expect(retried.err.join('\n')).toContain('right-click to paste, then press Enter');
    expect(kc.entries).toEqual({ admin: KEY });

    rmSync(storeFile());
    const gaveUp = await add([], { interactive: true, stdin: undefined, answers: ['tenant.example.com'], secrets: ['', '', ''] });
    expect(gaveUp.code).toBe(2);
    expect(gaveUp.err.at(-1)).toBe('No access key was entered. Nothing was saved.');
    expect(existsSync(storeFile())).toBe(false);
  });

  it('with no AI client set up: no Claude Code command and no "restart" line, but where to add one', async () => {
    const r = await add([], { interactive: true, stdin: undefined, answers: ['tenant.example.com', ''], secrets: [KEY] });
    expect(r.code).toBe(0);
    expect(r.all()).not.toContain('claude mcp add');
    expect(r.all()).not.toContain('Restart your AI client');
    expect(r.out.at(-2)).toBe('No AI client runs the server yet. Add it with:');
    expect(r.out.at(-1)).toMatch(/^ {2}\S.* clients add$/); // the command on its own line, ready to copy
  });

  it('a second profile asks before changing the default', async () => {
    await add(['first', '--url', URL_A, '--key-stdin']);
    const r = await add(['second', '--url', URL_A], { interactive: true, secrets: [KEY2], answers: ['n'] });
    expect(r.code).toBe(0);
    expect(r.asked.at(-2)).toBe('Make "second" the profile the server starts on (now "first")? [y/N] ');
    expect(r.asked.at(-1)).toBe('Data folder (full path; Enter to skip): ');
    expect(readFile().default).toBe('first');
    expect(r.all()).toContain('Default:  no — the server still starts on "first"; switch with switch_environment("second")');
    expect((await add(['third', '--url', URL_A, '--key-stdin', '--default'])).code).toBe(0);
    expect(readFile().default).toBe('third');
  });

  it('replacing a profile needs confirmation; --yes replaces it', async () => {
    await add(['team', '--url', URL_A, '--key-stdin']);
    const refused = await add(['TEAM', '--url', 'https://other.example.com', '--key-stdin']);
    expect(refused.code).toBe(2);
    expect(refused.all()).toContain('Add --yes to replace it');
    expect(readFile().profiles.team.url).toBe(URL_A);
    const replaced = await add(['team', '--url', 'https://other.example.com', '--key-stdin', '--yes'], { stdin: KEY2 });
    expect(replaced.code).toBe(0);
    expect(readFile().profiles).toEqual({ team: { url: 'https://other.example.com', keyStore: 'os' } });
    expect(kc.entries.team).toBe(KEY2);
  });

  it('moving a key from the keychain to the file removes the keychain copy', async () => {
    await add(['team', '--url', URL_A, '--key-stdin']);
    expect(kc.entries.team).toBe(KEY);
    await add(['team', '--url', URL_A, '--key-stdin', '--plain-file', '--yes']);
    expect(readFile().profiles.team).toEqual({ url: URL_A, key: KEY });
    expect(kc.entries).toEqual({});
  });

  it('no usable keychain: refuses outside a terminal, offers the file in one', async () => {
    setKeychainForTests(null);
    const refused = await add(['team', '--url', URL_A, '--key-stdin']);
    expect(refused.code).toBe(2);
    expect(refused.all()).toContain('The OS keychain could not store the key');
    expect(refused.all()).toContain('Add --plain-file');
    expect(existsSync(storeFile())).toBe(false);
    const accepted = await add(['team', '--url', URL_A], { interactive: true, secrets: [KEY], answers: ['y'] });
    expect(accepted.code).toBe(0);
    expect(readFile().profiles.team).toEqual({ url: URL_A, key: KEY });
  });

  it('a refused key or an unreachable host saves nothing; --skip-check saves without checking', async () => {
    const rejected = await add(['team', '--url', URL_A, '--key-stdin'], { verify: async () => ({ ok: false, problem: 'rejected', status: 401 }) });
    expect(rejected.code).toBe(1);
    expect(rejected.all()).toContain('Not saved: the access key was refused (HTTP 401)');
    const unreachable = await add(['team', '--url', URL_A, '--key-stdin'], { verify: async () => ({ ok: false, problem: 'unreachable' }) });
    expect(unreachable.all()).toContain('To save it anyway, add --skip-check');
    expect(existsSync(storeFile())).toBe(false);
    expect(kc.entries).toEqual({});
    const skipped = await add(['team', '--url', URL_A, '--key-stdin', '--skip-check']);
    expect(skipped.code).toBe(0);
    expect(skipped.verifyCalls).toEqual([]);
  });

  it('usage errors exit 2 and change nothing', async () => {
    expect((await add(['team', '--key-stdin'])).code).toBe(2); // no URL outside a terminal
    expect((await add(['team', '--url', URL_A])).code).toBe(2); // no key outside a terminal
    expect((await add(['bad name!', '--url', URL_A, '--key-stdin'])).code).toBe(2);
    expect((await add(['team', '--url', 'ftp://x', '--key-stdin'])).code).toBe(2);
    expect((await add(['team', '--url', URL_A, '--key', KEY])).code).toBe(2); // a key is never an argument
    expect(existsSync(storeFile())).toBe(false);
  });

  it('never writes over a file it cannot read; points at a fix that can work', async () => {
    writeFileSync(storeFile(), `{"profiles": {"x": {"key": ${KEY}}}}`);
    const r = await add(['team', '--url', URL_A, '--key-stdin']);
    expect(r.code).toBe(1);
    expect(r.all()).toContain('cannot be changed: the file is not valid JSON');
    expect(r.all()).toMatch(/no backup to restore\), or start over with ".* reset"/); // no .bak: repair could not help
    expect(r.all()).not.toContain(KEY);
    expect(readFileSync(storeFile(), 'utf8')).toContain(KEY); // untouched
  });

  it('keeps entries it does not manage (broken profiles, unknown fields)', async () => {
    writeFileSync(storeFile(), JSON.stringify({ version: 1, note: 'mine', profiles: { broken: { url: 'nope' } } }));
    expect((await add(['team', '--url', URL_A, '--key-stdin'])).code).toBe(0);
    expect(readFile()).toMatchObject({ note: 'mine', profiles: { broken: { url: 'nope' }, team: { keyStore: 'os' } } });
  });
});

describe('setup list / default / remove / test / path', () => {
  it('list shows each profile, where its key is, the default, and what is broken', async () => {
    await add(['admin', '--url', URL_A, '--key-stdin']);
    await add(['qa', '--url', URL_A, '--key-stdin', '--plain-file']);
    const f = readFile();
    f.profiles.ghost = { url: URL_A, keyStore: 'os' };
    writeFileSync(storeFile(), JSON.stringify(f));
    const t = scripted();
    expect(await runSetupCli(['list'], t.io)).toBe(0);
    expect(t.out).toEqual([
      `Profiles file: ${storeFile()}`,
      `  admin (default): ${URL_A} — key in the OS keychain`,
      `  qa: ${URL_A} — key in this file`,
      '  ghost: NOT USABLE — its key is in the OS keychain, but there is no entry for it (service "digital-ai-testing-mcp", account "ghost")',
    ]);
    expect(t.all()).not.toContain(KEY);
  });

  it('list with no file says how to start', async () => {
    const t = scripted();
    expect(await runSetupCli(['list'], t.io)).toBe(0);
    expect(t.all()).toContain('No profiles yet');
  });

  it('default switches the starting profile; an unknown name fails', async () => {
    await add(['a', '--url', URL_A, '--key-stdin']);
    await add(['b', '--url', URL_A, '--key-stdin']);
    const t = scripted();
    expect(await runSetupCli(['default', 'B'], t.io)).toBe(0);
    expect(readFile().default).toBe('b');
    expect(await runSetupCli(['default', 'zzz'], scripted().io)).toBe(1);
  });

  it('remove needs confirmation, deletes the keychain entry, and explains the default afterwards', async () => {
    await add(['a', '--url', URL_A, '--key-stdin']);
    await add(['b', '--url', URL_A, '--key-stdin']);
    expect(await runSetupCli(['remove', 'a'], scripted().io)).toBe(2);
    expect(readFile().profiles.a).toBeDefined();
    const t = scripted();
    expect(await runSetupCli(['remove', 'a', '--yes'], t.io)).toBe(0);
    expect(readFile()).toEqual({ version: 1, profiles: { b: { url: URL_A, keyStore: 'os' } } });
    expect(kc.entries).toEqual({ b: KEY });
    expect(t.all()).toContain('It was the default; the server now starts on the only profile left, "b"');
  });

  it('remove deletes a malformed (null) profile entry without crashing', async () => {
    await add(['a', '--url', URL_A, '--key-stdin']);
    const f = readFile();
    f.profiles.broken = null;
    writeFileSync(storeFile(), JSON.stringify(f));
    const t = scripted();
    expect(await runSetupCli(['remove', 'broken', '--yes'], t.io)).toBe(0);
    expect(readFile().profiles).toEqual({ a: { url: URL_A, keyStore: 'os' } });
    expect(t.all()).toContain('Removed profile "broken"');
    expect(kc.entries).toEqual({ a: KEY });
  });

  it('test checks every profile and fails when one fails', async () => {
    await add(['good', '--url', URL_A, '--key-stdin']);
    await add(['bad', '--url', 'https://bad.example.com', '--key-stdin', '--skip-check']);
    const t = scripted({ verify: async (url) => (url.includes('bad') ? { ok: false, problem: 'rejected', status: 401 } : CLOUD_ADMIN) });
    expect(await runSetupCli(['test'], t.io)).toBe(1);
    expect(t.out.join('\n')).toMatch(/good: OK — /);
    expect(t.out.join('\n')).toContain('bad: FAILED — the access key was refused (HTTP 401)');
    expect(t.err).toEqual(['1 profile failed.']);
    expect(await runSetupCli(['test', 'good'], scripted().io)).toBe(0);
  });

  it('path prints the file location', async () => {
    const t = scripted();
    expect(await runSetupCli(['path'], t.io)).toBe(0);
    expect(t.out).toEqual([storeFile()]);
  });
});

describe('the data folder holds reports (a report folder of its own is from before 3.0)', () => {
  const withReportDir = (folder: string) => writeFileSync(storeFile(), JSON.stringify({ ...readFile(), reportDir: folder }, null, 2));

  it('"setup reports <folder>" no longer sets one: it names the data-folder commands and changes nothing', async () => {
    await add(['admin', '--url', URL_A, '--key-stdin']);
    const folder = join(dir, 'My Reports');
    const t = scripted();
    expect(await runSetupCli(['reports', folder], t.io)).toBe(2);
    expect(t.all()).toContain(`options data-dir "${folder}"`);
    expect(t.all()).toContain('options reports-in-data-dir on');
    expect(readFile().reportDir).toBeUndefined();
    expect(readFile().options).toBeUndefined();
  });

  it('a report folder from before 3.0 is shown as such, and "setup reports off" still clears it', async () => {
    await add(['admin', '--url', URL_A, '--key-stdin']);
    withReportDir(join(dir, 'old-reports'));
    let t = scripted();
    expect(await runSetupCli(['reports'], t.io)).toBe(0);
    expect(t.out[0]).toMatch(/set before 3\.0: .* doctor --migrate/);
    t = scripted();
    expect(await runSetupCli(['reports', 'off'], t.io)).toBe(0);
    expect(readFile().reportDir).toBeUndefined();
  });

  it('the guided add offers the data folder, asks again after a bad path, and saves it with reports on', async () => {
    const folder = join(dir, 'dai-data');
    let t = scripted({ interactive: true, answers: [URL_A, 'admin', 'not a path', folder], secrets: [KEY] });
    expect(await runSetupCli([], t.io)).toBe(0);
    expect(t.asked.filter((q) => q.startsWith('Data folder')).length).toBe(2);
    expect(t.all()).toContain('"not a path" is not a full folder path');
    expect(readFile().options).toEqual({ MCP_DATA_DIR: folder, MCP_REPORTS_IN_DATA_DIR: 'true' });
    expect(existsSync(join(folder, 'reports'))).toBe(true);
    expect(t.all()).toMatch(/instead of the AI writing each one out/);
    // Already set: not asked again.
    t = scripted({ interactive: true, answers: [URL_A, 'qa', 'n'], secrets: [KEY] });
    expect(await runSetupCli([], t.io)).toBe(0);
    expect(t.asked.some((q) => q.startsWith('Data folder'))).toBe(false);
  });

  it('doctor names the report folder in the data folder, or says it is not set; its own environment is untouched', async () => {
    await add(['admin', '--url', URL_A, '--key-stdin']);
    let t = scripted();
    await runSetupCli(['doctor', '--offline'], t.io);
    expect(t.all()).toMatch(/Report folder: not set/);
    await runSetupCli(['options', 'data-dir', join(dir, 'd')], scripted().io);
    await runSetupCli(['options', 'reports-in-data-dir', 'on'], scripted().io);
    t = scripted();
    await runSetupCli(['doctor', '--offline'], t.io);
    expect(t.all()).toContain(`Report folder: ${join(dir, 'd', 'reports')}`);
    expect(t.all()).toContain(`Data folder: ${join(dir, 'd')} (MCP_DATA_DIR)`);
    // The update-check file the server uses with that data folder, not the one in the temp folder.
    expect(t.all()).toContain(`update check ${join(dir, 'd', 'update-check.json')}`);
    expect(process.env.MCP_DATA_DIR).toBeUndefined();
  });
});

describe('settings from before 3.0: doctor names them, doctor --migrate replaces them', () => {
  // Cursor counts as installed when its folder exists in the test's empty home.
  const cursorFile = () => join(dir, 'home', '.cursor', 'mcp.json');
  const writeCursor = (env: Record<string, string>) => {
    mkdirSync(dirname(cursorFile()), { recursive: true });
    writeFileSync(cursorFile(), JSON.stringify({ mcpServers: { 'digital-ai-testing': { command: 'node', args: ['x'], env }, mine: { command: 'x' } } }, null, 2));
  };
  const withCursor = (s: Script = {}) => scripted(s);
  const cursorEnv = () => JSON.parse(readFileSync(cursorFile(), 'utf8')).mcpServers['digital-ai-testing'].env;

  it('nothing from before 3.0: doctor says nothing about it, migrate has nothing to do', async () => {
    await add(['admin', '--url', URL_A, '--key-stdin']);
    let t = scripted();
    await runSetupCli(['doctor', '--offline'], t.io);
    expect(t.all()).not.toContain('Settings from before 3.0');
    t = scripted();
    expect(await runSetupCli(['doctor', '--migrate'], t.io)).toBe(0);
    expect(t.all()).toContain('nothing to migrate');
  });

  it('moves values, folders and files; never overwrites; cleans only our entry; asks first', async () => {
    await add(['admin', '--url', URL_A, '--key-stdin']);
    const maps = join(dir, 'old-maps');
    const reports = join(dir, 'old-reports');
    const data = join(dir, 'data');
    mkdirSync(maps, { recursive: true });
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(maps, 'map-abc123.json'), '{}');
    writeFileSync(join(reports, 'test-summary-20261201-0930.html'), '<html>');
    writeFileSync(join(reports, 'notes.html'), 'the user\'s own file');
    mkdirSync(join(data, 'reports'), { recursive: true });
    writeFileSync(join(reports, 'usage-summary-20261201-1000.html'), 'old');
    writeFileSync(join(data, 'reports', 'usage-summary-20261201-1000.html'), 'already there');
    writeFileSync(storeFile(), JSON.stringify({ ...readFile(), options: { debug: 'true' } }, null, 2));
    writeCursor({ MCP_EXPLORATION_DIR: maps, MCP_REPORT_DIR: reports, MCP_TOOLSETS: 'core' });

    // doctor names each one
    let t = withCursor();
    await runSetupCli(['doctor', '--offline'], t.io);
    expect(t.all()).toContain('Settings from before 3.0');
    expect(t.all()).toMatch(/WARNING: MCP_EXPLORATION_DIR = .*old-maps in Cursor/);
    expect(t.all()).toMatch(/WARNING: MCP_REPORT_DIR = .*old-reports in Cursor/);
    expect(t.all()).toMatch(/WARNING: option "debug" in the profiles file → feedback-reporting/);
    expect(t.all()).toContain('doctor --migrate');

    // outside a terminal without --yes: nothing changes
    t = withCursor();
    expect(await runSetupCli(['doctor', '--migrate', '--data-dir', data], t.io)).toBe(2);
    expect(existsSync(join(maps, 'map-abc123.json'))).toBe(true);
    expect(readFile().options).toEqual({ debug: 'true' });

    t = withCursor();
    expect(await runSetupCli(['doctor', '--migrate', '--data-dir', data, '--yes'], t.io)).toBe(0);
    expect(readFile().options).toEqual({ MCP_FEEDBACK_REPORTING: 'true', MCP_DATA_DIR: data, MCP_REPORTS_IN_DATA_DIR: 'true' });
    expect(existsSync(join(data, 'maps', 'map-abc123.json'))).toBe(true);
    expect(existsSync(join(maps, 'map-abc123.json'))).toBe(false);
    expect(existsSync(join(data, 'reports', 'test-summary-20261201-0930.html'))).toBe(true);
    expect(existsSync(join(reports, 'notes.html'))).toBe(true); // not one of the server's files
    expect(readFileSync(join(data, 'reports', 'usage-summary-20261201-1000.html'), 'utf8')).toBe('already there');
    expect(existsSync(join(reports, 'usage-summary-20261201-1000.html'))).toBe(true);
    expect(t.all()).toMatch(/Left in place: .*usage-summary-20261201-1000\.html \(a file with that name is already there\)/);
    expect(cursorEnv()).toEqual({ MCP_TOOLSETS: 'core' });
    expect(existsSync(`${cursorFile()}.digital-ai-testing.bak`)).toBe(true);
    expect(JSON.parse(readFileSync(cursorFile(), 'utf8')).mcpServers.mine).toEqual({ command: 'x' });

    // done: doctor is quiet about it
    t = withCursor();
    await runSetupCli(['doctor', '--offline'], t.io);
    expect(t.all()).not.toContain('Settings from before 3.0');
  });
});

describe('setup options (server options, so no client configuration file is edited by hand)', () => {
  it('lists every option with what the server does when it is not set', async () => {
    const t = scripted();
    expect(await runSetupCli(['options'], t.io)).toBe(0);
    const text = t.all();
    for (const name of ['toolsets', 'report-pointer', 'update-check', 'reports-in-data-dir', 'feedback-reporting', 'idle-timeout']) expect(text).toContain(name);
    expect(text).toMatch(/toolsets\s+\(MCP_TOOLSETS\)\s+not set; the server uses all/);
    expect(text).toMatch(/options <name> <value>/);
    expect(text).toMatch(/options <name> default/);
  });

  it('sets, shows, changes and removes an option by short name or variable name, and keeps the profiles', async () => {
    await add(['admin', '--url', URL_A, '--key-stdin']);
    let t = scripted();
    expect(await runSetupCli(['options', 'toolsets', 'core'], t.io)).toBe(0);
    expect(readFile().options).toEqual({ MCP_TOOLSETS: 'core' });
    expect(readFile().profiles.admin).toEqual({ url: URL_A, keyStore: 'os' });
    expect(t.all()).toContain('Saved toolsets = core  (MCP_TOOLSETS)');
    expect(t.all()).toMatch(/Restart the AI clients/);
    expect(await runSetupCli(['options', 'toolsets', 'Reporting', 'devices'], scripted().io)).toBe(0);
    expect(await runSetupCli(['option', 'MCP_REPORT_POINTER', 'off'], scripted().io)).toBe(0);
    expect(readFile().options).toEqual({ MCP_TOOLSETS: 'reporting,devices', MCP_REPORT_POINTER: 'false' });
    t = scripted();
    expect(await runSetupCli(['options', 'toolsets'], t.io)).toBe(0);
    expect(t.all()).toMatch(/toolsets\s+\(MCP_TOOLSETS\)\s+= reporting,devices/);
    t = scripted();
    expect(await runSetupCli(['options', 'toolsets', 'default'], t.io)).toBe(0);
    expect(readFile().options).toEqual({ MCP_REPORT_POINTER: 'false' });
    expect(t.all()).toContain('Removed toolsets. The server uses all again.');
    expect(await runSetupCli(['options', 'report-pointer', 'default'], scripted().io)).toBe(0);
    expect(readFile().options).toBeUndefined();
    t = scripted();
    expect(await runSetupCli(['options', 'debug', 'default'], t.io)).toBe(2);
    expect(t.all()).toContain('"debug" is the name before 3.0: use feedback-reporting (MCP_FEEDBACK_REPORTING).');
    t = scripted();
    expect(await runSetupCli(['options', 'MCP_REPORT_DIR', 'C:\\x'], t.io)).toBe(2);
    expect(t.all()).toMatch(/MCP_REPORT_DIR is a setting from before 3\.0: use data-dir with reports-in-data-dir on/);
  });

  it('refuses a value that cannot be used, an unknown option and a second value, and changes nothing', async () => {
    let t = scripted();
    expect(await runSetupCli(['options', 'toolsets', 'reports'], t.io)).toBe(2);
    expect(t.all()).toMatch(/toolsets: unknown toolset: reports \(valid: devices, apps, reporting,.*core, all\)\. Nothing was changed\./);
    t = scripted();
    expect(await runSetupCli(['options', 'DIGITAL_AI_ACCESS_KEY', 'aut_1_x'], t.io)).toBe(2);
    expect(t.all()).toMatch(/"DIGITAL_AI_ACCESS_KEY" is not a server option\. Options: toolsets, report-pointer, update-check, data-dir, reports-in-data-dir, feedback-reporting, inspection-maps, framework-choice, idle-timeout, request-timeout, .*, orchestrator-jar-sha256\./);
    expect(t.all()).not.toContain('aut_1_x');
    expect(await runSetupCli(['options', 'idle-timeout', '30'], scripted().io)).toBe(2);
    expect(await runSetupCli(['options', 'debug', 'true', 'false'], scripted().io)).toBe(2);
    expect(existsSync(storeFile()) ? readFile().options : undefined).toBeUndefined();
  });

  it('doctor lists the stored options, and counts one that cannot be used as a problem', async () => {
    await add(['admin', '--url', URL_A, '--key-stdin']);
    let t = scripted();
    await runSetupCli(['doctor', '--offline'], t.io);
    expect(t.all()).toMatch(/Server options: none set/);
    await runSetupCli(['options', 'toolsets', 'core'], scripted().io);
    t = scripted();
    await runSetupCli(['doctor', '--offline'], t.io);
    expect(t.all()).toContain('Server options: MCP_TOOLSETS=core');
    const file = readFile();
    file.options.MCP_SESSION_IDLE_TIMEOUT_SECONDS = '5';
    writeFileSync(storeFile(), JSON.stringify(file));
    t = scripted();
    expect(await runSetupCli(['doctor', '--offline'], t.io)).toBe(1);
    expect(t.all()).toMatch(/PROBLEM — option MCP_SESSION_IDLE_TIMEOUT_SECONDS: use a whole number of seconds from 60 to 1800; it is ignored/);
  });
});

describe('setup doctor', () => {
  const ENV_KEY = 'aut_1_doctorEnvKeyValue';
  afterEach(() => {
    delete process.env.DIGITAL_AI_ACCESS_KEY;
    delete process.env.DIGITAL_AI_BASE_URL;
  });

  it('reports install, environment (names only), store profiles with their check, and AI clients — never a key', async () => {
    await add(['admin', '--url', URL_A, '--key-stdin']); // keychain
    await add(['qa', '--url', URL_A, '--key-stdin', '--plain-file'], { stdin: KEY2 }); // file
    process.env.DIGITAL_AI_BASE_URL = 'https://env.example.com';
    process.env.DIGITAL_AI_ACCESS_KEY = ENV_KEY;
    const t = scripted();
    expect(await runSetupCli(['doctor'], t.io)).toBe(0);
    const text = t.all();
    expect(text).toMatch(/^Digital\.ai Testing MCP — setup doctor/);
    expect(text).toMatch(/Deployment mode: (local|docker)/);
    expect(text).toContain('DIGITAL_AI_BASE_URL: https://env.example.com · DIGITAL_AI_ACCESS_KEY: set');
    expect(text).toContain('OS keychain: available');
    expect(text).toMatch(/admin \(default\): https:\/\/tenant\.example\.com — key in the OS keychain — OK: Cloud Admin/);
    expect(text).toMatch(/qa: https:\/\/tenant\.example\.com — key in the file — OK/);
    expect(text).toContain('AI clients:');
    expect(text).toContain('No problems found.');
    for (const secret of [KEY, KEY2, ENV_KEY]) expect(text).not.toContain(secret);
    expect(t.verifyCalls).toEqual([URL_A, URL_A]);
  });

  it('marks failures and broken profiles, exits 1; --offline makes no API call', async () => {
    await add(['admin', '--url', URL_A, '--key-stdin']);
    const f = readFile();
    f.profiles.ghost = { url: URL_A, keyStore: 'os' };
    writeFileSync(storeFile(), JSON.stringify(f));
    const t = scripted({ verify: async () => ({ ok: false, problem: 'rejected', status: 401 }) });
    expect(await runSetupCli(['doctor'], t.io)).toBe(1);
    expect(t.all()).toContain('FAILED: the access key was refused (HTTP 401)');
    expect(t.all()).toContain('PROBLEM ghost: its key is in the OS keychain, but there is no entry for it');
    expect(t.all()).toContain('2 problems found');
    const offline = scripted();
    await runSetupCli(['doctor', '--offline'], offline.io);
    expect(offline.verifyCalls).toEqual([]);
  });
});

describe('setup repair / reset', () => {
  it('repair restores the backup and keeps the broken file', async () => {
    expect(await runSetupCli(['repair', '--yes'], scripted().io)).toBe(1); // no backup yet
    await add(['a', '--url', URL_A, '--key-stdin']);
    await add(['b', '--url', URL_A, '--key-stdin']); // the .bak holds the last saved version (a + b)
    writeFileSync(storeFile(), '{broken');
    expect(await runSetupCli(['repair'], scripted().io)).toBe(2); // needs confirmation
    const t = scripted();
    expect(await runSetupCli(['repair', '--yes'], t.io)).toBe(0);
    expect(Object.keys(readFile().profiles)).toEqual(['a', 'b']); // the hand edit is undone, the latest change kept
    expect(readFileSync(`${storeFile()}.before-repair`, 'utf8')).toBe('{broken');
  });

  it('a file broken after ONE save can be repaired', async () => {
    await add(['a', '--url', URL_A, '--key-stdin']);
    writeFileSync(storeFile(), readFileSync(storeFile(), 'utf8') + '{ broken\n');
    const list = scripted();
    await runSetupCli(['list'], list.io);
    expect(list.all()).toMatch(/repair" to restore the last version setup saved/);
    expect(await runSetupCli(['repair', '--yes'], scripted().io)).toBe(0);
    expect(Object.keys(readFile().profiles)).toEqual(['a']);
  });

  it('a broken file with no backup: the hint offers reset, not a repair that cannot work', async () => {
    mkdirSync(dirname(storeFile()), { recursive: true });
    writeFileSync(storeFile(), '{ hand-made and broken');
    const list = scripted();
    await runSetupCli(['list'], list.io);
    expect(list.all()).toMatch(/there is no backup to restore\), or start over with ".* reset"/);
    expect(list.all()).not.toMatch(/repair/);
    const remove = scripted();
    expect(await runSetupCli(['remove', 'a'], remove.io)).not.toBe(0);
    expect(remove.all()).toMatch(/start over with ".* reset"/);
  });

  it('a store moved with MCP_CREDENTIAL_STORE_DIR keeps its keys apart from the default store\'s, same profile names', async () => {
    await add(['admin', '--url', URL_A, '--key-stdin']); // the default store: account "admin"
    const other = mkdtempSync(join(tmpdir(), 'dai-setup-other-'));
    try {
      process.env.MCP_CREDENTIAL_STORE_DIR = other;
      const t = await add(['admin', '--url', URL_A, '--key-stdin'], { stdin: 'aut_1_other-store-key' });
      expect(t.code).toBe(0);
      const moved = Object.keys(kc.entries).find((a) => a !== 'admin')!;
      expect(moved).toMatch(/^admin@.+dai-setup-other-/i);
      expect(kc.entries.admin).toBe(KEY); // the real key is untouched
      expect(t.all()).toContain(`account "${moved}"`);
      expect(await runSetupCli(['remove', 'admin', '--yes'], scripted().io)).toBe(0);
      expect(kc.entries).toEqual({ admin: KEY }); // removing the test profile left the real key alone
      // the same folder given as the default location's own path is NOT an override
      process.env.MCP_CREDENTIAL_STORE_DIR = `${dirname(storeFile())}${process.platform === 'win32' ? '\\' : '/'}`;
      expect(keychainAccount('admin')).toBe('admin');
    } finally {
      delete process.env.MCP_CREDENTIAL_STORE_DIR;
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('reset removes the files and the keychain entries they point to', async () => {
    await add(['a', '--url', URL_A, '--key-stdin']);
    await add(['b', '--url', URL_A, '--key-stdin', '--plain-file']);
    kc.entries.unrelated = 'keep-me';
    const t = scripted();
    expect(await runSetupCli(['reset', '--yes'], t.io)).toBe(0);
    expect(existsSync(storeFile())).toBe(false);
    expect(existsSync(`${storeFile()}.bak`)).toBe(false);
    expect(kc.entries).toEqual({ unrelated: 'keep-me' });
    expect(t.all()).toContain('Removed 2 files and 1 OS keychain entry');
  });
});

describe('setup clients add — importing the profiles of an entry it replaces', () => {
  const URL_B = 'https://other.example.com';
  const KEY_U = 'aut_1_entryProjectUserKey';
  const cfg = () => join(dir, 'home', 'custom', 'mcp.json');
  const writeEntry = (env: Record<string, string>) => {
    mkdirSync(dirname(cfg()), { recursive: true });
    writeFileSync(cfg(), JSON.stringify({ mcpServers: { mine: { command: 'x' }, 'digital-ai-testing': { command: 'npx', env } } }));
  };
  const multi = () => ({
    DIGITAL_AI_BASE_URL: `${URL_A}/`,
    DIGITAL_AI_ACCESS_KEY: KEY,
    DAI_PROFILE_PROJECT_USER_URL: URL_B,
    DAI_PROFILE_PROJECT_USER_KEY: KEY_U,
  });
  const byKey = async (_url: string, key: string) => (key === KEY_U ? PROJECT_USER : key === KEY ? CLOUD_ADMIN : ({ ok: false, problem: 'rejected', status: 401 } as CredentialCheck));
  const clientsAdd = (extra: string[], s: Script) => {
    const t = scripted({ verify: byKey, ...s });
    return runSetupCli(['clients', 'add', 'cursor', '--config', cfg(), ...extra], t.io).then((code) => ({ code, ...t }));
  };
  const entryEnv = () => JSON.parse(readFileSync(cfg(), 'utf8')).mcpServers['digital-ai-testing'].env;

  it('imports the profiles the store lacks (keys to the keychain, never printed), then replaces the entry', async () => {
    writeEntry(multi());
    const r = await clientsAdd([], { interactive: true, answers: ['', 'y'] });
    expect(r.code).toBe(0);
    expect(r.asked[0]).toContain('Import them into the credential store');
    expect(r.all()).toContain('does not have: its default connection (DIGITAL_AI_BASE_URL / DIGITAL_AI_ACCESS_KEY), "project_user"');
    expect(r.all()).toContain('→ profile "admin" (Cloud Admin)');
    expect(r.all()).toContain('→ profile "project_user" (Project User of project "Mobile QA")');
    expect(readFile().profiles).toEqual({ admin: { url: URL_A, keyStore: 'os' }, project_user: { url: URL_B, keyStore: 'os' } });
    expect(readFile().default).toBe('admin');
    expect(kc.entries).toEqual({ admin: KEY, project_user: KEY_U });
    expect(entryEnv().DIGITAL_AI_ACCESS_KEY).toBeUndefined();
    expect(JSON.parse(readFileSync(cfg(), 'utf8')).mcpServers.mine).toEqual({ command: 'x' });
    expect(r.all()).not.toContain(KEY);
    expect(r.all()).not.toContain(KEY_U);
    expect(r.asked[1]).toContain('are in the credential store now');
    expect(r.all()).toContain('Restart the AI clients');
  });

  it('an entry that sets MCP_REPORT_DIR (from before 3.0): named, with the migrate command; no report folder is saved', async () => {
    const folder = join(dir, 'entry-reports');
    await add(['cloud', '--url', URL_A, '--key-stdin']);
    writeEntry({ DIGITAL_AI_BASE_URL: URL_A, DIGITAL_AI_ACCESS_KEY: KEY, MCP_REPORT_DIR: folder });
    const r = await clientsAdd([], { interactive: true, answers: ['y'] });
    expect(r.code).toBe(0);
    expect(readFile().reportDir).toBeUndefined();
    expect(r.all()).toContain(`sets MCP_REPORT_DIR=${folder}, a setting from before 3.0`);
    expect(r.all()).toContain('doctor --migrate');
  });

  it('profiles the store already holds (same URL and key, any name) are not asked about', async () => {
    await add(['cloud', '--url', URL_A, '--key-stdin']);
    writeEntry({ DIGITAL_AI_BASE_URL: URL_A, DIGITAL_AI_ACCESS_KEY: KEY });
    const r = await clientsAdd([], { interactive: true, answers: ['y'] });
    expect(r.code).toBe(0);
    expect(r.all()).toContain('holds a profile the credential store already has');
    expect(r.asked.some((q) => q.includes('Import'))).toBe(false);
    expect(Object.keys(readFile().profiles)).toEqual(['cloud']);
  });

  it('outside a terminal without --yes: nothing imported, the add commands listed, the file unchanged', async () => {
    writeEntry(multi());
    const before = readFileSync(cfg(), 'utf8');
    const r = await clientsAdd([], {});
    expect(r.code).toBe(1);
    expect(r.all()).toContain(`add project_user --url ${URL_B}`);
    expect(r.all()).toContain(`add <name> --url ${URL_A}`);
    expect(readFileSync(cfg(), 'utf8')).toBe(before);
    expect(existsSync(storeFile())).toBe(false);
    expect(kc.entries).toEqual({});
  });

  it('declining the import makes the replace question name what would be lost', async () => {
    writeEntry(multi());
    const r = await clientsAdd([], { interactive: true, answers: ['n', 'n'] });
    expect(r.code).toBe(1);
    expect(r.asked[1]).toContain('It would lose: its default connection, "project_user"');
    expect(r.all()).not.toContain('Restart the AI clients');
    expect(entryEnv().DAI_PROFILE_PROJECT_USER_KEY).toBe(KEY_U);
  });

  it('--yes imports what checks out, reports the rest, and an existing name with other credentials is kept', async () => {
    await add(['project_user', '--url', URL_B, '--key-stdin'], { stdin: KEY2 });
    writeEntry({ ...multi(), DAI_PROFILE_STALE_URL: URL_A, DAI_PROFILE_STALE_KEY: 'aut_1_revoked', DAI_PROFILE_HALF_URL: URL_A });
    const r = await clientsAdd(['--yes'], {});
    expect(r.code).toBe(0);
    expect(r.all()).toContain('"stale": not imported — the access key was refused (HTTP 401)');
    expect(r.all()).toContain('"half": not imported — the entry has no access key for it');
    expect(r.all()).toContain('"project_user": not imported — the credential store already has a profile named "project_user"');
    expect(readFile().profiles.admin).toEqual({ url: URL_A, keyStore: 'os' });
    expect(kc.entries.project_user).toBe(KEY2); // the store's own key, untouched
    expect(readFile().default).toBe('project_user'); // the store already had a default
    expect(r.all()).toContain('setup default admin');
    expect(entryEnv().DIGITAL_AI_ACCESS_KEY).toBeUndefined();
  });
});

describe('setup usage', () => {
  it('help, unknown commands and no command outside a terminal', async () => {
    const help = scripted();
    expect(await runSetupCli(['help'], help.io)).toBe(0);
    expect(help.all()).toContain('Usage: digital-ai-testing-mcp setup');
    expect(await runSetupCli(['frobnicate'], scripted().io)).toBe(2);
    expect(await runSetupCli([], scripted().io)).toBe(2);
  });
});

describe('verifyCredential (stub API)', () => {
  it('tells accepted, refused, not-the-API and unreachable apart', async () => {
    clearAccessInfoCache();
    const api = await startStubApi(
      (req) => {
        if (req.headers['x-api-key'] === 'aut_1_refused' || req.headers.authorization === 'Bearer aut_1_refused') return reply(401, { message: 'Unauthorized' });
        if (req.path === '/api/v1/users/my-account-info') return accountInfo('ProjectAdmin', 'Mobile QA');
        return undefined;
      },
      { noResetClient: true }
    );
    const html = await startStubApi(() => reply(200, '<html>login</html>'), { noResetClient: true });
    try {
      const ok = await verifyCredential(api.baseUrl, 'aut_1_good');
      expect(ok).toMatchObject({ ok: true, info: { level: 'project-admin', projectName: 'Mobile QA' } });
      expect(await verifyCredential(api.baseUrl, 'aut_1_refused')).toEqual({ ok: false, problem: 'rejected', status: 401 });
      expect(await verifyCredential(html.baseUrl, 'aut_1_good')).toEqual({ ok: false, problem: 'not-api', status: 200 });
      expect(await verifyCredential('http://127.0.0.1:9', 'aut_1_good')).toEqual({ ok: false, problem: 'unreachable' });
    } finally {
      await api.close();
      await html.close();
    }
  });
});

// ─── The real entry point, as `npx digital-ai-testing-mcp setup …` runs it ─────

const ENTRY = resolve(__dirname, '..', 'src', 'index.ts');
const TSX_LOADER = import.meta.resolve('tsx');

function runEntry(args: string[], stdin: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const childEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(DIGITAL_AI_|DAI_PROFILE_|MCP_)/.test(k)) childEnv[k] = v;
    const child = spawn(process.execPath, ['--import', TSX_LOADER, ENTRY, ...args], { cwd: dir, env: { ...childEnv, MCP_UPDATE_CHECK: 'false', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => done({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

describe('setup through the entry point (child process)', () => {
  it('runs the command and exits instead of starting the server', async () => {
    const r = await runEntry(['setup', 'path'], '', { MCP_CREDENTIAL_STORE_DIR: dirname(storeFile()) });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(storeFile());
    expect(r.stderr).not.toContain('starting...');
  }, 60_000);

  it('add with a piped key checks it against the API and saves it (plain file — no real keychain in tests)', async () => {
    const api = await startStubApi((req) => (req.path === '/api/v1/users/my-account-info' ? accountInfo('Admin', 'Default') : undefined), { noResetClient: true });
    try {
      const r = await runEntry(['setup', 'add', 'ci', '--url', api.baseUrl, '--key-stdin', '--plain-file'], KEY + '\n', { MCP_CREDENTIAL_STORE_DIR: dirname(storeFile()) });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('Saved profile "ci"');
      expect(r.stdout + r.stderr).not.toContain(KEY);
      expect(readFile()).toEqual({ version: 1, profiles: { ci: { url: api.baseUrl, key: KEY } }, default: 'ci' });
      expect(api.requests.some((q) => q.path === '/api/v1/users/my-account-info')).toBe(true);
    } finally {
      await api.close();
    }
  }, 60_000);
});

describe('setup app-login (test logins for App Exploration)', () => {
  const NL = String.fromCharCode(10);
  const PASS = 'appLoginTestPassword9';

  it('saves the user name in the file and the password in the keychain, never prints the password', async () => {
    const t = scripted({ interactive: true, answers: ['tester'], secrets: [PASS] });
    expect(await runSetupCli(['app-login', 'DaiBank'], t.io)).toBe(0);
    expect(readFile().appLogins).toEqual({ daibank: { username: 'tester', keyStore: 'os' } });
    expect(kc.entries).toEqual({ 'app-login:daibank': PASS });
    expect(t.all()).not.toContain(PASS);
    const r = resolveAppLogin('daibank', 'setup');
    expect(r).toEqual({ username: 'tester', password: PASS });
  });

  it('--key-stdin reads the user name and the password on two lines; list shows names only; remove deletes both', async () => {
    const t = scripted({ stdin: ['tester', PASS, ''].join(NL) });
    expect(await runSetupCli(['app-login', 'shop', '--key-stdin'], t.io)).toBe(0);
    const l = scripted();
    expect(await runSetupCli(['app-login'], l.io)).toBe(0);
    expect(l.all()).toContain('user tester');
    expect(l.all()).not.toContain(PASS);
    const rm = scripted();
    expect(await runSetupCli(['app-login', 'shop', 'remove'], rm.io)).toBe(0);
    expect(kc.entries).toEqual({});
    expect(readFile().appLogins).toBeUndefined();
  });

  it('keeps profiles readable and refuses a bad name or a missing password', async () => {
    await add(['--url', URL_A, '--key-stdin']);
    await runSetupCli(['app-login', 'shop', '--key-stdin'], scripted({ stdin: ['tester', PASS].join(NL) }).io);
    expect(readFile().profiles.admin).toEqual({ url: URL_A, keyStore: 'os' });
    expect(await runSetupCli(['app-login', 'bad name!'], scripted().io)).toBe(2);
    expect(await runSetupCli(['app-login', 'x', '--key-stdin'], scripted({ stdin: 'only-a-user' }).io)).toBe(2);
    expect(await runSetupCli(['app-login', 'x'], scripted({ interactive: false }).io)).toBe(2);
  });

  it('doctor names an unfinished install folder of the local copy', async () => {
    const { installRoot } = await import('../src/utils/managed-install.js');
    const leftover = join(installRoot(), 'versions', '2.5.0.partial');
    mkdirSync(leftover, { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(leftover, old, old);
    const t = scripted();
    await runSetupCli(['doctor', '--offline'], t.io);
    expect(t.all()).toMatch(/Unfinished install folder \(an install that stopped\): 2\.5\.0\.partial/);
  });

  it('doctor lists the saved test logins by name and whether each password is in the keychain, never the password', async () => {
    const none = scripted();
    await runSetupCli(['doctor', '--offline'], none.io);
    expect(none.all()).toMatch(/Test logins: none saved/);
    await runSetupCli(['app-login', 'shop', '--key-stdin'], scripted({ stdin: ['tester', PASS].join(NL) }).io);
    await runSetupCli(['app-login', 'bank', '--key-stdin'], scripted({ stdin: ['teller', PASS].join(NL) }).io);
    delete kc.entries['app-login:bank'];
    const t = scripted();
    expect(await runSetupCli(['doctor', '--offline'], t.io)).toBe(1);
    expect(t.all()).toMatch(/Test logins \(2\):/);
    expect(t.all()).toMatch(/shop: password in the OS keychain/);
    expect(t.all()).toMatch(/bank: PROBLEM .*no password in the OS keychain/);
    expect(t.all()).not.toContain(PASS);
    expect(t.all()).not.toContain('tester');
  });

  it('reset removes the app-login passwords from the keychain too', async () => {
    await runSetupCli(['app-login', 'shop', '--key-stdin'], scripted({ stdin: ['tester', PASS].join(NL) }).io);
    expect(await runSetupCli(['reset', '--yes'], scripted().io)).toBe(0);
    expect(kc.entries).toEqual({});
  });

  it('the server explains a missing login with the command that fixes it, never a secret', () => {
    const r = resolveAppLogin('nothere', 'npx -y digital-ai-testing-mcp setup');
    expect(r.password).toBeUndefined();
    expect(r.reason).toContain('npx -y digital-ai-testing-mcp setup app-login nothere');
    kc.entries['app-login:orphan'] = PASS;
    expect(resolveAppLogin('orphan', 'setup').reason).toContain('no saved test login');
  });
});

describe('setup uninstall', () => {
  // Every location sits in the test's temp folder: the OS temp folder, npm's cache and the store; nothing real is touched.
  const ENV = ['TMP', 'TEMP', 'TMPDIR', 'npm_config_cache', 'MCP_DATA_DIR', 'MCP_INSTALL_DIR', 'MCP_FRAMEWORK_CHOICE_DIR', 'MCP_FEEDBACK_DIR', 'MCP_REPORT_DIR', 'MCP_REPORTS_IN_DATA_DIR'];
  const keep: Record<string, string | undefined> = {};
  const store = () => dirname(storeFile());
  const tmp = () => join(dir, 'tmp');
  const cursorFile = () => join(dir, 'home', '.cursor', 'mcp.json');
  const paths = () => ({
    map: join(store(), 'maps', 'explore-abc123.json'),
    otherInMaps: join(store(), 'maps', 'my-notes.txt'),
    frameworks: join(store(), 'test-frameworks.json'),
    copy: join(store(), 'server', 'current.json'),
    npx: join(dir, 'npm-cache', '_npx', '0123456789abcdef', 'node_modules', 'digital-ai-testing-mcp', 'package.json'),
    otherNpx: join(dir, 'npm-cache', '_npx', 'fedcba9876543210', 'node_modules', 'other', 'package.json'),
    report: join(tmp(), 'digital-ai-testing-reports', 'test-summary-20261208-2130.html'),
    // Named like the server's files, but not made by it: they stay.
    lookalikeMap: join(store(), 'maps', 'map-notes.json'),
    lookalikeReport: join(tmp(), 'digital-ai-testing-reports', 'my-page-20261208-2131.html'),
    clientBackup: join(dir, 'home', '.cursor', 'mcp.json.digital-ai-testing.bak'),
  });
  const content = (name: keyof ReturnType<typeof paths>) => name === 'map' ? JSON.stringify({ app: { id: 'x' }, screens: [] })
    : name === 'report' ? '<html><footer>Generated from Digital.ai Testing via MCP</footer></html>'
      : name === 'lookalikeReport' ? '<html>my own page</html>' : '{}';
  beforeEach(async () => {
    for (const k of ENV) { keep[k] = process.env[k]; delete process.env[k]; }
    process.env.TMP = process.env.TEMP = process.env.TMPDIR = tmp();
    process.env.npm_config_cache = join(dir, 'npm-cache');
    await add(['team', '--url', URL_A, '--key-stdin']);
    await runSetupCli(['app-login', 'shop', '--key-stdin'], scripted({ stdin: ['tester', 'loginPass1', ''].join('\n') }).io);
    for (const [name, f] of Object.entries(paths())) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, content(name as keyof ReturnType<typeof paths>)); }
    kc.entries['old-profile'] = 'leftover';
    kc.list = () => Object.keys(kc.entries);
    mkdirSync(dirname(cursorFile()), { recursive: true });
    writeFileSync(cursorFile(), JSON.stringify({ mcpServers: { 'digital-ai-testing': { command: 'node', args: ['x'] }, mine: { command: 'x' } } }, null, 2));
  });
  afterEach(() => { for (const k of ENV) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } });

  it('outside a terminal without --yes: shows the plan, never a key, and changes nothing', async () => {
    const t = scripted();
    expect(await runSetupCli(['uninstall'], t.io)).toBe(2);
    expect(t.all()).toMatch(/1\. .*entry in your AI clients[\s\S]*Cursor[\s\S]*local copy[\s\S]*1 map[\s\S]*1 report[\s\S]*profile team; test login shop[\s\S]*1 OS keychain entry .* "old-profile"/);
    expect(t.all()).not.toContain(KEY);
    expect(t.all()).not.toContain('loginPass1');
    for (const f of Object.values(paths())) expect(existsSync(f)).toBe(true);
    expect(existsSync(storeFile())).toBe(true);
  });

  it('--yes removes every part but the reports, and only what the server made', async () => {
    const t = scripted();
    expect(await runSetupCli(['uninstall', '--yes'], t.io)).toBe(0);
    const p = paths();
    expect(JSON.parse(readFileSync(cursorFile(), 'utf8')).mcpServers).toEqual({ mine: { command: 'x' } });
    expect(existsSync(dirname(p.copy))).toBe(false);
    expect(existsSync(join(dir, 'npm-cache', '_npx', '0123456789abcdef'))).toBe(false);
    expect(existsSync(p.otherNpx)).toBe(true);
    expect(existsSync(p.map)).toBe(false);
    expect(existsSync(p.otherInMaps)).toBe(true);
    expect(existsSync(p.frameworks)).toBe(false);
    expect(existsSync(storeFile())).toBe(false);
    expect(kc.entries).toEqual({});
    expect(existsSync(p.report)).toBe(true);
    expect(t.all()).toMatch(/kept: Reports/);
    expect(existsSync(p.lookalikeMap)).toBe(true);
    expect(existsSync(p.lookalikeReport)).toBe(true);
    expect(existsSync(p.clientBackup)).toBe(false);
    expect(t.all()).toMatch(/Done: 4 of 5 parts removed/);
  });

  it('a folder that cannot be renamed is left whole and the part is not counted as removed', async () => {
    const copy = dirname(paths().copy);
    const busy = `${copy}.removing-${process.pid}`;
    mkdirSync(join(busy, 'x'), { recursive: true });
    writeFileSync(join(busy, 'x', 'f'), 'x'); // a non-empty folder where the rename goes: the rename fails
    const t = scripted();
    expect(await runSetupCli(['uninstall', '--yes'], t.io)).toBe(0);
    expect(existsSync(paths().copy)).toBe(true);
    expect(t.all()).toMatch(/is in use and was left as it is/);
    expect(t.all()).toMatch(/Done: 3 of 5 parts removed/);
  });

  it('warns that the clients stop working when their entries stay but the local copy goes', async () => {
    const t = scripted({ interactive: true, answers: ['n', 'n', 'n', 'n', 'n'] });
    expect(await runSetupCli(['uninstall'], t.io)).toBe(0);
    expect(t.asked[1]).toMatch(/your AI clients still start this copy/);
  });

  it('in a terminal each part is asked on its own; a no keeps it', async () => {
    // clients, local copy, server files, reports, profiles
    const t = scripted({ interactive: true, answers: ['n', 'n', 'n', 'y', 'n'] });
    expect(await runSetupCli(['uninstall'], t.io)).toBe(0);
    expect(t.asked).toHaveLength(5);
    const p = paths();
    expect(existsSync(p.report)).toBe(false);
    expect(existsSync(p.map)).toBe(true);
    expect(existsSync(storeFile())).toBe(true);
    expect(JSON.parse(readFileSync(cursorFile(), 'utf8')).mcpServers['digital-ai-testing']).toBeTruthy();
    expect(t.all()).toMatch(/Done: 1 of 5 parts removed/);
  });
});
