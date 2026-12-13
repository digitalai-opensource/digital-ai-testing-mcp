/**
 * Repository tool handlers against a stub API (tests/api/repository.test.ts covers the live API itself).
 * Regression target: GET /api/v1/files ignores uniqueName / projectName /
 * projectId — every filter returned all 210 files — so list_repository_files filters client-side.
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerRepositoryTools } from '../src/tools/repository-tools.js';
import { invalidateRepositoryCache, filterRepositoryFiles } from '../src/api/repository.js';
import { startStubApi, connectTools, accountInfo, reply, type StubApi, type ToolClient } from './helpers/offline.js';

const file = (id: number, uniqueName: string, projectName: string) => ({
  id, uniqueName, projectName, description: null, extension: 'mp3', size: 1, uploadedBySystem: false,
  uploadTime: '10/16/2026 10:00:00', lastUpdate: '10/16/2026 10:00:00', uploadedUser: 'u', lastUpdatedUser: 'u',
});
let FILES = [file(1, 'hello', 'Default'), file(2, 'Hello', 'POC'), file(3, 'other', 'POC')];

const PATCHED: string[] = [];
const UPLOADS: string[] = [];
let api: StubApi;
let tools: ToolClient;

beforeAll(async () => {
  api = await startStubApi((req) => {
    if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default');
    // Like the platform: query parameters are ignored, everything comes back.
    if (req.path === '/api/v1/files' && req.method === 'GET') return { status: 'SUCCESS', data: FILES, code: 'OK' };
    // Like the platform: the unique name is the uploaded part's file name; a uniqueName field is ignored.
    if (req.path === '/api/v1/files' && req.method === 'POST') {
      UPLOADS.push(req.raw);
      const name = /name="file"; filename="([^"]+)"/.exec(req.raw)?.[1] ?? 'unnamed';
      FILES = [...FILES, file(50, name, 'Default')];
      return { status: 'SUCCESS', data: 50, code: 'OK' };
    }
    if (req.path === '/api/v1/files/50' && req.method === 'GET') {
      return { status: 'SUCCESS', data: FILES.find((f) => f.id === 50), code: 'OK' };
    }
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

  it('refuses a new unique name before any call (the platform keeps the name)', async () => {
    const before = PATCHED.length;
    const { res, text } = await tools.call('update_repository_file', { fileId: 1, uniqueName: 'renamed.txt', description: 'x' });
    assert.equal(res.isError, true);
    assert.match(text, /cannot be changed/);
    assert.match(text, /upload_repository_file with uniqueName "renamed\.txt"/);
    assert.equal(PATCHED.length, before);
  });

  it('refuses a call with nothing to update', async () => {
    const { res, text } = await tools.call('update_repository_file', { fileId: 1 });
    assert.equal(res.isError, true);
    assert.match(text, /nothing to update/);
  });
});

describe('upload_repository_file unique name (the platform names a file by the uploaded file name)', () => {
  const local = path.join(os.tmpdir(), `repo-upload-${process.pid}.txt`);
  beforeAll(() => fs.writeFileSync(local, 'data'));
  afterAll(() => fs.rmSync(local, { force: true }));

  it('sends the chosen name as the file name and reports the STORED name', async () => {
    const { res, text } = await tools.call('upload_repository_file', { localFilePath: local, uniqueName: 'chosen.txt' });
    assert.notEqual(res.isError, true, text);
    assert.match(UPLOADS.at(-1)!, /name="file"; filename="chosen\.txt"/);
    assert.doesNotMatch(UPLOADS.at(-1)!, /name="uniqueName"/);
    assert.match(text, /Unique Name: chosen\.txt \(use it as cloud:chosen\.txt\)/);
    assert.doesNotMatch(text, /did not keep/);
    FILES = FILES.filter((f) => f.id !== 50);
  });

  it('without uniqueName reports the local file name the platform kept', async () => {
    const { text } = await tools.call('upload_repository_file', { localFilePath: local });
    assert.match(text, new RegExp(`Unique Name: ${path.basename(local).replace(/\./g, '\\.')}`));
    FILES = FILES.filter((f) => f.id !== 50);
  });

  it('the upload command sends the name as curl\'s filename and says PowerShell cannot', async () => {
    const { text } = await tools.call('get_repository_upload_command', { localFilePath: 'C:\\data\\x.txt', uniqueName: 'chosen.txt', localPlatform: 'windows', outputFormat: 'human' });
    assert.match(text, /-F "file=@C:\/data\/x\.txt;filename=chosen\.txt"/);
    assert.doesNotMatch(text, /-F "uniqueName=/);
    assert.match(text, /copy or rename the file to "chosen\.txt"/);
  });
});
