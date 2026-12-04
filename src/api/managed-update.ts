/**
 * The managed local copy, network half (see src/utils/managed-install.ts): installing a version beside the current one,
 * and the post-launch update of an entry that follows a channel. Never blocks startup, never throws.
 */
import axios from 'axios';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { PACKAGE_NAME } from '../utils/version.js';
import {
  entryScript, isInstalled, npmCliPath, prunePartials, pruneVersions, readPointer, versionDir, writePointer, type CurrentPointer,
} from '../utils/managed-install.js';

export const MANAGED_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DIST_TAGS_URL = `https://registry.npmjs.org/-/package/${PACKAGE_NAME}/dist-tags`;
const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** Semver order with prereleases (2.6.0-beta.10 > 2.6.0-beta.9 < 2.6.0). */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => { const [main, pre] = v.split('-', 2); return { main: main.split('.').map(Number), pre: pre ? v.slice(main.length + 1).split('.') : [] }; };
  const x = split(a); const y = split(b);
  for (let i = 0; i < 3; i++) if ((x.main[i] ?? 0) !== (y.main[i] ?? 0)) return (x.main[i] ?? 0) - (y.main[i] ?? 0);
  if (!x.pre.length || !y.pre.length) return (x.pre.length ? -1 : 0) - (y.pre.length ? -1 : 0);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]; const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p); const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** npm's channel versions. Generic User-Agent, no credentials. */
export async function fetchDistTags(timeoutMs = 5000): Promise<Record<string, string>> {
  const r = await axios.get(DIST_TAGS_URL, { timeout: timeoutMs, headers: { 'User-Agent': 'mcp-server-update-check', Accept: 'application/json' }, validateStatus: (s) => s === 200 });
  const tags = r.data as Record<string, unknown>;
  return Object.fromEntries(Object.entries(tags).filter(([, v]) => typeof v === 'string' && VERSION_RE.test(v)) as Array<[string, string]>);
}

/** Moves a finished <version>.partial folder into place (never half a version under its real name). */
function finish(root: string, version: string, partial: string): void {
  const final = versionDir(root, version);
  if (existsSync(final)) rmSync(final, { recursive: true, force: true });
  renameSync(partial, final);
}

/** The first local version, copied from the npx folder setup runs from (no download: npx already installed it). */
export function copyFromNpx(root: string, version: string, nodeModules: string): void {
  const partial = `${versionDir(root, version)}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  cpSync(nodeModules, join(partial, 'node_modules'), { recursive: true, dereference: true });
  if (!existsSync(join(partial, 'node_modules', PACKAGE_NAME, 'dist', 'index.js'))) throw new Error(`the npx folder (${nodeModules}) does not hold the server`);
  finish(root, version, partial);
}

/** Installs <package>@<version> into versions/<version> with the npm next to this Node.js (production dependencies only). */
export function npmInstallVersion(root: string, version: string, opts: { execPath?: string; npmCli?: string; timeoutMs?: number } = {}): Promise<void> {
  const execPath = opts.execPath ?? process.execPath;
  const npmCli = opts.npmCli ?? npmCliPath(execPath);
  if (!existsSync(npmCli)) return Promise.reject(new Error(`npm was not found next to Node.js (${npmCli})`));
  const partial = `${versionDir(root, version)}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  // A package.json keeps npm from walking up to a parent project.
  writeFileSync(join(partial, 'package.json'), JSON.stringify({ name: 'digital-ai-testing-mcp-install', private: true }), 'utf8');
  return new Promise((resolve, reject) => {
    const child = spawn(execPath, [npmCli, 'install', `${PACKAGE_NAME}@${version}`, '--omit=dev', '--no-audit', '--no-fund', '--no-save', '--loglevel=error', '--prefix', partial], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    child.stderr.on('data', (d) => { err += String(d); });
    const timer = setTimeout(() => { child.kill(); reject(new Error('npm install took longer than allowed')); }, opts.timeoutMs ?? 300_000);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`npm install failed (exit ${code}): ${err.trim().split('\n').slice(-2).join(' ').slice(0, 300)}`));
      try {
        if (!existsSync(join(partial, 'node_modules', PACKAGE_NAME, 'dist', 'index.js'))) throw new Error('npm finished but the server is not in the install');
        finish(root, version, partial);
        resolve();
      } catch (e) { reject(e); }
    });
  });
}

/** One updater at a time across processes (Claude Desktop and Claude Code may start together). Stale after 15 min. */
function lock(root: string): (() => void) | null {
  const file = join(root, 'update.lock');
  try {
    if (existsSync(file) && Date.now() - statSync(file).mtimeMs > 15 * 60_000) unlinkSync(file);
    writeFileSync(file, String(process.pid), { flag: 'wx' });
    return () => { try { unlinkSync(file); } catch { /* gone */ } };
  } catch { return null; }
}

/** An install takes 10-60 s; the lock goes stale after 15 min. */
const UNLOCK_WAIT_MS = 10 * 60_000;

async function waitForUnlock(root: string, maxMs: number, pollMs: number): Promise<void> {
  const file = join(root, 'update.lock');
  const until = Date.now() + maxMs;
  while (existsSync(file) && Date.now() < until) await new Promise((r) => setTimeout(r, pollMs).unref?.());
}

export interface ManagedUpdateResult {
  /** A newer version is installed and starts on the next start of the server. */
  installed?: string;
  /** Nothing to do / why not. */
  skipped?: string;
  error?: string;
}

/**
 * The post-launch update of a managed install that follows a channel: at most once per 24 h (shared by every process via
 * current.json), install the channel's version if it is newer than the one running, switch the pointer, keep the
 * previous version, prune older ones. A pinned install is never changed.
 */
export async function runManagedUpdate(opts: {
  root: string; running: string; now?: number;
  fetchTags?: () => Promise<Record<string, string>>;
  install?: (root: string, version: string) => Promise<void>;
  /** How long to wait for another process's update (tests shorten it). */
  waitMs?: number; pollMs?: number;
}): Promise<ManagedUpdateResult> {
  try {
    const now = opts.now ?? Date.now();
    const p = readPointer(opts.root);
    if (!p) return { skipped: 'no pointer' };
    // Every start: what an interrupted install left (an hour old or more) goes, also on a pinned copy.
    prunePartials(opts.root, now);
    // Installed earlier (by this or another process) but not running yet: say so again.
    if (p.version !== opts.running && compareVersions(p.version, opts.running) > 0 && isInstalled(opts.root, p.version)) return { installed: p.version };
    if (p.policy.channel === 'pinned') return { skipped: `pinned to ${p.policy.version}` };
    if (p.checkedAt && now - p.checkedAt < MANAGED_CHECK_INTERVAL_MS) return { skipped: 'checked within 24 h' };
    const release = lock(opts.root);
    if (!release) {
      // Another process is updating. Clients can start several server processes at once (Claude Desktop starts two), and
      // the chat may talk to THIS one: wait for that update to finish, then report what it installed.
      await waitForUnlock(opts.root, opts.waitMs ?? UNLOCK_WAIT_MS, opts.pollMs ?? 2_000);
      const after = readPointer(opts.root);
      if (after && compareVersions(after.version, opts.running) > 0 && isInstalled(opts.root, after.version)) return { installed: after.version };
      return { skipped: 'another process is updating' };
    }
    try {
      const fresh = readPointer(opts.root) ?? p;
      const channel = fresh.policy.channel === 'pinned' ? null : fresh.policy.channel;
      if (!channel) return { skipped: 'pinned' };
      let target: string | undefined;
      try { target = (await (opts.fetchTags ?? fetchDistTags)())[channel]; } catch (e) {
        writePointer(opts.root, { ...fresh, checkedAt: now });
        return { error: `npm could not be asked (${(e as Error).message})` };
      }
      if (!target || compareVersions(target, opts.running) <= 0) { writePointer(opts.root, { ...fresh, checkedAt: now }); return { skipped: `up to date (${channel} = ${target ?? '?'})` }; }
      try {
        if (!isInstalled(opts.root, target)) await (opts.install ?? npmInstallVersion)(opts.root, target);
        if (!existsSync(entryScript(opts.root, target))) throw new Error(`version ${target} did not install`);
      } catch (e) {
        // A failed install counts as this day's check: without it every start of every client would run npm install
        // again (a network that lets the version lookup through and blocks the download fails the same way each time).
        writePointer(opts.root, { ...fresh, checkedAt: now });
        throw e;
      }
      const next: CurrentPointer = { ...fresh, version: target, previous: opts.running, checkedAt: now, installedAt: new Date(now).toISOString() };
      writePointer(opts.root, next);
      pruneVersions(opts.root, [target, opts.running]);
      return { installed: target };
    } finally { release(); }
  } catch (e) {
    return { error: (e as Error).message };
  }
}
