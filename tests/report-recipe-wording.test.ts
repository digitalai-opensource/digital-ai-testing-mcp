/**
 * Report recipes: what the reports SAY about their numbers. A cut-short scan, a near split between lab and tests,
 * Unauthorized devices, large hour totals and run-specific ids in quoted causes.
 */
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { buildTestSummary, buildDeviceHealth, buildUsageSummary, classificationMeans, type TestRun, type DeviceRow } from '../src/utils/report-recipes.js';
import { causeQuote } from '../src/utils/failure-cause.js';
import type { ReportSpec, Section } from '../src/utils/report-render.js';

const DAY = 86_400_000;
const T0 = new Date(2026, 10, 17).getTime(); // local midnight, a Tuesday
let id = 5000;
const run = (day: number, status: string): TestRun => ({
  test_id: id++, name: 'Login', status, start_time: new Date(T0 + day * DAY + 3_600_000).toISOString(), serial: 'S1', deviceName: 'Pixel 8',
  deviceOs: 'Android', cause: null, errorCategory: null, duration: 1000,
});
const allSections = (s: ReportSpec): Section[] => (s.tabs ? s.tabs.flatMap((t) => t.sections) : s.sections ?? []);
const section = (s: ReportSpec, title: RegExp) => allSections(s).find((x) => title.test(x.title));
type Bar = Extract<Section['blocks'][number], { type: 'bar' }>;
type Kpis = Extract<Section['blocks'][number], { type: 'kpis' }>;

describe('test summary cut short at its record limit', () => {
  // Asked for 90 days; the newest runs reach back only 7 days (every day has runs).
  const runs = Array.from({ length: 7 }, (_, d) => [run(d, 'Passed'), run(d, d === 3 ? 'Failed' : 'Passed')]).flat();
  const cut = buildTestSummary({ runs, previous: null, failures: [], platforms: null, devicesUsed: null,
    from: T0 - 83 * DAY, to: T0 + 6 * DAY + 7_200_000, days: 90, capped: true });

  it('charts only the days read, in days when those span a week', () => {
    const perDay = section(cut.spec, /^Runs per Day$/);
    assert.ok(perDay, 'seven covered days are charted by day, not by week');
    assert.equal(section(cut.spec, /^Runs per Week$/), undefined);
    assert.equal((perDay!.blocks[0] as Bar).categories.length, 7, 'no bucket before the oldest run read');
    assert.match(String(perDay!.whatItMeans), /^About 2 runs per day/);
    assert.doesNotMatch(String(perDay!.whatItMeans), /had no runs at all/, 'unread days are not idle days');
    assert.match(String(section(cut.spec, /Pass Rate Over Time/)!.whatItMeans), /The lowest day was/);
  });

  it('a longer covered span in weeks does not judge the half-read first week', () => {
    // 40 covered days, no runs on most of them; the first week starts before the oldest run read.
    const sparse = [run(-33, 'Failed'), run(-20, 'Passed'), run(0, 'Passed'), run(6, 'Passed')];
    const r = buildTestSummary({ runs: sparse, previous: null, failures: [], platforms: null, devicesUsed: null,
      from: T0 - 83 * DAY, to: T0 + 6 * DAY + 7_200_000, days: 90, capped: true });
    const perWeek = section(r.spec, /^Runs per Week$/)!;
    const bar = perWeek.blocks[0] as Bar;
    assert.ok(bar.categories.length <= 7, `weeks from the oldest run read, not 13: ${bar.categories.length}`);
    assert.equal(bar.partial?.[0], bar.categories[0], 'the half-read first week is marked partial');
    assert.doesNotMatch(String(section(r.spec, /Pass Rate Over Time/)!.whatItMeans), new RegExp(`lowest week was ${bar.categories[0].replace('/', '\\/')} `));
  });

  it('shows a change in volume without calling it good or bad', () => {
    const fewer = buildTestSummary({ runs: [run(0, 'Passed')], previous: [run(-1, 'Passed'), run(-1, 'Passed')], failures: [], platforms: null, devicesUsed: null,
      from: T0, to: T0 + 7_200_000, days: 1 });
    const kpis = allSections(fewer.spec).find((s) => s.title === 'At a Glance')!.blocks[0] as Kpis;
    assert.match(String(kpis.items[0].delta), /▼ 1 vs\. previous day/);
    assert.equal(kpis.items[0].deltaGood, undefined, 'a drop in runs is not shown as an improvement');
  });
});

describe('failure classification verdict', () => {
  it('says "fix the lab first" only when the lab holds the majority', () => {
    const split = classificationMeans(100, 100, 43, [['Assertion', 40], ['Device', 30]]);
    assert.match(split, /43% point at the lab .* and 57% at the test or the app: both matter; start with the top causes\./);
    assert.doesNotMatch(split, /fix the lab before the tests/);
    assert.match(classificationMeans(100, 100, 55, [['Device', 55], ['Assertion', 45]]), /55% point at the lab .*: fix the lab before the tests\./);
    assert.match(classificationMeans(100, 100, 30, [['Assertion', 70]]), /70% point at the test or the app .*so the lab is not the main problem/);
    assert.match(classificationMeans(100, 30, 15, [['Unclassified', 70]]), /70% of failures are unclassified/);
  });
});

describe('device health wording', () => {
  const dev = (k: number, status: string): DeviceRow => ({ name: `Phone ${k}`, serial: `S${k}`, os: 'Android', model: 'M', status, statusAgeMin: 3000, region: 'US', agent: 'a' });
  it('names Unauthorized wherever Unauthorized devices are counted', () => {
    const r = buildDeviceHealth({ devices: [dev(1, 'Available'), dev(2, 'Offline'), dev(3, 'Unauthorized')], deviceCounts: null, failures: [], days: 3, now: T0 });
    const kpis = allSections(r.spec)[0].blocks[0] as Kpis;
    assert.equal(kpis.items[3].label, 'Offline, error or unauthorized');
    assert.match(r.highlights[0], /1 of 3 devices available, 2 offline, in error or unauthorized\./);
    assert.match(r.highlights[1], /2 devices offline, in error or unauthorized for more than a day\./);
    assert.match(String(section(r.spec, /^Pool Status$/)!.whatItMeans), /is offline, in error or unauthorized\..*been offline, in error or unauthorized for more than 24 hours/);
    assert.ok(section(r.spec, /^Offline, in Error or Unauthorized for More Than a Day$/));
  });
  it('keeps the short wording when none is Unauthorized', () => {
    const r = buildDeviceHealth({ devices: [dev(1, 'Available'), dev(2, 'Offline')], deviceCounts: null, failures: [], days: 3, now: T0 });
    assert.equal((allSections(r.spec)[0].blocks[0] as Kpis).items[3].label, 'Offline or error');
    assert.match(r.highlights[0], /1 offline or in error\./);
  });
});

describe('usage summary headline', () => {
  it('writes large hour totals with thousands separators', () => {
    const to = T0, from = T0 - 30 * DAY;
    const r = buildUsageSummary({ rows: [{ start: to - DAY, hours: 9598.4, user: 'ana', device: 'd1', deviceDetail: '', project: 'P' }], from, to, recentDays: 7 });
    assert.equal(r.spec.headline?.value, '9,598.4 hrs');
  });
});

describe('quoted causes', () => {
  it('replace session ids, UUIDs and device serials, and keep codes and words', () => {
    const q = causeQuote("Har Recording for device=LAB01SER9X doesn't exist., sessionId=04d0b8fd-669b-42d9-9444-423eccf3deb6", 200);
    assert.equal(q, "Har Recording for device=<device> doesn't exist., sessionId=<id>");
    assert.equal(causeQuote('Session CLOUD-SID:1a2b:3c4d was terminated on R38M30662DH'), 'Session <session> was terminated on <device>');
    assert.equal(causeQuote('Request failed with status code 404 at localhost:4723 (HttpHostConnectException)'),
      'Request failed with status code 404 at localhost:4723 (HttpHostConnectException)');
  });
});
