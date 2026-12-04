/**
 * Feedback reporting (MCP_FEEDBACK_REPORTING=true) — remediation capture for ongoing improvement of the MCP.
 *
 * Off by default, and off means no behaviour change: nothing is logged or nudged, and record_feedback_note (always
 * listed) records nothing. set_feedback_reporting switches it on or off for the running process only; a restart goes back to
 * MCP_FEEDBACK_REPORTING.
 * On, three things work together:
 *  1. A server-side EVENT LOG of what the MCP observes itself — every tool call with timing, response size (a token
 *     proxy), outcome (ok / error / guard), and "retried after an error or guard" signals. The agent can't under-report
 *     these. Written to <project>/mcp-feedback/<session>.events.jsonl when the server runs on the user's machine
 *     (MCP_DEPLOYMENT_MODE=local); kept in memory under Docker, where the server's filesystem is the container's.
 *  2. record_feedback_note — a structured tool the agent calls for what only it can know (user corrections, giving
 *     up, a better path, unclear guidance). Local: appended to <project>/mcp-feedback/<session>.md. Docker: the note
 *     text is returned for the agent to save in mcp-feedback/ of the project it is working in.
 * <project> = the CLIENT's project (the folder the agent works in), so notes sit next to the app/tests they are about:
 * MCP_FEEDBACK_DIR → the client's workspace roots (MCP roots/list) → ./mcp-feedback in the folder the server was
 * started in, if that looks like a project → nowhere (in memory, notes returned — as under Docker). Never the home
 * folder, a drive root or a system folder. The folder gets its own ".gitignore" containing "*" so it never ends up in the
 * customer's repo. Files carry the machine and user name so notes from different machines can be told apart.
 *  3. NUDGES — one line placed FIRST in an error or guard response (a `_debugMode` field in JSON, else a leading text
 *     item), prompting a note at the moment it matters.
 * Everything written or returned is redacted (keys, JWTs, emails, signed-URL parameters).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'fs';
import { homedir, hostname, userInfo } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { createHash, randomBytes } from 'crypto';
import { getDeploymentMode } from './deployment-mode.js';
import { dataDir } from './data-dir.js';
import { isStoreEnabled, storeDir } from './credential-store.js';
import { isMountedFolder } from './map-storage.js';

/**
 * The folder that holds the notes and event logs: `feedback/<project>/` in the server's data folder (MCP_DATA_DIR, else
 * the settings folder beside the credential store), one subfolder per project so notes from a client with no project
 * folder (Claude Desktop) are kept too. Without either (the credential store switched off and no MCP_DATA_DIR) it is
 * `mcp-feedback/` in the client's project, as before (named remediation/ before 3.0).
 */
export const FEEDBACK_FOLDER = 'mcp-feedback';
export const FEEDBACK_DATA_FOLDER = 'feedback';

/**
 * The variable that set the mode: MCP_FEEDBACK_REPORTING, else the name it had before 3.0 (MCP_DEBUG_MODE), so existing
 * client configurations keep working. Empty counts as unset.
 */
export function feedbackSettingName(): 'MCP_FEEDBACK_REPORTING' | 'MCP_DEBUG_MODE' {
  return (process.env.MCP_FEEDBACK_REPORTING ?? '').trim() || !(process.env.MCP_DEBUG_MODE ?? '').trim() ? 'MCP_FEEDBACK_REPORTING' : 'MCP_DEBUG_MODE';
}

/** The configured value, read live (like getDeploymentMode) so tests can flip it; "true"/"1"/"yes", case-insensitive. */
export function configuredDebugMode(): boolean {
  return /^(true|1|yes)$/i.test((process.env[feedbackSettingName()] ?? '').trim());
}

/** The notes folder set by the user: MCP_FEEDBACK_DIR, else MCP_REMEDIATION_DIR (its name before 3.0). */
function configuredFeedbackDir(): string | undefined {
  return process.env.MCP_FEEDBACK_DIR || process.env.MCP_REMEDIATION_DIR || undefined;
}

/**
 * set_feedback_reporting's choice for this process — undefined = follow the configuration. Kept in memory only, so a restart
 * goes back to MCP_FEEDBACK_REPORTING.
 */
let debugOverride: boolean | undefined;
const debugModeListeners = new Set<(on: boolean) => void>();

/** Feedback reporting right now: set_feedback_reporting's choice for this process, else MCP_FEEDBACK_REPORTING. */
export function isDebugMode(): boolean {
  return debugOverride ?? configuredDebugMode();
}

/** true when set_feedback_reporting has changed the mode away from the configuration for this process. */
export function debugModeOverridden(): boolean {
  return debugOverride !== undefined && debugOverride !== configuredDebugMode();
}

/** Turn feedback reporting on or off until the server restarts. Listeners (index.ts: tool list, session) hear only real changes. */
export function setDebugMode(on: boolean): { changed: boolean } {
  const before = isDebugMode();
  debugOverride = on === configuredDebugMode() ? undefined : on;
  const changed = before !== on;
  if (changed) {
    for (const l of debugModeListeners) {
      try {
        l(on);
      } catch (e) {
        console.error(`[debug-mode] change listener failed: ${(e as Error).message}`);
      }
    }
  }
  return { changed };
}

export function onDebugModeChange(listener: (on: boolean) => void): () => void {
  debugModeListeners.add(listener);
  return () => debugModeListeners.delete(listener);
}

export function resetDebugModeForTests(): void {
  debugOverride = undefined;
  debugModeListeners.clear();
}

export const REMEDIATION_CATEGORIES = ['error', 'unclear-guidance', 'user-correction', 'gave-up', 'better-path', 'improvement'] as const;
export type RemediationCategory = (typeof REMEDIATION_CATEGORIES)[number];

export const CATEGORY_TITLES: Record<RemediationCategory, string> = {
  error: 'Error encountered',
  'unclear-guidance': 'Wasted effort — unclear MCP guidance',
  'user-correction': 'Corrected or stopped by the user',
  'gave-up': 'Gave up',
  'better-path': 'Found a better path than the MCP recommended',
  improvement: 'Improvement opportunity',
};

// ── Session ──────────────────────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, '0');
/** yyyymmddhhmmss in local time (the user reads these names in their own directory). */
export function remediationStamp(d: Date): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

interface SessionInfo {
  id: string;
  startedAt: Date;
  mcpVersion: string;
  toolsets: string;
  client: () => { name?: string; version?: string } | undefined;
  /** The client's workspace folders (MCP roots), as file:// URIs. */
  roots?: () => Promise<string[]>;
  /** The Digital.ai project of the active profile: names the notes of a session with no project folder. */
  cloudProject?: () => Promise<string | undefined>;
  location?: RemediationLocation;
  /** How feedback reporting came on when the session started: the configuration, or set_feedback_reporting mid-run. */
  enabledBy: 'MCP_FEEDBACK_REPORTING' | 'set_feedback_reporting';
}

/**
 * 'data-dir': <data folder>/feedback/<project>. 'none': nowhere to write to; events stay in memory and notes are
 * returned, as under Docker without a mounted folder.
 */
export type LocationSource = 'env' | 'data-dir' | 'client-roots' | 'start-folder' | 'none';
export interface RemediationLocation {
  dir: string;
  source: LocationSource;
  /** 'data-dir' only: the project subfolder's name, and what named it. */
  project?: string;
  projectFrom?: 'client-roots' | 'start-folder' | 'client';
}

let session: SessionInfo | null = null;

/** Called once at startup when feedback reporting is on. The short random suffix keeps parallel sessions apart. */
export function startRemediationSession(opts: { mcpVersion: string; toolsets: string; client: SessionInfo['client']; roots?: SessionInfo['roots']; cloudProject?: SessionInfo['cloudProject']; now?: Date }): SessionInfo {
  const startedAt = opts.now ?? new Date();
  session = { id: `${remediationStamp(startedAt)}-${randomBytes(2).toString('hex')}`, startedAt, mcpVersion: opts.mcpVersion, toolsets: opts.toolsets, client: opts.client, roots: opts.roots, cloudProject: opts.cloudProject, enabledBy: debugModeOverridden() ? 'set_feedback_reporting' : 'MCP_FEEDBACK_REPORTING' };
  events.length = 0;
  lastOutcome.clear();
  nudged.clear();
  guarded.clear();
  notesWritten = 0;
  sessionHeaderWritten = false;
  return session;
}

export function getRemediationSession(): SessionInfo | null {
  return session;
}

const PROJECT_MARKERS = [
  '.git', 'package.json', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts',
  'pyproject.toml', 'requirements.txt', 'Package.swift', 'go.mod', '.claude', '.mcp.json', '.vscode',
];

/**
 * A folder counts as a project if it has a typical marker — never the home folder or a filesystem root. Clients that
 * send no roots start stdio servers from odd places (C:\Windows\System32, a drive root, ~): writing there would fail
 * or litter, so those get no folder at all rather than a fallback.
 */
export function looksLikeProject(dir: string): boolean {
  try {
    if (!dir || dir === homedir() || /^([A-Za-z]:)?[\\/]?$/.test(dir) || !statSync(dir).isDirectory()) return false;
    if (PROJECT_MARKERS.some((m) => existsSync(join(dir, m)))) return true;
    return readdirSync(dir).some((n) => /\.(xcodeproj|xcworkspace|sln|csproj)$/i.test(n));
  } catch {
    return false;
  }
}

/**
 * The server's start folder names the user's project. Never under Docker: there it is the image's own folder (/app,
 * which holds the server's package.json), so counting it would name every Docker session's notes feedback/app-<hash>.
 */
export function startFolderIsProject(cwd: string): boolean {
  return getDeploymentMode() === 'local' && looksLikeProject(cwd);
}

/** ./remediation in the start folder when it is a project; otherwise nowhere ('none'). Never the home folder. */
export function locateStartFolder(cwd: string): RemediationLocation {
  return startFolderIsProject(cwd) ? { dir: join(cwd, FEEDBACK_FOLDER), source: 'start-folder' } : { dir: '', source: 'none' };
}

/**
 * Where feedback notes go, said whether or not feedback reporting is on ("where would they go?" has an answer either way).
 */
export function feedbackWhere(env: NodeJS.ProcessEnv = process.env): string {
  const set = env.MCP_FEEDBACK_DIR?.trim();
  if (set) return `${set} (MCP_FEEDBACK_DIR)`;
  const root = feedbackDataRoot(env);
  return root ? join(root, '<project>') : `${FEEDBACK_FOLDER}/ in the project the client works in`;
}

/**
 * The folder project subfolders of notes go in: <MCP_DATA_DIR>/feedback, else <settings folder>/feedback (local installs
 * with the credential store on). Undefined = the older place, mcp-feedback/ in the client's project.
 */
export function feedbackDataRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const d = dataDir(env);
  if (d) return join(d, FEEDBACK_DATA_FOLDER);
  return getDeploymentMode() === 'local' && isStoreEnabled(env) ? join(storeDir(env), FEEDBACK_DATA_FOLDER) : undefined;
}

const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40);

/**
 * The project subfolder's name for a project folder: its own name, plus a short hash of its full path, so two projects
 * that are both called "app" never share a folder (the same folder always gets the same name).
 */
export function projectFolderName(path: string, platform: NodeJS.Platform = process.platform): string {
  const full = platform === 'win32' ? path.toLowerCase().replace(/\\/g, '/') : path;
  const name = slug(full.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '') || 'project';
  return `${name}-${createHash('sha1').update(full.replace(/\/+$/, '')).digest('hex').slice(0, 6)}`;
}

/** The name for a session with no project folder: the client, and the Digital.ai project of the active profile. */
export function clientProjectName(clientName: string | undefined, cloudProject: string | undefined): string {
  const parts = [slug(clientName ?? '') || 'unknown-client', ...(cloudProject && slug(cloudProject) ? [slug(cloudProject)] : [])];
  return parts.join('_');
}

/** Synchronous best guess — used until (or instead of) the roots-aware resolution. */
function locateWithoutRoots(): RemediationLocation {
  const set = configuredFeedbackDir();
  if (set) return { dir: set, source: 'env' };
  const root = feedbackDataRoot();
  if (root) {
    // The start folder names the project when it is one; the client's name is not known yet.
    const cwd = process.cwd();
    const project = startFolderIsProject(cwd) ? projectFolderName(cwd) : clientProjectName(undefined, undefined);
    return { dir: join(root, project), source: 'data-dir', project, projectFrom: startFolderIsProject(cwd) ? 'start-folder' : 'client' };
  }
  return locateStartFolder(process.cwd());
}

/** The client's first workspace folder that exists, if the client shares any. */
async function firstRoot(): Promise<string | undefined> {
  if (!session?.roots) return undefined;
  try {
    for (const uri of await session.roots()) {
      const path = uri.startsWith('file:') ? fileURLToPath(uri) : uri;
      if (existsSync(path) && statSync(path).isDirectory()) return path;
    }
  } catch {
    // Client without roots support, or it did not answer.
  }
  return undefined;
}

/**
 * Where this session's files go, resolved once (the client's roots are only available after it has connected):
 *  1. MCP_FEEDBACK_DIR (files directly in it);
 *  2. the data folder (MCP_DATA_DIR, else the settings folder): feedback/<project>, the project named by the client's
 *     workspace folder, else the server's start folder when it is a project, else the client and the Digital.ai project;
 *  3. without a data folder: mcp-feedback/ in the client's workspace folder, else in the start folder when it is a
 *     project, else none (in memory, notes returned to the agent).
 */
export async function resolveRemediationLocation(): Promise<RemediationLocation> {
  if (session?.location) return session.location;
  const set = configuredFeedbackDir();
  let loc: RemediationLocation | null = set ? { dir: set, source: 'env' } : null;
  const root = loc ? undefined : feedbackDataRoot();
  if (!loc && root) {
    const folder = await firstRoot();
    const cwd = process.cwd();
    let project: string, projectFrom: RemediationLocation['projectFrom'];
    if (folder) { project = projectFolderName(folder); projectFrom = 'client-roots'; }
    else if (startFolderIsProject(cwd)) { project = projectFolderName(cwd); projectFrom = 'start-folder'; }
    else {
      const cloud = await session?.cloudProject?.().catch(() => undefined);
      project = clientProjectName(session?.client()?.name, cloud);
      projectFrom = 'client';
    }
    loc = { dir: join(root, project), source: 'data-dir', project, projectFrom };
  }
  if (!loc) {
    const folder = await firstRoot();
    if (folder) loc = { dir: join(folder, FEEDBACK_FOLDER), source: 'client-roots' };
  }
  loc ??= locateStartFolder(process.cwd());
  if (session) session.location = loc;
  return loc;
}

/** The resolved folder, or the best synchronous guess before resolution. */
export function remediationDir(): string {
  return (session?.location ?? locateWithoutRoots()).dir;
}

/** Create the folder with a ".gitignore" of "*" so it can never be committed to the project it lives in. */
export function ensureRemediationDir(dir: string = remediationDir()): void {
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, '.gitignore');
  if (!existsSync(ignore)) {
    writeFileSync(ignore, '# Debug-mode feedback notes (digital-ai-testing-mcp) — may contain customer data; never commit.\n*\n');
  }
}

/**
 * Whether the server writes the files itself: on a local install whenever there is a folder; under Docker only into a
 * MOUNTED folder the user named (MCP_DATA_DIR or MCP_FEEDBACK_DIR), since anything else is lost with the container.
 */
export function canWriteLocally(): boolean {
  const loc = session?.location ?? locateWithoutRoots();
  if (loc.source === 'none') return false;
  if (getDeploymentMode() === 'local') return true;
  return (loc.source === 'env' || loc.source === 'data-dir') && isMountedFolder(loc.dir);
}

// ── Redaction ────────────────────────────────────────────────────────────────

/** Strip credentials and personal data before anything is written or returned. */
export function redact(text: string): string {
  let out = text;
  // Exact configured secrets first (any profile), so even an unusual key format is caught.
  for (const [k, v] of Object.entries(process.env)) {
    if (v && v.length >= 12 && /(ACCESS_KEY|_KEY$|TOKEN|SECRET|PASSWORD)/i.test(k)) out = out.split(v).join('[REDACTED_KEY]');
  }
  return out
    .replace(/eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, '[REDACTED_JWT]')
    .replace(/\baut_\d_[\w-]{8,}/g, '[REDACTED_KEY]')
    .replace(/\b(Bearer)\s+[\w.~+/-]{12,}=*/gi, '$1 [REDACTED]')
    .replace(/((?:access_?key|api_?key|token|password|secret|signature|sig)["']?\s*[:=]\s*["']?)[^\s"'&,}]{6,}/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|key|signature|sig|X-Amz-Signature|X-Amz-Credential)=)[^&\s"']+/gi, '$1[REDACTED]')
    // The last domain label is letters (.com, .ai): a package spec such as name@1.2.0-beta.1 is not an address.
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]');
}

// ── Event log ────────────────────────────────────────────────────────────────

export type Outcome = 'ok' | 'error' | 'guard';

export interface ToolEvent {
  type: 'tool';
  at: string;
  tool: string;
  ms: number;
  outcome: Outcome;
  responseChars: number;
  args: Record<string, string>;
  /** The previous call to this tool ended in error/guard — a retry, often caused by unclear guidance. */
  retryAfter?: Exclude<Outcome, 'ok'>;
  /** Identical arguments to the previous call — a repeat that cannot have helped. */
  repeatedArgs?: boolean;
  /** A toolset placeholder fired (the toolset was not loaded) — one extra round trip. */
  placeholder?: boolean;
  /** First line of an error/guard response, for context. */
  detail?: string;
}

const MAX_MEMORY_EVENTS = 300;
const events: ToolEvent[] = [];
const lastOutcome = new Map<string, { outcome: Outcome; argsKey: string }>();
const nudged = new Set<string>();
/** Tools that answered with a guard once already this session (see nudgeFor). */
const guarded = new Set<string>();
let notesWritten = 0;
let sessionHeaderWritten = false;

/** Guard responses are deliberate stops (selector gate, size guard, confirmDeletion previews) — not failures. */
export function classifyOutcome(result: unknown): { outcome: Outcome; text: string } {
  const r = result as { isError?: boolean; content?: Array<{ type?: string; text?: string }> } | undefined;
  const text = (r?.content ?? []).map((c) => (c.type === 'text' ? c.text ?? '' : '')).join('\n');
  // Guard messages announce themselves in their opening lines. Scanning the whole response, case-insensitively,
  // counted generated test code that merely contained the word "blocked" as a guard — and nudged on it
  // (successful generated-test answers were logged as guards).
  const head = text.slice(0, 400);
  const guard =
    /"status":\s*"blocked"|⛔|\bBLOCKED\b|guard triggered|Preview — nothing has been shared|Nothing was executed/.test(head) ||
    /confirmDeletion:\s*true|confirmPublicShare:\s*true|confirmLargeExport/i.test(head);
  if (guard) return { outcome: 'guard', text };
  return { outcome: r?.isError ? 'error' : 'ok', text };
}

/** Arguments that carry what a user typed or a secret: stored as a length only, never the value. `redact()` catches keys,
 *  tokens and emails by shape, but a typed password has no shape, so typed text is stored as its length only. */
const TYPED_TEXT_ARGS: Record<string, readonly string[]> = {
  type_into_element: ['text'],
  device_control: ['text'], // set_clipboard
};
const SECRET_ARG_RE = /pass(word|phrase)|secret/i;

export function isSensitiveArg(tool: string, key: string): boolean {
  return SECRET_ARG_RE.test(key) || (TYPED_TEXT_ARGS[tool]?.includes(key) ?? false);
}

function summarizeArgs(tool: string, args: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!args || typeof args !== 'object') return out;
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    // JSON.stringify(undefined) is undefined, not a string — never let the bookkeeping throw on an odd argument.
    const s = typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v));
    if (isSensitiveArg(tool, k)) {
      out[k] = `‹${s.length} chars, not recorded›`;
      continue;
    }
    out[k] = redact(s.length > 160 ? `${s.slice(0, 160)}…(${s.length} chars)` : s);
  }
  return out;
}

function sessionFileBase(): string | null {
  return session ? join(remediationDir(), session.id) : null;
}

function writeEventLine(obj: unknown): void {
  const base = sessionFileBase();
  if (!base || !canWriteLocally()) return;
  try {
    ensureRemediationDir();
    // The header goes in whenever the file is missing, not once per process: the log can be moved away while the server
    // is still running, and the events that follow must still start with a session line.
    const file = `${base}.events.jsonl`;
    if (!existsSync(file)) {
      appendFileSync(file, JSON.stringify({ type: 'session', ...sessionMeta(), ...(sessionHeaderWritten && { continued: true }) }) + '\n');
      sessionHeaderWritten = true;
    }
    appendFileSync(file, JSON.stringify(obj) + '\n');
  } catch (e) {
    console.error(`[debug-mode] could not write the event log: ${(e as Error).message}`);
  }
}

function currentUser(): string {
  try {
    return userInfo().username;
  } catch {
    return process.env.USERNAME || process.env.USER || 'unknown';
  }
}

function sessionMeta() {
  const c = session?.client();
  return {
    machine: hostname(),
    user: currentUser(),
    location: session?.location?.source ?? locateWithoutRoots().source,
    project: (session?.location ?? locateWithoutRoots()).project,
    projectFrom: (session?.location ?? locateWithoutRoots()).projectFrom,
    session: session?.id,
    startedAt: session?.startedAt.toISOString(),
    mcpVersion: session?.mcpVersion,
    deploymentMode: getDeploymentMode(),
    toolsets: session?.toolsets,
    client: c ? `${c.name ?? '?'} ${c.version ?? ''}`.trim() : 'unknown',
    enabledBy: session?.enabledBy,
  };
}

export function recordToolEvent(e: { tool: string; args: unknown; ms: number; result: unknown; placeholder?: boolean }): ToolEvent {
  const classified = classifyOutcome(e.result);
  // A placeholder's guidance text says "Nothing was executed", which the guard regex matches — but a placeholder is
  // its own signal (the `placeholder` flag), not a guard, and the real call that follows is not a "retry after a guard".
  const outcome: Outcome = e.placeholder && !(e.result as { isError?: boolean } | undefined)?.isError ? 'ok' : classified.outcome;
  const text = classified.text;
  const args = summarizeArgs(e.tool, e.args);
  const argsKey = JSON.stringify(args);
  const prev = lastOutcome.get(e.tool);
  const ev: ToolEvent = {
    type: 'tool',
    at: new Date().toISOString(),
    tool: e.tool,
    ms: e.ms,
    outcome,
    responseChars: text.length,
    args,
    ...(prev && prev.outcome !== 'ok' ? { retryAfter: prev.outcome } : {}),
    ...(prev && prev.argsKey === argsKey ? { repeatedArgs: true } : {}),
    ...(e.placeholder ? { placeholder: true } : {}),
    ...(outcome !== 'ok' ? { detail: redact(text.split('\n').find((l) => l.trim()) ?? '').slice(0, 300) } : {}),
  };
  // Placeholder calls carry no arguments, so they must not make the first real call look like a repeat.
  if (!e.placeholder) lastOutcome.set(e.tool, { outcome, argsKey });
  events.push(ev);
  if (events.length > MAX_MEMORY_EVENTS) events.shift();
  writeEventLine(ev);
  return ev;
}

export function getRecordedEvents(): readonly ToolEvent[] {
  return events;
}

/** Compact, objective summary for a note: what the server saw, so the agent's account can be checked against it. */
export function summarizeEvents(list: readonly ToolEvent[] = events): string {
  if (list.length === 0) return 'No tool calls recorded yet.';
  const by = (o: Outcome) => list.filter((e) => e.outcome === o).length;
  const chars = list.reduce((n, e) => n + e.responseChars, 0);
  const retries = list.filter((e) => e.retryAfter).map((e) => e.tool);
  const repeats = list.filter((e) => e.repeatedArgs).map((e) => e.tool);
  const placeholders = list.filter((e) => e.placeholder).map((e) => e.tool);
  const biggest = [...list].sort((a, b) => b.responseChars - a.responseChars).slice(0, 3).map((e) => `${e.tool} (${e.responseChars} chars)`);
  const problems = list.filter((e) => e.outcome !== 'ok').slice(-5).map((e) => `${e.tool} → ${e.outcome}: ${e.detail ?? ''}`);
  return [
    `${list.length} tool calls: ${by('ok')} ok, ${by('error')} error, ${by('guard')} guard; ${chars} response chars in total.`,
    retries.length ? `Retried after an error/guard: ${[...new Set(retries)].join(', ')}.` : null,
    repeats.length ? `Repeated with identical arguments: ${[...new Set(repeats)].join(', ')}.` : null,
    placeholders.length ? `Toolset placeholders fired: ${[...new Set(placeholders)].join(', ')}.` : null,
    `Largest responses: ${biggest.join(', ')}.`,
    problems.length ? `Recent problems:\n${problems.map((p) => `  - ${p}`).join('\n')}` : null,
  ].filter(Boolean).join('\n');
}

// ── Nudges ───────────────────────────────────────────────────────────────────

/**
 * Tools whose "error" is their normal answer: validate_test_script returns isError for a "fail" verdict, which is the
 * tool working, and a reminder there reads like an MCP malfunction.
 */
const NO_NUDGE_TOOLS: ReadonlySet<string> = new Set(['record_feedback_note', 'validate_test_script', 'set_feedback_reporting']);

/**
 * One reminder per tool + outcome + distinct message per session. Keyed on the message too, so a second, different
 * error from the same tool still gets one. Expected outcomes are exempt: feedback reporting exists to improve the MCP and cut wasted tokens,
 * and a deliberate negative test or a guard that worked as intended shows nothing to improve.
 */
export function nudgeFor(tool: string, outcome: Outcome, detail = ''): string | null {
  if (outcome === 'ok' || NO_NUDGE_TOOLS.has(tool)) return null;
  // A first guard is almost always the guard working (a confirm preview, a size check): agents skipped the note
  // every time and the line only cost tokens. A second guard from the same tool may mean its message did not say how
  // to proceed, so the reminder comes then.
  if (outcome === 'guard' && !guarded.has(tool)) { guarded.add(tool); return null; }
  const key = `${tool}:${outcome}:${detail.replace(/\d+/g, '#').slice(0, 80)}`;
  if (nudged.has(key)) return null;
  nudged.add(key);
  return outcome === 'error'
    ? `[feedback reporting] If this error was unexpected or blocked the task, record it with record_feedback_note (category "error") once it is resolved or abandoned. Skip it if the error was expected, e.g. a deliberate negative test.`
    : `[feedback reporting] If this guard was unclear or cost extra calls, record it with record_feedback_note (category "unclear-guidance"). Skip it if the guard worked as intended.`;
}

/**
 * Status line for get_server_info / check_connectivity, so the agent learns the debug-mode state from its first calls.
 * Always present: with no line while off, an agent asked "is feedback reporting on?" could only guess.
 */
export function debugStatusLine(): string {
  const name = feedbackSettingName();
  const old = name === 'MCP_DEBUG_MODE' ? ' (Set by MCP_DEBUG_MODE, the name before 3.0: rename it MCP_FEEDBACK_REPORTING in the client configuration.)' : '';
  const untilRestart = (debugModeOverridden() ? ` Set with set_feedback_reporting for this run; ${name} applies again after a restart.` : '') + old;
  if (!isDebugMode()) {
    return untilRestart
      ? `Feedback reporting: OFF for this run — do not record feedback notes.${untilRestart}`
      : `Feedback reporting: OFF (${name}) — no feedback notes are recorded (this was called debug mode before 3.0). If the user asks, set_feedback_reporting turns it on until the server restarts.${old}`;
  }
  return `Feedback reporting: ON — call record_feedback_note for unexpected errors, unclear guidance, user corrections, giving up, better paths and token-saving ideas (not for expected errors).${untilRestart}`;
}

/**
 * Put the reminder where it is read: inside a JSON payload as a "_debugMode" field (structured data is acted on), or
 * as the FIRST text item otherwise. A trailing footer is skimmed past as boilerplate.
 * `field` names the JSON field — the update notice (src/utils/update-check.ts) is delivered the same way.
 */
export function withNudge<T extends { content?: Array<{ type: string; text?: string }> }>(result: T, nudge: string, field = '_debugMode'): T {
  const content = result.content ?? [];
  const first = content[0];
  if (first?.type === 'text' && first.text) {
    try {
      const parsed: unknown = JSON.parse(first.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const text = JSON.stringify({ [field]: nudge, ...(parsed as Record<string, unknown>) }, null, first.text.includes('\n') ? 2 : 0);
        return { ...result, content: [{ ...first, text }, ...content.slice(1)] };
      }
    } catch {
      // not JSON — fall through to a leading text item
    }
  }
  return { ...result, content: [{ type: 'text', text: nudge }, ...content] };
}

// ── Handler wrapping ─────────────────────────────────────────────────────────

type Handler = (...a: unknown[]) => unknown;

/**
 * Wrap a tool callback: time it, log the event, prepend a nudge on error/guard (withNudge). A successful result is
 * returned unchanged. Every tool is wrapped (set_feedback_reporting can turn feedback reporting on mid-run), so the mode is checked per
 * call: off → the callback runs directly, nothing logged or nudged.
 */
export function instrumentHandler(tool: string, callback: Handler, opts: { placeholder?: boolean } = {}): Handler {
  return async (...a: unknown[]) => {
    if (!isDebugMode()) return callback(...a);
    // Debug-mode bookkeeping must never turn a working tool into a failing one: every step around the real call is
    // guarded, and a bookkeeping error is logged to stderr instead of propagating to the client.
    const safely = <T>(what: string, fn: () => T): T | undefined => {
      try {
        return fn();
      } catch (e) {
        console.error(`[debug-mode] ${what} failed: ${(e as Error).message}`);
        return undefined;
      }
    };
    if (canWriteLocally()) await resolveRemediationLocation().catch((e) => console.error(`[debug-mode] could not resolve the remediation folder: ${(e as Error).message}`));
    const started = Date.now();
    // The note itself is already in the .md file — log only that the call happened.
    const args = opts.placeholder || tool === 'record_feedback_note' ? {} : a[0];
    let result: unknown;
    try {
      result = await callback(...a);
    } catch (e) {
      safely('event log', () => recordToolEvent({ tool, args, ms: Date.now() - started, result: { isError: true, content: [{ type: 'text', text: `thrown: ${(e as Error).message}` }] }, placeholder: opts.placeholder }));
      throw e;
    }
    const ev = safely('event log', () => recordToolEvent({ tool, args, ms: Date.now() - started, result, placeholder: opts.placeholder }));
    const nudge = opts.placeholder || !ev ? null : nudgeFor(tool, ev.outcome, ev.detail ?? '');
    const r = result as { content?: Array<{ type: string; text?: string }> } | undefined;
    if (nudge && r && Array.isArray(r.content)) return withNudge(r, nudge);
    return result;
  };
}

// ── Notes ────────────────────────────────────────────────────────────────────

export interface RemediationNote {
  category: RemediationCategory;
  title: string;
  intent: string;
  whatHappened: string;
  resolution?: string;
  resolved?: boolean;
  tools?: string[];
  wastedCalls?: number;
  userFeedback?: string;
  suggestion?: string;
}

export function noteFileHeader(): string {
  const m = sessionMeta();
  return [
    '---',
    `session: ${m.session}`,
    `started: ${m.startedAt}`,
    `mcpVersion: ${m.mcpVersion}`,
    `deploymentMode: ${m.deploymentMode}`,
    `toolsets: ${m.toolsets}`,
    `client: ${m.client}`,
    `machine: ${m.machine}`,
    `user: ${m.user}`,
    `location: ${m.location}  # env | data-dir | client-roots | start-folder`,
    ...(m.project ? [`project: ${m.project}  # named by ${m.projectFrom === 'client-roots' ? 'the client\'s workspace folder' : m.projectFrom === 'start-folder' ? 'the server\'s start folder' : 'the client and the Digital.ai project (no project folder)'}`] : []),
    `enabledBy: ${m.enabledBy ?? 'MCP_FEEDBACK_REPORTING'}`,
    'debugMode: true  # feedback reporting was on in this session',
    canWriteLocally() ? `eventsLog: ${m.session}.events.jsonl` : 'eventsLog: none (server not on this machine) — see "Server-observed events" in each note',
    '---',
    '',
    `# MCP feedback notes — session ${m.session}`,
    '',
    '',
  ].join('\n');
}

export function formatNote(note: RemediationNote, now: Date = new Date()): string {
  const r = (s: string | undefined) => (s ? redact(s.trim()) : '');
  const lines = [
    `## [${note.category}] ${r(note.title)}`,
    '',
    `- **When:** ${now.toISOString()}`,
    `- **Category:** ${CATEGORY_TITLES[note.category]}`,
    ...(note.tools?.length ? [`- **Tools:** ${note.tools.map((t) => `\`${r(t)}\``).join(', ')}`] : []),
    ...(note.wastedCalls != null ? [`- **Calls that did not move the task forward:** ${note.wastedCalls}`] : []),
    `- **Resolved:** ${note.resolved === true ? 'yes' : note.resolved === false ? 'no' : 'unknown'}`,
    '',
    '### What I was trying to do',
    r(note.intent),
    '',
    '### What happened',
    r(note.whatHappened),
    ...(note.userFeedback ? ['', '### What the user said', r(note.userFeedback)] : []),
    ...(note.resolution ? ['', '### Resolution / workaround', r(note.resolution)] : []),
    ...(note.suggestion ? ['', '### Suggested MCP change', r(note.suggestion)] : []),
  ];
  if (!canWriteLocally()) lines.push('', '### Server-observed events (so far this session)', summarizeEvents());
  return lines.join('\n') + '\n\n';
}

/** Local: append to <remediationDir()>/<session>.md. Otherwise: return the text for the agent to save. */
export function saveNote(note: RemediationNote): { written: string | null; markdown: string; fileName: string; noteNumber?: number } {
  const fileName = `${session?.id ?? remediationStamp(new Date())}.md`;
  const entry = formatNote(note);
  if (!canWriteLocally()) {
    const markdown = notesWritten === 0 ? noteFileHeader() + entry : entry;
    notesWritten++;
    return { written: null, markdown, fileName };
  }
  const path = join(remediationDir(), fileName);
  // Front matter whenever the file is missing — like the event log, it may have been archived while the server ran.
  const markdown = notesWritten === 0 || !existsSync(path) ? noteFileHeader() + entry : entry;
  try {
    ensureRemediationDir();
    appendFileSync(path, markdown);
  } catch {
    // Read-only project folder or similar: hand the note back rather than fail the tool.
    notesWritten++;
    return { written: null, markdown, fileName };
  }
  notesWritten++;
  writeEventLine({ type: 'note', at: new Date().toISOString(), category: note.category, title: redact(note.title) });
  // Which note this is in the file (each note opens with a "## [category]" heading): the file is appended to, and
  // "saved to <file>" alone read as if it had been replaced.
  let noteNumber: number | undefined;
  try { noteNumber = (readFileSync(path, 'utf8').match(/^## \[[\w-]+\] /gm) ?? []).length || undefined; } catch { /* the count is a courtesy */ }
  return { written: path, markdown, fileName, noteNumber };
}

/** Instructions block placed BEFORE the server instructions when feedback reporting is on (kept short — it costs tokens). */
export function debugInstructions(source: 'config' | 'set_feedback_reporting' = 'config'): string {
  const loc = session?.location ?? locateWithoutRoots();
  const where = canWriteLocally()
    ? loc.source === 'data-dir'
      ? 'The server saves each note in its own data folder, under the project you are working in.'
      : 'The server saves each note in an mcp-feedback/ folder of the project you are working in.'
    : 'The tool returns each note as markdown: if you can write files, append it to mcp-feedback/<fileName> in the root of the project you are working in (create the folder, plus mcp-feedback/.gitignore containing "*" so it is never committed); if you cannot, skip saving — never paste notes into the conversation unasked.';
  const how = source === 'config' ? `${feedbackSettingName()}=true` : 'turned on with set_feedback_reporting until the server restarts';
  return `FEEDBACK REPORTING IS ON (${how}). Its purpose is to improve this MCP's functionality and cut wasted tokens. Call record_feedback_note once per occurrence, when it is resolved or abandoned (never interrupt the user's task for it):
1. error — an error you hit: what you were doing, the error, any workaround.
2. unclear-guidance — calls wasted because a tool's guidance was unclear: the request, the misunderstanding, the resolution.
3. user-correction — the user corrected or stopped you: what you did, what they said, the fix.
4. gave-up — you could not complete the request: your understanding of the intent and why it could not be done.
5. better-path — you found a better route than the one the MCP recommended.
6. improvement — anything that would make the experience cleaner or cheaper in tokens.
Do NOT record expected outcomes — deliberate negative tests, errors the user asked you to provoke, or guards that worked as intended — they show nothing to improve. Count calls rather than guessing tokens. Never include credentials. Before you finish a task, make sure each qualifying event has a note. ${where}

`;
}
