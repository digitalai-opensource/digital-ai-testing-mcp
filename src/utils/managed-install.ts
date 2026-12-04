/**
 * The managed local copy: client entries start `node <root>/start.mjs`, which runs
 * the version named in <root>/current.json from <root>/versions/<version>/. No npx and no registry at start, so it
 * starts in about a second instead of the tens of seconds an npx start can take (clients may give up at 30 s).
 *
 * Updates: an entry that follows a channel (`latest` = releases, `next` = betas) is updated AFTER launch by the running
 * server (src/api/managed-update.ts): the new version is installed beside the current one, current.json is switched, and
 * the user is told to restart. Installing @latest or @next is the user's authorization to always run the newest build
 * of that channel; a pinned entry (an exact version) never changes by itself. Docker and source checkouts are untouched.
 *
 * This file: paths, the launcher, the pointer, the policy and what setup infers from the command the user ran. No network.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { storeDir } from './credential-store.js';
import { PACKAGE_NAME } from './version.js';

export type UpdateChannel = 'latest' | 'next';
export type UpdatePolicy = { channel: UpdateChannel } | { channel: 'pinned'; version: string };

export interface CurrentPointer {
  /** The version the launcher starts. */
  version: string;
  /** The one kept for going back (and while another client may still run it). */
  previous?: string;
  policy: UpdatePolicy;
  /** Where the policy came from: what the user ran (`setup`), `setup update-policy`, or the default for the version. */
  policySource?: 'command' | 'update-policy' | 'default';
  /** Last time the running server asked npm for the channel's version (ms). */
  checkedAt?: number;
  /** A version installed by the updater that this process is not running yet (for the restart notice). */
  installedAt?: string;
}

export const LAUNCHER_FILE = 'start.mjs';
export const POINTER_FILE = 'current.json';

/** <store folder>/server, or MCP_INSTALL_DIR. Next to profiles.json: one per user, survives npm cache cleaning. */
export function installRoot(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return env.MCP_INSTALL_DIR?.trim() || join(storeDir(env, platform), 'server');
}

export const versionDir = (root: string, version: string) => join(root, 'versions', version);
export const entryScript = (root: string, version: string) => join(versionDir(root, version), 'node_modules', PACKAGE_NAME, 'dist', 'index.js');

/**
 * The launcher setup writes once. It never changes with versions: only current.json does. It falls back to the previous
 * version when the current one is missing (an interrupted prune), and says what to run when nothing is installed.
 */
export const LAUNCHER_SOURCE = `// Digital.ai Testing MCP launcher, written by "setup clients add". It starts the version named in current.json from
// versions/<version>/ (no npx and no registry at start). Updates change current.json only; this file stays.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = dirname(fileURLToPath(import.meta.url));
const entry = (v) => join(root, 'versions', v, 'node_modules', '${PACKAGE_NAME}', 'dist', 'index.js');
let current = {};
try { current = JSON.parse(readFileSync(join(root, '${POINTER_FILE}'), 'utf8')); } catch {}
const version = [current.version, current.previous].find((v) => typeof v === 'string' && /^[0-9A-Za-z.+-]+$/.test(v) && existsSync(entry(v)));
if (!version) {
  console.error('[digital-ai-testing-mcp] No installed version found in ' + root + '. Run "npx -y ${PACKAGE_NAME}@latest setup clients add" in a terminal.');
  process.exit(1);
}
process.env.MCP_INSTALL_ROOT = root;
process.env.MCP_MANAGED_VERSION = version;
await import(pathToFileURL(entry(version)).href);
`;

export function readPointer(root: string): CurrentPointer | null {
  try {
    const p = JSON.parse(readFileSync(join(root, POINTER_FILE), 'utf8')) as Partial<CurrentPointer>;
    if (typeof p.version !== 'string' || !p.policy || typeof p.policy !== 'object') return null;
    return p as CurrentPointer;
  } catch { return null; }
}

/** Written to a temporary file and renamed: a launcher never reads half a pointer. */
export function writePointer(root: string, p: CurrentPointer): void {
  mkdirSync(root, { recursive: true });
  const tmp = join(root, `${POINTER_FILE}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(p, null, 2), 'utf8');
  renameSync(tmp, join(root, POINTER_FILE));
}

export function writeLauncher(root: string): string {
  mkdirSync(root, { recursive: true });
  const file = join(root, LAUNCHER_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, LAUNCHER_SOURCE, 'utf8');
  renameSync(tmp, file);
  return file;
}

export function isInstalled(root: string, version: string): boolean {
  return existsSync(entryScript(root, version));
}

/** Installed versions other than `keep` (oldest folders first by name). */
export function prunable(root: string, keep: string[]): string[] {
  const dir = join(root, 'versions');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((v) => !keep.includes(v) && !v.endsWith('.partial'));
}

const RUNNING_DIR = 'running';

/**
 * A server started from the managed copy notes itself here (<root>/running/<pid> holds its version). A client left open
 * for days keeps running an older version while others update twice: that version must stay until its process ends,
 * since a running server still reads its templates and starts its cleanup worker from its own folder.
 */
export function markRunning(root: string, version: string, pid: number = process.pid): void {
  try {
    mkdirSync(join(root, RUNNING_DIR), { recursive: true });
    writeFileSync(join(root, RUNNING_DIR, String(pid)), version, 'utf8');
  } catch { /* the copy still runs; only the prune guard is missing */ }
}

export function unmarkRunning(root: string, pid: number = process.pid): void {
  try { rmSync(join(root, RUNNING_DIR, String(pid)), { force: true }); } catch { /* removed by the next prune */ }
}

const processAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};

/** The versions live server processes run from. Notes of processes that have ended are removed. */
export function versionsInUse(root: string, alive: (pid: number) => boolean = processAlive): string[] {
  const dir = join(root, RUNNING_DIR);
  const used = new Set<string>();
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  for (const name of names) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) { try { rmSync(join(dir, name), { force: true }); } catch { /* next time */ } continue; }
    try { const v = readFileSync(join(dir, name), 'utf8').trim(); if (v) used.add(v); } catch { /* unreadable: not counted */ }
  }
  return [...used];
}

/** A <version>.partial folder this old is a leftover of an install that stopped (an install that runs writes one for minutes). */
export const STALE_PARTIAL_MS = 60 * 60_000;

/** <version>.partial folders older than STALE_PARTIAL_MS: what an interrupted install left behind. */
export function stalePartials(root: string, now: number = Date.now()): string[] {
  const dir = join(root, 'versions');
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.filter((n) => {
    if (!n.endsWith('.partial')) return false;
    try { return now - statSync(join(dir, n)).mtimeMs > STALE_PARTIAL_MS; } catch { return false; }
  });
}

/**
 * Removes stale .partial folders. A younger one may be an install another process is writing right now, so it stays.
 * Returns the names removed.
 */
export function prunePartials(root: string, now: number = Date.now()): string[] {
  const removed: string[] = [];
  for (const n of stalePartials(root, now)) {
    try { rmSync(join(root, 'versions', n), { recursive: true, force: true }); removed.push(n); } catch { /* in use: next time */ }
  }
  return removed;
}

/**
 * Removes versions other than the current and previous, and never one a live server process runs from. A folder in use
 * (Windows keeps a loaded native module) stays for the next time. Stale .partial folders go too.
 */
export function pruneVersions(root: string, keep: string[]): string[] {
  prunePartials(root);
  const removed: string[] = [];
  for (const v of prunable(root, [...keep, ...versionsInUse(root)])) {
    try { rmSync(versionDir(root, v), { recursive: true, force: true }); removed.push(v); } catch { /* in use: next time */ }
  }
  return removed;
}

// ── What the user ran → the policy ─────────────────────────────────────────────────────────────────────────────

/**
 * The spec the user typed after `npx`, read back from npx's own folder: npm installs `npx <spec>` into
 * <cache>/_npx/<first 16 hex of sha512(spec)>/ (the npm 11 layout). The folder's package.json holds only the RESOLVED version, so the hash is the only record of the spec.
 * Returns the matching spec, or null (not started by npx, or an npm that names its folders differently).
 */
export function typedNpxSpec(modulePath: string, version: string): string | null {
  const m = /[\\/]_npx[\\/]([0-9a-f]{16})[\\/]/i.exec(modulePath);
  if (!m) return null;
  const hash = (s: string) => createHash('sha512').update(s).digest('hex').slice(0, 16);
  for (const spec of [`${PACKAGE_NAME}@latest`, `${PACKAGE_NAME}@next`, `${PACKAGE_NAME}@${version}`, PACKAGE_NAME]) {
    if (hash(spec) === m[1].toLowerCase()) return spec;
  }
  return null;
}

/** The default policy of a version: a release follows releases, a beta follows betas. */
export function defaultPolicy(version: string): UpdatePolicy {
  return { channel: version.includes('-') ? 'next' : 'latest' };
}

/** The policy the command the user ran asks for; null when it cannot be told (setup then keeps what is saved). */
export function policyFromSpec(spec: string | null, version: string, pinFlag = false): UpdatePolicy | null {
  if (pinFlag) return { channel: 'pinned', version };
  if (!spec) return null;
  if (spec === PACKAGE_NAME || spec.endsWith('@latest')) return { channel: 'latest' };
  if (spec.endsWith('@next')) return { channel: 'next' };
  return { channel: 'pinned', version };
}

export const describePolicy = (p: UpdatePolicy) =>
  p.channel === 'pinned' ? `stays on ${p.version}` : p.channel === 'latest' ? 'follows releases (latest)' : 'follows betas (next)';

export const samePolicy = (a: UpdatePolicy, b: UpdatePolicy) => a.channel === b.channel && (a.channel !== 'pinned' || a.version === (b as { version: string }).version);

/** The npx folder that holds the running package and its dependencies (copied as the first local version). */
export function npxNodeModules(modulePath: string): string | null {
  const m = /^(.*[\\/]_npx[\\/][0-9a-f]{16}[\\/]node_modules)[\\/]/i.exec(modulePath);
  return m ? m[1] : null;
}

/** The managed root this process was started from by the launcher, if any. */
export function runningManagedRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const r = env.MCP_INSTALL_ROOT?.trim();
  return r && existsSync(join(r, POINTER_FILE)) ? r : null;
}

/** Folder of the npm CLI next to the running Node.js (the same layout buildLaunchEntry relies on for npx). */
export function npmCliPath(execPath: string = process.execPath, platform: NodeJS.Platform = process.platform): string {
  const dir = dirname(execPath);
  return platform === 'win32' ? join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js') : join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
}

export const isPartial = (dir: string) => basename(dir).endsWith('.partial');

/** get_server_info line for a server started from the managed copy; null otherwise. */
export function managedStatusLine(env: NodeJS.ProcessEnv = process.env): string | null {
  const root = runningManagedRoot(env);
  const p = root ? readPointer(root) : null;
  if (!root || !p) return null;
  return `Install:          local copy in ${root} (starts without npx) — updates: ${describePolicy(p.policy)}`;
}
