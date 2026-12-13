/**
 * Which test framework and language a project's tests are generated in: the USER decides, once per project.
 * Left alone, agents picked a language on their own when no stack was clearly best, and twice
 * created a second test framework next to an existing one.
 *
 * Three parts:
 * - analyseProject: what the client's workspace already holds (build files, test frameworks), read from disk. Only
 *   possible when the server runs on the user's machine and the client shares its workspace folder (roots).
 * - a choice store: the user's answer per project, in the server's own settings folder (next to the credential store),
 *   never in the customer's project. Keyed by the workspace folder, or by the cloud project when there is none.
 * - the decision (decideFramework): use the stored choice; otherwise ask the user (elicitation where the client
 *   supports it, else an answer that tells the agent to ask) — never pick one.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isStoreEnabled, storeDir } from './credential-store.js';
import { dataDir } from './data-dir.js';

export type FrameworkKind = 'mobile' | 'web';
export const MOBILE_LANGUAGES = ['java-junit5', 'java-testng', 'nodejs', 'python', 'robot'] as const;
export const WEB_LANGUAGES = ['java-junit5', 'java-testng', 'nodejs', 'python', 'robot', 'playwright'] as const;
export type FrameworkLanguage = (typeof WEB_LANGUAGES)[number];

export const LANGUAGE_LABELS: Record<FrameworkLanguage, string> = {
  'java-junit5': 'Java + JUnit 5',
  'java-testng': 'Java + TestNG',
  nodejs: 'JavaScript + WebdriverIO',
  python: 'Python + pytest/unittest',
  robot: 'Robot Framework',
  playwright: 'Playwright Test (TypeScript/JavaScript)',
};

export interface DetectedFramework {
  language: FrameworkLanguage;
  /** Files that show it, relative to the workspace folder. */
  evidence: string[];
  /**
   * The Appium server mode the existing tests are built for, read from their pinned clients: Appium Grid tests need the
   * JWP-era clients (java-client 7.x, Appium-Python-Client 2.x, WebdriverIO 7), Appium Server tests the current ones.
   * Empty when the build files name no Appium client (or a version that says neither).
   */
  appiumModes?: AppiumMode[];
}

export type AppiumMode = 'oss' | 'grid';

/** The Appium mode a build file's pinned client is for, if it pins one. */
export function appiumModeOf(name: string, content: string): AppiumMode | undefined {
  const major = (v: string | undefined) => (v ? Number(/\d+/.exec(v)?.[0]) : NaN);
  let m: RegExpExecArray | null;
  if (name === 'pom.xml' || /^build\.gradle(\.kts)?$/.test(name)) {
    // 'io.appium:java-client:11.0.0' and group: 'io.appium', name: 'java-client', version: '7.6.0'
    m = /io\.appium[^\n]{0,30}?java-client[^\d\n]{0,20}(\d+)/.exec(content)
      ?? /<artifactId>\s*java-client\s*<\/artifactId>\s*<version>\s*\[?(\d+)/.exec(content);
    if (!m) return undefined;
    return major(m[1]) <= 7 ? 'grid' : 'oss';
  }
  if (name === 'package.json') {
    m = /"(?:webdriverio|@wdio\/cli)"\s*:\s*"[~^>=\s]*(\d+)/.exec(content);
    if (!m) return undefined;
    return major(m[1]) <= 7 ? 'grid' : 'oss';
  }
  if (name === 'requirements.txt' || name === 'pyproject.toml' || name === 'setup.py' || name === 'pipfile') {
    m = /appium-python-client\W{0,4}(?:==|>=|~=|\^|=)?\s*['"]?(\d+)/i.exec(content);
    if (!m) return undefined;
    return major(m[1]) <= 2 ? 'grid' : 'oss';
  }
  return undefined;
}

export interface ProjectAnalysis {
  /** The folder that was read, or undefined when nothing could be read (no shared folder, or not on this machine). */
  root?: string;
  /** Languages the project is built in (from build files), most evidence first. */
  stacks: string[];
  /** Test automation frameworks already set up in the project. */
  testFrameworks: DetectedFramework[];
  recommendation?: FrameworkLanguage;
  reason: string;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'build', 'target', 'dist', 'out', '.gradle', '.idea', '.vscode', 'venv', '.venv', '__pycache__', 'bin', 'obj', 'Pods', 'DerivedData']);
const MAX_FILES = 4000;

/** Files worth reading, up to 4 folders deep. */
function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= MAX_FILES || depth > 4) return;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      if (out.length >= MAX_FILES) return;
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (!SKIP_DIRS.has(name) && !name.startsWith('.')) walk(p, depth + 1); }
      else out.push(p);
    }
  };
  walk(root, 0);
  return out;
}

const read = (p: string): string => { try { return readFileSync(p, 'utf-8').slice(0, 200_000); } catch { return ''; } };

/** A pure reading of the file list and contents, so it can be tested with fixtures. */
export function analyseFiles(root: string, files: string[], contentOf: (path: string) => string = read): ProjectAnalysis {
  const rel = (p: string) => relative(root, p).replace(/\\/g, '/');
  const stackCount: Record<string, number> = {};
  const found = new Map<FrameworkLanguage, Set<string>>();
  const modes = new Map<FrameworkLanguage, Set<AppiumMode>>();
  const add = (lang: FrameworkLanguage, p: string, content?: string) => {
    if (!found.has(lang)) found.set(lang, new Set());
    found.get(lang)!.add(rel(p));
    const mode = content === undefined ? undefined : appiumModeOf(p.split(/[\\/]/).pop()!.toLowerCase(), content);
    if (mode) { if (!modes.has(lang)) modes.set(lang, new Set()); modes.get(lang)!.add(mode); }
  };
  const stack = (s: string) => { stackCount[s] = (stackCount[s] ?? 0) + 1; };
  for (const p of files) {
    const name = p.split(/[\\/]/).pop()!.toLowerCase();
    if (name === 'pom.xml' || /^build\.gradle(\.kts)?$/.test(name)) {
      stack('Java/Kotlin');
      const c = contentOf(p);
      if (/junit-jupiter|org\.junit\.jupiter/.test(c)) add('java-junit5', p, c);
      if (/org\.testng|testng/.test(c)) add('java-testng', p, c);
    } else if (name === 'testng.xml') add('java-testng', p);
    else if (name === 'package.json') {
      stack('JavaScript/TypeScript');
      const c = contentOf(p);
      if (/"(webdriverio|@wdio\/[a-z-]+)"/.test(c)) add('nodejs', p, c);
      if (/"@playwright\/test"/.test(c)) add('playwright', p);
    } else if (/^wdio\.[a-z.]*conf\.(js|ts|mjs|cjs)$|^wdio\.conf\.(js|ts|mjs|cjs)$/.test(name)) add('nodejs', p);
    else if (/^playwright\.config\.(js|ts|mjs|cjs)$/.test(name)) add('playwright', p);
    else if (name === 'requirements.txt' || name === 'pyproject.toml' || name === 'setup.py' || name === 'pipfile') {
      stack('Python');
      const c = contentOf(p).toLowerCase();
      if (/robotframework/.test(c)) add('robot', p);
      if (/appium-python-client|selenium|pytest/.test(c)) add('python', p, c);
    } else if (name === 'conftest.py' || name === 'pytest.ini') add('python', p);
    else if (name.endsWith('.robot')) add('robot', p);
    else if (name.endsWith('.swift') || name === 'package.swift' || name.endsWith('.xcodeproj')) stack('Swift');
    else if (name.endsWith('.csproj') || name.endsWith('.sln')) stack('C#/.NET');
  }
  const stacks = Object.entries(stackCount).sort((a, b) => b[1] - a[1]).map(([s]) => s);
  const testFrameworks = [...found.entries()].map(([language, ev]) => ({ language, evidence: [...ev].slice(0, 5), ...(modes.has(language) ? { appiumModes: [...modes.get(language)!] } : {}) }));
  let recommendation: FrameworkLanguage | undefined;
  let reason: string;
  if (testFrameworks.length === 1) {
    recommendation = testFrameworks[0].language;
    reason = `The project already has ${LANGUAGE_LABELS[recommendation]} tests (${testFrameworks[0].evidence[0]}): add to that framework rather than creating a second one.`;
  } else if (testFrameworks.length > 1) {
    recommendation = testFrameworks[0].language;
    reason = `The project has more than one test framework (${testFrameworks.map((f) => LANGUAGE_LABELS[f.language]).join(', ')}): the user should say which one new tests belong to.`;
  } else if (stacks[0] === 'Java/Kotlin') {
    recommendation = 'java-junit5'; reason = 'The project is built with Java/Kotlin and has no test framework yet: Java + JUnit 5 fits its build.';
  } else if (stacks[0] === 'JavaScript/TypeScript') {
    recommendation = 'nodejs'; reason = 'The project is a JavaScript/TypeScript project with no test framework yet: WebdriverIO fits its toolchain.';
  } else if (stacks[0] === 'Python') {
    recommendation = 'python'; reason = 'The project is a Python project with no test framework yet: Python fits its toolchain.';
  } else {
    reason = stacks.length
      ? `The project is built with ${stacks.join(', ')}, for which no template exists here: the user should pick the language their team will maintain.`
      : 'Nothing in the project points to a language: the user should pick the language their team will maintain.';
  }
  return { root, stacks, testFrameworks, recommendation, reason };
}

/** Reads the first workspace folder the client shares (file:// URIs on this machine only). */
export function analyseProject(rootUris: string[]): ProjectAnalysis {
  for (const uri of rootUris) {
    let path: string;
    try { path = uri.startsWith('file:') ? fileURLToPath(uri) : uri; } catch { continue; }
    if (!existsSync(path)) continue;
    try { if (!statSync(path).isDirectory()) continue; } catch { continue; }
    return analyseFiles(path, listFiles(path));
  }
  return { stacks: [], testFrameworks: [], reason: 'The workspace cannot be read from here (no shared folder, or the server does not run on your machine): ask the user what the project is built with.' };
}

// ── The choice store ─────────────────────────────────────────────────────────────

interface StoredChoice { language: FrameworkLanguage; chosenAt: string; how: 'asked' | 'confirmed' }
type ChoiceFile = { version: 1; projects: Record<string, Partial<Record<FrameworkKind, StoredChoice>>> };

/** test-frameworks.json: in MCP_FRAMEWORK_CHOICE_DIR, else MCP_DATA_DIR, else the server's settings folder. */
export function choiceStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.MCP_FRAMEWORK_CHOICE_DIR?.trim() || dataDir(env) || storeDir(env), 'test-frameworks.json');
}

function readChoices(path = choiceStorePath()): ChoiceFile {
  try {
    const j = JSON.parse(readFileSync(path, 'utf-8')) as ChoiceFile;
    if (j && j.version === 1 && j.projects && typeof j.projects === 'object') return j;
  } catch { /* none yet, or unreadable: start empty */ }
  return { version: 1, projects: {} };
}

export function storedChoice(key: string, kind: FrameworkKind, path = choiceStorePath()): StoredChoice | undefined {
  const c = readChoices(path).projects[key]?.[kind];
  return c && (WEB_LANGUAGES as readonly string[]).includes(c.language) ? c : undefined;
}

/** Saves the user's choice. A failure to write is reported, never fatal: the choice is then asked for again next time. */
export function saveChoice(key: string, kind: FrameworkKind, language: FrameworkLanguage, how: StoredChoice['how'], path = choiceStorePath()): string | undefined {
  try {
    const file = readChoices(path);
    file.projects[key] = { ...(file.projects[key] ?? {}), [kind]: { language, chosenAt: new Date().toISOString(), how } };
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(file, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
    return undefined;
  } catch (e) {
    return `The choice could not be saved (${(e as Error).message}); it will be asked for again next time.`;
  }
}

/** The key a project's choice is kept under: the workspace folder, else the cloud project. */
export function projectKey(analysis: ProjectAnalysis, cloudProject?: string): string {
  if (analysis.root) return `folder:${process.platform === 'win32' ? analysis.root.toLowerCase() : analysis.root}`;
  return `cloud:${cloudProject ?? 'unknown'}`;
}

// ── Clients that left the choice form unanswered ─────────────────────────────────

/** A client is not shown the form again for this long after it left one unanswered; then it is tried once more. */
export const FORM_SKIP_MS = 7 * 24 * 3600_000;
type FormMemoryFile = { version: 1; clients: Record<string, { at: string }> };
const formMemory: FormMemoryFile = { version: 1, clients: {} };

/**
 * framework-form.json, in the folder the saved choices use (MCP_FRAMEWORK_CHOICE_DIR, else MCP_DATA_DIR, else beside
 * the saved profiles), or undefined when none of them may be written: the memory then lasts for this server run.
 * It holds client names, versions and dates only.
 */
export function formMemoryPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = env.MCP_FRAMEWORK_CHOICE_DIR?.trim() || dataDir(env) || (isStoreEnabled(env) ? storeDir(env) : undefined);
  return dir ? join(dir, 'framework-form.json') : undefined;
}

function readFormMemory(env: NodeJS.ProcessEnv): FormMemoryFile {
  const path = formMemoryPath(env);
  if (!path) return formMemory;
  try {
    const j = JSON.parse(readFileSync(path, 'utf-8')) as FormMemoryFile;
    if (j && j.version === 1 && j.clients && typeof j.clients === 'object') return j;
  } catch { /* none yet, or unreadable: start empty */ }
  return { version: 1, clients: {} };
}

/** Never throws: a file that cannot be written only costs the memory (the form is shown again). */
function writeFormMemory(file: FormMemoryFile, now: number, env: NodeJS.ProcessEnv): void {
  try {
    for (const [k, v] of Object.entries(file.clients)) { if (!(now - Date.parse(v.at) < FORM_SKIP_MS)) delete file.clients[k]; }
    const path = formMemoryPath(env);
    if (!path) return;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(file, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
  } catch { /* the next unanswered form is remembered instead */ }
}

/** When this client left the form unanswered (ISO time), if that is less than a week ago. */
export function formUnansweredSince(client: string, now = Date.now(), env: NodeJS.ProcessEnv = process.env): string | undefined {
  const at = readFormMemory(env).clients[client]?.at;
  const age = at ? now - Date.parse(at) : NaN;
  return at && age < FORM_SKIP_MS ? at : undefined;
}

export function rememberFormUnanswered(client: string, now = Date.now(), env: NodeJS.ProcessEnv = process.env): void {
  const file = readFormMemory(env);
  file.clients[client] = { at: new Date(now).toISOString() };
  writeFormMemory(file, now, env);
}

export function clearFormUnanswered(client: string, now = Date.now(), env: NodeJS.ProcessEnv = process.env): void {
  const file = readFormMemory(env);
  if (!file.clients[client]) return;
  delete file.clients[client];
  writeFormMemory(file, now, env);
}

/** Tests only: forget what this server run holds in memory. */
export function clearFormMemoryForTests(): void { formMemory.clients = {}; }

// ── The decision ─────────────────────────────────────────────────────────────────

export interface FrameworkContext {
  /** The client's workspace folders (file:// URIs). */
  roots: () => Promise<string[]>;
  /** Whether the client lets the server ask the user directly (MCP elicitation). */
  canAsk: () => boolean;
  /**
   * Ask the user; resolves with the chosen language, 'declined', 'unanswered' when the form was shown and nobody
   * answered it in time, or undefined when asking failed.
   */
  ask: (message: string, options: FrameworkLanguage[], recommended?: FrameworkLanguage) => Promise<FrameworkLanguage | 'declined' | 'unanswered' | undefined>;
  /** How long a form is waited for (milliseconds), named in the answer after nobody answered one. */
  formTimeoutMs?: () => number;
  /** "<client name> <version>" from the initialize handshake, or undefined when the client gave no name. */
  client?: () => string | undefined;
  /** "<cloud host>/<project name>", for projects without a shared folder. */
  cloudProject: () => Promise<string | undefined>;
}

let context: FrameworkContext | null = null;
export function setFrameworkContext(c: FrameworkContext | null): void { context = c; }

export type FrameworkDecision =
  /**
   * `commit` saves a choice the caller CONFIRMED and returns the note to show (the note, plus the reason when the save
   * failed). The tool calls it only once it goes on to return files: a call that ended in an error (an unknown
   * application id) saved the choice although nothing was generated.
   */
  | { ok: true; language: FrameworkLanguage; note: string; analysis: ProjectAnalysis; addToExisting: boolean; commit: () => string }
  | { ok: false; answer: Record<string, unknown>; text: string };

const listOptions = (options: readonly FrameworkLanguage[]) => options.map((l) => `${l} (${LANGUAGE_LABELS[l]})`).join(', ');

/** One line per option, for an agent that has to put the choice to the user itself. */
export const LANGUAGE_DESCRIPTIONS: Record<FrameworkLanguage, string> = {
  'java-junit5': 'Java + JUnit 5 (Gradle or Maven): the usual choice for a Java or Kotlin team.',
  'java-testng': 'Java + TestNG: for a team that already runs TestNG suites.',
  python: 'Python + the Appium Python client (unittest / pytest).',
  nodejs: 'JavaScript + WebdriverIO: for a JavaScript or TypeScript team.',
  robot: 'Robot Framework: keyword-driven tests that people who do not program can read (mobile: Appium Server projects only).',
  playwright: 'Playwright Test (TypeScript / JavaScript): web tests only.',
};

/**
 * Whether the framework the workspace already has can hold tests for this project's Appium mode. Grid tests need the
 * JWP-era clients and Appium Server tests the current ones, so a Grid test cannot join a Server project's build (or the
 * reverse). Unknown modes (no pinned Appium client found) count as a fit.
 */
export function existingFrameworkFits(analysis: ProjectAnalysis, language: FrameworkLanguage, mode: AppiumMode): { fits: boolean; note?: string } {
  const existing = analysis.testFrameworks.find((f) => f.language === language);
  const modes = existing?.appiumModes ?? [];
  if (!existing || !modes.length || modes.includes(mode)) return { fits: true };
  const name = (m: AppiumMode) => (m === 'grid' ? 'Appium Grid' : 'Appium Server');
  return {
    fits: false,
    note: `The ${LANGUAGE_LABELS[language]} tests already in the workspace (${existing.evidence[0]}) are built for ${name(modes[0])}, and this project runs on ${name(mode)}: ` +
      `the two need different Appium client versions, so these files cannot join that build. A full separate project is returned: put it in its own folder (for example <name>-${mode === 'grid' ? 'grid' : 'server'}-tests).`,
  };
}

export async function decideFramework(args: {
  kind: FrameworkKind;
  options: readonly FrameworkLanguage[];
  requested?: FrameworkLanguage;
  confirmedByUser?: boolean;
  newFramework?: boolean;
  /** The user changed the project's framework: a confirmed language replaces the saved choice. */
  replaceChoice?: boolean;
  tool: string;
}): Promise<FrameworkDecision> {
  // MCP_FRAMEWORK_CHOICE=trust-caller: no user to ask (a CI pipeline, an evaluation harness, the test suite): the
  // language the caller passes is used as given. It must still be passed; nothing is chosen for the caller.
  if (process.env.MCP_FRAMEWORK_CHOICE === 'trust-caller') {
    if (args.requested) {
      const note = `${LANGUAGE_LABELS[args.requested]} (MCP_FRAMEWORK_CHOICE=trust-caller: the caller's choice is used without asking).`;
      return { ok: true, language: args.requested, note, analysis: { stacks: [], testFrameworks: [], reason: '' }, addToExisting: false, commit: () => note };
    }
  }
  const ctx = context;
  let roots: string[] = [];
  try { roots = ctx ? await ctx.roots() : []; } catch { roots = []; }
  const analysis = analyseProject(roots);
  let cloud: string | undefined;
  if (!analysis.root) { try { cloud = ctx ? await ctx.cloudProject() : undefined; } catch { cloud = undefined; } }
  const key = projectKey(analysis, cloud);
  const projectLabel = analysis.root ? `the project in ${analysis.root}` : cloud ? `cloud project ${cloud}` : 'this project';
  const usable = analysis.testFrameworks.filter((f) => args.options.includes(f.language));
  const recommended = analysis.recommendation && args.options.includes(analysis.recommendation) ? analysis.recommendation : undefined;
  const summary = {
    project: projectLabel,
    ...(analysis.root ? { builtWith: analysis.stacks, existingTestFrameworks: usable } : {}),
    ...(recommended ? { recommendation: recommended } : {}),
    reason: analysis.reason,
    options: args.options,
  };

  // Never a second framework next to an existing one unless the user asked for it.
  const duplicate = (language: FrameworkLanguage): FrameworkDecision | undefined => {
    const existing = usable.find((f) => f.language === language) ? undefined : usable[0];
    if (!existing || args.newFramework) return undefined;
    const text = `${projectLabel} already has ${LANGUAGE_LABELS[existing.language]} tests (${existing.evidence[0]}). Generating ${LANGUAGE_LABELS[language]} would add a SECOND test framework to it. ` +
      `Ask the user (do not choose for them): add the new test to the existing ${existing.language} framework (call ${args.tool} with language "${existing.language}"), or really start a second framework (call again with newFramework: true).`;
    return { ok: false, answer: { status: 'second_framework', ...summary, existing: existing.language, message: text }, text: `⚠️ ${text}` };
  };
  // A choice is saved only once it is accepted: saving a choice refused as a second framework would make every later
  // call in the project answer "second framework" again. A choice the user made in the form is theirs whatever the call
  // then returns, so it is saved at once; a choice the caller confirmed is saved by commit().
  const done = (language: FrameworkLanguage, note: string, save?: StoredChoice['how']): FrameworkDecision => {
    const dup = duplicate(language);
    if (dup) return dup;
    const write = () => { const failed = save ? saveChoice(key, args.kind, language, save) : undefined; return failed ? `${note} ${failed}` : note; };
    let final = save === 'confirmed' ? undefined : write();
    return { ok: true, language, note: final ?? note, analysis, addToExisting: usable.some((f) => f.language === language), commit: () => (final ??= write()) };
  };

  const stored = storedChoice(key, args.kind);
  // The user's own calendar day: a UTC date read as tomorrow for a US user in the evening.
  const localDay = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso.slice(0, 10) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  if (stored && (!args.requested || args.requested === stored.language)) {
    return done(stored.language, `${LANGUAGE_LABELS[stored.language]}: the user chose it for ${projectLabel} on ${localDay(stored.chosenAt)}. To use another language, call again with that language and confirmedByUser: true after asking the user.`);
  }
  if (args.requested && args.confirmedByUser) {
    // Another language over a saved choice is used for THIS call only unless replaceChoice says the user changed the
    // project's framework: an agent comparing four languages' structure replaced the saved choice with each.
    if (stored && stored.language !== args.requested && !args.replaceChoice) {
      return done(args.requested, `${LANGUAGE_LABELS[args.requested]}: used for this call only. ${projectLabel} keeps its saved choice, ${LANGUAGE_LABELS[stored.language]} ` +
        `(${localDay(stored.chosenAt)}). If the user wants ${LANGUAGE_LABELS[args.requested]} from now on, call again with replaceChoice: true.`);
    }
    const replaced = stored && stored.language !== args.requested ? ` It replaces the earlier choice, ${LANGUAGE_LABELS[stored.language]} (${localDay(stored.chosenAt)}): tell the user.` : '';
    return done(args.requested, `${LANGUAGE_LABELS[args.requested]}: confirmed by the user for ${projectLabel}; later calls in this project use it without asking.${replaced}`, 'confirmed');
  }
  let formNotAnswered: string | undefined;
  // A client that left the form unanswered is not shown it again for a week: every new session of a headless agent
  // waited the whole timeout once more.
  let client: string | undefined;
  try { client = ctx?.client?.(); } catch { client = undefined; }
  const unansweredAt = client ? formUnansweredSince(client) : undefined;
  if (unansweredAt) {
    formNotAnswered = `The choice form was not shown: this client (${client}) did not answer it on ${localDay(unansweredAt)}. Ask the user in chat. ` +
      'For runs with no user: MCP_FRAMEWORK_CHOICE=trust-caller uses the language passed.';
  } else if (ctx?.canAsk()) {
    const message =`Which test framework should ${args.kind === 'web' ? 'web' : 'mobile'} tests for ${projectLabel} be generated in?\n` +
      `${analysis.reason}${recommended ? `\nRecommended: ${LANGUAGE_LABELS[recommended]}.` : ''}${stored ? `\nChosen earlier: ${LANGUAGE_LABELS[stored.language]}.` : ''}`;
    const answer = await ctx.ask(message, [...args.options], args.requested ?? recommended);
    // An answered form (accepted or declined) shows somebody is there; a timeout is remembered. A failed ask says neither.
    if (client && answer === 'unanswered') rememberFormUnanswered(client);
    else if (client && answer) clearFormUnanswered(client);
    if (answer === 'declined') {
      // Some clients decline a form they cannot show without the user ever seeing it: never word it as the user's refusal.
      const optionLines = args.options.map((l) => `- ${l}: ${LANGUAGE_DESCRIPTIONS[l]}`);
      const pickerNote = args.options.length > 4
        ? `If your question widget holds at most 4 options, offer ${LANGUAGE_LABELS[args.options[args.options.length - 1]]} (and any other option left out) through "Other"; never drop an option.`
        : '';
      const message = 'The choice form was declined or could not be shown by this client, so nothing was generated: ask the user in chat which framework to use (do not choose for them), then call again with language and confirmedByUser: true.';
      return {
        ok: false,
        answer: { status: 'framework_not_chosen', ...summary, message, optionDescriptions: Object.fromEntries(args.options.map((l) => [l, LANGUAGE_DESCRIPTIONS[l]])), ...(pickerNote ? { pickerNote } : {}) },
        text: [message, '', `${recommended ? `Recommendation to put to the user: ${LANGUAGE_LABELS[recommended]}. ` : ''}Options:`, ...optionLines, ...(pickerNote ? ['', pickerNote] : [])].join('\n'),
      };
    }
    if (answer === 'unanswered') {
      // A client with no user (a headless coding agent) declares forms and never answers one: the call waited the whole
      // timeout and came back with no word about why.
      const ms = ctx.formTimeoutMs?.();
      formNotAnswered = `The choice form was shown and nobody answered it${ms ? ` within ${+(ms / 1000).toFixed(1)} s` : ''}. ` +
        'For runs with no user: MCP_FORM_TIMEOUT_MS (milliseconds) shortens the wait, MCP_FRAMEWORK_CHOICE=trust-caller uses the language passed.';
    } else if (answer) {
      return done(answer, `${LANGUAGE_LABELS[answer]}: chosen by the user for ${projectLabel}; later calls in this project use it without asking.`, 'asked');
    }
  }
  const text = [
    `Choose the test framework with the user first: nothing was generated.`,
    '',
    `Project: ${projectLabel}.`,
    ...(analysis.root ? [`Built with: ${analysis.stacks.join(', ') || 'nothing recognised'}. Test frameworks already in it: ${usable.length ? usable.map((f) => `${LANGUAGE_LABELS[f.language]} (${f.evidence[0]})`).join(', ') : 'none'}.`] : []),
    analysis.reason,
    recommended ? `Recommendation to put to the user: ${LANGUAGE_LABELS[recommended]}.` : 'There is no clear recommendation: list the options and ask.',
    `Options: ${listOptions(args.options)}.`,
    stored ? `The user chose ${LANGUAGE_LABELS[stored.language]} for this project earlier; you asked for ${args.requested ? LANGUAGE_LABELS[args.requested] : 'another'}.` : args.requested ? `${LANGUAGE_LABELS[args.requested]} was named, but the user has not confirmed it.` : '',
    '',
    `ASK THE USER which one to use (do not choose for them), then call ${args.tool} again with language set to their answer and confirmedByUser: true. The choice is remembered for this project.`,
    formNotAnswered ?? '',
  ].filter((l) => l !== '').join('\n');
  // The JSON answer carries the same instruction as the text: without "do not choose for them" agents picked one.
  return { ok: false, answer: { status: 'choose_framework', ...summary, ...(stored ? { chosenEarlier: stored.language } : {}), ...(args.requested && !stored ? { namedButNotConfirmed: args.requested } : {}), howToProceed: `Ask the user which one to use (do not choose for them), then call ${args.tool} with language set to their answer and confirmedByUser: true.`, ...(formNotAnswered ? { formNotAnswered } : {}) }, text };
}
