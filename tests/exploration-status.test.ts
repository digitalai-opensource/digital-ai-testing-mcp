/**
 * app_map_status while a crawl runs and when it lists the saved maps.
 *  - waitSeconds waits for a new screen (or the end), not for every tap: returning on each tap count made one crawl
 *    cost 40–150 status calls
 *  - copies of one version in different repository builds (two projects) each get their own "use this": a project key
 *    was pointed at the map of another project's copy
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStubApi, connectTools, accountInfo, reply, type StubApi, type ToolClient } from './helpers/offline.js';
import assert from 'node:assert/strict';
import { progressMilestone, waitForMilestone, bestMaps, registerExplorationTools, type MapEntry } from '../src/tools/exploration-tools.js';

describe('app_map_status waitSeconds', () => {
  it('the milestone is the screen count during the crawl, the whole line before it', () => {
    assert.equal(progressMilestone('12 screen(s), 50 tap(s): following "Pay" on "Home"'), '12 screen(s)');
    assert.equal(progressMilestone('12 screen(s), 51 tap(s): relaunching the app to replay "Bills"'), '12 screen(s)');
    assert.equal(progressMilestone('session started on Pixel 7'), 'session started on Pixel 7');
  });

  it('new taps on the same screens do not end the wait; a new screen or the end does', async () => {
    const job = { status: 'running', progress: '3 screen(s), 10 tap(s): following "A"' };
    let t = 0;
    const taps = setInterval(() => { t++; job.progress = `3 screen(s), ${10 + t} tap(s): following "B${t}"`; }, 5);
    let started = Date.now();
    await waitForMilestone(() => job, 120, 5);
    assert.ok(Date.now() - started >= 100, 'waited the whole time while only taps changed (the clock moves in ~15 ms steps on Windows)');
    assert.ok(t > 3, 'the taps did change meanwhile');
    clearInterval(taps);

    setTimeout(() => { job.progress = '4 screen(s), 30 tap(s): "C" leads to "Bills"'; }, 20);
    started = Date.now();
    await waitForMilestone(() => job, 2000, 5, 0);
    assert.ok(Date.now() - started < 1000, 'a new screen ends the wait');

    // Before the minimum wait a new screen does not end it: the next call waits for several screens, not one.
    setTimeout(() => { job.progress = '5 screen(s), 31 tap(s): "D" leads to "Cards"'; }, 10);
    started = Date.now();
    await waitForMilestone(() => job, 2000, 5, 300);
    const took = Date.now() - started;
    assert.ok(took >= 280 && took < 1000, `a screen at 10 ms ends the wait only after the 300 ms minimum (took ${took} ms)`);

    setTimeout(() => { job.status = 'done'; }, 20);
    started = Date.now();
    await waitForMilestone(() => job, 2000, 5);
    assert.ok(Date.now() - started < 1000, 'the end of the run ends the wait');
  });
});

describe('app_map_status: which map to use', () => {
  const map = (jobId: string, repositoryId: number | undefined, screens: number, accepted: number, date: string): MapEntry => ({
    jobId, appId: 'com.bank.app', platform: 'android', build: '2.0.4/6', ...(repositoryId ? { repositoryId } : {}),
    source: 'exploration', date, screens, accepted, routesLeft: 0, status: 'done',
  });

  it('each repository copy of one version gets its own pick', () => {
    const best = bestMaps([
      map('grid-copy', 200, 20, 0, '2026-12-04T00:35'),
      map('default-copy', 100, 40, 3, '2026-12-03T23:20'),
      map('default-older', 100, 39, 2, '2026-12-03T23:00'),
    ]);
    assert.deepEqual([...best.keys()].sort(), ['default-copy', 'grid-copy']);
  });

  it('maps of one repository build still share one pick', () => {
    const best = bestMaps([map('newer-small', 100, 4, 0, '2026-12-04'), map('older-full', 100, 28, 0, '2026-12-03')]);
    assert.deepEqual([...best.keys()], ['older-full']);
  });

  it('among maps with accepted flows the newest wins, and the reason names the others', () => {
    const best = bestMaps([
      map('newest-none', 100, 30, 0, '2026-12-04T03:00'),
      map('newer-three', 100, 15, 3, '2026-12-04T02:00'),
      map('older-one', 100, 40, 1, '2026-12-04T01:00'),
    ]);
    assert.deepEqual([...best.keys()], ['newer-three']);
    assert.match(best.get('newer-three')!, /older-one also holds 1/);
  });
});

describe('app_map_status: which repository copy the active project holds', () => {
  let stub: StubApi; let t: ToolClient;
  let appsAnswer: unknown = [];
  const dir = mkdtempSync(join(tmpdir(), 'dai-status-'));
  const saved = process.env.MCP_EXPLORATION_DIR;
  const manifest = (repositoryId: number, accepted: number, finishedAt: string) => ({
    app: { platform: 'android', appId: 'com.bank.app', version: '2.0.4', repositoryId }, device: { name: 'Pixel', os: 'Android', version: '14' },
    startedAt: finishedAt, finishedAt, stoppedBecause: 'finished', taps: 3, notes: [],
    acceptedFlows: Array.from({ length: accepted }, (_, i) => ({ id: `open-${i}` })),
    screens: [{ signature: 'a', title: 'Home', foreground: null, path: [], elements: 5, assertable: [], navigation: [], notVisited: [] }],
  });
  beforeAll(async () => {
    process.env.MCP_EXPLORATION_DIR = dir;
    // The default project's copy (100) holds the accepted flows; the Grid project's copy (200) has none.
    writeFileSync(join(dir, 'explore-default1.json'), JSON.stringify(manifest(100, 3, '2026-12-03T23:20:00Z')));
    writeFileSync(join(dir, 'explore-grid1.json'), JSON.stringify(manifest(200, 0, '2026-12-04T00:35:00Z')));
    stub = await startStubApi((req) => (req.path === '/api/v1/applications' ? appsAnswer : req.path === '/api/v1/users/my-account-info' ? accountInfo('User', 'Grid Project') : undefined));
    t = await connectTools(registerExplorationTools);
  });
  afterAll(async () => { await t.close(); await stub.close(); if (saved === undefined) delete process.env.MCP_EXPLORATION_DIR; else process.env.MCP_EXPLORATION_DIR = saved; rmSync(dir, { recursive: true, force: true }); });

  it("marks the held copy, and only its map keeps \"use this\"", async () => {
    appsAnswer = [{ id: 200, packageName: 'com.bank.app', osType: 'ANDROID', releaseVersion: '2.0.4' }];
    const r = await t.call('app_map_status', { outputFormat: 'json' });
    const maps = JSON.parse(r.text).maps as Array<{ jobId: string; useThis: boolean; inThisProject?: boolean; notUsedBecause?: string }>;
    const grid = maps.find((m) => m.jobId === 'explore-grid1')!;
    const other = maps.find((m) => m.jobId === 'explore-default1')!;
    assert.equal(grid.inThisProject, true);
    assert.equal(grid.useThis, true);
    assert.equal(other.inThisProject, false);
    assert.equal(other.useThis, false, "another project's copy is never the one to use");
    assert.match(other.notUsedBecause!, /another project's build/);
    const human = await t.call('app_map_status', { outputFormat: 'human' });
    assert.match(human.text, /explore-grid1 \[use this one[^\n]*\(repository id 200, in this project\)/);
    assert.match(human.text, /explore-default1: [^\n]*\(repository id 100, NOT in this project\)/);
    assert.match(human.text, /this project holds repository id 200; use a map of it/);
  });

  it('a failed lookup leaves the list as it was (each copy its own pick, no marks)', async () => {
    appsAnswer = reply(400, { message: 'boom' });
    const r = await t.call('app_map_status', { outputFormat: 'json' });
    const maps = JSON.parse(r.text).maps as Array<{ jobId: string; useThis: boolean; inThisProject?: boolean }>;
    assert.deepEqual(maps.map((m) => [m.jobId, m.useThis, m.inThisProject]).sort(), [['explore-default1', true, undefined], ['explore-grid1', true, undefined]]);
  });
});
