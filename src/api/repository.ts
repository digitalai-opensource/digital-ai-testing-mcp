import { createReadStream } from 'fs';
import { writeDownloadFile } from '../utils/write-download.js';
import FormData from 'form-data';
import { createHash } from 'crypto';
import { apiGet, apiDelete, apiPostForm, apiPatchForm, apiDownload, getActiveUrl, getActiveAccessKey } from './client.js';
import type { ApiResponse, RepositoryFile, RepositoryFileFilters } from '../types/digital-ai.js';

/**
 * GET /api/v1/files does not filter by uniqueName / projectName / projectId, so every filter is applied here.
 * Both name matches are exact, case-insensitive. `nameContains` is a case-insensitive part of the unique name;
 * `extensions` matches the record's extension (or, when it has none, the end of the unique name), with or without a dot.
 */
export function filterRepositoryFiles(
  files: RepositoryFile[],
  filters: { projectName?: string; uniqueName?: string; nameContains?: string; extensions?: string[] },
): RepositoryFile[] {
  const eq = (a: string | null | undefined, b: string) => (a ?? '').toLowerCase() === b.toLowerCase();
  const part = filters.nameContains?.trim().toLowerCase();
  const exts = (filters.extensions ?? []).map((e) => e.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
  const extOf = (f: RepositoryFile): string => {
    const own = (f.extension ?? '').toLowerCase().replace(/^\./, '');
    if (own) return own;
    const m = /\.([a-z0-9]+)$/i.exec(f.uniqueName ?? '');
    return m ? m[1].toLowerCase() : '';
  };
  return files.filter((f) =>
    (!filters.uniqueName || eq(f.uniqueName, filters.uniqueName)) &&
    (!filters.projectName || eq(f.projectName, filters.projectName)) &&
    (!part || (f.uniqueName ?? '').toLowerCase().includes(part)) &&
    (exts.length === 0 || exts.includes(extOf(f)))
  );
}

/**
 * Short-lived cache of the full list. The platform ignores every filter, so each list_repository_files call fetched the
 * whole repository — an agent filtering the same repository several times in a row paid
 * for it each time. Keyed by credential (a profile switch never sees another key's files). Cleared by this MCP's own
 * upload / update / delete. Files created elsewhere (another user, a generated upload command, a HAR/log/audio capture)
 * can be up to REPOSITORY_CACHE_TTL_MS old — which is why a uniqueName lookup that misses always re-fetches once, and
 * `fresh` bypasses the cache.
 */
export const REPOSITORY_CACHE_TTL_MS = 30_000;
let cache: { credential: string; at: number; files: RepositoryFile[] } | null = null;

function credentialFingerprint(): string {
  return createHash('sha256').update(`${getActiveUrl()}\0${getActiveAccessKey()}`).digest('hex');
}

export function invalidateRepositoryCache(): void {
  cache = null;
}

async function fetchAllFiles(fresh: boolean): Promise<{ files: RepositoryFile[]; fromCache: boolean }> {
  const credential = credentialFingerprint();
  if (!fresh && cache && cache.credential === credential && Date.now() - cache.at < REPOSITORY_CACHE_TTL_MS) {
    return { files: cache.files, fromCache: true };
  }
  const res = await apiGet<ApiResponse<RepositoryFile[]>>('/api/v1/files');
  cache = { credential, at: Date.now(), files: res.data ?? [] };
  return { files: cache.files, fromCache: false };
}

export async function listFiles(filters?: RepositoryFileFilters, opts: { fresh?: boolean } = {}): Promise<RepositoryFile[]> {
  try {
    const first = await fetchAllFiles(opts.fresh === true);
    let all = first.files;
    // A file just created outside this MCP may not be in a CACHED list yet — a named lookup that misses there checks
    // again (a list that was fetched just now is already current, so a miss in it is final).
    if (first.fromCache && filters?.uniqueName && filterRepositoryFiles(all, { uniqueName: filters.uniqueName }).length === 0) {
      all = (await fetchAllFiles(true)).files;
    }
    let projectName = filters?.projectName;
    if (filters?.projectId && !projectName) {
      // File records carry the project NAME only — resolve the id through the projects the caller can see.
      const projects = await apiGet<Array<{ id: number | string; name: string }>>('/api/v1/projects');
      const match = (Array.isArray(projects) ? projects : []).find((p) => String(p.id) === String(filters.projectId));
      if (!match) throw new Error(`project ${filters.projectId} is not visible to this credential — use projectName`);
      projectName = match.name;
    }
    return filterRepositoryFiles(all, {
      projectName,
      uniqueName: filters?.uniqueName,
      nameContains: filters?.nameContains,
      extensions: filters?.extensions,
    });
  } catch (e) {
    throw new Error(`listFiles failed: ${(e as Error).message}`);
  }
}

export async function getFileInfo(fileId: number): Promise<RepositoryFile> {
  try {
    const res = await apiGet<ApiResponse<RepositoryFile>>(`/api/v1/files/${fileId}`);
    return res.data;
  } catch (e) {
    throw new Error(`getFileInfo failed: ${(e as Error).message}`);
  }
}

export async function uploadFile(
  localPath: string,
  params?: {
    uniqueName?: string;
    description?: string;
    projectId?: string;
    projectName?: string;
  }
): Promise<number> {
  try {
    // The platform names a repository file by the uploaded part's FILE NAME and ignores a `uniqueName` field (and the
    // other spellings tried: unique_name, alias, fileName, a query parameter). So a chosen unique name is sent as the
    // part's file name.
    const form = new FormData();
    form.append('file', createReadStream(localPath), params?.uniqueName ? { filename: params.uniqueName } : undefined);
    if (params?.description) form.append('description', params.description);
    if (params?.projectId) form.append('projectId', params.projectId);
    if (params?.projectName) form.append('projectName', params.projectName);

    const res = await apiPostForm<ApiResponse<number>>('/api/v1/files', form);
    invalidateRepositoryCache();
    return res.data;
  } catch (e) {
    throw new Error(`uploadFile failed: ${(e as Error).message}`);
  }
}

export async function downloadFile(fileId: number, localPath: string): Promise<void> {
  try {
    const data = await apiDownload(`/api/v1/files/${fileId}/download`);
    await writeDownloadFile(localPath, data);
  } catch (e) {
    throw new Error(`downloadFile failed: ${(e as Error).message}`);
  }
}

/** A file's unique name cannot be changed: PATCH ignores a `uniqueName` field and the new content's file name alike.
 *  Only the content and the description change. */
export async function updateFile(
  fileId: number,
  params: { localPath?: string; description?: string }
): Promise<void> {
  try {
    const form = new FormData();
    if (params.localPath) form.append('file', createReadStream(params.localPath));
    if (params.description) form.append('description', params.description);

    await apiPatchForm(`/api/v1/files/${fileId}`, form);
    invalidateRepositoryCache();
  } catch (e) {
    throw new Error(`updateFile failed: ${(e as Error).message}`);
  }
}

export async function deleteFile(fileId: number): Promise<void> {
  try {
    await apiDelete(`/api/v1/files/${fileId}`);
    invalidateRepositoryCache();
  } catch (e) {
    throw new Error(`deleteFile failed: ${(e as Error).message}`);
  }
}
