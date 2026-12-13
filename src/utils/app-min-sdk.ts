/**
 * What a failed install taught about a build: the lowest Android SDK it accepts. Also what a refused iOS start taught
 * about a project: the lowest iOS its Appium version can drive (kept for IOS_MIN_TTL_MS).
 *
 * The platform's application record holds no minimum-SDK field, so the only source is the install error
 * ("INSTALL_FAILED_OLDER_SDK: Requires newer sdk version #35"). Without a memory every new server run paid for the
 * same failed install or session start again. The entry is tied to ONE build (its repository id on one cloud): a newer
 * upload under the same package is another build with its own requirement.
 *
 * Kept in the data folder (MCP_DATA_DIR), else beside the saved profiles; with neither (the credential store switched
 * off) it lives for this server run only. It holds ids, package names and SDK numbers: never a key or a login.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dataDir } from './data-dir.js';
import { isStoreEnabled, storeDir } from './credential-store.js';
import { androidOfSdk, queryVersionOfSdk, reportedVersionOfSdk } from './older-sdk.js';

export interface LearnedMinSdk {
  /** The lowest SDK the build installs on. */
  sdk: number;
  packageName?: string;
  uniqueName?: string;
  learnedAt: string;
}

/** The lowest iOS a project's sessions can drive (its Appium version's need), learned from a refused start. */
export interface LearnedIosMin {
  needs: string;
  learnedAt: string;
}

type RequirementsFile = {
  version: 1;
  clouds: Record<string, Record<string, LearnedMinSdk>>;
  /** cloud → project name ('' = the key's own project) → the iOS minimum. Optional: files written before 3.0.3 lack it. */
  ios?: Record<string, Record<string, LearnedIosMin>>;
};

const memory: RequirementsFile = { version: 1, clouds: {} };

/**
 * How long a learned iOS minimum is used. The need comes from the project's Appium version, which changes with
 * platform upgrades and project settings, so it is learned again after this (one refused start at worst).
 */
export const IOS_MIN_TTL_MS = 30 * 24 * 3600_000;

function write(file: RequirementsFile, env: NodeJS.ProcessEnv): void {
  const path = minSdkStorePath(env);
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(file, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

/** app-requirements.json, or undefined when nothing on disk may be written (memory only). */
export function minSdkStorePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = dataDir(env) ?? (isStoreEnabled(env) ? storeDir(env) : undefined);
  return dir ? join(dir, 'app-requirements.json') : undefined;
}

const cloudKey = (baseUrl: string) => baseUrl.trim().replace(/\/+$/, '').toLowerCase();

function read(env: NodeJS.ProcessEnv): RequirementsFile {
  const path = minSdkStorePath(env);
  if (!path) return memory;
  try {
    const j = JSON.parse(readFileSync(path, 'utf-8')) as RequirementsFile;
    if (j && j.version === 1 && j.clouds && typeof j.clouds === 'object') return j;
  } catch { /* none yet, or unreadable: start empty */ }
  return { version: 1, clouds: {} };
}

/** Remembers the requirement of one build. Never throws: a file that cannot be written only costs the memory. */
export function rememberMinSdk(baseUrl: string, applicationId: number | string, sdk: number, about: { packageName?: string; uniqueName?: string } = {}, env: NodeJS.ProcessEnv = process.env): void {
  if (!baseUrl || !Number.isFinite(sdk) || sdk <= 0 || !String(applicationId).trim()) return;
  try {
    const file = read(env);
    const cloud = (file.clouds[cloudKey(baseUrl)] ??= {});
    cloud[String(applicationId)] = {
      sdk,
      ...(about.packageName ? { packageName: about.packageName } : {}),
      ...(about.uniqueName ? { uniqueName: about.uniqueName } : {}),
      learnedAt: new Date().toISOString(),
    };
    write(file, env);
  } catch { /* the next failure teaches it again */ }
}

/** Remembers the iOS minimum of a project's sessions. Never throws. */
export function rememberIosMin(baseUrl: string, projectName: string | undefined, needs: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!baseUrl || !/^\d+(\.\d+)*$/.test(needs)) return;
  const entry = { needs, learnedAt: new Date().toISOString() };
  try {
    const file = read(env);
    const cloud = ((file.ios ??= {})[cloudKey(baseUrl)] ??= {});
    cloud[projectName ?? ''] = entry;
    write(file, env);
  } catch {
    // A data folder that cannot be written still keeps it for this server run (as before it was kept on disk).
    try { ((memory.ios ??= {})[cloudKey(baseUrl)] ??= {})[projectName ?? ''] = entry; } catch { /* nothing to keep */ }
  }
}

/** The iOS minimum learned for a project within IOS_MIN_TTL_MS, or undefined. */
export function learnedIosMin(baseUrl: string, projectName: string | undefined, env: NodeJS.ProcessEnv = process.env, now = Date.now()): LearnedIosMin | undefined {
  if (!baseUrl) return undefined;
  // The newer of the file's entry and this run's memory: a file that could not be written can still hold an older entry.
  const onDisk = read(env).ios?.[cloudKey(baseUrl)]?.[projectName ?? ''];
  const inMemory = memory.ios?.[cloudKey(baseUrl)]?.[projectName ?? ''];
  const time = (x: LearnedIosMin | undefined) => (x ? Date.parse(x.learnedAt) || 0 : -1);
  const e = time(inMemory) > time(onDisk) ? inMemory : onDisk;
  if (!e || !/^\d+(\.\d+)*$/.test(String(e.needs))) return undefined;
  const at = Date.parse(e.learnedAt);
  return Number.isFinite(at) && now - at <= IOS_MIN_TTL_MS ? e : undefined;
}

/** What is known about one build (by repository id), or undefined. */
export function learnedMinSdk(baseUrl: string, applicationId: number | string, env: NodeJS.ProcessEnv = process.env): LearnedMinSdk | undefined {
  if (!baseUrl) return undefined;
  const e = read(env).clouds[cloudKey(baseUrl)]?.[String(applicationId)];
  return e && Number.isFinite(e.sdk) && e.sdk > 0 ? e : undefined;
}

/** True when any build of this package or unique name has a known requirement: the cheap check before a repository lookup. */
export function anyLearnedFor(baseUrl: string, about: { packageName?: string; uniqueName?: string }, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!baseUrl) return false;
  const cloud = read(env).clouds[cloudKey(baseUrl)] ?? {};
  return Object.values(cloud).some((e) => (about.packageName && e.packageName === about.packageName) || (about.uniqueName && e.uniqueName === about.uniqueName));
}

/** The device-query clause for a needed SDK ("@version>='15.0'"), or undefined for an SDK not in the table. */
export function minVersionClause(sdk: number): string | undefined {
  const q = queryVersionOfSdk(sdk);
  return q ? `@version>='${q.version}'` : undefined;
}

/** True when a device's Android version ("14", "14.0", "8.1.0") is below what the SDK needs; false when it cannot be told. */
export function androidBelowSdk(deviceVersion: string | undefined, sdk: number): boolean {
  // The version such a device REPORTS, not the one a query asks for: a 12L device (SDK 32) reports "12".
  const need = reportedVersionOfSdk(sdk);
  const have = /^\s*(\d+)(?:\.(\d+))?/.exec(deviceVersion ?? '');
  if (!need || !have) return false;
  const [needMajor, needMinor] = need.split('.').map(Number);
  const major = Number(have[1]);
  const minor = Number(have[2] ?? 0);
  return major < needMajor || (major === needMajor && minor < (needMinor ?? 0));
}

/** One sentence saying where the requirement comes from, for answers that used it. */
export function learnedMinSdkNote(e: LearnedMinSdk): string {
  return `this build needs ${androidOfSdk(e.sdk)} or newer (learned from a failed install on ${e.learnedAt.slice(0, 10)})`;
}

/** Tests only: forget what this server run holds in memory. */
export function clearMinSdkMemoryForTests(): void {
  memory.clouds = {};
  delete memory.ios;
}

/** Tests only: forget the iOS minimums this server run holds in memory. */
export function clearIosMinMemoryForTests(): void {
  delete memory.ios;
}
