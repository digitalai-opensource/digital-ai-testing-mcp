/**
 * The folder this server keeps its own files in, when MCP_DATA_DIR names one (also `setup options data-dir`): app maps
 * (`maps/`), feedback notes (`feedback/<project>/`), the framework each project chose (`test-frameworks.json`), the
 * state of the daily update check (`update-check.json`) and, with MCP_REPORTS_IN_DATA_DIR, finished reports
 * (`reports/`). Without it a local install keeps the same layout beside the profiles file. The settings for one kind
 * of file from before 3.0 (MCP_EXPLORATION_DIR, MCP_FRAMEWORK_CHOICE_DIR, MCP_FEEDBACK_DIR, MCP_REPORT_DIR) still win;
 * `setup doctor` names them and `setup doctor --migrate` replaces them (src/utils/server-options.ts DEPRECATED_SETTINGS).
 *
 * Deliberately NOT under it:
 *  - the saved profiles and keys (MCP_CREDENTIAL_STORE_DIR): the OS keychain names the keys after the folder they were
 *    saved from, so moving it would leave them behind, and the profiles file can hold keys in plain-file mode;
 *  - the local copy of the server (MCP_INSTALL_DIR): setup creates it from a terminal that does not see the AI client's
 *    settings, and a running copy is told its folder by the launcher.
 */
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isStoreEnabled, storeDir } from './credential-store.js';
import { getDeploymentMode } from './deployment-mode.js';

/** The folder MCP_DATA_DIR names, or undefined when it is not set. */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const d = env.MCP_DATA_DIR?.trim();
  return d || undefined;
}

/**
 * One line for get_server_info and setup doctor: where this server keeps maps, framework choices and the update-check
 * state, and which setting put each there.
 */
export function dataFolderStatusLine(paths: { maps: string; frameworks: string; updateCheck: string; feedback?: string }, env: NodeJS.ProcessEnv = process.env): string {
  const d = dataDir(env);
  const own = [env.MCP_EXPLORATION_DIR?.trim() && 'maps (MCP_EXPLORATION_DIR)', env.MCP_FRAMEWORK_CHOICE_DIR?.trim() && 'framework choices (MCP_FRAMEWORK_CHOICE_DIR)'].filter(Boolean);
  const where = `maps ${paths.maps}; framework choices ${paths.frameworks}; update check ${paths.updateCheck}${paths.feedback ? `; feedback notes ${paths.feedback} (written only while feedback reporting is on)` : ''}`;
  return d
    ? `Data folder: ${d} (MCP_DATA_DIR)${own.length ? `, except ${own.join(' and ')}` : ''}: ${where}`
    : `Data folder: not set (MCP_DATA_DIR keeps these in one folder): ${where}${getDeploymentMode() === 'docker' ? '. These are inside the container and are lost when it stops: mount a folder and set MCP_DATA_DIR to it to keep maps and feedback notes' : ''}`;
}

/** A file or folder inside MCP_DATA_DIR, or undefined when it is not set. */
export function dataPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const d = dataDir(env);
  return d ? join(d, name) : undefined;
}

/**
 * Where maps (explorations and guided sessions) are saved. They hold screens, routes and locators, never a login value.
 * The server's own settings folder (beside profiles.json, `<store dir>/maps`), so a map survives reboots and temp
 * cleaners; never the user's documents or project unless asked. MCP_EXPLORATION_DIR, else MCP_DATA_DIR (its maps/
 * folder), moves it. With the credential store switched off (CI, tests) and neither set, maps stay in the temp folder.
 */
export function explorationDir(env: NodeJS.ProcessEnv = process.env): string {
  const set = env.MCP_EXPLORATION_DIR?.trim();
  if (set) return set;
  return dataPath('maps', env) ?? (isStoreEnabled(env) ? join(storeDir(env), 'maps') : legacyExplorationDir());
}
/** The temp folder maps were saved in before 3.0: still read, and a map found there is copied to the current folder. */
export const legacyExplorationDir = () => join(tmpdir(), 'digital-ai-testing-explorations');
