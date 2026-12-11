/**
 * Repository tool handlers against a stub API (tests/api/repository.test.ts covers the live API itself).
 * Regression target: GET /api/v1/files ignores uniqueName / projectName /
 * projectId — every filter returned all 210 files — so list_repository_files filters client-side.
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { registerRepositoryTools } from '../src/tools/repository-tools.js';
import { invalidateRepositoryCache, filterRepositoryFiles } from '../src/api/repository.js';
import { startStubApi, connectTools, accountInfo, reply, type StubApi, type ToolClient } from './helpers/offline.js';

const file = (id: number, uniqueName: string, projectName: string) => ({
  id, uniqueName, projectName, description: null, extension: 'mp3', size: 1, uploadedBySystem: false,
  uploadTime: '10/16/2026 10:00:00', lastUpdate: '10/16/2026 10:00:00', uploadedUser: 'u', lastUpdatedUser: 'u',
});
let FILES = [file(1, 'hello', 'Default'), file(2, 'Hello', 'POC'), file(3, 'other', 'POC')];

const PATCHED: string[] = [];
let api: StubApi;
let tools: ToolClient;

beforeAll(async () => {
  api = await startStubApi((req) => {
    if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default');
    // Like the platform: query parameters are ignored, everything comes back.
    if (req.path === '/api/v1/files') return { status: 'SUCCESS', data: FILES, code: 'OK' };
    if (/^\/api\/v1\/files\/\d+$/.test(req.path) && req.method === 'DELETE') {
      FILES = FILES.filter((f) => String(f.id) !== req.path.split('/').pop());
      return { status: 'SUCCESS', data: null, code: 'OK' };
    }
    // Like the platform: the update route takes PATCH only; POST answers 405.
    if (/^\/api\/v1\/files\/\d+$/.test(req.path) && req.method === 'POST') {
      return reply(405, { title: 'Method Not Allowed', status: 405, detail: "Method 'POST' is not supported." });
    }
    if (/^\/api\/v1\/files\/\d+$/.test(req.path) && req.method === 'PATCH') {
      PATCHED.push(req.path);
      return { status: 'SUCCESS', data: null, code: 'OK' };
    }
    if (req.path === '/api/v1/projects') return [{ id: 7, name: 'POC' }, { id: 2, name: 'Default' }];
    return undefined;
  });
  tools = await connectTools(registerRepositoryTools);
});
afterAll(async () => { await tools.close(); await api.close(); });

const ids = (j: Record<string, unknown>) => (j.files as Array<{ id: number }>).map((f) => f.id).sort();

describe('list_repository_files filters client-side', () => {
  it('uniqueName and projectName match exactly, case-insensitively', async () => {
    assert.deepEqual(ids(await tools.callJson('list_repository_files', { uniqueName: 'HELLO' })), [1, 2]);
    assert.deepEqual(ids(await tools.callJson('list_repository_files', { projectName: 'poc' })), [2, 3]);
    assert.deepEqual(ids(await tools.callJson('list_repository_files', { uniqueName: 'hello', projectName: 'POC' })), [2]);
    assert.deepEqual(ids(await tools.callJson('list_repository_files', { uniqueName: 'nope' })), []);
  });

  it('projectId is resolved to the project name', async () => {
    assert.deepEqual(ids(await tools.callJson('list_repository_files', { projectId: '7' })), [2, 3]);
    const { res, text } = await tools.call('list_repository_files', { projectId: '999' });
    assert.equal(res.isError, true);
    assert.match(text, /not visible to this credential/);
  });

  it('nameContains and extension narrow the list (finding a camera image took two full listings)', async () => {
    assert.deepEqual(ids(await tools.callJson('list_repository_files', { nameContains: 'ELL' })), [1, 2]);
    assert.deepEqual(ids(await tools.callJson('list_repository_files', { nameContains: 'ell', projectName: 'POC' })), [2]);
    assert.deepEqual(ids(await tools.callJson('list_repository_files', { extension: '.MP3' })), [1, 2, 3]);
    assert.deepEqual(ids(await tools.callJson('list_repository_files', { extension: ['jpg', 'png'] })), []);
    // No extension on the record: the end of the unique name decides.
    const bare = { ...file(9, 'cheque-front.PNG', 'POC'), extension: '' };
    assert.deepEqual(
      filterRepositoryFiles([bare, file(10, 'song', 'POC')], { extensions: ['jpg', 'png'] }).map((f) => f.id),
      [9],
    );
  });

  it('sends no filter parameters the platform would ignore', async () => {
    await tools.callJson('list_repository_files', { uniqueName: 'hello' });
    const last = api.requests.filter((r) => r.path === '/api/v1/files').at(-1)!;
    assert.equal(last.query.toString(), '');
  });
});

describe('repository list cache (30 s per credential; backlog "Cache the repository file list")', () => {
  const fetches = () => api.requests.filter((r) => r.path === '/api/v1/files' && r.method === 'GET').length;

  it('repeat filters reuse one fetch; refresh: true and a write fetch again; a uniqueName miss re-checks', async () => {
    invalidateRepositoryCache();
    const start = fetches();
    await tools.callJson('list_repository_files', { projectName: 'POC' });
    await tools.callJson('list_repository_files', { uniqueName: 'hello' });
    await tools.callJson('list_repository_files', {});
    assert.equal(fetches() - start, 1, 'three calls, one fetch');

    await tools.callJson('list_repository_files', { refresh: true });
    assert.equal(fetches() - start, 2, 'refresh bypasses the cache');

    // A file added outside this server: a named lookup that misses in the cached list fetches again and finds it.
    FILES = [...FILES, file(4, 'fresh-capture', 'Default')];
    assert.deepEqual(ids(await tools.callJson('list_repository_files', { uniqueName: 'fresh-capture' })), [4]);
    assert.equal(fetches() - start, 3);

    // This server's own delete clears the cache — the next list does not show the deleted file.
    const del = await tools.call('delete_repository_file', { fileId: 4, confirmDeletion: true });
    assert.notEqual(del.res.isError, true, del.text);
    assert.deepEqual(ids(await tools.callJson('list_repository_files', {})), [1, 2, 3]);
    assert.equal(fetches() - start, 4);
  });
});

describe('update_repository_file', () => {
  it('sends PATCH (the platform answers POST on this route with 405)', async () => {
    const { res, text } = await tools.call('update_repository_file', { fileId: 1, description: 'new text' });
    assert.notEqual(res.isError, true, text);
    assert.deepEqual(PATCHED, ['/api/v1/files/1']);
  });
});
