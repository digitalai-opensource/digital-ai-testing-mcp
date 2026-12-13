/**
 * Language coverage report: the pure builder (recorded languages merged by code, parity against a baseline, the layer
 * a language was set at, device defaults shown apart) and the tool against a stub reporter.
 */
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { buildLanguageCoverage, languageCode, languageLabel, languageLayer } from '../src/utils/report-language.js';
import type { BreakdownRow, PoolDevice } from '../src/utils/report-recipes.js';
import { registerReportTools } from '../src/tools/report-tools.js';
import { renderReport, type ReportSpec, type Section } from '../src/utils/report-render.js';
import { emptyStatusCounts } from '../src/utils/test-status.js';
import { connectTools, startStubApi, accountInfo, groupedAnswer, type GroupedBody } from './helpers/offline.js';

const c = (passed: number, failed = 0) => ({ ...emptyStatusCounts(), passed, failed, total: passed + failed });
const row = (values: Array<string | null>, passed: number, failed = 0): BreakdownRow => ({ values, counts: c(passed, failed) });
/** A row grouped by the language columns: the app language first (empty unless given in a test of it). */
const lrow = (values: Array<string | null>, passed: number, failed = 0) => row([null, ...values], passed, failed);
const device = (serial: string, os: string, language?: string): PoolDevice => ({ serial, name: serial, os, model: 'M', status: 'Available', statusAgeMin: 1, region: 'US1', agent: 'a', ...(language ? { language } : {}) });
const sections = (spec: ReportSpec): Section[] => spec.tabs ? spec.tabs.flatMap((t) => t.sections) : spec.sections ?? [];
const section = (spec: ReportSpec, title: RegExp) => { const s = sections(spec).find((x) => title.test(x.title)); assert.ok(s, `section ${title}`); return s; };
type Table = { rows: Array<Record<string, unknown>> };
type Heat = { rows: string[]; columns: string[]; values: Array<Array<number | null>> };

describe('language codes, names and layers', () => {
  it('merges spellings by their language code and names it', () => {
    for (const v of ['fr', 'fr_FR', 'fr-fr', 'FR', ' fr-CA ']) assert.equal(languageCode(v), 'fr');
    assert.equal(languageLabel('fr'), 'French (fr)');
    assert.equal(languageLabel('zz'), 'zz', 'a code the runtime cannot name is shown as it is');
  });
  it('takes the layer from the platform: Android the device, iOS the app, desktop the browser', () => {
    assert.equal(languageLayer('language', 'Android'), 'Device (OS)');
    assert.equal(languageLayer('language', 'IOS'), 'App');
    assert.equal(languageLayer('digitalai:language', null), 'Browser');
    assert.equal(languageLayer('language', null), 'Not known');
    assert.equal(languageLayer('appLanguage', 'Android'), 'App', 'a language set for the app alone is the app layer on Android too');
  });
});

describe('buildLanguageCoverage', () => {
  const base = {
    from: Date.parse('2026-11-08T00:00:00Z'), to: Date.parse('2026-12-07T12:00:00Z'), days: 30, projectName: 'Default',
    devices: [device('s-en', 'Android', 'en-US'), device('s-none', 'iOS')],
    transactions: [],
  };

  it('a language none of whose stored values was read test by test is "Not known", never a gap', () => {
    const r = buildLanguageCoverage({ ...base, bySerial: [], valuesNotRead: 1,
      byLanguage: [lrow(['en', null, 'Android', 'false'], 10), lrow(['ja', null, 'Android', 'false'], 1)],
      runs: [{ key: 'language', value: 'en', rows: [row(['Login', 'false', '1'], 5), row(['Pay', 'false', '2'], 5)] }],
    });
    const langs = section(r.spec, /^Languages$/).blocks[0] as unknown as Table;
    assert.equal(langs.rows.find((x) => String(x.language).includes('(ja)'))?.standing, 'Not known');
    assert.doesNotMatch(r.highlights.join(' '), /a gap in/);
  });

  it('measures each language against English and keeps device defaults apart', () => {
    const r = buildLanguageCoverage({ ...base,
      byLanguage: [
        lrow(['en', null, 'Android', 'false'], 30, 2), lrow(['en', null, 'Android', 'true'], 5),
        lrow(['fr', null, 'iOS', 'false'], 6), lrow(['fr_FR', null, 'Android', 'false'], 3),
        lrow([null, 'de', null, 'false'], 4),
        lrow([null, null, 'Android', 'false'], 900, 100), lrow([null, null, 'iOS', 'true'], 7),
      ],
      bySerial: [lrow([null, null, 's-en'], 600), lrow([null, null, 's-none'], 50), lrow([null, null, 'emulator-1'], 7), lrow([null, null, null], 350)],
      runs: [
        { key: 'language', value: 'en', rows: [row(['Login 2026-11-30', 'false', '101'], 10), row(['Pay', 'true', '102'], 5), row(['Search', 'false', '103'], 5), row(['Profile', 'false', '104'], 5), row(['Logout', 'false', '105'], 5)] },
        { key: 'language', value: 'fr', rows: [row(['Login 2026-12-01', 'false', '201'], 3), row(['Pay', 'false', '202'], 3)] },
        { key: 'language', value: 'fr_FR', rows: [row(['Search', 'false', '203'], 3)] },
        { key: 'digitalai:language', value: 'de', rows: [row(['Login', 'true', '301'], 1), row(['Pay', 'true', '302'], 1), row(['Search', 'false', '303'], 1), row(['Profile', 'false', '304'], 1), row(['Logout', 'false', '305'], 1)] },
      ],
      transactions: [{ name: 'Login speed', testId: 101 }, { name: 'Pay speed', testId: 102 }, { name: 'Login speed', testId: 301 }, { name: 'Login speed', testId: 999 }],
    });
    const langs = section(r.spec, /^Languages$/).blocks[0] as unknown as Table;
    assert.deepEqual(langs.rows.map((x) => [x.language, x.spellings, x.layers, x.runs, x.tests, x.scanned, x.perf, x.standing]), [
      ['English (en)', 'en', 'Device (OS)', 37, 5, 1, 2, 'Baseline'],
      ['French (fr)', 'fr, fr_FR', 'App, Device (OS)', 9, 3, 0, 0, 'Gap'],
      ['German (de)', 'de', 'Browser', 4, 5, 2, 1, 'Partial'],
    ], 'fr and fr_FR are one language; run ids and dates are left out of test names; a transaction is counted through its run');
    const heat = section(r.spec, /Parity with the Baseline/).blocks[0] as unknown as Heat;
    assert.deepEqual(heat.rows, ['French (fr)', 'German (de)']);
    assert.deepEqual(heat.values, [[60, 0, 0], [100, 100, 50]], 'function 3 of 5, no scan of the one scanned test, no transaction; German 5 of 5, Pay scanned, one of two transaction names');
    assert.match(r.highlights[0], /^50 runs of 1,057 \(4\.7%\) recorded a language in the last 30 days: English \(en\) 37, French \(fr\) 9, German \(de\) 4\.$/);
    assert.match(r.highlights[1], /0 of 2 languages at parity with English \(en\) .*; a gap in French \(fr\)\./);
    assert.match(r.highlights.join('\n'), /1,007 runs recorded no language; by their device's configured default: English \(en\) 600, not known 407\./);
    const apart = section(r.spec, /Runs With No Recorded Language/);
    assert.deepEqual((apart.blocks[1] as unknown as Table).rows.map((x) => [x.language, x.platforms, x.devices, x.runs]), [['English (en)', 'Android', 1, 600]]);
    assert.match(String(apart.whatItMeans), /350 had no device \(web or no session\), 7 ran on devices not in today's list .*, 50 ran on devices with no default language set \(1 device in today's list have none\)/);
    assert.match(String(apart.whatItMeans), /7 runs with an accessibility scan recorded no language\. 1 performance transaction belong to runs with no recorded language\./);
    assert.equal((r.spec.headline as { value: string }).value, '0 of 2');
    assert.match(JSON.stringify(r.spec), /merged by language code; tests by name/, 'the source line keeps its space');
    const html = renderReport(r.spec);
    assert.match(html, /<h1>Language Coverage<\/h1>/);
    assert.match(html, /class="pill fail">Gap</);
    assert.match(html, /class="pill warn">Partial</);
  });

  it('calls a language at parity from 80% in every kind the baseline has', () => {
    const tests = (lang: string, names: string[]) => ({ key: 'language', value: lang, rows: names.map((x) => row([x, 'false'], 2)) });
    const r = buildLanguageCoverage({ ...base, bySerial: [],
      byLanguage: [lrow(['en', null, 'Android', 'false'], 10), lrow(['es', null, 'Android', 'false'], 8)],
      runs: [tests('en', ['A', 'B', 'C', 'D', 'E']), tests('es', ['A', 'B', 'C', 'D'])] });
    const heat = section(r.spec, /Parity with the Baseline/).blocks[0] as unknown as Heat;
    assert.deepEqual(heat.values, [[80, null, null]], 'no baseline scan or transaction: those cells are empty, not a gap');
    assert.equal((section(r.spec, /^Languages$/).blocks[0] as unknown as Table).rows[1].standing, 'At parity');
  });

  it('takes the language with the most tests as baseline when no run recorded English, and says so', () => {
    const r = buildLanguageCoverage({ ...base, bySerial: [],
      byLanguage: [lrow(['de', null, 'Android', 'false'], 10), lrow(['fr', null, 'Android', 'false'], 3)],
      runs: [{ key: 'language', value: 'de', rows: [row(['A', 'false'], 5), row(['B', 'false'], 5)] }, { key: 'language', value: 'fr', rows: [row(['A', 'false'], 3)] }] });
    assert.match(r.highlights.join('\n'), /No run recorded English \(en\), so German \(de\) \(the language with the most tests\) is the baseline\./);
    assert.match(r.highlights.join('\n'), /The baseline ran only 2 tests, so parity rests on very little/);
    assert.deepEqual(r.spec.meta?.find((m) => m.label === 'Baseline')?.value, 'German (de)');
  });

  it('without a recorded language: says how to record one, shows a tiny share as "under 0.1%" and never 0.0%', () => {
    const none = buildLanguageCoverage({ ...base, days: null, from: null, bySerial: [lrow([null, null, 's-en'], 20)], runs: [],
      byLanguage: [lrow([null, null, 'Android', 'false'], 20)] });
    assert.match(none.highlights[0], /^No run of project Default recorded a language on record \(20 runs\), so parity cannot be measured\.$/);
    assert.match(String((section(none.spec, /No Recorded Language/).blocks[0] as { text: string }).text), /appium:language .* digitalai:language .* deviceLanguage/);
    assert.equal(sections(none.spec).some((s) => /Parity/.test(s.title)), false);
    const few = buildLanguageCoverage({ ...base, bySerial: [], runs: [{ key: 'language', value: 'fr', rows: [row(['A', 'false'], 1)] }],
      byLanguage: [lrow(['fr', null, 'Android', 'false'], 1), lrow([null, null, 'Android', 'false'], 5000)] });
    assert.match(few.highlights[0], /^1 run of 5,001 \(under 0\.1%\) recorded a language/);
  });

  it('takes the app language before the session language: the app ran in it while the device kept its own', () => {
    const r = buildLanguageCoverage({ ...base, bySerial: [row(['fr-FR', 'en-US', null, 's-en'], 4)],
      byLanguage: [lrow(['en', null, 'Android', 'false'], 10), row(['fr-FR', 'en-US', null, 'Android', 'false'], 4)],
      runs: [{ key: 'language', value: 'en', rows: [row(['A', 'false'], 10)] }, { key: 'appLanguage', value: 'fr-FR', rows: [row(['A', 'false'], 4)] }] });
    const langs = (section(r.spec, /^Languages$/).blocks[0] as unknown as Table).rows;
    assert.deepEqual(langs.map((x) => [x.language, x.layers, x.runs]), [['English (en)', 'Device (OS)', 10], ['French (fr)', 'App', 4]]);
    assert.equal(sections(r.spec).some((s) => /Runs With No Recorded Language/.test(s.title)), false, 'an app-language run is a recorded run');
  });

  it('notes test names that never match the baseline\'s instead of reading them as a gap in silence', () => {
    const r = buildLanguageCoverage({ ...base, bySerial: [],
      byLanguage: [lrow(['en', null, 'Android', 'false'], 10), lrow(['ja', null, 'Android', 'false'], 10)],
      runs: [{ key: 'language', value: 'en', rows: [row(['Login en', 'false'], 10)] }, { key: 'language', value: 'ja', rows: [row(['Login ja', 'false'], 10)] }] });
    assert.match(String(section(r.spec, /Parity with the Baseline/).whatItMeans), /No test name of Japanese \(ja\) matches the baseline's: if test names carry the language/);
  });
});

describe('create_language_coverage_report', () => {
  it('counts by the language columns, reads each stored value test by test and joins transactions through their run', async () => {
    const now = Date.now();
    const runs = [
      { test_id: 501, name: 'Login', status: 'Passed', language: 'en', 'device.os': 'Android', 'device.serialNumber': 's1', accessibility_report: true },
      { test_id: 502, name: 'Pay', status: 'Passed', language: 'en', 'device.os': 'Android', 'device.serialNumber': 's1', accessibility_report: false },
      { test_id: 503, name: 'Login', status: 'Failed', language: 'FR', 'device.os': 'iOS', 'device.serialNumber': 's2', accessibility_report: false },
      { test_id: 505, name: 'Pay', status: 'Passed', appLanguage: 'de-DE', language: 'en-US', 'device.os': 'Android', 'device.serialNumber': 's1', accessibility_report: false },
      { test_id: 504, name: 'Login', status: 'Passed', 'device.os': 'Android', 'device.serialNumber': 's1', accessibility_report: false, n: 40 },
    ];
    const api = await startStubApi((req) => {
      if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default');
      if (req.path === '/api/v1/devices') return { status: 'SUCCESS', data: [
        { id: 1, udid: 's1', deviceName: 'Pixel', deviceOs: 'Android', displayStatus: 'Available', defaultDeviceLanguage: 'en' },
        { id: 2, iosUdid: 's2', deviceName: 'iPhone', deviceOs: 'iOS', displayStatus: 'Available', defaultDeviceLanguage: null }] };
      if (req.path === '/reporter/api/transactions/list') return { data: [
        { id: 1, name: 'Login speed', testId: 501, startTime: new Date(now - 3_600_000).toISOString(), projectName: 'Default' },
        { id: 2, name: 'Login speed', testId: 503, startTime: new Date(now - 3_600_000).toISOString(), projectName: 'Default' },
        { id: 3, name: 'Old', testId: 1, startTime: new Date(now - 90 * 86_400_000).toISOString(), projectName: 'Default' }] };
      if (req.path === '/reporter/api/tests/list') {
        const f = (req.json.filter ?? []).find((x: { property: string }) => x.property === 'test_id');
        const id = f ? Math.max(1, Number(f.value)) : 505;
        return id > 505 ? { count: 0, data: [] } : { count: 1, data: [{ test_id: id, start_time: new Date(now - (505 - id) * 60_000).toISOString() }] };
      }
      if (req.path === '/reporter/api/tests/grouped') return groupedAnswer(runs, req.json as GroupedBody);
      return undefined;
    });
    const tools = await connectTools(registerReportTools);
    const saved = process.env.MCP_DEPLOYMENT_MODE;
    process.env.MCP_DEPLOYMENT_MODE = 'docker';
    try {
      const res = await tools.call('create_language_coverage_report', {});
      assert.notEqual(res.res.isError, true, res.text);
      assert.match(res.text, /4 runs of 44 \(9\.1%\) recorded a language in the last 30 days: English \(en\) 2, German \(de\) 1, French \(fr\) 1\./);
      assert.match(res.text, /40 runs recorded no language; by their device's configured default: English \(en\) 40\./);
      const grouped = api.requests.filter((q) => q.path === '/reporter/api/tests/grouped').map((q) => q.json as GroupedBody);
      assert.ok(grouped.some((g) => g.groupBy?.join() === 'appLanguage,language,digitalai:language,device.os,accessibility_report'));
      const perValue = grouped.filter((g) => g.filter?.some((f) => f.property === 'language' || f.property === 'appLanguage'));
      assert.equal(perValue.length, 3, 'one grouped count per stored value');
      assert.ok(perValue.some((g) => g.filter?.some((f) => f.property === 'appLanguage' && String(f.value).toLowerCase() === 'de-de')), 'an app language is read under its own column');
      assert.ok(perValue.every((g) => g.groupBy?.includes('test_id')), 'run ids are read because a transaction of the range has one');
    } finally {
      await tools.close();
      await api.close();
      if (saved === undefined) delete process.env.MCP_DEPLOYMENT_MODE; else process.env.MCP_DEPLOYMENT_MODE = saved;
    }
  });

  it('counts a run once, matches stored spellings case-blind under exactCase, and stops joining run ids over the limit', async () => {
    const now = Date.now();
    const runs = [
      { test_id: 601, name: 'Login', status: 'Passed', language: 'en', 'device.os': 'Android', accessibility_report: false },
      { test_id: 602, name: 'Checkout', status: 'Passed', appLanguage: 'de-DE', language: 'en', 'device.os': 'Android', accessibility_report: false },
      { test_id: 603, name: 'Login', status: 'Passed', language: 'FR', 'device.os': 'iOS', accessibility_report: false },
      { test_id: 604, name: 'Pay', status: 'Passed', language: 'fr', 'device.os': 'iOS', accessibility_report: false, n: 25_000 },
    ];
    const api = await startStubApi((req) => {
      if (req.path === '/api/v1/users/my-account-info') return accountInfo('Admin', 'Default');
      if (req.path === '/api/v1/devices') return { status: 'SUCCESS', data: [] };
      if (req.path === '/reporter/api/transactions/list') return { data: [
        { id: 1, name: 'Login speed', testId: 601, startTime: new Date(now - 3_600_000).toISOString(), projectName: 'Default' }] };
      if (req.path === '/reporter/api/tests/list') {
        const f = (req.json.filter ?? []).find((x: { property: string }) => x.property === 'test_id');
        const id = f ? Math.max(1, Number(f.value)) : 604;
        return id > 604 ? { count: 0, data: [] } : { count: 1, data: [{ test_id: id, start_time: new Date(now - (604 - id) * 60_000).toISOString() }] };
      }
      if (req.path === '/reporter/api/tests/grouped') return groupedAnswer(runs, req.json as GroupedBody);
      return undefined;
    });
    const tools = await connectTools(registerReportTools);
    const saved = process.env.MCP_DEPLOYMENT_MODE;
    process.env.MCP_DEPLOYMENT_MODE = 'docker';
    try {
      const res = await tools.call('create_language_coverage_report', { exactCase: true });
      assert.notEqual(res.res.isError, true, res.text);
      const grouped = api.requests.filter((q) => q.path === '/reporter/api/tests/grouped').map((q) => q.json as GroupedBody);
      const perValue = grouped.filter((g) => g.groupBy?.[0] === 'name');
      const en = perValue.find((g) => g.filter?.some((f) => f.property === 'language' && String(f.value).toLowerCase() === 'en'));
      assert.ok(en?.groupBy?.includes('appLanguage'), 'the per-value count of language also groups the key read before it');
      const fr = perValue.find((g) => g.filter?.some((f) => f.property === 'language' && String(f.value).toLowerCase() === 'fr'));
      assert.equal(fr?.filter?.find((f) => f.property === 'language')?.operator, 'contains', 'a folded value is matched case-blind under exactCase');
      assert.ok(perValue.every((g) => !g.groupBy?.includes('test_id')), 'no run-by-run grouping over the limit');
      const html = (res.res.content as Array<{ type: string; resource?: { text?: string } }>).map((c) => c.resource?.text ?? '').join('');
      assert.match(html, /performance transactions NOT counted: 25,00[0-9] runs recorded a language/);
      // Checkout ran with the app in German: German holds it, so English (Login only) has nothing German lacks but Login.
      assert.match(res.text, /English \(en\) 1\./, 'the German app run is not counted under English too');
      // Counted under English too, Checkout would leave French (Login, Pay) at 1 of 2 English tests: no language at parity.
      assert.match(res.text, /1 of 2 languages at parity with English \(en\).*a gap in German \(de\)/);
    } finally {
      await tools.close();
      await api.close();
      if (saved === undefined) delete process.env.MCP_DEPLOYMENT_MODE; else process.env.MCP_DEPLOYMENT_MODE = saved;
    }
  });
});
