/**
 * app_map_status while a crawl runs and when it lists the saved maps.
 *  - waitSeconds waits for a new screen (or the end), not for every tap: returning on each tap count made one crawl
 *    cost 40–150 status calls
 *  - copies of one version in different repository builds (two projects) each get their own "use this": a project key
 *    was pointed at the map of another project's copy
 */
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { progressMilestone, waitForMilestone, bestMaps, type MapEntry } from '../src/tools/exploration-tools.js';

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
    assert.ok(Date.now() - started >= 110, 'waited the whole time while only taps changed');
    assert.ok(t > 3, 'the taps did change meanwhile');
    clearInterval(taps);

    setTimeout(() => { job.progress = '4 screen(s), 30 tap(s): "C" leads to "Bills"'; }, 20);
    started = Date.now();
    await waitForMilestone(() => job, 2000, 5);
    assert.ok(Date.now() - started < 1000, 'a new screen ends the wait');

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
});
