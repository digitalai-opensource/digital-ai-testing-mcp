/**
 * `digital-ai-testing-mcp setup …` — manages the local credential store (src/utils/credential-store.ts) from a terminal.
 * src/index.ts runs this instead of the server when the first argument is `setup`.
 *
 * The access key is typed at a hidden prompt, or piped with --key-stdin; it is never a command-line argument (those end
 * up in shell history and process lists) and is never printed. Every key is checked against the API before it is saved
 * unless --skip-check is given. Keys go to the OS keychain by default; --plain-file keeps one in profiles.json.
 *
 * All terminal I/O goes through SetupIO so tests can drive the command without a terminal.
 */
import { parseArgs } from 'node:util';
import { APP_LOGIN_NAME_RE, deleteAllAppLoginSecrets, listAppLogins, removeAppLogin, resolveAppLogin, saveAppLogin } from '../utils/app-logins.js';
import { DEPRECATED_SETTINGS, SERVER_OPTIONS, applyStoredOptions, findDeprecatedSetting, findServerOption, readStoredOptions, storedOldOptionNames, type ServerOption } from '../utils/server-options.js';
import { applyMoves, planMoves, type FileKind, type Source } from '../utils/settings-migration.js';
import { createInterface } from 'node:readline';
import { verifyCredential, type CredentialCheck } from '../api/access-level.js';
import { isKnownNotCloudAdmin, type AccessInfo } from '../utils/access-level.js';
import {
  deleteKeyFromKeychain,
  deleteKeychainAccount,
  setupStamp,
  keychainOrphans,
  deleteStoreFiles,
  getKeychain,
  findRawProfileName,
  isStoreEnabled,
  KEYCHAIN_SERVICE,
  keychainAccount,
  PROFILE_NAME_RE,
  readStore,
  readReportDirSetting,
  readStoreFileRaw,
  restoreStoreBackup,
  saveKeyToKeychain,
  storeDir,
  storePath,
  validUrl,
  writeStore,
  type RawStoreFile,
} from '../utils/credential-store.js';
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { getServerVersion, PACKAGE_NAME } from '../utils/version.js';
import { getDeploymentMode, runningInContainer } from '../utils/deployment-mode.js';
import { installKind, updateStateFile } from '../utils/update-check.js';
import { dataDir, dataFolderStatusLine, explorationDir, legacyExplorationDir } from '../utils/data-dir.js';
import { configuredReportFolder, reportFolderStatusLine, reportTempDir } from '../utils/report-folder.js';
import { choiceStorePath, formMemoryPath } from '../utils/framework-choice.js';
import { minSdkStorePath } from '../utils/app-min-sdk.js';
import { defaultPolicy, describePolicy, installRoot, isInstalled, npxNodeModules, policyFromSpec, pruneVersions, readPointer, samePolicy, stalePartials, typedNpxSpec, versionDir, writeLauncher, writePointer, type CurrentPointer, type UpdateChannel, type UpdatePolicy } from '../utils/managed-install.js';
import { compareVersions, copyFromNpx, npmInstallVersion } from '../api/managed-update.js';
import { redact, feedbackDataRoot, feedbackWhere } from '../utils/remediation.js';
import { credentialEnvPresence, loneAccessKeyNote } from '../utils/profile-loader.js';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ui from './ui.js';
import {
  buildLaunchEntry,
  claudeCodeCommand,
  claudeCodeEntry,
  claudeCodeTarget,
  xcodeTarget,
  xcodeAgentConfigDir,
  inheritedXcodeConfigDir,
  type ClaudeCli,
  claudeCodeProjectOverrides,
  currentJsonEntry,
  mergedJsonEntry,
  clientStatus,
  defaultClientContext,
  entryEnv,
  entryProfiles,
  type EntryProfile,
  knownClients,
  manualClients,
  pasteSnippet,
  removeClientEntry,
  removeEntryVars,
  writeClientEntry,
  SERVER_ENTRY_NAME,
  BACKUP_SUFFIX,
  setupCommand,
  type ClientContext,
  type ClientTarget,
  type LaunchEntry,
} from './clients.js';

export interface SetupIO {
  out(text: string): void;
  err(text: string): void;
  /** A visible answer. */
  ask(question: string): Promise<string>;
  /** A hidden answer (nothing is echoed). */
  askSecret(question: string): Promise<string>;
  /** Everything piped to stdin (for --key-stdin). */
  readStdin(): Promise<string>;
  /** stdin is a terminal — prompts are possible. */
  interactive: boolean;
  /** Credential check; tests replace it with a stub. */
  verify(url: string, key: string): Promise<CredentialCheck>;
  /** Where AI-client configuration files are looked for; tests point it at temp folders. */
  clients?: ClientContext;
}

const USAGE = `Manage the Digital.ai Testing connection profiles this MCP server can use.

Usage: digital-ai-testing-mcp setup [command] [options]

Commands:
  (none)              Add a profile, step by step (in a terminal)
  add [name]          Add a profile, or replace one with the same name
  list                Show the profiles and where their keys are kept
  default <name>      Make <name> the profile the server starts on
  remove <name>       Delete a profile (and its key in the OS keychain)
  test [name]         Check one profile, or all, against the API
  doctor              A report for support: install, profiles, keychain and AI clients (never a key)
  path                Show where the profiles file is
  prune …             Run a test report clean-up plan in this terminal (setup prune help)
  reports [off]       Show where reports are saved (the data folder's reports/), or clear a report folder from before 3.0
  app-login [name [remove]]  Save a test login for App Exploration (password in the OS keychain), list or remove one
  options [name [value|default]]  Show or set server options (a smaller tool list, the report pointer, feedback reporting, …)
  repair              Restore the profiles file from its backup
  reset               Delete the profiles file, its backups and the keys it keeps in the OS keychain
  cleanup             Remove OS keychain entries of this server that no profiles file names (asks for each)
  uninstall           Remove what this server put on this computer, asking for each part: AI client entries, the
                      local copy, maps and other server files, reports, saved profiles, keys and test logins
  update-policy [latest|next|pinned]  Show or set how the local copy AI clients start updates (releases, betas, or stay)
  clients             Show which AI clients are set up to start this server
  clients add [client…]     Add the server to AI clients (every one installed, or the ones named)
  clients remove [client…]  Remove it from AI clients
  help                Show this help

Options for add:
  --url <url>         Your Digital.ai Testing URL, e.g. https://yourcompany.experitest.com
  --key-stdin         Read the access key from stdin (for scripts) instead of a hidden prompt
  --plain-file        Keep the key in the profiles file instead of the OS keychain
  --default           Make it the profile the server starts on
  --skip-check        Save without checking the key against the API
Options for clients add:
  --config <file>     The config file to edit, for ONE named client (Claude Desktop on Windows, when setup cannot tell)
  --pin               Start exactly this version (e.g. a beta under test) instead of following @latest / @next
Options for doctor:
  --offline           Skip checking each profile against the API
  --migrate           Replace settings from before 3.0 (shows the plan, then asks): values become options, the
                      server's files move into the data folder, old variables leave the AI clients' entries
  --data-dir <folder> The data folder --migrate uses when none is set
Options for every command:
  --yes, -y           Answer yes to confirmations (replace, remove, repair, reset; uninstall: every part but reports)

The access key is in the Digital.ai Testing portal: click your name (top right) → Access Key.
Environment variables in an AI client's configuration (DIGITAL_AI_BASE_URL, DIGITAL_AI_ACCESS_KEY, DAI_PROFILE_*)
always take precedence over these profiles.`;

// Without a report folder the AI writes each report out itself (slow, and it costs output
// tokens); with one the server saves it in seconds. Desktop's agent can only link a file in a folder added to the task.
const REPORT_DIR_WHY = 'Reports (create_report, render_report) are saved there in seconds instead of the AI writing each one out (which is slower and costs output tokens).';
const REPORT_DIR_DESKTOP = 'Claude Desktop: also add the reports folder to a conversation ("Add folder") to get a link to each report in the chat.';

const RESTART = 'Restart your AI client, or reconnect the digital-ai-testing MCP server, to use the change.';
const PASTE_HINT = 'Ctrl+V does not paste in this window: right-click to paste, then press Enter.';

class SetupError extends Error {
  constructor(message: string, readonly code = 1) {
    super(message);
  }
}

// ─── Default terminal I/O ─────────────────────────────────────────────────────

function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(ui.prompt(question), (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function askSecret(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return ask(question);
  question = ui.prompt(question);
  process.stderr.write(question);
  return new Promise((resolve) => {
    let value = '';
    let pasteHintShown = false;
    const finish = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
    };
    const onData = (chunk: Buffer | string) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          finish();
          return resolve(value.trim());
        }
        if (ch === '\u0003') {
          finish();
          process.exit(130); // Ctrl+C
        }
        if (ch === '\u0016') {
          // Ctrl+V reaches a raw-mode prompt as a control character in the classic console window (Windows
          // PowerShell 5.1, cmd) — it does not paste there. Windows Terminal pastes it as text.
          if (!pasteHintShown) process.stderr.write(`\n${ui.yellow(PASTE_HINT)}\n${question}`);
          pasteHintShown = true;
        } else if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
  return Buffer.concat(chunks).toString('utf8').trim();
}

export function terminalIO(): SetupIO {
  // Colors only when the output is a terminal: `setup doctor > report.txt` stays plain text.
  const color = ui.colorWanted(process.stdout);
  ui.setColor(color);
  // Word wrapping only together with color: without color a command cannot be told from prose, and a command must
  // never be broken across lines.
  ui.setWidth(color ? process.stdout.columns : 0);
  const show = (t: string) => t.split('\n').map(ui.wrap).join('\n') + '\n';
  return {
    out: (t) => void process.stdout.write(show(t)),
    err: (t) => void process.stderr.write(show(t)),
    ask,
    askSecret,
    readStdin,
    interactive: Boolean(process.stdin.isTTY),
    verify: verifyCredential,
    clients: defaultClientContext(),
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function confirm(io: SetupIO, yes: boolean, question: string, nonInteractiveHint: string): Promise<boolean> {
  if (yes) return true;
  if (!io.interactive) throw new SetupError(`${question.replace(/\s*\[y\/N\]\s*$/, '')} — not in a terminal, so nothing was changed. ${nonInteractiveHint}`, 2);
  return /^y(es)?$/i.test(await io.ask(question));
}

/** What to do about an unreadable profiles file: offer repair only when there is a backup to restore. */
function brokenFileFix(): string {
  return existsSync(`${storePath()}.bak`)
    ? `fix it in a text editor, or run "${setupCommand()} repair" to restore the last version setup saved`
    : `fix it in a text editor (there is no backup to restore), or start over with "${setupCommand()} reset"`;
}

const capital = (t: string) => t[0].toUpperCase() + t.slice(1);

function loadForEdit(): RawStoreFile {
  const raw = readStoreFileRaw();
  if (!raw.data) {
    throw new SetupError(`The profiles file ${storePath()} cannot be changed: ${raw.error}.\n${capital(brokenFileFix())}.`);
  }
  return raw.data;
}

function normalizeName(name: string): string {
  const n = name.trim().toLowerCase();
  if (!PROFILE_NAME_RE.test(n)) throw new SetupError(`"${name}" is not a valid profile name: use letters, digits, "_" and "-" (up to 64).`, 2);
  return n;
}

function suggestName(check: CredentialCheck | undefined): string {
  if (check?.ok && check.info.level === 'cloud-admin') return 'admin';
  const project = check?.ok ? check.info.projectName : undefined;
  const slug = project?.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return slug && PROFILE_NAME_RE.test(slug) ? slug : 'main';
}

const URL_HINT = 'Enter the address you open the Digital.ai Testing portal with, e.g. https://yourcompany.experitest.com';

/** What a person typed as the URL → a normalized http(s) URL, or null. "host.com" gets https://; spaces never pass. */
function parseUrlInput(typed: string): string | null {
  const t = typed.trim();
  if (!t || /\s/.test(t)) return null;
  return validUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`);
}

/** A person-facing role line ("Project Admin of project "X""), not the agent-facing describeLevel wording. */
function roleLine(info: AccessInfo): string {
  const project = info.projectName ? ` of project "${info.projectName}"` : '';
  switch (info.level) {
    case 'cloud-admin':
      return 'Cloud Admin';
    case 'project-admin':
      return `Project Admin${project}`;
    case 'project-user':
      return `Project User${project}`;
    case 'project-limited':
      return `project-level access${project}`;
    default:
      return 'key accepted (access level not determined)';
  }
}

/** Profile names switch_environment treats as a Cloud Admin request (the exact name wins over the alias). */
const ADMIN_ALIAS_NAMES = ['admin', 'cloud', 'cloudadmin', 'cloud-admin', 'cloud_admin'];

function describeCheck(check: CredentialCheck, url: string): string {
  if (check.ok) return roleLine(check.info);
  switch (check.problem) {
    case 'rejected':
      return `the access key was refused (HTTP ${check.status}). Copy it again from the portal: your name (top right) → Access Key`;
    case 'unreachable':
      return `${url} could not be reached. Check the URL and your network or VPN`;
    case 'not-api':
      return `${url} answered${check.status ? ` (HTTP ${check.status})` : ''}, but not as the Digital.ai Testing API. Check the URL — it is the address you open the portal with`;
  }
}

function storeOffNote(io: SetupIO) {
  if (!isStoreEnabled()) io.err('Note: MCP_CREDENTIAL_STORE is set to off in this shell. A server started with that setting ignores these profiles.');
}

// ─── Commands ─────────────────────────────────────────────────────────────────

interface Flags {
  url?: string;
  'key-stdin'?: boolean;
  offline?: boolean;
  'plain-file'?: boolean;
  default?: boolean;
  'skip-check'?: boolean;
  config?: string;
  pin?: boolean;
  yes?: boolean;
  migrate?: boolean;
  'data-dir'?: string;
}

async function cmdAdd(io: SetupIO, nameArg: string | undefined, flags: Flags) {
  const data = loadForEdit();
  storeOffNote(io);

  // In a terminal: numbered steps with space between them so the output is easy to read.
  // Step 3 only when there are AI clients to offer.
  const guided = io.interactive && !flags['key-stdin'];
  const clientsToOffer = io.interactive && !flags.yes ? pendingClients(io) : undefined;
  const steps = clientsToOffer ? 3 : 2;
  if (guided) {
    io.out('');
    io.out(ui.bold('Digital.ai Testing MCP setup'));
    io.out('');
    io.out(ui.step(1, steps, 'Connect to Digital.ai Testing'));
    io.out(ui.gray('  The URL is the address you open the portal with. The access key is in the portal: your name (top right) → Access Key.'));
  }

  // URL
  let url: string | null;
  if (flags.url) {
    url = parseUrlInput(flags.url);
    if (!url) throw new SetupError(`"${flags.url}" is not a URL. ${URL_HINT}`, 2);
  } else {
    if (!io.interactive) throw new SetupError('No URL: pass --url when not running in a terminal.', 2);
    // In a terminal a typo is asked again (a few times) instead of ending the command.
    url = null;
    for (let attempt = 1; !url; attempt++) {
      const typed = await io.ask('Digital.ai Testing URL (e.g. https://yourcompany.experitest.com): ');
      url = parseUrlInput(typed);
      if (url) break;
      if (attempt === 3) throw new SetupError(`"${typed}" is not a URL. Nothing was saved. ${URL_HINT}`, 2);
      io.err(`"${typed}" is not a URL. ${URL_HINT}`);
    }
  }

  // Key
  let key: string;
  if (flags['key-stdin']) key = await io.readStdin();
  else if (io.interactive) {
    key = await io.askSecret('Access key (input hidden): ');
    for (let attempt = 1; !key && attempt < 3; attempt++) {
      io.err('No access key was entered. In a Windows PowerShell or Command Prompt window, Ctrl+V does not paste: right-click to paste, then press Enter.');
      key = await io.askSecret('Access key (input hidden): ');
    }
  } else throw new SetupError('No access key: pass --key-stdin and pipe the key in when not running in a terminal.', 2);
  if (!key) throw new SetupError('No access key was entered. Nothing was saved.', 2);

  // Check
  let check: CredentialCheck | undefined;
  if (!flags['skip-check']) {
    io.out(`Checking the key with ${url} …`);
    check = await io.verify(url, key);
    if (!check.ok) {
      throw new SetupError(`Not saved: ${describeCheck(check, url)}.` + (check.problem === 'unreachable' ? ' To save it anyway, add --skip-check.' : ''));
    }
    io.out(`${ui.green('OK')} — ${describeCheck(check, url)}.`);
  }

  if (guided) {
    io.out('');
    io.out(ui.step(2, steps, 'Save it as a profile'));
  }

  // Name
  let name = nameArg;
  if (!name) {
    const suggested = suggestName(check);
    name = io.interactive ? (await io.ask(`Profile name [${suggested}]: `)) || suggested : suggested;
  }
  name = normalizeName(name);
  const existing = findRawProfileName(data, name);
  if (existing && !(await confirm(io, !!flags.yes, `A profile named "${name}" exists. Replace it? [y/N] `, 'Add --yes to replace it.'))) {
    throw new SetupError('Nothing was changed.', 1);
  }
  const previous = existing ? data.profiles[existing] : undefined;
  if (existing) delete data.profiles[existing];

  // Key location
  let keyLocation: 'os' | 'file' = flags['plain-file'] ? 'file' : 'os';
  if (keyLocation === 'os') {
    const saved = saveKeyToKeychain(name, key);
    if (!saved.ok) {
      io.err(`The OS keychain could not store the key: ${saved.error}.`);
      const fallback = await confirm(
        io,
        false,
        'Keep the key in the profiles file instead (readable by your user account only)? [y/N] ',
        'Add --plain-file to keep the key in the profiles file.'
      );
      if (!fallback) throw new SetupError('Nothing was saved.', 1);
      keyLocation = 'file';
    }
  }
  data.profiles[name] = { ...(keyLocation === 'os' ? { url, keyStore: 'os' } : { url, key }), ...setupStamp(previous) };

  // Default
  const currentDefault = typeof data.default === 'string' ? data.default.trim().toLowerCase() : undefined;
  const defaultExists = !!currentDefault && !!findRawProfileName(data, currentDefault);
  let makeDefault = !!flags.default || !defaultExists || currentDefault === name;
  if (!makeDefault && io.interactive && !flags.yes) {
    makeDefault = /^y(es)?$/i.test(await io.ask(`Make "${name}" the profile the server starts on (now "${currentDefault}")? [y/N] `));
  }
  if (makeDefault) data.default = name;

  const path = writeStore(data);
  // Moved from the keychain to the file: remove the old keychain copy — only now that the file holds the key.
  if (keyLocation === 'file' && previous?.keyStore === 'os') deleteKeyFromKeychain(name);

  // Read back through the same code the server uses — proves the key is retrievable where it was put.
  const back = readStore();
  if (!back.profiles[name]) {
    const why = back.skipped.find((s) => s.name === name)?.reason ?? back.error ?? 'unknown reason';
    throw new SetupError(`The profile was written to ${path}, but reading it back failed: ${why}.`);
  }
  // One short line, then aligned details: the long "key in … (service …, account …)" sentence was the hardest to read.
  io.out(`${ui.green('Saved')} profile "${name}" (${url}).`);
  io.out(
    `  Key:      ${keyLocation === 'os' ? `the OS keychain ${ui.gray(`(service "${KEYCHAIN_SERVICE}", account "${keychainAccount(name)}")`)}` : 'the profiles file'}`
  );
  io.out(`  File:     ${ui.gray(path)}`);
  io.out(
    `  Default:  ${makeDefault ? `yes — the server starts on "${name}"` : `no — the server still starts on "${currentDefault}"; switch with switch_environment("${name}")`}`
  );
  // A Cloud-Admin-sounding name on a project key: "switch to admin" would land here, not on a Cloud Admin profile.
  if (check?.ok && isKnownNotCloudAdmin(check.info.level) && ADMIN_ALIAS_NAMES.includes(name)) {
    io.out(
      ui.yellow(`Note: "${name}" holds a ${roleLine(check.info).split(' of ')[0]} key. switch_environment("${name}") always picks this `) +
        ui.yellow('profile; ask for "cloud admin" to reach a Cloud Admin profile.')
    );
  }
  io.out(ui.gray('  If an AI client\'s configuration sets DIGITAL_AI_BASE_URL / DIGITAL_AI_ACCESS_KEY, those still win — remove them to use these profiles.'));
  if (guided && !flags.yes) await askReportDir(io);
  if (clientsToOffer) {
    io.out('');
    io.out(ui.step(3, steps, 'Add the server to your AI clients'));
    await offerClients(io, clientsToOffer);
  }
  if (guided) io.out('');
  restartNote(io);
}

/**
 * "Restart your AI client" only when one runs this server: on a machine with none set up it reads as a step to do.
 * Without any, it points to "setup clients add" instead.
 */
function restartNote(io: SetupIO) {
  const ctx = io.clients ?? defaultClientContext();
  const entry = buildLaunchEntry(ctx);
  const claude = claudeCodeTarget(ctx);
  const setUp =
    knownClients(ctx).some((t) => t.detected && !t.choices && clientStatus(t, entry).hasEntry) ||
    (claude.detected && clientStatus(claude, claudeCodeEntry(entry, ctx.platform)).hasEntry);
  if (setUp) io.out(ui.bold(RESTART));
  else {
    io.out('No AI client runs the server yet. Add it with:');
    io.out(`  ${ui.command(`${setupCommand()} clients add`)}`);
  }
}

/** "~/x" → the home folder; a relative path is refused (the server's start folder is not the user's). */
function reportDirInput(typed: string): string | null {
  const t = typed.trim().replace(/^["']|["']$/g, '');
  if (!t) return null;
  const expanded = t === '~' || /^~[\\/]/.test(t) ? join(homedir(), t.slice(1)) : t;
  return isAbsolute(expanded) ? resolve(expanded) : null;
}

/**
 * Step 2 of the guided add: offer a data folder when none is set (one folder for maps, feedback notes, framework choices
 * and reports). A report folder from before 3.0, or MCP_DATA_DIR in this terminal, is suggested.
 */
async function askReportDir(io: SetupIO) {
  if (readStoredOptions().options.MCP_DATA_DIR) return;
  const before = readReportDirSetting().dir ?? process.env.MCP_REPORT_DIR?.trim();
  const suggested = (process.env.MCP_DATA_DIR?.trim() && reportDirInput(process.env.MCP_DATA_DIR)) || (before ? reportDirInput(before) : null);
  const later = `  Skipped. Set one later with: ${setupCommand()} options data-dir <folder>, then ${setupCommand()} options reports-in-data-dir on`;
  io.out('');
  io.out(`Optional: a data folder for this server's files (app maps, feedback notes, framework choices) and reports, saved in its reports/ folder. ${REPORT_DIR_WHY}`);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const typed = await io.ask(suggested ? `Data folder [${suggested}] (type "skip" to skip): ` : 'Data folder (full path; Enter to skip): ');
    if (/^skip$/i.test(typed.trim()) || (!typed.trim() && !suggested)) {
      io.out(ui.gray(later));
      return;
    }
    const folder = typed.trim() ? reportDirInput(typed) : suggested;
    if (!folder) {
      io.err(`"${typed}" is not a full folder path (for example ${process.platform === 'win32' ? 'C:\\Users\\you\\digital-ai-testing' : '~/digital-ai-testing'}).`);
      continue;
    }
    try {
      mkdirSync(join(folder, 'reports'), { recursive: true });
      accessSync(folder, fsConstants.W_OK);
    } catch (e) {
      io.err(`The folder ${folder} cannot be used: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}.`);
      continue;
    }
    const data = loadForEdit();
    const options = data.options && typeof data.options === 'object' && !Array.isArray(data.options) ? { ...(data.options as Record<string, unknown>) } : {};
    data.options = { ...options, MCP_DATA_DIR: folder, MCP_REPORTS_IN_DATA_DIR: 'true' };
    writeStore(data);
    io.out(`${ui.green('Saved')} the data folder: ${folder} (reports in ${join(folder, 'reports')})`);
    io.out(ui.gray(`  ${REPORT_DIR_DESKTOP}`));
    if (before) io.out(ui.yellow(`  A report folder from before 3.0 is still set (${before}): ${setupCommand()} doctor --migrate moves its reports here.`));
    return;
  }
  io.out(ui.gray(later));
}

/**
 * `setup options`: server options kept in the profiles file, so no client configuration file has to be edited by hand.
 * The server reads them at start; a variable set in a client's configuration still wins. See src/utils/server-options.ts.
 */
function cmdOptions(io: SetupIO, nameArg: string | undefined, valueArgs: string[]) {
  storeOffNote(io);
  const { options: stored, problems } = readStoredOptions();
  const describe = (o: ServerOption) => {
    const inTerminal = (process.env[o.env] ?? '').trim();
    io.out(`${ui.command(o.alias)}  (${o.env})  ${stored[o.env] !== undefined ? ui.green(`= ${stored[o.env]}`) : ui.gray(`not set; the server uses ${o.fallback}`)}`);
    io.out(ui.gray(`    ${o.about}`));
    if (inTerminal) io.out(ui.yellow(`    ${o.env} is set in this terminal (${inTerminal}); where a client's configuration sets it, that value wins.`));
  };
  if (!nameArg) {
    io.out('Server options (they apply to every AI client that starts this server from your profiles):');
    for (const o of SERVER_OPTIONS) describe(o);
    for (const p of problems) io.out(ui.red(`  ${p}`));
    io.out('');
    io.out(`Set one:    ${ui.command(`${setupCommand()} options <name> <value>`)}`);
    io.out(`Remove it:  ${ui.command(`${setupCommand()} options <name> default`)}`);
    return;
  }
  const option = findServerOption(nameArg);
  // Names from before 3.0 are still read, never set: say what replaced them.
  const renamed = option ? undefined : findServerOption(nameArg, true);
  if (renamed) throw new SetupError(`"${nameArg}" is the name before 3.0: use ${renamed.alias} (${renamed.env}). Nothing was changed.`, 2);
  const old = findDeprecatedSetting(nameArg) ?? (/^(report-?dir|reports?)$/i.test(nameArg.trim()) ? findDeprecatedSetting('MCP_REPORT_DIR') : undefined);
  if (old) throw new SetupError(`${old.name} is a setting from before 3.0: use ${old.replacement}. ${setupCommand()} doctor --migrate replaces it everywhere. Nothing was changed.`, 2);
  if (!option) throw new SetupError(`"${nameArg}" is not a server option. Options: ${SERVER_OPTIONS.map((o) => o.alias).join(', ')}. Nothing was changed.`, 2);
  if (!valueArgs.length) {
    describe(option);
    return;
  }
  // Toolsets may be typed with spaces between them ("reporting devices"); every other option takes one value.
  if (valueArgs.length > 1 && option.env !== 'MCP_TOOLSETS') throw new SetupError(`${option.alias} takes one value. Nothing was changed.`, 2);
  const typed = valueArgs.join(',');
  const data = loadForEdit();
  const current = data.options && typeof data.options === 'object' && !Array.isArray(data.options) ? { ...(data.options as Record<string, unknown>) } : {};
  const existing = Object.keys(current).find((k) => findServerOption(k, true) === option);
  if (/^(default|unset|clear|remove)$/i.test(typed)) {
    if (!existing) {
      io.out(`${option.alias} was not set. The server uses ${option.fallback}.`);
      return;
    }
    delete current[existing];
    if (Object.keys(current).length) data.options = current; else delete data.options;
    writeStore(data);
    io.out(`${ui.green('Removed')} ${option.alias}. The server uses ${option.fallback} again.`);
    io.out(RESTART_CLIENTS);
    return;
  }
  const checked = option.check(typed);
  if ('error' in checked) throw new SetupError(`${option.alias}: ${checked.error}. Nothing was changed.`, 2);
  if (existing && existing !== option.env) delete current[existing];
  current[option.env] = checked.value;
  data.options = current;
  writeStore(data);
  io.out(`${ui.green('Saved')} ${option.alias} = ${checked.value}  (${option.env})`);
  if ((process.env[option.env] ?? '').trim()) io.out(ui.yellow(`  ${option.env} is also set in this terminal; where a client's configuration sets it, that value wins.`));
  io.out(RESTART_CLIENTS);
}

/**
 * Test logins for App Exploration: the user name in the profiles file, the password in the OS keychain. The agent passes
 * only the name (start_app_exploration testLogin), so the password never passes through the chat or a client config.
 */
async function cmdAppLogin(io: SetupIO, nameArg: string | undefined, rest: string[], flags: Flags) {
  storeOffNote(io);
  if (!nameArg) {
    const { logins, error } = listAppLogins();
    if (error) throw new SetupError(`The profiles file cannot be read: ${error}.`);
    if (!logins.length) io.out('No test logins saved.');
    for (const l of logins) io.out(`${ui.command(l.name)}  user ${l.username}  ${ui.gray('(password in the OS keychain)')}`);
    io.out('');
    io.out(`Save one:    ${ui.command(`${setupCommand()} app-login <name>`)}`);
    io.out(`Remove one:  ${ui.command(`${setupCommand()} app-login <name> remove`)}`);
    io.out(ui.gray('The AI names the login ("use the test login mytest"); it never sees the password.'));
    return;
  }
  const name = nameArg.trim().toLowerCase();
  if (!APP_LOGIN_NAME_RE.test(name)) throw new SetupError(`"${nameArg}" cannot be a test-login name: use letters, digits, - and _ (up to 64). Nothing was changed.`, 2);
  if (rest.length > 1 || (rest.length === 1 && !/^(remove|delete)$/i.test(rest[0]))) throw new SetupError(`Unexpected argument: ${rest[rest.length - 1]}\n\n${USAGE}`, 2);
  const data = loadForEdit();
  if (rest.length === 1) {
    const r = removeAppLogin(data, name);
    if (r.keychainError) io.err(ui.yellow(`The OS keychain could not be checked (${r.keychainError}); remove "${KEYCHAIN_SERVICE}" / "app-login:${name}" there by hand if it exists.`));
    io.out(r.existed ? `${ui.green('Removed')} the test login ${name}.` : `There is no test login ${name}. Nothing was changed.`);
    return;
  }
  if (!io.interactive && !flags['key-stdin']) throw new SetupError('Run this in a terminal (it asks for the user name and a hidden password), or pipe the user name and the password on two lines with --key-stdin.', 2);
  let username: string;
  let password: string;
  if (flags['key-stdin']) {
    const [u, ...pw] = (await io.readStdin()).replace(/\r/g, '').split('\n');
    username = (u ?? '').trim();
    password = pw.join('\n').replace(/\n+$/, '');
  } else {
    io.out(`Test login "${name}" for App Exploration. Use a TEST account, never a real customer's.`);
    username = (await io.ask('User name: ')).trim();
    password = await io.askSecret('Password (hidden): ');
  }
  if (!username || !password) throw new SetupError('Both a user name and a password are needed. Nothing was changed.', 2);
  const saved = saveAppLogin(data, name, username, password);
  if (!saved.ok) throw new SetupError(`The password could not be saved: ${saved.error}. Nothing was changed. The fallback is two environment variables in the AI client's configuration (loginUserEnv / loginPasswordEnv).`);
  io.out(`${ui.green('Saved')} the test login ${name} (user ${username}; the password is in the OS keychain).`);
  io.out(`Ask the AI to explore your app "with the test login ${name}". No restart is needed.`);
}

function cmdReports(io: SetupIO, arg: string | undefined) {
  storeOffNote(io);
  if (!arg) {
    const current = readReportDirSetting();
    const env = process.env.MCP_REPORT_DIR?.trim();
    if (current.error) io.out(`${ui.red('The report folder setting cannot be used:')} ${current.error}.`);
    else if (current.dir) io.out(`Report folder: ${current.dir} ${ui.yellow(`(set before 3.0: ${setupCommand()} doctor --migrate moves it into the data folder)`)}`);
    else io.out(`Reports are saved in the data folder: ${ui.command(`${setupCommand()} options data-dir <folder>`)} and ${ui.command(`${setupCommand()} options reports-in-data-dir on`)} (they go to <folder>/reports).`);
    io.out(ui.gray(`  ${REPORT_DIR_WHY}`));
    io.out(ui.gray(`  ${REPORT_DIR_DESKTOP}`));
    if (env) io.out(ui.yellow(`  MCP_REPORT_DIR is set in this terminal (${env}): a setting from before 3.0 (${setupCommand()} doctor --migrate).`));
    return;
  }
  if (/^(off|none|clear)$/i.test(arg)) {
    const data = loadForEdit();
    if (data.reportDir === undefined) {
      io.out('No report folder was set.');
      return;
    }
    delete data.reportDir;
    writeStore(data);
    io.out(`${ui.green('Removed')} the report folder. Reports go to a temporary folder, and the AI writes them out where it cannot copy them.`);
    return;
  }
  // Setting a report folder this way is from before 3.0: the data folder holds reports now.
  const folder = reportDirInput(arg);
  if (!folder) throw new SetupError(`"${arg}" is not a full folder path. Nothing was changed.`, 2);
  throw new SetupError(
    `"setup reports <folder>" is from before 3.0. Reports go to the data folder now:\n` +
      `  ${setupCommand()} options data-dir "${folder}"\n  ${setupCommand()} options reports-in-data-dir on\n` +
      `Reports are then saved in ${join(folder, 'reports')}. Nothing was changed.`, 2);
}

/**
 * A client entry about to be replaced sets MCP_REPORT_DIR: keep it as the report folder for every client.
 * Only when none is set; never fails the client step.
 */
function adoptEntryReportDir(io: SetupIO, t: ClientTarget) {
  const v = entryEnv(t).MCP_REPORT_DIR?.trim();
  if (v) io.out(ui.yellow(`${t.label}'s entry sets MCP_REPORT_DIR=${v}, a setting from before 3.0: ${setupCommand()} doctor --migrate moves it into the data folder.`));
}

function cmdList(io: SetupIO) {
  const path = storePath();
  storeOffNote(io);
  const raw = readStoreFileRaw();
  if (!raw.exists) {
    io.out(`No profiles yet (${path} does not exist). Add one with: ${ui.command(setupCommand())}`);
    return;
  }
  io.out(`${ui.bold('Profiles file:')} ${ui.gray(path)}`);
  if (!raw.data) {
    io.out(`${ui.red('It cannot be used:')} ${raw.error}. ${capital(brokenFileFix())}.`);
    return;
  }
  const store = readStore();
  const names = Object.keys(raw.data.profiles);
  if (names.length === 0) io.out(`No profiles in it. Add one with: ${ui.command(setupCommand())}`);
  for (const rawName of names) {
    const n = rawName.trim().toLowerCase();
    const ok = store.profiles[n];
    const isDefault = store.defaultProfile === n;
    const where = ok ? (ok.keyStore === 'os' ? 'key in the OS keychain' : 'key in this file') : '';
    const problem = store.skipped.find((s) => s.name === rawName || s.name === n)?.reason;
    io.out(
      `  ${ui.bold(rawName)}${isDefault ? ui.green(' (default)') : ''}: ${ok ? `${ok.url} ${ui.gray(`— ${where}`)}` : `${ui.red('NOT USABLE')} — ${problem ?? 'unknown reason'}`}`
    );
  }
  const defaultProblem = store.skipped.find((s) => s.name === '(default)');
  if (defaultProblem) io.out(`  ${ui.red('Default:')} ${defaultProblem.reason}. Fix with: ${ui.command(`${setupCommand()} default <name>`)}`);
}

function cmdDefault(io: SetupIO, nameArg: string | undefined) {
  if (!nameArg) throw new SetupError('Which profile? Usage: digital-ai-testing-mcp setup default <name>', 2);
  const data = loadForEdit();
  const name = normalizeName(nameArg);
  if (!findRawProfileName(data, name)) throw new SetupError(`There is no profile named "${name}". See: ${setupCommand()} list`);
  data.default = name;
  writeStore(data);
  const usable = readStore().profiles[name];
  io.out(`The server now starts on "${name}".`);
  if (!usable) io.err(`Warning: "${name}" is not usable at the moment — see: ${setupCommand()} list`);
  restartNote(io);
}

async function cmdRemove(io: SetupIO, nameArg: string | undefined, flags: Flags) {
  if (!nameArg) throw new SetupError('Which profile? Usage: digital-ai-testing-mcp setup remove <name>', 2);
  const data = loadForEdit();
  const name = normalizeName(nameArg);
  const existing = findRawProfileName(data, name);
  if (!existing) throw new SetupError(`There is no profile named "${name}". See: ${setupCommand()} list`);
  if (!(await confirm(io, !!flags.yes, `Remove profile "${name}"? [y/N] `, 'Add --yes to remove it.'))) throw new SetupError('Nothing was changed.', 1);

  const entry = data.profiles[existing];
  delete data.profiles[existing];
  const wasDefault = typeof data.default === 'string' && data.default.trim().toLowerCase() === name;
  if (wasDefault) delete data.default;
  writeStore(data);
  io.out(`Removed profile "${name}".`);
  // The raw file keeps broken entries (null, a string…) — removing one is how a user gets rid of it.
  if ((entry as { keyStore?: unknown } | null | undefined)?.keyStore === 'os') {
    const del = deleteKeyFromKeychain(name);
    if (!del.ok) io.err(`Its key could not be removed from the OS keychain: ${del.error}. Remove "${KEYCHAIN_SERVICE}" / "${keychainAccount(name)}" there by hand.`);
    else if (del.existed) io.out('Its key was removed from the OS keychain.');
  }
  if (wasDefault) {
    const left = Object.keys(data.profiles);
    io.out(
      left.length === 1
        ? `It was the default; the server now starts on the only profile left, "${left[0]}".`
        : left.length === 0
          ? 'It was the last profile.'
          : `It was the default. Choose another: ${setupCommand()} default <name> (${left.join(', ')})`
    );
  }
  restartNote(io);
}

/**
 * One report for a support ticket: install, deployment mode, credential variables in this terminal (names only),
 * the credential store (each profile checked against the API unless --offline), the OS keychain, and every AI client.
 * Everything goes through redact() as a safety net; no key is ever printed in the first place. Exit 1 when a check
 * failed, so scripts can use it.
 */
async function cmdDoctor(io: SetupIO, flags: Flags): Promise<boolean> {
  const lines: string[] = [];
  const say = (s = '') => lines.push(s);
  let problems = 0;

  say('Digital.ai Testing MCP — setup doctor (safe to share: it never contains an access key)');
  say(`Version ${getServerVersion()} · Node ${process.version} (${process.execPath}) · ${process.platform} ${process.arch} · install: ${installKind()}`);
  const modeVar = process.env.MCP_DEPLOYMENT_MODE?.trim();
  say(`Deployment mode: ${getDeploymentMode()} (MCP_DEPLOYMENT_MODE ${modeVar ? `= ${modeVar}` : `not set; ${runningInContainer() ? 'in a container' : 'not in a container'}`})`);

  say('');
  say('This terminal\'s environment (an AI client starts the server with ITS OWN, from its configuration):');
  const env = credentialEnvPresence();
  say(`  DIGITAL_AI_BASE_URL: ${env.baseUrl ?? 'not set'} · DIGITAL_AI_ACCESS_KEY: ${env.accessKeySet ? 'set' : 'not set'}`);
  say(`  DAI_PROFILE_* profiles: ${env.namedProfiles.length ? env.namedProfiles.join(', ') : 'none'}`);
  const loneKey = loneAccessKeyNote();
  if (loneKey) say(`  Note: ${loneKey}`);
  const settings = Object.keys(process.env).filter((k) => /^MCP_/.test(k) && !/(KEY|TOKEN|SECRET|PASSWORD)/i.test(k)).sort();
  say(`  MCP_* settings: ${settings.length ? settings.map((k) => `${k}=${process.env[k]}`).join(' ') : 'none'}`);

  // The server puts the stored options into its environment at start: the lines below use the same, on a copy (this
  // process's own environment stays as it was), so they name the folders the server will use.
  const serverEnv = { ...process.env };
  applyStoredOptions(serverEnv);
  say(`  ${dataFolderStatusLine({ maps: explorationDir(serverEnv), frameworks: choiceStorePath(serverEnv), updateCheck: updateStateFile(serverEnv), feedback: feedbackWhere(serverEnv) }, serverEnv)}`);

  say('');
  const store = readStore();
  const keychain = getKeychain();
  say(`Credential store: ${store.path}${store.enabled ? (store.exists ? '' : ' (no file yet)') : ' — turned off (MCP_CREDENTIAL_STORE)'}`);
  say(`  OS keychain: ${keychain.keychain ? 'available' : `NOT available — ${keychain.error}`}`);
  if (store.error) {
    say(`  PROBLEM: the file cannot be used — ${store.error}. Fix: ${brokenFileFix()}.`);
    problems++;
  }
  for (const [name, p] of Object.entries(store.profiles)) {
    const where = p.keyStore === 'os' ? 'key in the OS keychain' : 'key in the file';
    const isDefault = store.defaultProfile === name ? ' (default)' : '';
    if (flags.offline) {
      say(`  ${name}${isDefault}: ${p.url} — ${where}`);
      continue;
    }
    const check = await io.verify(p.url, p.key);
    if (!check.ok) problems++;
    say(`  ${name}${isDefault}: ${p.url} — ${where} — ${check.ok ? 'OK' : 'FAILED'}: ${describeCheck(check, p.url)}`);
  }
  for (const s of store.skipped) {
    say(`  PROBLEM ${s.name}: ${s.reason}`);
    problems++;
  }
  // Saved test logins (App Exploration): names only, and whether each password is in the keychain. The password is
  // read to check it is there and never printed.
  const appLogins = listAppLogins();
  if (appLogins.error) say(`  Test logins: cannot be read (${appLogins.error})`);
  else if (!appLogins.logins.length) say(`  Test logins: none saved (${setupCommand()} app-login <name> saves one)`);
  else {
    say(`  Test logins (${appLogins.logins.length}):`);
    for (const l of appLogins.logins) {
      const r = resolveAppLogin(l.name, setupCommand());
      say(`    ${l.name}: ${r.password ? 'password in the OS keychain' : `PROBLEM — ${r.reason}`}`);
      if (!r.password) problems++;
    }
  }
  const reportDir = readReportDirSetting();
  say(`  ${reportDir.error ? `Report folder: PROBLEM — ${reportDir.error}` : reportFolderStatusLine(serverEnv)}`);
  if (reportDir.error) problems++;
  const serverOptions = readStoredOptions();
  const optionList = Object.entries(serverOptions.options).map(([k, v]) => `${k}=${v}`);
  say(`  Server options: ${optionList.join(', ') || `none set (${setupCommand()} options lists them)`}`);
  for (const p of serverOptions.problems) { say(`    PROBLEM — ${p}`); problems++; }
  if (store.enabled && store.exists && !store.error && Object.keys(store.profiles).length > 1 && !store.defaultProfile) {
    say(`  PROBLEM: several profiles and no default — fix: ${setupCommand()} default <name>`);
    problems++;
  }
  if (keychain.keychain) {
    const orphaned = keychainOrphans();
    if (orphaned.error) say(`  Keychain entries: not checked (${orphaned.error})`);
    else if (orphaned.orphans.length) say(`  WARNING: ${orphaned.orphans.length} OS keychain entr${orphaned.orphans.length === 1 ? 'y' : 'ies'} of this server that no profiles file names (left by a deleted or moved store): ${orphaned.orphans.map((a) => `"${a}"`).join(', ')}. Remove with: ${setupCommand()} cleanup`);
    else say('  Keychain entries: every entry of this server belongs to a profiles file');
  }

  say('');
  const pointer = readPointer(installRoot());
  say(pointer
    ? `Local copy: ${pointer.version}${pointer.previous ? ` (previous ${pointer.previous} kept)` : ''} in ${installRoot()} — updates: ${describePolicy(pointer.policy)}${isInstalled(installRoot(), pointer.version) ? '' : ' — PROBLEM: that version is missing; run clients add again'}`
    : `Local copy: none (${setupCommand()} clients add creates it; entries then start in about a second)`);
  if (pointer && !isInstalled(installRoot(), pointer.version)) problems++;
  const leftovers = stalePartials(installRoot());
  if (leftovers.length) say(`  Unfinished install folder${leftovers.length === 1 ? '' : 's'} (an install that stopped): ${leftovers.join(', ')} — removed at the next start of the server or the next clients add.`);
  say('');
  const ctx = io.clients ?? defaultClientContext();
  const entry = buildLaunchEntry(ctx);
  say('AI clients:');
  say(`  Entry setup writes: ${entry.command} ${entry.args.join(' ')}`);
  for (const n of entry.notes) say(`  Note: ${n}`);
  for (const t of knownClients(ctx)) {
    say(`  ${t.id.padEnd(22)} ${statusLine(t, entry)}${t.detected && !t.choices ? ` — ${t.file}` : ''}`);
  }
  say(`  ${'claude-code'.padEnd(22)} ${claudeStatusLine(ctx, entry, false)}${claudeCodeTarget(ctx).detected ? ` — ${claudeCodeTarget(ctx).file} (user scope)` : ''}`);
  const xs = xcodeStatusLine(ctx, entry);
  if (xs) say(`  ${'xcode'.padEnd(22)} ${xs}${xcodeAgent(ctx)?.target.detected ? ` — ${xcodeAgent(ctx)!.target.file}` : ''}`);
  for (const l of overrideLines(ctx)) say(l);
  const old = collectDeprecated(ctx);
  if (old.length) {
    say('');
    say('Settings from before 3.0 (still read; replace them with the newer ones):');
    for (const f of old) say(`  WARNING: ${f.name}${f.kind === 'folder' ? ` = ${f.value}` : ''} in ${f.label} → ${f.replacement}`);
    say(`  Replace them all: ${setupCommand()} doctor --migrate`);
  }
  say('');
  say(problems ? `${problems} problem${problems === 1 ? '' : 's'} found (marked PROBLEM or FAILED above).` : 'No problems found.');

  for (const l of lines) io.out(redact(l));
  return problems === 0;
}

// ─── Settings from before 3.0 ─────────────────────────────────────────────────

/** A deprecated setting found in this terminal, in our entry of an AI client, or in the profiles file. */
interface OldSetting {
  name: string;
  value: string;
  replacement: string;
  label: string;
  where: 'terminal' | 'client' | 'claude-code' | 'store-report-dir' | 'store-option';
  kind: 'value' | 'folder' | 'option-name';
  option?: string;
  files?: FileKind;
  target?: ClientTarget;
}

function collectDeprecated(ctx: ClientContext): OldSetting[] {
  const out: OldSetting[] = [];
  const fromEnv = (env: Record<string, string | undefined>, label: string, where: OldSetting['where'], target?: ClientTarget) => {
    for (const d of DEPRECATED_SETTINGS) {
      const v = env[d.name]?.trim();
      if (v) out.push({ name: d.name, value: v, replacement: d.replacement, label, where, kind: d.files ? 'folder' : 'value', option: d.option, files: d.files, target });
    }
  };
  fromEnv(process.env, 'this terminal', 'terminal');
  for (const t of knownClients(ctx)) if (t.detected && !t.choices) fromEnv(entryEnv(t), `${t.label}'s entry (${t.file})`, 'client', t);
  const claude = claudeCodeTarget(ctx);
  if (claude.detected) fromEnv(entryEnv(claude), `Claude Code's entry (${claude.file})`, 'claude-code', claude);
  if (isStoreEnabled()) {
    const report = readReportDirSetting();
    if (report.dir) out.push({ name: 'report folder (setup reports)', value: report.dir, replacement: 'data-dir with reports-in-data-dir on (reports go to <data folder>/reports/)', label: 'the profiles file', where: 'store-report-dir', kind: 'folder', files: 'reports' });
    for (const o of storedOldOptionNames()) out.push({ name: `option "${o.stored}"`, value: o.stored, replacement: `${o.option.alias} (${o.option.env})`, label: 'the profiles file', where: 'store-option', kind: 'option-name', option: o.option.env });
  }
  return out;
}

/**
 * `setup doctor --migrate`: replaces the settings from before 3.0. Values become stored options, the server's files in
 * the old folders move into the data folder (never overwriting), and the old variables are removed from OUR entries in
 * the AI clients (with a backup). Shows the plan first and asks.
 */
async function cmdMigrate(io: SetupIO, flags: Flags) {
  storeOffNote(io);
  const ctx = io.clients ?? defaultClientContext();
  const found = collectDeprecated(ctx);
  if (!found.length) {
    io.out('No settings from before 3.0 were found: nothing to migrate.');
    return;
  }
  const data = loadForEdit();
  const stored = readStoredOptions().options;
  const folders = found.filter((f) => f.kind === 'folder');

  // The data folder: one already set (stored, in a client entry or this terminal), else --data-dir, else asked.
  const fromEntries = [claudeCodeTarget(ctx), ...knownClients(ctx)].filter((t) => t.detected && !t.choices).map((t) => entryEnv(t).MCP_DATA_DIR?.trim()).find(Boolean);
  const existingData = stored.MCP_DATA_DIR ?? fromEntries ?? process.env.MCP_DATA_DIR?.trim();
  let dataFolder = existingData;
  if (!dataFolder && folders.length) {
    const reportFolder = folders.find((f) => f.files === 'reports')?.value;
    // A report folder is often one the user added to Claude Desktop: as the data folder its reports/ stays inside it.
    const suggested = flags['data-dir'] ?? reportFolder ?? storeDir();
    const typed = io.interactive && !flags.yes && !flags['data-dir']
      ? (await io.ask(`Data folder for maps, feedback notes, framework choices${reportFolder ? ' and reports' : ''} [${suggested}]: `)).trim()
      : '';
    const checked = findServerOption('data-dir')!.check(typed || suggested);
    if ('error' in checked) throw new SetupError(`Data folder: ${checked.error}. Nothing was changed.`, 2);
    dataFolder = checked.value;
  }

  // The plan.
  const debug = found.find((f) => f.option === 'MCP_FEEDBACK_REPORTING' && f.kind === 'value');
  const debugValue = debug ? findServerOption('feedback-reporting')!.check(debug.value) : undefined;
  const sources: Source[] = folders.map((f) => ({ kind: f.files!, folder: f.value }));
  const newData = !existingData && !!dataFolder;
  if (newData && resolve(dataFolder!) !== resolve(storeDir())) {
    // The old default places (beside the profiles file) move too, so everything is in one folder.
    sources.push({ kind: 'maps', folder: join(storeDir(), 'maps') }, { kind: 'feedback', folder: join(storeDir(), 'feedback'), projectFolders: true }, { kind: 'frameworks', folder: storeDir() });
  }
  const moves = dataFolder ? planMoves(sources, dataFolder) : [];
  const reports = folders.some((f) => f.files === 'reports');
  const clientVars = found.filter((f) => f.where === 'client' || f.where === 'claude-code');
  const terminalVars = found.filter((f) => f.where === 'terminal');

  io.out('Migrating settings from before 3.0:');
  if (debugValue && 'value' in debugValue && stored.MCP_FEEDBACK_REPORTING === undefined) io.out(`  • feedback-reporting = ${debugValue.value} (from ${debug!.name} in ${debug!.label})`);
  for (const f of found.filter((x) => x.where === 'store-option')) io.out(`  • ${f.name} in the profiles file is renamed ${f.replacement}`);
  if (newData) io.out(`  • data-dir = ${dataFolder}`);
  else if (dataFolder && folders.length) io.out(`  • the data folder already set is used: ${dataFolder}`);
  if (reports && stored.MCP_REPORTS_IN_DATA_DIR !== 'true') io.out(`  • reports-in-data-dir = true (reports are saved in ${join(dataFolder!, 'reports')})`);
  if (found.some((f) => f.where === 'store-report-dir')) io.out('  • the report folder set with "setup reports" is removed from the profiles file');
  io.out(`  • ${moves.length ? `${moves.length} file(s) of this server move into the data folder (none is overwritten):` : 'no files to move'}`);
  for (const k of ['maps', 'feedback', 'frameworks', 'reports'] as const) {
    const n = moves.filter((m) => m.kind === k);
    if (n.length) io.out(`      ${n.length} ${k === 'frameworks' ? 'framework choice file' : k === 'maps' ? 'map(s)' : k === 'feedback' ? 'feedback note file(s)' : 'report(s)'} from ${[...new Set(n.map((m) => dirname(m.from)))].join(', ')}`);
  }
  const byClient = new Map<string, OldSetting[]>();
  for (const f of clientVars) byClient.set(f.label, [...(byClient.get(f.label) ?? []), f]);
  for (const [label, list] of byClient) io.out(`  • ${list.map((f) => f.name).join(', ')} removed from ${label} (a backup is kept)`);
  if (!(await confirm(io, !!flags.yes, 'Go ahead? [y/N] ', `Run it again with --yes${folders.length && !existingData ? ' (and --data-dir <folder>)' : ''}.`))) {
    io.out('Nothing was changed.');
    return;
  }

  // 1. The profiles file: options, the data folder, the old report folder.
  const options = data.options && typeof data.options === 'object' && !Array.isArray(data.options) ? { ...(data.options as Record<string, unknown>) } : {};
  for (const f of found.filter((x) => x.where === 'store-option')) {
    if (options[f.option!] === undefined) options[f.option!] = options[f.value];
    delete options[f.value];
  }
  if (debugValue && 'value' in debugValue && options.MCP_FEEDBACK_REPORTING === undefined) options.MCP_FEEDBACK_REPORTING = debugValue.value;
  if (newData) options.MCP_DATA_DIR = dataFolder;
  if (reports) options.MCP_REPORTS_IN_DATA_DIR = 'true';
  if (Object.keys(options).length) data.options = options;
  delete data.reportDir;
  writeStore(data);
  io.out(`${ui.green('Saved')} the options in ${storePath()}.`);

  // 2. The files.
  if (moves.length) {
    const r = applyMoves(moves);
    io.out(`${ui.green('Moved')} ${r.moved.length} file(s) into ${dataFolder}.`);
    for (const k of r.kept) io.out(ui.yellow(`  Left in place: ${k.from} (${k.reason})`));
  }

  // 3. The AI clients' entries.
  for (const [label, list] of byClient) {
    const names = list.map((f) => f.name);
    const t = list[0].target!;
    if (list[0].where === 'claude-code') {
      io.out(`Claude Code: ${removeClaudeCodeVars(ctx, names)}`);
      continue;
    }
    const r = removeEntryVars(t, names);
    io.out(r.ok ? `${label}: ${ui.green('removed')} ${r.removed.join(', ') || 'nothing'}${r.backup ? ` (backup ${r.backup})` : ''}` : `${label}: ${ui.yellow('not changed')} — ${r.error}. Remove ${names.join(', ')} from its "${SERVER_ENTRY_NAME}" entry by hand.`);
  }
  if (terminalVars.length) {
    io.out(ui.yellow(`This terminal sets ${terminalVars.map((f) => f.name).join(', ')}: remove ${terminalVars.length === 1 ? 'it' : 'them'} from your shell profile or .env file (setup cannot change those).`));
  }
  if (reports) io.out(`Claude Desktop: add ${join(dataFolder!, 'reports')} to a conversation ("Add folder") to get a link to each report.`);
  io.out(RESTART);
}

/** Claude Code's entry through its own CLI (it rewrites its settings file while it runs). Returns a status line. */
function removeClaudeCodeVars(ctx: ClientContext, names: string[]): string {
  const cli = ctx.claudeCli?.();
  const t = claudeCodeTarget(ctx);
  const old = currentJsonEntry(t) as Record<string, unknown> | undefined;
  const env = old && typeof old.env === 'object' && old.env ? { ...(old.env as Record<string, unknown>) } : undefined;
  if (!old || !env) return 'no entry to change.';
  if (!cli) return ui.yellow(`not changed — the claude command was not found. Remove ${names.join(', ')} from its "${SERVER_ENTRY_NAME}" entry (claude mcp remove, then claude mcp add-json).`);
  for (const n of names) delete env[n];
  const next = { ...old, env };
  if (!cli.run(['mcp', 'remove', SERVER_ENTRY_NAME, '-s', 'user']).ok) return ui.yellow('not changed — "claude mcp remove" failed.');
  if (cli.run(['mcp', 'add-json', '--scope', 'user', SERVER_ENTRY_NAME, JSON.stringify(next)]).ok) return `${ui.green('removed')} ${names.join(', ')} (claude mcp add-json --scope user).`;
  const restored = cli.run(['mcp', 'add-json', '--scope', 'user', SERVER_ENTRY_NAME, JSON.stringify(old)]).ok;
  return ui.yellow(`not changed — "claude mcp add-json" failed.${restored ? ' The previous entry was put back.' : ' The previous entry could NOT be put back: run setup clients add claude-code.'}`);
}

async function cmdTest(io: SetupIO, nameArg: string | undefined) {
  const store = readStore();
  if (store.error) throw new SetupError(`The profiles file ${store.path} cannot be used: ${store.error}.`);
  const wanted = nameArg ? normalizeName(nameArg) : undefined;
  const names = wanted ? [wanted] : Object.keys(store.profiles);
  if (names.length === 0 && store.skipped.length === 0) {
    io.out(`No profiles to check. Add one with: ${ui.command(setupCommand())}`);
    return;
  }
  let failed = 0;
  for (const n of names) {
    const p = store.profiles[n];
    if (!p) {
      const reason = store.skipped.find((s) => s.name.toLowerCase() === n)?.reason;
      if (!reason && wanted) throw new SetupError(`There is no profile named "${n}". See: ${setupCommand()} list`);
      io.out(`  ${ui.bold(n)}: ${ui.red('NOT USABLE')} — ${reason}`);
      failed++;
      continue;
    }
    const check = await io.verify(p.url, p.key);
    io.out(`  ${ui.bold(n)}: ${check.ok ? ui.green('OK') : ui.red('FAILED')} — ${describeCheck(check, p.url)}`);
    if (!check.ok) failed++;
  }
  if (!wanted) {
    for (const s of store.skipped.filter((s) => s.name !== '(default)')) {
      io.out(`  ${ui.bold(s.name)}: ${ui.red('NOT USABLE')} — ${s.reason}`);
      failed++;
    }
  }
  if (failed > 0) throw new SetupError(`${failed} profile${failed === 1 ? '' : 's'} failed.`, 1);
}

function cmdPath(io: SetupIO) {
  const path = storePath();
  io.out(path);
  if (!existsSync(path)) io.err('(The file does not exist yet.)');
}

async function cmdRepair(io: SetupIO, flags: Flags) {
  const path = storePath();
  if (!existsSync(`${path}.bak`)) throw new SetupError(`There is no backup to restore (${path}.bak).`);
  if (!(await confirm(io, !!flags.yes, `Replace ${path} with its backup? [y/N] `, 'Add --yes to restore it.'))) throw new SetupError('Nothing was changed.', 1);
  const r = restoreStoreBackup();
  if (!r.ok) throw new SetupError(`Not restored: ${r.error}.`);
  io.out(`Restored the profiles file from its backup.${r.keptAs ? ` The replaced file is kept as ${r.keptAs}.` : ''}`);
  io.out(`Keys in the OS keychain are not affected. Check the result with: ${setupCommand()} list`);
  restartNote(io);
}

/**
 * `setup cleanup`: removes OS keychain entries of this server that no profiles file names (keychainOrphans). Each entry
 * is confirmed on its own; --yes removes them all (outside a terminal it is required). Nothing outside this server's
 * service is ever listed or touched, and no secret is printed.
 */
async function cmdCleanup(io: SetupIO, flags: Flags) {
  const { orphans, error } = keychainOrphans();
  if (error) throw new SetupError(`The OS keychain cannot be checked: ${error}.`);
  if (!orphans.length) { io.out(`No leftover entries: every OS keychain entry of "${KEYCHAIN_SERVICE}" belongs to a profiles file.`); return; }
  io.out(`${orphans.length} OS keychain entr${orphans.length === 1 ? 'y' : 'ies'} of "${KEYCHAIN_SERVICE}" that no profiles file names:`);
  let removed = 0;
  for (const a of orphans) {
    if (!(await confirm(io, !!flags.yes, `  Remove "${a}"? [y/N] `, 'Add --yes to remove every entry listed.'))) { io.out(`  kept "${a}"`); continue; }
    const r = deleteKeychainAccount(a);
    if (r.ok) { removed++; io.out(`  removed "${a}"`); } else io.err(`  "${a}" could not be removed: ${r.error}`);
  }
  io.out(`${removed} removed, ${orphans.length - removed} kept.`);
}

async function cmdReset(io: SetupIO, flags: Flags) {
  const raw = readStoreFileRaw();
  const path = storePath();
  if (!raw.exists && !existsSync(`${path}.bak`)) {
    io.out('There is nothing to reset.');
    return;
  }
  if (!(await confirm(io, !!flags.yes, 'Delete every profile, the profiles file and its backups, and the keys it keeps in the OS keychain? [y/N] ', 'Add --yes to reset.'))) {
    throw new SetupError('Nothing was changed.', 1);
  }
  resetStore(io, raw);
  restartNote(io);
}

/** Deletes the profiles file, its backups, and the keys and test-login passwords it keeps in the OS keychain. */
function resetStore(io: SetupIO, raw: ReturnType<typeof readStoreFileRaw>) {
  const keychainNames = raw.data
    ? Object.entries(raw.data.profiles).filter(([, p]) => p?.keyStore === 'os').map(([n]) => n.trim().toLowerCase())
    : [];
  for (const n of keychainNames) {
    const del = deleteKeyFromKeychain(n);
    if (!del.ok) io.err(`The key of "${n}" could not be removed from the OS keychain: ${del.error}. Remove "${KEYCHAIN_SERVICE}" / "${keychainAccount(n)}" there by hand.`);
  }
  const appLogins = deleteAllAppLoginSecrets(raw.data);
  if (appLogins.length) io.out(`Removed the password${appLogins.length === 1 ? '' : 's'} of ${appLogins.length} test login${appLogins.length === 1 ? '' : 's'} from the OS keychain.`);
  const removed = deleteStoreFiles();
  io.out(`Removed ${removed.length} file${removed.length === 1 ? '' : 's'}${keychainNames.length ? ` and ${keychainNames.length} OS keychain entr${keychainNames.length === 1 ? 'y' : 'ies'}` : ''}.`);
  if (!raw.data && raw.exists) io.err('The profiles file could not be read, so keys it kept in the OS keychain (if any) were not removed.');
}

// ─── Uninstall ────────────────────────────────────────────────────────────────

/** One kind of thing `setup uninstall` can remove, asked about on its own. */
interface UninstallPart {
  title: string;
  /** What is there, one line each (paths, names; never a key). Empty = nothing to remove. */
  found: string[];
  /** Reports are the user's work: kept unless the user says yes in a terminal, never by --yes alone. */
  keepByDefault?: boolean;
  /** Said in this part's question when the user kept `part`. */
  warnWhenKept?: { part: UninstallPart; text: string };
  /** False when something of the part could not be removed (it is then not counted as removed). */
  remove(): Promise<boolean | void> | boolean | void;
}

const MAP_FILE_RE = /^(?:explore|map)-[a-z0-9-]+\.json$/i;
const REPORT_FILE_RE = /^[a-z][a-z0-9-]*-\d{8}-\d{4}(?:-\d+)?\.html$/i;

/** Every report the server writes ends with this footer line (report-render.ts). */
const REPORT_MARK = 'Generated from Digital.ai Testing via MCP';

const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const filesIn = (dir: string, re: RegExp) => { try { return readdirSync(dir).filter((f) => re.test(f)).map((f) => join(dir, f)); } catch { return []; } };
/** A map the server saved: JSON with the app and the screens it mapped (a folder may be one the user chose). */
const isMapFile = (f: string) => {
  try {
    const d = JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>;
    return !!d && typeof d === 'object' && Array.isArray(d.screens) && !!d.app && typeof d.app === 'object';
  } catch { return false; }
};
/** A report the server wrote: its name pattern AND its footer (a folder the user chose may hold their own files). */
const isReportFile = (f: string) => { try { return readFileSync(f, 'utf8').includes(REPORT_MARK); } catch { return false; } };
/**
 * Removes a folder by renaming it first: on Windows a running copy holds files open, and a recursive delete would stop
 * half way and leave a broken copy that a client still starts. A folder that cannot be renamed is left whole.
 */
function removeFolder(io: SetupIO, p: string): boolean {
  const moved = `${p}.removing-${process.pid}`;
  try { renameSync(p, moved); } catch (e) {
    io.err(`  ${p} is in use and was left as it is (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}): close your AI clients and run uninstall again.`);
    return false;
  }
  try { rmSync(moved, { recursive: true, force: true }); } catch (e) {
    io.err(`  ${moved} could not be removed in full: ${(e as Error).message}`);
    return false;
  }
  io.out(`  removed ${p}`);
  return true;
}
/** The npx copy this process runs from (`<cache>/_npx/<hash>`), if any: it is kept, it cannot remove itself. */
function runningNpxCopy(copies: string[]): string | undefined {
  const here = fileURLToPath(import.meta.url);
  return copies.find((c) => inside(here, c));
}
/** Removes a folder only when nothing is left in it (a folder the user named may hold other files). */
const removeIfEmpty = (dir: string) => { try { if (isDir(dir) && readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true }); } catch { /* left as it is */ } };
const inside = (child: string, parent: string) => { const r = relative(resolve(parent), resolve(child)); return !!r && !r.startsWith('..') && !isAbsolute(r); };

/** npx's cached copies of this package (`<npm cache>/_npx/<hash>`): npm makes them again when needed. */
function npxCopies(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const cache = env.npm_config_cache?.trim()
    || (platform === 'win32' ? join(env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local'), 'npm-cache') : join(homedir(), '.npm'));
  const root = join(cache, '_npx');
  try {
    return readdirSync(root).map((d) => join(root, d)).filter((d) => existsSync(join(d, 'node_modules', PACKAGE_NAME, 'package.json')));
  } catch { return []; }
}

/** The names (never the values) of this server's variables in a .env file. */
function envFileVariables(file: string): string[] {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).map((l) => /^\s*(?:export\s+)?((?:DIGITAL_AI_|DAI_PROFILE_|MCP_)[A-Z0-9_]*)\s*=/.exec(l)?.[1]).filter((n): n is string => !!n);
  } catch { return []; }
}

/**
 * `setup uninstall`: everything this server put on the machine, by kind: AI client entries, the local copy (and npx's
 * cached copies), maps and other server files, reports, and the saved profiles, keys and test logins. The plan is shown
 * first; each kind is removed only on a yes for it. --yes answers yes for every kind except reports, which stay unless
 * the user says yes in a terminal. Project files are listed, never edited: a .env with this server's variables and
 * Claude Code projects with their own entry. Paths are read before anything is removed: the data folder is a setting
 * in the profiles file, which is removed last.
 */
async function cmdUninstall(io: SetupIO, flags: Flags) {
  const ctx = io.clients ?? defaultClientContext();
  const serverEnv = { ...process.env };
  applyStoredOptions(serverEnv);
  const store = storeDir(serverEnv);
  const data = dataDir(serverEnv);
  const ours = (p: string) => inside(p, store) || (!!data && inside(p, data));
  const parts: UninstallPart[] = [];

  // 1. AI client entries.
  const entry = buildLaunchEntry(ctx);
  const clientTargets = knownClients(ctx).filter((t) => !t.choices && clientStatus(t, entry).hasEntry);
  // A client with several candidate config files (Claude Desktop on Windows): `clients remove` leaves it alone until one
  // is picked, so each candidate that holds the entry is removed here, file by file.
  const candidateTargets = knownClients(ctx).filter((t) => t.choices)
    .flatMap((t) => t.choices!.map((file) => ({ ...t, file, choices: undefined })))
    .filter((t) => clientStatus(t, entry).hasEntry);
  const agents = [claudeCodeAgent(ctx), xcodeAgent(ctx)].filter((a): a is ClaudeAgent => !!a && !!a.cli && clientStatus(a.target, claudeCodeEntry(entry, ctx.platform)).hasEntry);
  // setup's backups of client files (`<file>.digital-ai-testing.bak`): an older entry in one can hold an access key.
  const backupFiles = () => [...new Set(knownClients(ctx).flatMap((t) => [t.file, ...(t.choices ?? [])]))]
    .map((f) => f + BACKUP_SUFFIX).filter((f) => existsSync(f));
  const backups = backupFiles();
  const clientsPart: UninstallPart = {
    title: `The "${SERVER_ENTRY_NAME}" entry in your AI clients`,
    found: [...[...clientTargets, ...candidateTargets].map((t) => `${t.label} — ${t.file}`), ...agents.map((a) => `${a.label} (${a.scope})`),
      ...backups.map((b) => `${b} (setup's backup of that file; an older entry in it can hold an access key)`)],
    remove: async () => {
      let ok = true;
      if (clientTargets.length || agents.length) {
        try { await cmdClients(io, 'remove', [], { yes: true } as Flags); } catch (e) { io.err(`  ${(e as Error).message}`); ok = false; }
      }
      for (const t of candidateTargets) {
        const r = removeClientEntry(t);
        if (r.ok) io.out(`  ${t.label}: removed from ${t.file}`);
        else { io.err(`  ${t.label} (${t.file}): not changed — ${r.error}`); ok = false; }
      }
      // Read again: removing an entry backs its file up first, and that new backup holds the entry just removed.
      for (const b of backupFiles()) { try { rmSync(b, { force: true }); io.out(`  removed ${b}`); } catch (e) { io.err(`  ${b} could not be removed: ${(e as Error).message}`); ok = false; } }
      return ok;
    },
  };
  parts.push(clientsPart);

  // 2. The local copy AI clients start, and npx's cached copies (except the one running this command).
  const root = installRoot(serverEnv);
  const allNpx = npxCopies(serverEnv, ctx.platform);
  const runningCopy = runningNpxCopy(allNpx);
  const npx = allNpx.filter((p) => p !== runningCopy);
  const folders = [...(existsSync(root) ? [root] : []), ...npx];
  parts.push({
    title: 'The local copy of the server (and npx\'s cached copies of it)',
    found: folders,
    // The clients still start the local copy while their entries stay: removing it alone breaks them.
    warnWhenKept: clientsPart.found.length ? { part: clientsPart, text: 'your AI clients still start this copy, so the server stops working in them' } : undefined,
    remove: () => folders.map((p) => removeFolder(io, p)).every(Boolean),
  });

  // 3. The server's own files: maps, framework choices, what it learned about builds, the update check, feedback notes.
  const maps = explorationDir(serverEnv);
  const legacyMaps = legacyExplorationDir();
  const feedback = feedbackDataRoot(serverEnv);
  const files = [choiceStorePath(serverEnv), formMemoryPath(serverEnv), minSdkStorePath(serverEnv), updateStateFile(serverEnv), join(tmpdir(), 'digital-ai-testing-mcp-update-check.json')]
    .filter((f): f is string => !!f && existsSync(f));
  const mapFiles = [...new Set([maps, legacyMaps])].flatMap((d) => filesIn(d, MAP_FILE_RE)).filter(isMapFile);
  const feedbackHere = !!feedback && isDir(feedback) && ours(feedback);
  const serverFiles = [...new Set(files)];
  parts.push({
    title: 'Maps of your apps, framework choices, feedback notes and the server\'s other files',
    found: [
      ...(mapFiles.length ? [`${mapFiles.length} map${mapFiles.length === 1 ? '' : 's'} in ${[...new Set(mapFiles.map(dirname))].join(', ')}`] : []),
      ...serverFiles,
      ...(feedbackHere ? [`${feedback} (feedback notes)`] : []),
    ],
    remove: () => {
      let ok = true;
      for (const f of [...mapFiles, ...serverFiles]) { try { rmSync(f, { force: true }); } catch (e) { io.err(`  ${f} could not be removed: ${(e as Error).message}`); ok = false; } }
      if (feedbackHere) { try { rmSync(feedback!, { recursive: true, force: true }); } catch (e) { io.err(`  ${feedback} could not be removed: ${(e as Error).message}`); ok = false; } }
      for (const d of [maps, legacyMaps]) removeIfEmpty(d);
      io.out(`  removed ${mapFiles.length + serverFiles.length} file${mapFiles.length + serverFiles.length === 1 ? '' : 's'}${feedbackHere ? ' and the feedback notes' : ''}`);
      return ok;
    },
  });

  // 4. Reports: the user's work. Only report files the server named are removed from a folder the user chose.
  const configured = configuredReportFolder(serverEnv);
  const reportFiles = [...new Set([...(configured ? [configured.dir] : []), reportTempDir()])].flatMap((d) => filesIn(d, REPORT_FILE_RE)).filter(isReportFile);
  parts.push({
    title: 'Reports the server saved',
    found: reportFiles.length ? [`${reportFiles.length} report${reportFiles.length === 1 ? '' : 's'} in ${[...new Set(reportFiles.map(dirname))].join(', ')}`] : [],
    keepByDefault: true,
    remove: () => {
      let ok = true;
      for (const f of reportFiles) { try { rmSync(f, { force: true }); } catch (e) { io.err(`  ${f} could not be removed: ${(e as Error).message}`); ok = false; } }
      removeIfEmpty(reportTempDir());
      if (configured?.source === 'data-dir') removeIfEmpty(configured.dir);
      io.out(`  removed ${reportFiles.length} report${reportFiles.length === 1 ? '' : 's'}`);
      return ok;
    },
  });

  // 5. Saved profiles, keys, test logins and options (the profiles file), and keychain entries no profiles file names.
  const raw = readStoreFileRaw(serverEnv);
  const profileNames = raw.data ? Object.keys(raw.data.profiles) : [];
  const logins = raw.data ? listAppLogins().logins.map((l) => l.name) : [];
  const orphans = keychainOrphans(serverEnv).orphans;
  const storeFiles = [storePath(serverEnv), `${storePath(serverEnv)}.bak`].filter((f) => existsSync(f));
  parts.push({
    title: 'Saved profiles, access keys, test logins and server options',
    found: [
      ...(storeFiles.length ? [`${storeFiles.join(', ')}${profileNames.length ? ` — profile${profileNames.length === 1 ? '' : 's'} ${profileNames.join(', ')}` : ''}${logins.length ? `; test login${logins.length === 1 ? '' : 's'} ${logins.join(', ')}` : ''}`] : []),
      ...(orphans.length ? [`${orphans.length} OS keychain entr${orphans.length === 1 ? 'y' : 'ies'} of "${KEYCHAIN_SERVICE}" no profiles file names: ${orphans.map((a) => `"${a}"`).join(', ')}`] : []),
    ],
    remove: () => {
      let ok = true;
      if (storeFiles.length) { try { resetStore(io, raw); } catch (e) { io.err(`  ${(e as Error).message}`); ok = false; } }
      let gone = 0;
      for (const a of orphans) { const r = deleteKeychainAccount(a); if (r.ok) gone++; else { io.err(`  keychain entry "${a}" could not be removed: ${r.error}`); ok = false; } }
      if (gone) io.out(`  removed ${gone} leftover keychain entr${gone === 1 ? 'y' : 'ies'}`);
      return ok;
    },
  });

  // Listed only: files in the user's projects and installs npm manages.
  const listed: string[] = [];
  const envFile = join(process.cwd(), '.env');
  const vars = envFileVariables(envFile);
  if (vars.length) listed.push(`${envFile} sets ${vars.join(', ')}: remove those lines by hand if this project no longer needs them.`);
  for (const o of claudeCodeProjectOverrides(ctx)) {
    listed.push(`Claude Code project ${o.project} has its own "${o.name}" entry: ${o.scope === 'local' ? `cd "${o.project}" ; claude mcp remove "${o.name}" -s local` : `remove "${o.name}" from ${join(o.project, '.mcp.json')}`}`);
  }
  if (installKind() === 'npm') listed.push(`This copy was installed with npm: npm uninstall -g ${PACKAGE_NAME}`);
  if (runningCopy) listed.push(`${runningCopy} is npx's copy running this command, so it stays: npm removes it when its cache is cleared (npm cache clean --force).`);
  if (configured && configured.source !== 'data-dir') listed.push(`Your report folder ${configured.dir} stays (only report files the server named are offered above).`);

  const todo = parts.filter((p) => p.found.length);
  io.out(ui.bold('Digital.ai Testing MCP — uninstall'));
  if (!todo.length) io.out('Nothing of this server was found on this computer.');
  todo.forEach((p, i) => {
    io.out('');
    io.out(`${i + 1}. ${ui.bold(p.title)}${p.keepByDefault ? ui.gray(' (kept unless you say yes)') : ''}`);
    for (const f of p.found) io.out(ui.gray(`   ${f}`));
  });
  if (listed.length) {
    io.out('');
    io.out(ui.bold('Not changed by setup (do these yourself if you want them gone):'));
    for (const l of listed) io.out(`   ${l}`);
  }
  if (!todo.length) return;
  if (!flags.yes && !io.interactive) throw new SetupError('Nothing was changed: not in a terminal. Run it in a terminal to answer for each part, or add --yes (reports are then kept).', 2);
  io.out('');

  let removed = 0;
  const kept = new Set<UninstallPart>();
  for (const [i, p] of todo.entries()) {
    const warn = p.warnWhenKept && kept.has(p.warnWhenKept.part) ? ` (${p.warnWhenKept.text})` : '';
    const question = `Remove ${i + 1}. ${p.title.toLowerCase()}${warn}? [y/N] `;
    const yes = p.keepByDefault
      ? io.interactive && /^y(es)?$/i.test(await io.ask(question))
      : flags.yes || /^y(es)?$/i.test(await io.ask(question));
    if (!yes) { io.out(`  kept: ${p.title}`); kept.add(p); continue; }
    if ((await p.remove()) === false) { io.out(`  not everything of "${p.title}" was removed (see above)`); continue; }
    removed++;
  }
  // Folders the server made, once empty.
  if (data) removeIfEmpty(data);
  removeIfEmpty(store);
  io.out('');
  io.out(removed ? `Done: ${removed} of ${todo.length} part${todo.length === 1 ? '' : 's'} removed.` : 'Nothing was changed.');
  if (removed) io.out(RESTART_CLIENTS);
}

// ─── AI clients ───────────────────────────────────────────────────────────────

const RESTART_CLIENTS = 'Restart the AI clients you changed (or reconnect the server in them) to use the change.';

function describeEntry(io: SetupIO, entry: LaunchEntry) {
  io.out(`${ui.bold(`The "${SERVER_ENTRY_NAME}" entry setup writes`)} ${ui.gray('(no access key in it — the server reads the credential store)')}`);
  io.out(ui.gray(`  ${entry.command} ${entry.args.join(' ')}`));
  for (const n of entry.notes) io.out(ui.gray(`  Note: ${n}`));
}

/** "path (modified 2026-11-17 18:50)" for each candidate file, or "path (no file yet)". */
function describeChoices(files: string[]): string {
  return files
    .map((f) => {
      try {
        return `${f} (modified ${statSync(f).mtime.toISOString().slice(0, 16).replace('T', ' ')})`;
      } catch {
        return `${f} (no file yet)`;
      }
    })
    .join('; ');
}

const CHOOSE_HINT = (t: ClientTarget) =>
  `Claude Desktop keeps its config in different places on Windows, and setup cannot tell which one this install reads. ` +
  `Candidates: ${describeChoices(t.choices ?? [])}. Pick it with: ${setupCommand()} clients add ${t.id} --config "<file>"`;

/** The client's state, colored by meaning: green = set up, yellow = needs attention, gray = not installed. */
function statusLine(t: ClientTarget, entry: LaunchEntry): string {
  if (!t.detected) return ui.gray('not installed');
  if (t.choices) return `${ui.yellow('installed')} — ${CHOOSE_HINT(t)}`;
  const s = clientStatus(t, entry);
  const others = s.otherNames.length ? ` It also starts this server as "${s.otherNames.join('", "')}" — remove that entry to avoid two copies.` : '';
  if (s.unreadable) return `${ui.yellow('not changed by setup')} — ${s.unreadable}. "setup clients add ${t.id}" prints the entry to paste.${others}`;
  if (!s.hasEntry) return `${ui.yellow('installed, not set up')}${others}`;
  if (s.entryHasKeys) return `${ui.yellow('set up with its own access key in the entry')} (that key wins over the credential store)${others}`;
  return (s.upToDate ? ui.green('set up') : `${ui.yellow('set up with a different launch command')} ("setup clients add" updates it)`) + others;
}

/** Claude Code's user-scope status ("claude command not found" instead of "not installed": it may be installed elsewhere). */
function claudeStatusLine(ctx: ClientContext, entry: LaunchEntry, commandBelow = true): string {
  const t = claudeCodeTarget(ctx);
  if (!t.detected) {
    return commandBelow
      ? ui.gray('not installed (the claude command was not found) — if you use it, run the command below in a terminal where it works')
      : ui.gray(`not installed (the claude command was not found). If you use it, "${setupCommand()} clients" prints the command to run`);
  }
  return statusLine(t, claudeCodeEntry(entry, ctx.platform)) + bundledNote(ctx.claudeCli?.()) +
    (inheritedXcodeConfigDir(ctx) ? ui.gray(' (this terminal is an Xcode agent\'s: its CLAUDE_CONFIG_DIR is Xcode\'s and is ignored for Claude Code)') : '');
}

/** " (Claude Desktop's / Xcode's own copy)" when the claude command used is one an app bundles, not one on PATH. */
function bundledNote(cli: ClaudeCli | undefined): string {
  const p = cli?.path ?? '';
  if (/[\\/]Application Support[\\/]Claude[\\/]claude-code[\\/]/.test(p)) return ui.gray(' (using the copy Claude Desktop bundles)');
  if (/[\\/]XcodeVersions[\\/]/.test(p)) return ui.gray(' (using the copy Xcode bundles)');
  return '';
}

/** Xcode's Claude Agent status (macOS), or undefined on other systems. */
function xcodeStatusLine(ctx: ClientContext, entry: LaunchEntry): string | undefined {
  const a = xcodeAgent(ctx);
  if (!a) return undefined;
  if (!a.target.detected) return ui.gray('not installed (no Claude Agent settings folder in Xcode, or no claude command)');
  return statusLine(a.target, claudeCodeEntry(entry, ctx.platform)) + bundledNote(a.cli);
}

/**
 * Claude Code projects whose own entry replaces the user-scope one (claudeCodeProjectOverrides), each with how to
 * remove it. Empty when there are none. A warning, not a doctor PROBLEM: an override can be deliberate (a source
 * checkout, a project-specific key).
 */
function overrideLines(ctx: ClientContext): string[] {
  const found = claudeCodeProjectOverrides(ctx);
  if (found.length === 0) return [];
  const n = new Set(found.map((o) => o.project.toLowerCase())).size;
  // A short headline, then one block per project with aligned rows: one long sentence per project,
  // wrapped by the terminal, is hard to read.
  const lines = [
    '',
    `  ${ui.bold(ui.yellow('WARNING'))}  ${ui.bold(`${n} Claude Code project${n === 1 ? ' uses its' : 's use their'} own server entry, not this setup`)}`,
    ui.gray('  A per-project entry wins over the "all your projects" one.'),
    ui.gray('  Remove it unless the project needs its own.'),
  ];
  for (const o of found) {
    const keys = o.holdsKeys ? ui.yellow(' (with its own access key)') : '';
    lines.push('');
    lines.push(`    ${ui.bold(o.project)}`);
    if (o.scope === 'local') {
      lines.push(`      Entry:  "${o.name}"${keys}, local to this computer`);
      lines.push('      Fix:    run');
      lines.push(`        ${ui.command(`cd "${o.project}" ; claude mcp remove "${o.name}" -s local`)}`);
    } else {
      lines.push(`      Entry:  "${o.name}"${keys}`);
      lines.push(`      File:   ${ui.gray(o.file ?? '')}`);
      lines.push(`      Note:   ${ui.gray(`shared with the repository${o.approved ? '' : '; Claude Code asks before using it'}`)}`);
      lines.push(`      Fix:    remove "${o.name}" from that file`);
    }
  }
  return lines;
}

function cmdClientsList(io: SetupIO, ctx: ClientContext) {
  const entry = buildLaunchEntry(ctx);
  io.out(ui.bold('AI clients on this computer'));
  for (const t of knownClients(ctx)) {
    const row = `  ${t.id.padEnd(22)} ${t.label}: ${statusLine(t, entry)}`;
    io.out(t.detected ? row : ui.gray(ui.stripStyle(row))); // a client that is not installed is background
  }
  io.out(`  ${'claude-code'.padEnd(22)} Claude Code (all your projects): ${claudeStatusLine(ctx, entry)}`);
  const xs = xcodeStatusLine(ctx, entry);
  if (xs) io.out(`  ${'xcode'.padEnd(22)} Xcode (Claude Agent): ${xs}`);
  for (const l of overrideLines(ctx)) io.out(l);
  io.out('');
  io.out(ui.bold('Set up by hand'));
  for (const m of manualClients()) io.out(ui.gray(`  ${m.id.padEnd(22)} ${m.label}: ${m.how}`));
  io.out('');
  describeEntry(io, entry);
  // The command only when there is something to do: after "set up" it reads as a step still open.
  const claude = claudeCodeTarget(ctx);
  const done = claude.detected && (() => {
    const s = clientStatus(claude, claudeCodeEntry(entry, ctx.platform));
    return s.hasEntry && s.upToDate && !s.entryHasKeys && !s.unreadable;
  })();
  if (done) return;
  io.out('');
  io.out(`Claude Code — "${setupCommand()} clients add claude-code" runs this for you, or run it once in a terminal:`);
  io.out(`  ${ui.command(claudeCodeCommand(entry, ctx.platform))}`);
}

/** The named clients, or every installed one when none is named. */
function pickTargets(ctx: ClientContext, ids: string[], config?: string): ClientTarget[] {
  const known = knownClients(ctx);
  if (config !== undefined) {
    // --config names the file for ONE client: it must be that client's file name, in a folder that exists.
    if (ids.length !== 1) throw new SetupError('--config needs exactly one client, e.g. setup clients add claude-desktop --config "<file>"', 2);
    const t = known.find((k) => k.id === ids[0].toLowerCase());
    if (!t) throw new SetupError(`Unknown client "${ids[0]}". Known: ${known.map((k) => k.id).join(', ')}.`, 2);
    const wanted = basename(t.file);
    if (basename(config) !== wanted) throw new SetupError(`--config must point to a file named ${wanted} (got ${config}).`, 2);
    if (!existsSync(dirname(config))) throw new SetupError(`The folder of ${config} does not exist.`, 2);
    return [{ ...t, file: config, detected: true, choices: undefined }];
  }
  if (ids.length === 0) return known.filter((t) => t.detected);
  return ids.map((id) => {
    const t = known.find((k) => k.id === id.toLowerCase());
    if (t) return t;
    const manual = manualClients().find((m) => m.id === id.toLowerCase());
    if (manual) throw new SetupError(`${manual.label}: ${manual.how} See: ${setupCommand()} clients`, 2);
    throw new SetupError(`Unknown client "${id}". Known: ${known.map((k) => k.id).join(', ')}.`, 2);
  });
}

/**
 * An entry about to be replaced holds its own profiles (URL + key variables). The new entry has none, so any profile the
 * credential store does not already hold (same URL and key, any name) would be lost. Offers to import those into the
 * store — each key checked first, keys to the OS keychain, never printed. Returns the profiles still missing afterwards.
 */
async function importEntryProfiles(io: SetupIO, t: ClientTarget, yes: boolean): Promise<string[]> {
  const found = entryProfiles(t);
  if (found.length === 0) return [];
  const store = readStore();
  const held = Object.values(store.profiles);
  const missing = found.filter((p) => !(p.url && p.key && held.some((h) => h.url.replace(/\/+$/, '') === p.url && h.key === p.key)));
  if (missing.length === 0) {
    io.out(`${t.label}'s entry holds ${found.length === 1 ? 'a profile' : `${found.length} profiles`} the credential store already has.`);
    return [];
  }
  const label = (p: EntryProfile) => (p.name === 'default' ? 'its default connection (DIGITAL_AI_BASE_URL / DIGITAL_AI_ACCESS_KEY)' : `"${p.name}"`);
  io.out(`${t.label}'s entry holds ${missing.length === 1 ? 'a profile' : `${missing.length} profiles`} the credential store does not have: ${missing.map(label).join(', ')}.`);
  io.out(`  The new entry reads only the credential store, so ${t.label} would lose ${missing.length === 1 ? 'it' : 'them'}.`);
  const raw = readStoreFileRaw();
  if (raw.exists && !raw.data) {
    io.out(`  They cannot be imported: the profiles file ${storePath()} is unreadable (${raw.error}). ${capital(brokenFileFix())}.`);
    return missing.map((p) => p.name);
  }
  const doImport =
    yes || (io.interactive && !/^n(o)?$/i.test(await io.ask('Import them into the credential store (each key is checked first; keys go to the OS keychain)? [Y/n] ')));
  if (!doImport) {
    io.out('  Not imported. To add them yourself:');
    for (const p of missing) io.out(`    ${setupCommand()} add ${p.name === 'default' ? '<name>' : p.name}${p.url ? ` --url ${p.url}` : ''}`);
    return missing.map((p) => p.name);
  }

  const data = loadForEdit();
  const notImported: string[] = [];
  const imported: string[] = [];
  let importedDefault: string | undefined;
  for (const p of missing) {
    const url = p.url ? validUrl(p.url) : null;
    if (!url || !p.key) {
      io.out(`  ${label(p)}: not imported — the entry has ${!p.key ? 'no access key' : p.url ? `an invalid URL (${p.url})` : 'no URL'} for it.`);
      notImported.push(p.name);
      continue;
    }
    const check = await io.verify(url, p.key);
    if (!check.ok) {
      io.out(`  ${label(p)}: not imported — ${describeCheck(check, url)}.`);
      notImported.push(p.name);
      continue;
    }
    // The env default has no name of its own in the store: name it after its role ("admin", the project), else "default".
    let name = p.name;
    if (p.name === 'default') {
      const suggested = suggestName(check);
      name = findRawProfileName(data, suggested) ? 'default' : suggested;
    }
    if (!PROFILE_NAME_RE.test(name)) {
      io.out(`  ${label(p)}: not imported — "${name}" is not a valid profile name. Add it with: ${setupCommand()} add <name> --url ${url}`);
      notImported.push(p.name);
      continue;
    }
    if (findRawProfileName(data, name)) {
      io.out(
        `  ${label(p)}: not imported — the credential store already has a profile named "${name}" with a different URL or key. ` +
          `Kept the store's. To keep both: ${setupCommand()} add <other name> --url ${url}`
      );
      notImported.push(p.name);
      continue;
    }
    const saved = saveKeyToKeychain(name, p.key);
    if (!saved.ok) {
      io.out(`  ${label(p)}: not imported — the OS keychain could not store the key (${saved.error}). Add it with: ${setupCommand()} add ${name} --url ${url} --plain-file`);
      notImported.push(p.name);
      continue;
    }
    data.profiles[name] = { url, keyStore: 'os', ...setupStamp(data.profiles[name]) };
    imported.push(name);
    if (p.name === 'default') importedDefault = name;
    io.out(`  ${label(p)} → profile "${name}" (${roleLine(check.info)}).`);
  }
  if (imported.length === 0) return notImported;

  // The old entry started on its default connection: keep that, unless the store already has a usable default.
  const currentDefault = typeof data.default === 'string' ? data.default.trim().toLowerCase() : undefined;
  const defaultExists = !!currentDefault && !!findRawProfileName(data, currentDefault);
  const startOn = importedDefault ?? (defaultExists ? undefined : imported[0]);
  if (startOn && !defaultExists) data.default = startOn;
  writeStore(data);

  const back = readStore();
  for (const name of imported) {
    if (!back.profiles[name]) {
      const why = back.skipped.find((s) => s.name === name)?.reason ?? back.error ?? 'unknown reason';
      io.out(`  "${name}" was written to ${storePath()}, but reading it back failed: ${why}.`);
      notImported.push(name);
    }
  }
  io.out(`Imported ${imported.length} profile${imported.length === 1 ? '' : 's'} into ${storePath()}.`);
  if (importedDefault && defaultExists && currentDefault !== importedDefault) {
    io.out(`  The server still starts on "${currentDefault}" (the store's default). To start on the entry's old default instead: ${setupCommand()} default ${importedDefault}`);
  } else if (back.defaultProfile) {
    io.out(`  The server starts on "${back.defaultProfile}".`);
  }
  return notImported;
}

/** Adds or updates the entry in each target. Returns how many files changed, and how many were left unchanged and need attention. */
async function addToClients(io: SetupIO, ctx: ClientContext, targets: ClientTarget[], yes: boolean): Promise<{ changed: number; attention: number }> {
  const entry = buildLaunchEntry(ctx);
  let attention = 0;
  let changed = 0;
  for (const t of targets) {
    if (t.choices) {
      io.out(`${t.label}: ${ui.yellow('not changed')} — ${CHOOSE_HINT(t)}`);
      attention++;
      continue;
    }
    const s = clientStatus(t, entry);
    if (s.unreadable) {
      io.out(`${t.label}: ${ui.yellow('not changed')} — ${s.unreadable}. Add this "${SERVER_ENTRY_NAME}" entry to ${t.file} by hand (replace the one there, if any):`);
      io.out(pasteSnippet(t.format, entry));
      attention++;
      continue;
    }
    if (s.upToDate) {
      io.out(`${t.label}: ${ui.green('already set up')}.`);
      continue;
    }
    // Claude Desktop on Windows: always show the exact file and get a yes for it (its location varies by install).
    if (t.id === 'claude-desktop' && ctx.platform === 'win32' && !yes) {
      const ok = io.interactive && /^y(es)?$/i.test(await io.ask(`Edit Claude Desktop's config file ${t.file}? [y/N] `));
      if (!ok) {
        io.out(`${t.label}: ${ui.yellow('not changed')}${io.interactive ? '' : ` — add --yes to edit ${t.file}`}.`);
        attention++;
        continue;
      }
    }
    if (s.hasEntry) {
      adoptEntryReportDir(io, t);
      const lost = s.entryHasKeys ? await importEntryProfiles(io, t, yes) : [];
      const saved = s.entryHasKeys && entryProfiles(t).some((p) => p.url && p.key);
      const question = lost.length
        ? `Replace ${t.label}'s entry anyway? It would lose: ${lost.map((n) => (n === 'default' ? 'its default connection' : `"${n}"`)).join(', ')}. [y/N] `
        : saved
          ? `The profiles in ${t.label}'s entry are in the credential store now. Replace the entry with one that uses the credential store? [y/N] `
          : s.entryHasKeys
            ? `${t.label} already has a "${SERVER_ENTRY_NAME}" entry with its own access key. Replace it with one that uses the credential store? [y/N] `
            : `${t.label} already has a "${SERVER_ENTRY_NAME}" entry with a different launch command. Replace it? [y/N] `;
      const replace = yes || (io.interactive && /^y(es)?$/i.test(await io.ask(question)));
      if (!replace) {
        io.out(`${t.label}: ${ui.yellow('not changed')}${io.interactive ? '' : ' — add --yes to replace its existing entry'}.`);
        attention++;
        continue;
      }
    }
    const r = writeClientEntry(t, entry);
    if (!r.ok) {
      io.err(`${t.label}: ${ui.red('not changed')} — ${r.error}`);
      attention++;
      continue;
    }
    changed++;
    io.out(`${t.label}: ${ui.green(s.hasEntry ? 'updated' : 'added')} ${ui.gray(`(${t.file}${r.backup ? `; previous version kept as ${r.backup}` : ''})`)}.`);
    for (const n of s.otherNames) io.out(`  It also starts this server as "${n}" — remove that entry in ${t.file} to avoid two copies.`);
    if (s.envFile) io.out(`  The entry also loads variables from ${s.envFile} (kept). If that file sets DIGITAL_AI_* or DAI_PROFILE_* keys, they still win over the credential store — remove them there.`);
    // Windows only: there Claude Desktop's config has several possible locations. macOS has one, so the
    // note is not shown there.
    if (t.id === 'claude-desktop' && ctx.platform === 'win32') {
      io.out(
        '  To confirm Claude Desktop reads this file: quit it completely (also from the system tray), start it again, ' +
          `and check that "${SERVER_ENTRY_NAME}" appears and is running in its MCP settings (Settings → Developer). If it does not appear, ` +
          `this install reads another file: ${r.backup ? `put back ${r.backup}, then ` : ''}run "${setupCommand()} clients add claude-desktop --config <file>" with the file it uses.`
      );
    }
  }
  return { changed, attention };
}

/**
 * Claude Code, user scope (every project): runs `claude mcp add-json --scope user` itself when the claude command is
 * found — the CLI is Claude Code's own way to change its settings, so a running session does not overwrite the change.
 * An existing entry is handled like
 * the other clients: its profiles are offered for import and its other settings kept; replacing needs a yes.
 * `explicit`: Claude Code was named, so "not found" or a decline counts as not changed. `approved`: the user already said
 * yes to adding (guided setup), so a NEW entry is not asked about again.
 */
/**
 * A client whose MCP settings are Claude Code's user scope, changed through a claude command: Claude Code itself
 * (~/.claude.json), and Xcode's Claude Agent (macOS), which is Claude Code run by Xcode with CLAUDE_CONFIG_DIR set to
 * Xcode's ClaudeAgentConfig folder.
 */
interface ClaudeAgent {
  id: 'claude-code' | 'xcode';
  label: string;
  /** Where the entry applies, in words ("all your projects"). */
  scope: string;
  target: ClientTarget;
  cli: ClaudeCli | undefined;
  /** The command a person runs by hand when setup cannot. */
  command(entry: LaunchEntry): string;
}

function claudeCodeAgent(ctx: ClientContext): ClaudeAgent {
  return {
    id: 'claude-code', label: 'Claude Code', scope: 'all your projects', target: claudeCodeTarget(ctx), cli: ctx.claudeCli?.(),
    command: (entry) => claudeCodeCommand(entry, ctx.platform),
  };
}

/** Xcode's Claude Agent (macOS only; undefined elsewhere). */
function xcodeAgent(ctx: ClientContext): ClaudeAgent | undefined {
  const target = xcodeTarget(ctx);
  const dir = xcodeAgentConfigDir(ctx);
  if (!target || !dir) return undefined;
  const cli = ctx.xcodeCli?.();
  return {
    id: 'xcode', label: 'Xcode', scope: 'Xcode\'s Claude Agent', target, cli,
    command: (entry) => `CLAUDE_CONFIG_DIR='${dir}' ${claudeCodeCommand(entry, ctx.platform).replace(/^claude /, cli?.path ? `'${cli.path}' ` : 'claude ')}`,
  };
}

async function addToClaudeCode(io: SetupIO, ctx: ClientContext, yes: boolean, explicit: boolean, approved = false, agent: ClaudeAgent = claudeCodeAgent(ctx)): Promise<{ changed: number; attention: number }> {
  const entry = buildLaunchEntry(ctx);
  const cmd = agent.command(entry);
  const L = agent.label;
  const unchanged = { changed: 0, attention: explicit ? 1 : 0 };
  const cli = agent.cli;
  if (!cli) {
    if (explicit) {
      io.out(agent.id === 'xcode'
        ? `Xcode: its Claude Agent settings folder (${dirname(agent.target.file)}) or a claude command was not found. Open Xcode's Intelligence settings and sign in to Claude Agent once, then run setup again.`
        : `Claude Code: the claude command was not found. Run this once in a terminal where it works:\n  ${ui.command(cmd)}`);
    }
    return unchanged;
  }
  const t = agent.target;
  const ce = claudeCodeEntry(entry, ctx.platform);
  const s = clientStatus(t, ce);
  if (s.unreadable) {
    io.out(`${L}: ${ui.yellow('not changed')} — ${t.file} could not be read (${s.unreadable}). Run this once in a terminal:\n  ${ui.command(cmd)}`);
    return { changed: 0, attention: 1 };
  }
  if (s.upToDate) {
    io.out(`${L}: ${ui.green('already set up')} (${agent.scope}).`);
    return { changed: 0, attention: 0 };
  }
  if (s.hasEntry) adoptEntryReportDir(io, t);
  const lost = s.hasEntry && s.entryHasKeys ? await importEntryProfiles(io, t, yes) : [];
  const saved = s.entryHasKeys && entryProfiles(t).some((p) => p.url && p.key);
  const where = `"${SERVER_ENTRY_NAME}" entry (${agent.scope})`;
  const question = !s.hasEntry
    ? `Add the server to ${L} (${agent.scope}; runs "claude mcp add-json --scope user ${SERVER_ENTRY_NAME} …")? [Y/n] `
    : lost.length
      ? `Replace ${L}'s ${where} anyway? It would lose: ${lost.map((n) => (n === 'default' ? 'its default connection' : `"${n}"`)).join(', ')}. [y/N] `
      : saved
        ? `The profiles in ${L}'s ${where} are in the credential store now. Replace the entry with one that uses the credential store? [y/N] `
        : s.entryHasKeys
          ? `${L} already has a ${where} with its own access key. Replace it with one that uses the credential store? [y/N] `
          : `${L} already has a ${where} with a different launch command. Replace it? [y/N] `;
  let go = yes || (approved && !s.hasEntry);
  if (!go) {
    if (!io.interactive) {
      io.out(`${L}: ${ui.yellow('not changed')} — add --yes to ${s.hasEntry ? 'replace' : 'add'} it, or run this once in a terminal:\n  ${ui.command(cmd)}`);
      return { changed: 0, attention: 1 };
    }
    const a = await io.ask(question);
    go = s.hasEntry ? /^y(es)?$/i.test(a) : !/^n(o)?$/i.test(a);
  }
  if (!go) {
    io.out(`${L}: ${ui.yellow('not changed')}. To add it later: ${ui.command(`${setupCommand()} clients add ${agent.id}`)}`);
    return s.hasEntry ? { changed: 0, attention: 1 } : unchanged;
  }

  const old = s.hasEntry ? currentJsonEntry(t) : undefined;
  const json = mergedJsonEntry('mcpServers', ce, old);
  if (!('type' in json)) json.type = 'stdio';
  const firstLine = (o: string) => redact(o.split(/\r?\n/).find((l) => l.trim()) ?? 'no output');
  if (s.hasEntry) {
    const r = cli.run(['mcp', 'remove', SERVER_ENTRY_NAME, '-s', 'user']);
    if (!r.ok) {
      io.err(`${L}: not changed — "claude mcp remove" failed: ${firstLine(r.output)}`);
      return { changed: 0, attention: 1 };
    }
  }
  const r = cli.run(['mcp', 'add-json', '--scope', 'user', SERVER_ENTRY_NAME, JSON.stringify(json)]);
  if (!r.ok) {
    // Put the old entry back, so a failed add never leaves the client without the server.
    const restored = old !== undefined && cli.run(['mcp', 'add-json', '--scope', 'user', SERVER_ENTRY_NAME, JSON.stringify(old)]).ok;
    io.err(
      `${L}: not changed — "claude mcp add-json" failed: ${firstLine(r.output)}.` +
        (old !== undefined ? (restored ? ' The previous entry was put back.' : ' The previous entry could NOT be put back.') : '') +
        ` Run this once in a terminal instead:\n  ${ui.command(cmd)}`
    );
    return { changed: 0, attention: 1 };
  }
  io.out(`${L}: ${ui.green(s.hasEntry ? 'updated' : 'added')} for ${agent.scope} ${ui.gray(`(claude mcp add-json --scope user; ${t.file})`)}.${bundledNote(cli)}`);
  if (!clientStatus(t, ce).upToDate) io.out(`  Note: reading ${t.file} back did not show the new entry yet — check with: claude mcp get ${SERVER_ENTRY_NAME}`);
  io.out(
    ui.gray(
      agent.id === 'xcode'
        ? '  A new Xcode agent conversation starts the server; one already open does not.'
        : `  A project whose .mcp.json defines "${SERVER_ENTRY_NAME}" keeps using that one. Claude Code sessions already running ` +
          'pick up the change after a restart (or /mcp → reconnect).'
    )
  );
  return { changed: 1, attention: 0 };
}

interface PendingClients {
  ctx: ClientContext;
  entry: LaunchEntry;
  targets: ClientTarget[];
  claude: boolean;
}

/** The installed clients that are not set up yet (undefined when there are none) — what a guided `setup` offers. */
function pendingClients(io: SetupIO): PendingClients | undefined {
  const ctx = io.clients ?? defaultClientContext();
  const entry = buildLaunchEntry(ctx);
  const targets = knownClients(ctx).filter((t) => t.detected && !clientStatus(t, entry).upToDate);
  const claudeT = claudeCodeTarget(ctx);
  const claude = claudeT.detected && !clientStatus(claudeT, claudeCodeEntry(entry, ctx.platform)).upToDate;
  return targets.length || claude ? { ctx, entry, targets, claude } : undefined;
}

/** After a guided `setup`: offer the installed clients that are not set up yet. */
async function offerClients(io: SetupIO, p: PendingClients) {
  const { ctx, entry, targets, claude } = p;
  const labels = [...targets.map((t) => t.label), ...(claude ? ['Claude Code'] : [])];
  io.out(`  Found on this computer: ${labels.join(', ')}`);
  const answer = await io.ask('Add the server to them? [Y/n] ');
  if (/^n(o)?$/i.test(answer)) {
    io.out('Not added. To add it later:');
    io.out(`  ${ui.command(`${setupCommand()} clients add`)}`);
    return;
  }
  // The guided setup keeps the local copy too (as "clients add" does), so the entries it writes start in about a second
  // and follow the channel of the command the user ran. When the copy cannot be prepared the entries start npx, as said.
  const local = await prepareManagedInstall(io, ctx, {});
  const res = await addToClients(io, local, targets, false);
  const cc = claude ? await addToClaudeCode(io, local, false, false, true) : { changed: 0 };
  if (res.changed + cc.changed > 0) await warmNote(io, local, local === ctx ? entry : buildLaunchEntry(local));
}

/**
 * After a client entry was written: start the server once the way the clients will, so the package is downloaded
 * now rather than during a client's first start (Claude Code gives up after 30 s — see warmStart in clients.ts).
 */
async function warmNote(io: SetupIO, ctx: ClientContext, entry: LaunchEntry) {
  if (!ctx.warmStart) return;
  io.out('');
  const local = !!ctx.managedRoot;
  io.out(
    local
      ? 'Starting the local copy once, as your AI clients will…'
      : 'Starting the server once, as your AI clients will (the first run downloads it)…'
  );
  const r = await ctx.warmStart(entry);
  const secs = (r.ms / 1000).toFixed(1);
  if (r.ok) {
    io.out(`  The server ${ui.green('started')} in ${secs} s${r.version ? ` (version ${r.version})` : ''}.`);
    // A just-copied version is slower on its first start (the system checks the new files once); later starts are not.
    if (local && r.ms > 4000) io.out('  The first start of a new copy is slower; later starts take about 1–2 s.');
  }
  else {
    io.out(
      `  The server ${ui.yellow('did not start')} (${r.error}, after ${secs} s). If an AI client reports a timeout, reconnect the server ` +
        `there once more. "${setupCommand()} doctor" checks the rest.`
    );
  }
}

/**
 * The managed local copy before entries are written (src/utils/managed-install.ts): the running version goes into
 * <root>/versions/<version> (copied from the npx folder, else installed with npm), the launcher and current.json are
 * written, and the update policy follows the command the user ran: @latest / no version → releases, @next → betas, an
 * exact version or --pin → stays. A saved policy that differs is changed only with the user's yes (--yes outside a
 * terminal). Returns the context to build entries with; on any failure the npx entry is kept and the reason shown.
 */
async function prepareManagedInstall(io: SetupIO, ctx: ClientContext, flags: Flags): Promise<ClientContext> {
  const m = ctx.manage;
  const version = ctx.version;
  if (!m || !version || !['npx', 'npm', 'managed'].includes(m.kind)) return ctx;
  const root = m.root;
  try {
    const saved = readPointer(root);
    const asked = policyFromSpec(m.kind === 'npx' ? typedNpxSpec(m.modulePath, version) : null, version, !!flags.pin);
    let policy: UpdatePolicy = asked ?? saved?.policy ?? defaultPolicy(version);
    let source: CurrentPointer['policySource'] = asked ? 'command' : saved?.policySource ?? 'default';
    if (asked && saved && !samePolicy(asked, saved.policy)) {
      const q = `Updates: this computer's copy ${describePolicy(saved.policy)}; the command you ran ${describePolicy(asked).replace(/^follows/, 'would follow').replace(/^stays/, 'would stay')}. Change it? [Y/n] `;
      // --pin is the answer already: the user named this version and asked to stay on it (an agent's shell has no
      // terminal, so without this the old pin was kept while the new version was installed beside it).
      const yes = flags.yes || flags.pin ? true : io.interactive ? !/^n/i.test((await io.ask(q)).trim()) : false;
      if (!yes) {
        policy = saved.policy; source = saved.policySource;
        io.out(`Updates: kept — ${describePolicy(saved.policy)}${!io.interactive && !flags.yes ? ' (add --yes to change it, or use setup update-policy)' : ''}.`);
      } else {
        // Said in every case, also with --yes where nothing was asked: a policy that changes without a word was missed.
        const why = flags.pin ? '--pin' : asked.channel === 'pinned' ? 'the command named an exact version' : `the command named @${asked.channel}`;
        io.out(`Updates: changed from ${describePolicy(saved.policy)} to ${describePolicy(asked)} (${why}).`);
      }
    }
    // A copy that follows a channel may already have updated itself past the version this setup runs as (npx can serve
    // an older cached version): it stays where it is. Only a pin to this version moves it back.
    if (saved && policy.channel !== 'pinned' && compareVersions(saved.version, version) > 0 && isInstalled(root, saved.version)) {
      writeLauncher(root);
      writePointer(root, { ...saved, policy, policySource: source });
      io.out(`Local copy: ${saved.version} is newer than this setup (${version}), so it is kept. AI clients start it with node, no download at start. Updates: ${describePolicy(policy)}${source === 'default' ? ' (the default for this version)' : ''}.`);
      return Object.assign(Object.create(ctx) as ClientContext, { managedRoot: root });
    }
    if (!isInstalled(root, version)) {
      const fromNpx = m.kind === 'npx' ? npxNodeModules(m.modulePath) : null;
      io.out(`Installing a local copy of ${version} in ${versionDir(root, version)}${fromNpx ? ' (copied from npx, no download)' : ' (with npm, once)'}…`);
      if (fromNpx) copyFromNpx(root, version, fromNpx); else await npmInstallVersion(root, version);
    }
    writeLauncher(root);
    const keepPrevious = saved && saved.version !== version ? saved.version : saved?.previous;
    writePointer(root, { version, ...(keepPrevious && keepPrevious !== version ? { previous: keepPrevious } : {}), policy, policySource: source, ...(saved?.checkedAt ? { checkedAt: saved.checkedAt } : {}) });
    pruneVersions(root, [version, ...(keepPrevious ? [keepPrevious] : [])]);
    io.out(`Local copy: ${version} — AI clients start it with node, no download at start. Updates: ${describePolicy(policy)}${source === 'default' ? ' (the default for this version)' : ''}.`);
    return Object.assign(Object.create(ctx) as ClientContext, { managedRoot: root });
  } catch (e) {
    io.err(ui.yellow(`The local copy could not be prepared (${(e as Error).message.split('\n')[0]}); the entry starts the server with npx instead.`));
    return Object.assign(Object.create(ctx) as ClientContext, { managedRoot: undefined });
  }
}

/** `setup update-policy [latest|next|pinned]`: show or set how the local copy updates. */
function cmdUpdatePolicy(io: SetupIO, value: string | undefined) {
  const root = installRoot();
  const p = readPointer(root);
  if (!p) throw new SetupError(`There is no local copy yet. Create it with: ${setupCommand()} clients add`, 1);
  if (!value) {
    io.out(`Local copy: ${p.version}${p.previous ? ` (previous ${p.previous} kept)` : ''} in ${root}`);
    io.out(`Updates: ${describePolicy(p.policy)} (${p.policySource === 'update-policy' ? 'set with update-policy' : p.policySource === 'command' ? 'from the command setup was run with' : 'the default for this version'}).`);
    io.out(`Change with: ${setupCommand()} update-policy latest|next|pinned`);
    return;
  }
  const v = value.toLowerCase();
  if (!['latest', 'next', 'pinned'].includes(v)) throw new SetupError('update-policy takes latest (releases), next (betas) or pinned (stay on the installed version).', 2);
  const policy: UpdatePolicy = v === 'pinned' ? { channel: 'pinned', version: p.version } : { channel: v as UpdateChannel };
  // A changed channel is checked at the next start, not in 24 h.
  writePointer(root, { ...p, policy, policySource: 'update-policy', checkedAt: undefined });
  io.out(`Updates: ${describePolicy(policy)}. ${policy.channel === 'pinned' ? 'Nothing will change by itself.' : 'The next start of the server checks for a newer version and installs it for the start after.'}`);
}

async function cmdClients(io: SetupIO, sub: string | undefined, ids: string[], flags: Flags) {
  const base0 = io.clients ?? defaultClientContext();
  const base = sub === 'add' ? await prepareManagedInstall(io, base0, flags) : base0;
  const ctx: ClientContext = flags.pin ? Object.assign(Object.create(base) as ClientContext, { pin: true }) : base;
  if (flags.pin && sub !== 'add') throw new SetupError('--pin applies to "clients add" only.', 2);
  if (sub === undefined || sub === 'list') {
    if (ids.length) throw new SetupError(`Unexpected argument: ${ids[0]}`, 2);
    cmdClientsList(io, ctx);
    return;
  }
  const isClaude = (id: string) => id.toLowerCase() === 'claude-code';
  const isXcode = (id: string) => id.toLowerCase() === 'xcode';
  const namedClaude = ids.some(isClaude);
  const namedXcode = ids.some(isXcode);
  const otherIds = ids.filter((id) => !isClaude(id) && !isXcode(id));
  if ((namedClaude || namedXcode) && flags.config !== undefined) throw new SetupError('--config does not apply to Claude Code or Xcode: setup changes them with the claude command.', 2);
  const xcode = xcodeAgent(ctx);
  if (namedXcode && !xcode) throw new SetupError('Xcode\'s Claude Agent exists on macOS only.', 2);
  const onlyAgents = (namedClaude || namedXcode) && otherIds.length === 0;
  if (sub === 'add') {
    const targets = onlyAgents ? [] : pickTargets(ctx, otherIds, flags.config);
    // Claude Code / Xcode: when named, or with "every installed client" (no names, no --config).
    const every = ids.length === 0 && flags.config === undefined;
    const withClaude = namedClaude || (every && claudeCodeTarget(ctx).detected);
    const withXcode = !!xcode && (namedXcode || (every && xcode.target.detected));
    if (targets.length === 0 && !withClaude && !withXcode) {
      throw new SetupError(`No AI clients were found on this machine. Name one: ${setupCommand()} clients add <client> (list: setup clients)`, 1);
    }
    describeEntry(io, buildLaunchEntry(ctx));
    const res = await addToClients(io, ctx, targets, !!flags.yes);
    const cc = withClaude ? await addToClaudeCode(io, ctx, !!flags.yes, namedClaude) : { changed: 0, attention: 0 };
    const xc = withXcode && xcode ? await addToClaudeCode(io, ctx, !!flags.yes, namedXcode, false, xcode) : { changed: 0, attention: 0 };
    const changed = res.changed + cc.changed + xc.changed;
    const attention = res.attention + cc.attention + xc.attention;
    for (const l of overrideLines(ctx)) io.out(l); // starts with its own blank line
    // Always, not only after a change: run after a release with every entry already right, it downloads the new
    // version before a client's first start needs it (README Troubleshooting).
    if (attention === 0 || changed > 0) await warmNote(io, ctx, buildLaunchEntry(ctx));
    if (changed > 0) io.out(RESTART_CLIENTS);
    if (attention > 0) throw new SetupError(`${attention} client${attention === 1 ? ' was' : 's were'} not changed (see above).`, 1);
    return;
  }
  if (sub === 'remove') {
    const entry = buildLaunchEntry(ctx);
    const picked = onlyAgents ? [] : pickTargets(ctx, otherIds, flags.config);
    const every = ids.length === 0 && flags.config === undefined;
    const claudeA = claudeCodeAgent(ctx);
    const agents = [
      ...(namedClaude || every ? [claudeA] : []),
      ...(xcode && (namedXcode || every) ? [xcode] : []),
    ].filter((a) => a.cli && clientStatus(a.target, claudeCodeEntry(entry, ctx.platform)).hasEntry);
    if (namedClaude && !claudeA.cli) io.out(`Claude Code: the claude command was not found. Remove it by hand: claude mcp remove ${SERVER_ENTRY_NAME} -s user`);
    if (namedXcode && xcode && !xcode.cli) io.out(`Xcode: a claude command was not found. Remove "${SERVER_ENTRY_NAME}" from ${xcode.target.file} by hand while Xcode is closed.`);
    for (const t of picked.filter((p) => p.choices && ids.length > 0)) io.out(`${t.label}: not changed — ${CHOOSE_HINT(t).replace('setup clients add', 'setup clients remove')}`);
    const targets = picked.filter((t) => !t.choices && clientStatus(t, entry).hasEntry);
    const names = [...targets.map((t) => `${t.label} (${t.file})`), ...agents.map((a) => `${a.label} (${a.scope})`)].join(', ');
    if (targets.length === 0 && agents.length === 0) {
      io.out(`No AI client has a "${SERVER_ENTRY_NAME}" entry to remove.`);
      return;
    }
    if (!(await confirm(io, !!flags.yes, `Remove the "${SERVER_ENTRY_NAME}" entry from ${names}? [y/N] `, 'Add --yes to remove it.'))) {
      throw new SetupError('Nothing was changed.', 1);
    }
    let removed = 0;
    for (const t of targets) {
      const r = removeClientEntry(t);
      if (!r.ok) io.err(`${t.label}: ${ui.red('not changed')} — ${r.error}`);
      else {
        removed++;
        io.out(`${t.label}: removed${r.backup ? ` (previous version kept as ${r.backup})` : ''}.`);
      }
    }
    for (const a of agents) {
      const r = a.cli!.run(['mcp', 'remove', SERVER_ENTRY_NAME, '-s', 'user']);
      if (r.ok) {
        removed++;
        io.out(`${a.label}: removed (${a.scope}).`);
      } else io.err(`${a.label}: not changed — "claude mcp remove" failed: ${redact(r.output.split(/\r?\n/)[0] ?? '')}`);
    }
    if (removed > 0) io.out(RESTART_CLIENTS);
    return;
  }
  throw new SetupError(`Unknown clients command: ${sub}. Use: setup clients | setup clients add [client…] | setup clients remove [client…]`, 2);
}

// ─── Entry point ──────────────────────────────────────────────────────────────

/** Runs `setup` with the arguments after it. Returns the process exit code: 0 done, 1 failed, 2 usage error. */
export async function runSetupCli(argv: string[], io: SetupIO = terminalIO()): Promise<number> {
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        allowPositionals: true,
        strict: true,
        options: {
          url: { type: 'string' },
          'key-stdin': { type: 'boolean' },
          'plain-file': { type: 'boolean' },
          default: { type: 'boolean' },
          'skip-check': { type: 'boolean' },
          config: { type: 'string' },
          pin: { type: 'boolean' },
          offline: { type: 'boolean' },
          migrate: { type: 'boolean' },
          'data-dir': { type: 'string' },
          confirm: { type: 'string' },
          'max-deletes': { type: 'string' },
          projects: { type: 'string' },
          'chunk-size': { type: 'string' },
          'pause-ms': { type: 'string' },
          profile: { type: 'string' },
          'allow-stale': { type: 'boolean' },
          'accept-disagreements': { type: 'boolean' },
          yes: { type: 'boolean', short: 'y' },
          help: { type: 'boolean', short: 'h' },
        },
      });
    } catch (e) {
      throw new SetupError(`${(e as Error).message}\n\n${USAGE}`, 2);
    }
    const [command, name, ...extra] = parsed.positionals;
    if (command === 'clients' && !parsed.values.help) {
      await cmdClients(io, name, extra, parsed.values as Flags);
      return 0;
    }
    const flags = parsed.values as Flags & { help?: boolean };
    if (flags.help || command === 'help') {
      io.out(USAGE);
      return 0;
    }
    if (command === 'options' || command === 'option') {
      cmdOptions(io, name, extra);
      return 0;
    }
    if (command === 'prune') {
      const { cmdPrune } = await import('./prune.js');
      return await cmdPrune(io, name, extra[0], flags as never);
    }
    if (command === 'app-login' || command === 'app-logins') {
      await cmdAppLogin(io, name, extra, flags);
      return 0;
    }
    if (extra.length > 0) throw new SetupError(`Unexpected argument: ${extra[0]}\n\n${USAGE}`, 2);

    switch (command) {
      case 'reports':
        cmdReports(io, name);
        break;
      case undefined:
        if (!io.interactive) {
          io.out(USAGE);
          return 2;
        }
        await cmdAdd(io, undefined, flags);
        break;
      case 'add':
        await cmdAdd(io, name, flags);
        break;
      case 'list':
        cmdList(io);
        break;
      case 'default':
        cmdDefault(io, name);
        break;
      case 'remove':
        await cmdRemove(io, name, flags);
        break;
      case 'test':
        await cmdTest(io, name);
        break;
      case 'doctor':
        if (flags.migrate) { await cmdMigrate(io, flags); break; }
        if (!(await cmdDoctor(io, flags))) return 1;
        break;
      case 'migrate':
        await cmdMigrate(io, flags);
        break;
      case 'path':
        cmdPath(io);
        break;
      case 'repair':
        await cmdRepair(io, flags);
        break;
      case 'reset':
        await cmdReset(io, flags);
        break;
      case 'cleanup':
        await cmdCleanup(io, flags);
        break;
      case 'uninstall':
        await cmdUninstall(io, flags);
        break;
      case 'update-policy':
        cmdUpdatePolicy(io, name);
        break;
      default:
        throw new SetupError(`Unknown command: ${command}\n\n${USAGE}`, 2);
    }
    return 0;
  } catch (e) {
    if (e instanceof SetupError) {
      const [first, ...rest] = e.message.split('\n');
      io.err([ui.red(first), ...rest].join('\n'));
      return e.code;
    }
    io.err(ui.red(`Unexpected error: ${(e as Error).message}`));
    return 1;
  }
}
