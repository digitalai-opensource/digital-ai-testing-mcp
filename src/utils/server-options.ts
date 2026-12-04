/**
 * Server options kept in the profiles file (`setup options`), so nobody has to edit an AI client's configuration file by
 * hand to change how the server behaves. Top-level "options" in profiles.json: { "MCP_TOOLSETS": "core", … }.
 *
 * At start the server reads them and sets each one in its own environment UNLESS that variable is already set: a value in
 * the client's configuration (or a .env file) always wins, exactly as it did before this existed. Only the options listed
 * here can be stored: never a credential or anything about the store itself, and every value is checked (the one path,
 * the data folder, must be a full path to a folder the user names).
 */
import { isAbsolute, parse, resolve } from 'node:path';
import { isStoreEnabled, readStoreFileRaw } from './credential-store.js';
import { TOOLSETS, parseToolsetSelection } from './toolsets.js';

export interface ServerOption {
  /** The environment variable the server reads. */
  env: string;
  /** A short name for the command line: `setup options toolsets core`. */
  alias: string;
  /** What the server does when the option is not set. */
  fallback: string;
  about: string;
  /** Names it had before (a variable or a short name), still read so older configurations keep working. */
  oldNames?: string[];
  /** The value as it will be stored, or why it cannot be used. */
  check(value: string): { value: string } | { error: string };
}

const onOff = (value: string): { value: string } | { error: string } => {
  const v = value.trim().toLowerCase();
  if (/^(true|on|yes|1)$/.test(v)) return { value: 'true' };
  if (/^(false|off|no|0)$/.test(v)) return { value: 'false' };
  return { error: 'use true or false' };
};

const human = (ms: number) => (ms % 60_000 === 0 && ms >= 60_000 ? `${ms / 60_000} min` : ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`);

/** A time in milliseconds: a plain number is milliseconds; "90s" / "2m" are read as seconds / minutes. */
const duration = (min: number, max: number) => (value: string): { value: string } | { error: string } => {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?|m|min|minutes?)?$/i.exec(value.trim());
  const unit = m?.[2]?.toLowerCase() ?? 'ms';
  const ms = m ? Math.round(Number(m[1]) * (unit === 'ms' ? 1 : unit.startsWith('m') ? 60_000 : 1000)) : NaN;
  if (!Number.isFinite(ms) || ms < min || ms > max) return { error: `use a time from ${human(min)} to ${human(max)} (milliseconds, or with s / m, such as 90s or 2m)` };
  return { value: String(ms) };
};

export const SERVER_OPTIONS: ServerOption[] = [
  {
    env: 'MCP_TOOLSETS', alias: 'toolsets', fallback: 'all',
    about: `Which groups of tools load in full; the rest stay listed and load on first use (a smaller tool list). One or more of ${Object.keys(TOOLSETS).join(', ')}, or core (only the always-loaded tools), or all.`,
    check(value) {
      const names = value.split(/[,\s]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
      if (!names.length) return { error: 'name at least one toolset, or core, or all' };
      const unknown = parseToolsetSelection(names.join(',')).unknown;
      if (unknown.length) return { error: `unknown toolset${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')} (valid: ${Object.keys(TOOLSETS).join(', ')}, core, all)` };
      return { value: names.join(',') };
    },
  },
  { env: 'MCP_REPORT_POINTER', alias: 'report-pointer', fallback: 'true', check: onOff,
    about: 'The line a data tool adds to a large result, telling the AI it can present the data as a report.' },
  { env: 'MCP_UPDATE_CHECK', alias: 'update-check', fallback: 'true', check: onOff,
    about: 'The daily check for a newer release, and its notice.' },
  {
    // A folder the user names on purpose (like the report folder); without it a local install keeps these in the
    // settings folder. reports-in-data-dir below only works with it, so setup has to be able to set both.
    env: 'MCP_DATA_DIR', alias: 'data-dir', fallback: 'the settings folder (next to profiles.json)',
    about: 'The folder the server keeps its own files in: app maps (maps/), feedback notes (feedback/), the framework chosen per project, and reports when reports-in-data-dir is on.',
    check(value) {
      const v = value.trim().replace(/^["']|["']$/g, '');
      if (!isAbsolute(v)) return { error: 'use a full path to a folder, such as C:\\Users\\you\\digital-ai-testing-data or /home/you/dai-data' };
      const resolved = resolve(v);
      if (resolved === parse(resolved).root) return { error: 'use a folder, not the root of a drive' };
      return { value: resolved };
    },
  },
  { env: 'MCP_REPORTS_IN_DATA_DIR', alias: 'reports-in-data-dir', fallback: 'false', check: onOff,
    about: 'Save finished reports in the reports/ folder of the data folder (MCP_DATA_DIR); used only when that folder is set.' },
  { env: 'MCP_FEEDBACK_REPORTING', alias: 'feedback-reporting', oldNames: ['MCP_DEBUG_MODE', 'debug'], fallback: 'false', check: onOff,
    about: 'Feedback reporting: the AI records what went wrong or wasted calls, for improving the server.' },
  { env: 'MCP_INSPECTION_MAP', alias: 'inspection-maps', fallback: 'true', check: onOff,
    about: 'A guided inspection session records a map of the screens it goes through (saved when it stops; never typed values).' },
  {
    env: 'MCP_FRAMEWORK_CHOICE', alias: 'framework-choice', fallback: 'ask',
    about: 'ask: the user chooses the test framework once per project. trust-caller: the framework the AI passes is used without asking (a pipeline or evaluation with nobody to ask).',
    check(value) {
      const v = value.trim().toLowerCase();
      return v === 'ask' || v === 'trust-caller' ? { value: v } : { error: 'use ask or trust-caller' };
    },
  },
  {
    env: 'MCP_SESSION_IDLE_TIMEOUT_SECONDS', alias: 'idle-timeout', fallback: '300',
    about: 'How many seconds an inspection session may sit idle before the platform ends it (60 to 1800).',
    check(value) {
      const n = Number(value.trim());
      if (!Number.isInteger(n) || n < 60 || n > 1800) return { error: 'use a whole number of seconds from 60 to 1800' };
      return { value: String(n) };
    },
  },
  { env: 'REQUEST_TIMEOUT_MS', alias: 'request-timeout', fallback: '30000 (30 s)', check: duration(5_000, 600_000),
    about: 'How long one call to the Digital.ai API may take.' },
  { env: 'UPLOAD_TIMEOUT_MS', alias: 'upload-timeout', fallback: '120000 (2 min)', check: duration(10_000, 3_600_000),
    about: 'How long an app or file upload may take.' },
  { env: 'USAGE_REPORT_TIMEOUT_MS', alias: 'usage-report-timeout', fallback: '240000 (4 min)', check: duration(30_000, 3_600_000),
    about: 'How long a usage-report export may take before it is abandoned.' },
  { env: 'INSPECTION_SESSION_TIMEOUT_MS', alias: 'session-start-timeout', fallback: '120 s (240 s for emulators, simulators and car projection)', check: duration(30_000, 1_800_000),
    about: 'How long starting a session on a device may take.' },
  { env: 'ACCESS_PROBE_TIMEOUT_MS', alias: 'access-check-timeout', fallback: '8000 (8 s)', check: duration(1_000, 60_000),
    about: 'How long the check of what a profile\'s key may do (its role) may take.' },
  { env: 'MCP_REPORT_SYNC_LIMIT_MS', alias: 'report-wait', fallback: '45000 (45 s)', check: duration(5_000, 600_000),
    about: 'A report expected to take longer than this is offered as a background job instead of making the AI wait.' },
  { env: 'MCP_SHUTDOWN_TIMEOUT_MS', alias: 'shutdown-timeout', fallback: '8000 (8 s)', check: duration(0, 60_000),
    about: 'How long the server waits for open device sessions to close when the AI client stops it.' },
  { env: 'MCP_FORM_TIMEOUT_MS', alias: 'form-timeout', fallback: '120000 (2 min)', check: duration(10_000, 1_800_000),
    about: 'How long the framework choice form waits for an answer before the AI asks in the chat instead.' },
  {
    env: 'TEST_ORCHESTRATOR_JAR_URL', alias: 'orchestrator-jar-url', fallback: 'the pinned download',
    about: 'Where the Test Orchestrator agent JAR is downloaded from (set orchestrator-jar-sha256 with it).',
    check(value) {
      const v = value.trim();
      try { if (new URL(v).protocol === 'https:') return { value: v }; } catch { /* not a URL */ }
      return { error: 'use an https:// address' };
    },
  },
  {
    env: 'TEST_ORCHESTRATOR_JAR_SHA256', alias: 'orchestrator-jar-sha256', fallback: 'the pinned checksum',
    about: 'The SHA-256 of the JAR at orchestrator-jar-url; a download that does not match is refused.',
    check(value) {
      const v = value.trim().toLowerCase();
      return /^[0-9a-f]{64}$/.test(v) ? { value: v } : { error: 'use the 64-character hexadecimal SHA-256' };
    },
  },
];

/** A setting this server still reads but no longer offers: doctor names it and `setup doctor --migrate` replaces it. */
export interface DeprecatedSetting {
  name: string;
  /** What to use instead. */
  replacement: string;
  /** A value carried over to an option (MCP_DEBUG_MODE → MCP_FEEDBACK_REPORTING). */
  option?: string;
  /** The kind of file a deprecated folder holds; migrate moves them into the data folder. */
  files?: 'maps' | 'feedback' | 'frameworks' | 'reports';
}

export const DEPRECATED_SETTINGS: DeprecatedSetting[] = [
  { name: 'MCP_DEBUG_MODE', replacement: 'feedback-reporting (MCP_FEEDBACK_REPORTING)', option: 'MCP_FEEDBACK_REPORTING' },
  { name: 'MCP_REMEDIATION_DIR', replacement: 'data-dir (feedback notes go to <data folder>/feedback/)', files: 'feedback' },
  { name: 'MCP_FEEDBACK_DIR', replacement: 'data-dir (feedback notes go to <data folder>/feedback/)', files: 'feedback' },
  { name: 'MCP_EXPLORATION_DIR', replacement: 'data-dir (maps go to <data folder>/maps/)', files: 'maps' },
  { name: 'MCP_FRAMEWORK_CHOICE_DIR', replacement: 'data-dir (framework choices go to <data folder>/test-frameworks.json)', files: 'frameworks' },
  { name: 'MCP_REPORT_DIR', replacement: 'data-dir with reports-in-data-dir on (reports go to <data folder>/reports/)', files: 'reports' },
];

export const findDeprecatedSetting = (name: string) => DEPRECATED_SETTINGS.find((d) => d.name.toLowerCase() === name.trim().toLowerCase());

/** By variable name or short name, whatever the case. Old names are matched only with `includeOld` (reading a stored file). */
export function findServerOption(name: string, includeOld = false): ServerOption | undefined {
  const wanted = name.trim().toLowerCase();
  return SERVER_OPTIONS.find((o) => o.env.toLowerCase() === wanted || o.alias === wanted || (includeOld && (o.oldNames ?? []).some((n) => n.toLowerCase() === wanted)));
}

/** Old names of options found in the stored options (`debug`, `MCP_DEBUG_MODE`): doctor names them, migrate renames them. */
export function storedOldOptionNames(env: NodeJS.ProcessEnv = process.env): Array<{ stored: string; option: ServerOption }> {
  if (!isStoreEnabled(env)) return [];
  const stored = readStoreFileRaw(env).data?.options;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return [];
  return Object.keys(stored).flatMap((k) => {
    const o = findServerOption(k, true);
    return o && !findServerOption(k) ? [{ stored: k, option: o }] : [];
  });
}

/** The options in the profiles file that can be used, and a line for each entry that cannot (it is skipped, never fatal). */
export function readStoredOptions(env: NodeJS.ProcessEnv = process.env): { options: Record<string, string>; problems: string[] } {
  const options: Record<string, string> = {};
  const problems: string[] = [];
  if (!isStoreEnabled(env)) return { options, problems };
  const raw = readStoreFileRaw(env);
  const stored = raw.data?.options;
  if (stored === undefined) return { options, problems };
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return { options, problems: ['"options" in the profiles file is not an object; it is ignored'] };
  for (const [name, value] of Object.entries(stored as Record<string, unknown>)) {
    const option = findServerOption(name, true);
    if (!option) { problems.push(`option "${name}" is not one this server stores; it is ignored`); continue; }
    const checked = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? option.check(String(value)) : { error: 'the value is not text' };
    if ('error' in checked) problems.push(`option ${option.env}: ${checked.error}; it is ignored`);
    else options[option.env] = checked.value;
  }
  return { options, problems };
}

let lastApplied: { applied: Record<string, string>; overridden: string[]; problems: string[] } | null = null;

/**
 * Put the stored options into `env` (the server's own environment) where the variable is not set already. Called once at
 * start, after a .env file was read and before anything reads an option. Never throws.
 */
export function applyStoredOptions(env: NodeJS.ProcessEnv = process.env): { applied: Record<string, string>; overridden: string[]; problems: string[] } {
  const result = { applied: {} as Record<string, string>, overridden: [] as string[], problems: [] as string[] };
  try {
    const { options, problems } = readStoredOptions(env);
    result.problems = problems;
    for (const [name, value] of Object.entries(options)) {
      // The client's configuration wins, under the option's current name or a name it had before.
      const option = findServerOption(name);
      if ([name, ...(option?.oldNames ?? []).filter((n) => /^[A-Z_]+$/.test(n))].some((n) => (env[n] ?? '').trim())) result.overridden.push(name);
      else { env[name] = value; result.applied[name] = value; }
    }
  } catch (e) {
    result.problems.push(`the stored options could not be read: ${(e as Error).message}`);
  }
  if (env === process.env) lastApplied = result;
  return result;
}

/** One line for get_server_info when this server was started with settings from before 3.0, else null. */
export function deprecatedSettingsLine(env: NodeJS.ProcessEnv = process.env): string | null {
  const set = DEPRECATED_SETTINGS.filter((d) => env[d.name]?.trim()).map((d) => `${d.name} → ${d.replacement}`);
  return set.length ? `Settings from before 3.0 (still read): ${set.join('; ')}. The user can replace them with: setup doctor --migrate` : null;
}

/** One line for get_server_info, or null when no stored option is in effect. */
export function serverOptionsStatusLine(): string | null {
  if (!lastApplied) return null;
  const set = Object.entries(lastApplied.applied).map(([k, v]) => `${k}=${v}`);
  if (!set.length && !lastApplied.problems.length && !lastApplied.overridden.length) return null;
  return `Server options from setup: ${set.join(', ') || 'none in effect'}${lastApplied.overridden.length ? ` (set in the client's configuration instead: ${lastApplied.overridden.join(', ')})` : ''}` +
    `${lastApplied.problems.length ? ` · ${lastApplied.problems.join('; ')}` : ''}`;
}

export function resetServerOptionsForTests(): void { lastApplied = null; }
