/**
 * Where finished reports are saved when the user names no path, as one line for get_server_info. The folder was visible
 * only in `setup doctor`, so an agent could not tell in advance why a report did not land in the workspace folder
 * (a report folder set with setup outranks it).
 */
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getDeploymentMode } from './deployment-mode.js';
import { readReportDirSetting } from './credential-store.js';
import { dataDir } from './data-dir.js';

/** MCP_REPORTS_IN_DATA_DIR: save reports in <MCP_DATA_DIR>/reports (the user chose that folder by setting it). */
export function reportsInDataDir(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(true|on|yes|1)$/i.test(env.MCP_REPORTS_IN_DATA_DIR?.trim() ?? '');
}

/**
 * The configured report folder and where the setting comes from, or null when none is set. MCP_REPORT_DIR, then the
 * data folder's reports/ (MCP_REPORTS_IN_DATA_DIR with MCP_DATA_DIR set), then the folder set with setup reports. The
 * switch alone never picks a folder: the default settings folder was not chosen by the user and is hidden.
 */
export function configuredReportFolder(env: NodeJS.ProcessEnv = process.env): { dir: string; source: 'env' | 'data-dir' | 'setup' } | null {
  const set = env.MCP_REPORT_DIR?.trim();
  if (set) return { dir: set, source: 'env' }; // also under Docker: a mounted volume the user set up
  const data = dataDir(env);
  if (data && reportsInDataDir(env)) return { dir: join(data, 'reports'), source: 'data-dir' };
  const stored = getDeploymentMode() === 'local' ? readReportDirSetting() : {};
  return stored.dir ? { dir: stored.dir, source: 'setup' } : null;
}

export function reportFolderStatusLine(env: NodeJS.ProcessEnv = process.env): string {
  const set = configuredReportFolder(env);
  if (set) return `Report folder: ${set.dir} (${set.source === 'env' ? 'MCP_REPORT_DIR' : set.source === 'data-dir' ? 'MCP_REPORTS_IN_DATA_DIR, in MCP_DATA_DIR' : 'set with setup'})`;
  if (reportsInDataDir(env) && !dataDir(env)) return 'Report folder: not set (MCP_REPORTS_IN_DATA_DIR is on, but MCP_DATA_DIR names no folder, so it does nothing)';
  return getDeploymentMode() === 'local'
    ? 'Report folder: not set (reports go to the folder the client shares, else a temporary file; setup options data-dir <folder> with reports-in-data-dir on saves them in <folder>/reports)'
    : 'Report folder: not set (reports come back to the agent; MCP_DATA_DIR naming a mounted folder, with MCP_REPORTS_IN_DATA_DIR=true, keeps them)';
}

/** Where reports go when no folder is set (pruned after a day); `setup uninstall` removes it. */
export const reportTempDir = () => join(tmpdir(), 'digital-ai-testing-reports');
