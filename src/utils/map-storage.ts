/**
 * Whether saved app maps outlive the server process. Under Docker the server's files live
 * in the container, which `docker run --rm` removes at every client restart and upgrade: a map lasts only that long unless
 * MCP_EXPLORATION_DIR or MCP_DATA_DIR points at a MOUNTED folder. Setting the variable without a mount keeps nothing,
 * which users would not expect, so that case is named too.
 */
import { readFileSync } from 'node:fs';
import { getDeploymentMode } from './deployment-mode.js';

/** Mount points of this process (Linux), from /proc/self/mountinfo; empty elsewhere. */
function mountPoints(read: (p: string) => string = (p) => readFileSync(p, 'utf8')): string[] {
  try {
    return read('/proc/self/mountinfo').split('\n').map((l) => l.split(' ')[4]).filter((p): p is string => !!p && p !== '/');
  } catch { return []; }
}

/** Whether `dir` is a mounted folder or inside one. */
export function isMountedFolder(dir: string, points = mountPoints()): boolean {
  const d = dir.replace(/\/+$/, '');
  return points.some((p) => d === p || d.startsWith(`${p.replace(/\/+$/, '')}/`));
}

/** The warning to show next to a saved map, or null when maps are kept (local installs, or a mounted map folder). */
export function mapStorageWarning(env: NodeJS.ProcessEnv = process.env, points?: string[]): string | null {
  if (getDeploymentMode() === 'local') return null;
  // The folder maps are saved in: MCP_EXPLORATION_DIR, else MCP_DATA_DIR's maps/ (container paths are POSIX).
  const own = env.MCP_EXPLORATION_DIR?.trim();
  const data = env.MCP_DATA_DIR?.trim();
  const dir = own || (data ? `${data.replace(/\/+$/, '')}/maps` : undefined);
  const setting = own ? 'MCP_EXPLORATION_DIR' : 'MCP_DATA_DIR';
  if (dir && isMountedFolder(dir, points ?? mountPoints())) return null;
  return '⚠ This server runs in a Docker container: the map is kept only until the container stops (every client restart ' +
    'and every upgrade). To keep it, either ask for the map file (it is saved in your project; hand it back later with ' +
    'mapContent), or mount a folder for the server\'s files: -v <folder>:/data with MCP_DATA_DIR=/data.' +
    (dir ? ` ${setting} is set to ${own ?? data}, but that is not a mounted folder, so it does not keep maps.` : '');
}
