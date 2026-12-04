/**
 * The managed local copy: the launcher, the policy from the command the user ran, and the post-launch update.
 * src/utils/managed-install.ts, src/api/managed-update.ts. The real launcher runs end to end against a fake version.
 */
import { describe, it, assert, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  typedNpxSpec, policyFromSpec, defaultPolicy, samePolicy, writeLauncher, writePointer, readPointer, entryScript, pruneVersions, npxNodeModules, markRunning, unmarkRunning, versionsInUse, stalePartials, prunePartials,
} from '../src/utils/managed-install.js';
import { compareVersions, runManagedUpdate, copyFromNpx } from '../src/api/managed-update.js';

const PKG = 'digital-ai-testing-mcp';
const npxPath = (spec: string) => `C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\${createHash('sha512').update(spec).digest('hex').slice(0, 16)}\\node_modules\\${PKG}\\dist\\index.js`;

describe('what the user ran → the update policy', () => {
  it('reads the typed spec back from the npx folder name (sha512 of the spec, as npm 11 names it)', () => {
    assert.equal(typedNpxSpec(npxPath(`${PKG}@latest`), '2.6.0'), `${PKG}@latest`);
    assert.equal(typedNpxSpec(npxPath(`${PKG}@next`), '2.6.0-beta.11'), `${PKG}@next`);
    assert.equal(typedNpxSpec(npxPath(`${PKG}@2.6.0-beta.11`), '2.6.0-beta.11'), `${PKG}@2.6.0-beta.11`);
    assert.equal(typedNpxSpec(npxPath(PKG), '2.6.0'), PKG);
    assert.equal(typedNpxSpec('C:\\projects\\digital-ai-testing-mcp\\dist\\index.js', '2.6.0'), null, 'not npx');
    assert.equal(typedNpxSpec(npxPath(`${PKG}@2.5.0`), '2.6.0'), null, 'a spec that is not one of the candidates');
  });
  it('maps the spec to a policy: @latest / bare → releases, @next → betas, exact → pinned, --pin → pinned', () => {
    assert.deepEqual(policyFromSpec(`${PKG}@latest`, '2.6.0'), { channel: 'latest' });
    assert.deepEqual(policyFromSpec(PKG, '2.6.0'), { channel: 'latest' });
    assert.deepEqual(policyFromSpec(`${PKG}@next`, '2.6.0-beta.11'), { channel: 'next' });
    assert.deepEqual(policyFromSpec(`${PKG}@2.6.0-beta.11`, '2.6.0-beta.11'), { channel: 'pinned', version: '2.6.0-beta.11' });
    assert.deepEqual(policyFromSpec(`${PKG}@latest`, '2.6.0', true), { channel: 'pinned', version: '2.6.0' });
    assert.equal(policyFromSpec(null, '2.6.0'), null);
    assert.deepEqual(defaultPolicy('2.6.0'), { channel: 'latest' });
    assert.deepEqual(defaultPolicy('2.6.0-beta.11'), { channel: 'next' }, 'a beta follows betas by default (owner decision)');
    assert.equal(samePolicy({ channel: 'pinned', version: '1' }, { channel: 'pinned', version: '2' }), false);
  });
  it('finds the npx node_modules to copy', () => {
    assert.match(npxNodeModules(npxPath(`${PKG}@next`))!, /_npx\\[0-9a-f]{16}\\node_modules$/);
  });
});

describe('compareVersions', () => {
  it('orders releases and prereleases like semver', () => {
    assert.ok(compareVersions('2.6.0-beta.10', '2.6.0-beta.9') > 0);
    assert.ok(compareVersions('2.6.0', '2.6.0-beta.11') > 0);
    assert.ok(compareVersions('2.6.1', '2.6.0') > 0);
    assert.ok(compareVersions('2.5.2', '2.6.0-beta.1') < 0);
    assert.equal(compareVersions('2.6.0', '2.6.0'), 0);
  });
});

describe('the launcher and the post-launch update (temp folder)', () => {
  let root: string;
  const fakeVersion = (v: string) => {
    const f = entryScript(root, v);
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, `console.log('started ${v} from ' + process.env.MCP_INSTALL_ROOT + ' managed=' + process.env.MCP_MANAGED_VERSION);`, 'utf8');
  };
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'dai-managed-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('the launcher starts the version current.json names, falls back to the previous one, and says what to run when none exists', () => {
    const launcher = writeLauncher(root);
    fakeVersion('2.6.0-beta.10');
    fakeVersion('2.6.0-beta.11');
    writePointer(root, { version: '2.6.0-beta.11', previous: '2.6.0-beta.10', policy: { channel: 'next' } });
    assert.match(execFileSync(process.execPath, [launcher], { encoding: 'utf8' }), /started 2\.6\.0-beta\.11 from .* managed=2\.6\.0-beta\.11/);
    rmSync(join(root, 'versions', '2.6.0-beta.11'), { recursive: true, force: true });
    assert.match(execFileSync(process.execPath, [launcher], { encoding: 'utf8' }), /started 2\.6\.0-beta\.10/, 'falls back to the previous version');
    rmSync(join(root, 'versions'), { recursive: true, force: true });
    let msg = '';
    try { execFileSync(process.execPath, [launcher], { encoding: 'utf8', stdio: 'pipe' }); } catch (e) { msg = String((e as { stderr?: string }).stderr); }
    assert.match(msg, /No installed version found .* setup clients add/);
  });

  it('a channel install updates once per 24 h: installs the newer version, switches the pointer, keeps the previous, prunes older ones', async () => {
    fakeVersion('2.6.0-beta.9');
    fakeVersion('2.6.0-beta.10');
    writePointer(root, { version: '2.6.0-beta.10', previous: '2.6.0-beta.9', policy: { channel: 'next' } });
    const installs: string[] = [];
    const r = await runManagedUpdate({
      root, running: '2.6.0-beta.10', now: 1_000_000,
      fetchTags: async () => ({ latest: '2.5.2', next: '2.6.0-beta.11' }),
      install: async (_r, v) => { installs.push(v); fakeVersion(v); },
    });
    assert.equal(r.installed, '2.6.0-beta.11');
    assert.deepEqual(installs, ['2.6.0-beta.11']);
    const p = readPointer(root)!;
    assert.equal(p.version, '2.6.0-beta.11');
    assert.equal(p.previous, '2.6.0-beta.10');
    assert.ok(!existsSync(join(root, 'versions', '2.6.0-beta.9')), 'versions older than the previous are pruned');
    // The same process (or another client still on the old version) asks again: installed, not installed twice.
    const again = await runManagedUpdate({ root, running: '2.6.0-beta.10', now: 1_000_100, fetchTags: async () => { throw new Error('no network needed'); }, install: async () => { throw new Error('no'); } });
    assert.equal(again.installed, '2.6.0-beta.11');
  });

  it('two processes started together (Claude Desktop starts two): the one that loses the lock still reports the install', async () => {
    fakeVersion('2.6.0-beta.11');
    writePointer(root, { version: '2.6.0-beta.11', policy: { channel: 'next' } });
    let finish!: () => void;
    const installing = new Promise<void>((r) => { finish = r; });
    const tags = async () => ({ next: '2.6.0-beta.12' });
    const first = runManagedUpdate({ root, running: '2.6.0-beta.11', now: 1_000_000, fetchTags: tags, install: async (_r, v) => { await installing; fakeVersion(v); } });
    await new Promise((r) => setTimeout(r, 50)); // the first holds the lock and is installing
    const second = runManagedUpdate({ root, running: '2.6.0-beta.11', now: 1_000_000, fetchTags: tags, install: async () => { throw new Error('must not install twice'); }, pollMs: 10 });
    setTimeout(finish, 100);
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.installed, '2.6.0-beta.12');
    assert.equal(b.installed, '2.6.0-beta.12', 'the waiting process learns of the install (before: "another process is updating", no notice)');
  });

  it('an install that fails counts as the day’s check: the next starts do not run npm install again', async () => {
    fakeVersion('2.6.0');
    writePointer(root, { version: '2.6.0', policy: { channel: 'latest' } });
    let installs = 0;
    const blocked = async () => { installs++; throw new Error('npm install failed (exit 1): tarball blocked'); };
    const tags = async () => ({ latest: '2.6.1' });
    const first = await runManagedUpdate({ root, running: '2.6.0', now: 7_000_000, fetchTags: tags, install: blocked });
    assert.match(first.error!, /npm install failed/);
    assert.equal(readPointer(root)!.checkedAt, 7_000_000);
    assert.equal(readPointer(root)!.version, '2.6.0', 'the pointer still names the version that works');
    const next = await runManagedUpdate({ root, running: '2.6.0', now: 7_000_000 + 3_600_000, fetchTags: tags, install: blocked });
    assert.match(next.skipped!, /within 24 h/);
    assert.equal(installs, 1);
    // A day later it is tried again.
    await runManagedUpdate({ root, running: '2.6.0', now: 7_000_000 + 25 * 3_600_000, fetchTags: tags, install: blocked });
    assert.equal(installs, 2);
  });

  it('never changes a pinned install, does nothing when up to date, and asks npm at most once a day', async () => {
    fakeVersion('2.6.0');
    writePointer(root, { version: '2.6.0', policy: { channel: 'pinned', version: '2.6.0' } });
    assert.match((await runManagedUpdate({ root, running: '2.6.0', fetchTags: async () => ({ latest: '9.9.9' }), install: async () => { throw new Error('must not install'); } })).skipped!, /pinned/);
    writePointer(root, { version: '2.6.0', policy: { channel: 'latest' } });
    let asked = 0;
    const tags = async () => { asked++; return { latest: '2.6.0' }; };
    assert.match((await runManagedUpdate({ root, running: '2.6.0', now: 5_000_000, fetchTags: tags })).skipped!, /up to date/);
    assert.match((await runManagedUpdate({ root, running: '2.6.0', now: 5_000_000 + 3_600_000, fetchTags: tags })).skipped!, /within 24 h/);
    assert.equal(asked, 1);
  });

  it('copies the first version from the npx folder (no download) and refuses a folder without the server', () => {
    const npx = mkdtempSync(join(tmpdir(), 'dai-npx-'));
    try {
      mkdirSync(join(npx, PKG, 'dist'), { recursive: true });
      writeFileSync(join(npx, PKG, 'dist', 'index.js'), '//', 'utf8');
      mkdirSync(join(npx, 'zod'), { recursive: true });
      copyFromNpx(root, '2.6.0', npx);
      assert.ok(existsSync(entryScript(root, '2.6.0')));
      assert.ok(existsSync(join(root, 'versions', '2.6.0', 'node_modules', 'zod')), 'dependencies come along');
      assert.throws(() => copyFromNpx(root, '2.6.1', join(npx, 'zod')), /does not hold the server/);
      assert.ok(!existsSync(join(root, 'versions', '2.6.1')), 'nothing half-installed under the real name');
    } finally { rmSync(npx, { recursive: true, force: true }); }
  });

  it('pruning keeps what it is told to keep', () => {
    for (const v of ['1.0.0', '1.1.0', '1.2.0']) fakeVersion(v);
    assert.deepEqual(pruneVersions(root, ['1.2.0', '1.1.0']), ['1.0.0']);
  });
});

void readFileSync;

describe('a version a running server still uses', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'managed-inuse-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('is never pruned while its process lives; the note of a process that ended is dropped', () => {
    for (const v of ['1.0.0', '1.1.0', '1.2.0', '1.3.0']) mkdirSync(join(root, 'versions', v), { recursive: true });
    markRunning(root, '1.0.0'); // this process: a client left open on the oldest version
    markRunning(root, '1.1.0', 99_999_999); // a process that no longer exists
    assert.deepEqual(versionsInUse(root), ['1.0.0']);
    assert.deepEqual(pruneVersions(root, ['1.3.0', '1.2.0']), ['1.1.0']);
    assert.ok(existsSync(join(root, 'versions', '1.0.0')), 'the running version stays');
    assert.ok(!existsSync(join(root, 'running', '99999999')), 'the stale note is gone');
    unmarkRunning(root);
    assert.deepEqual(pruneVersions(root, ['1.3.0', '1.2.0']), ['1.0.0'], 'once the process has ended its version goes');
  });
});

describe('folders an interrupted install left', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'dai-partial-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const partial = (name: string, ageMs: number) => {
    const dir = join(root, 'versions', name);
    mkdirSync(dir, { recursive: true });
    const t = new Date(Date.now() - ageMs);
    utimesSync(dir, t, t);
  };

  it('a start removes .partial folders older than an hour, never a younger one (an install that may still run)', async () => {
    partial('2.5.0.partial', 2 * 3_600_000);
    partial('2.6.1.partial', 60_000);
    writePointer(root, { version: '2.6.0', policy: { channel: 'pinned', version: '2.6.0' } });
    assert.deepEqual(stalePartials(root), ['2.5.0.partial']);
    await runManagedUpdate({ root, running: '2.6.0', fetchTags: async () => ({}) });
    assert.ok(!existsSync(join(root, 'versions', '2.5.0.partial')));
    assert.ok(existsSync(join(root, 'versions', '2.6.1.partial')));
    assert.deepEqual(stalePartials(root), []);
  });

  it('a successful install prunes them too', () => {
    partial('2.5.0.partial', 2 * 3_600_000);
    assert.deepEqual(prunePartials(root), ['2.5.0.partial']);
    partial('2.4.0.partial', 2 * 3_600_000);
    pruneVersions(root, []);
    assert.ok(!existsSync(join(root, 'versions', '2.4.0.partial')));
  });
});
