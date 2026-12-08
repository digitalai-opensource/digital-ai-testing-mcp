import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { parseCsv, parseCsvSections } from '../src/utils/csv.js';
import { summarizeRows, pickSection } from '../src/utils/usage-report-summary.js';

const LICENSE_USAGE_SAMPLE =
  'Session Start Timestamp,Session End Timestamp,Session Duration (in hours),Username,Project\n' +
  '1,2,0.5,jane@company.com,Project A\n' +
  '3,4,1.5,jane@company.com,Project A\n' +
  '5,6,0.25,bob@company.com,Project B\n' +
  '7,8,2.0,jane@company.com,Project B\n';

describe('summarizeRows', () => {
  it('groups by a column and counts occurrences, sorted descending', () => {
    const parsed = parseCsv(LICENSE_USAGE_SAMPLE);
    const summary = summarizeRows(parsed, { groupBy: 'Username' });
    assert.equal(summary.totalRows, 4);
    assert.equal(summary.totalGroups, 2);
    assert.deepEqual(summary.groups, [
      { value: 'jane@company.com', count: 3 },
      { value: 'bob@company.com', count: 1 },
    ]);
    assert.equal(summary.truncated, false);
  });

  it('one row per group (a per-project section): says the counts rank nothing and names the hours column to sum', () => {
    const parsed = parseCsv('Project,Total Duration (in hours)\nProject A,12.5\nProject B,3\nProject C,40\n');
    const summary = summarizeRows(parsed, { groupBy: 'Project' });
    assert.match(summary.note ?? '', /exactly one row, so the counts rank nothing.*sumColumn.*Total Duration \(in hours\)/);
    assert.equal(summarizeRows(parsed, { groupBy: 'Project', sumColumn: 'Total Duration (in hours)' }).note, undefined);
    assert.equal(summarizeRows(parseCsv(LICENSE_USAGE_SAMPLE), { groupBy: 'Username' }).note, undefined);
  });

  it('ranks groups by the sum when sumColumn is given, not by the row count', () => {
    const parsed = parseCsv('Project,Hours\nSmall,1\nSmall,1\nSmall,1\nBig,618.33\nMid,40\n');
    const summary = summarizeRows(parsed, { groupBy: 'Project', sumColumn: 'Hours' });
    assert.deepEqual(summary.groups.map((g) => g.value), ['Big', 'Mid', 'Small']);
    assert.deepEqual(summarizeRows(parsed, { groupBy: 'Project' }).groups[0].value, 'Small');
  });

  it('is case-insensitive when matching the groupBy column name', () => {
    const parsed = parseCsv(LICENSE_USAGE_SAMPLE);
    const summary = summarizeRows(parsed, { groupBy: 'username' });
    assert.equal(summary.totalGroups, 2);
  });

  it('sums a numeric column per group when sumColumn is provided', () => {
    const parsed = parseCsv(LICENSE_USAGE_SAMPLE);
    const summary = summarizeRows(parsed, { groupBy: 'Username', sumColumn: 'Session Duration (in hours)' });
    const jane = summary.groups.find((g) => g.value === 'jane@company.com');
    const bob = summary.groups.find((g) => g.value === 'bob@company.com');
    assert.equal(jane?.sum, 4);
    assert.equal(bob?.sum, 0.25);
  });

  it('throws a discoverable error listing real columns when groupBy does not match', () => {
    const parsed = parseCsv(LICENSE_USAGE_SAMPLE);
    assert.throws(
      () => summarizeRows(parsed, { groupBy: 'NotAColumn' }),
      /groupBy column "NotAColumn" not found\. Available columns: .*Username/
    );
  });

  it('throws a discoverable error listing real columns when sumColumn does not match', () => {
    const parsed = parseCsv(LICENSE_USAGE_SAMPLE);
    assert.throws(
      () => summarizeRows(parsed, { groupBy: 'Username', sumColumn: 'NotAColumn' }),
      /sumColumn "NotAColumn" not found\. Available columns:/
    );
  });

  it('truncates to topN, sorted by count, and reports truncation', () => {
    const parsed = parseCsv(LICENSE_USAGE_SAMPLE);
    const summary = summarizeRows(parsed, { groupBy: 'Username', topN: 1 });
    assert.equal(summary.groups.length, 1);
    assert.equal(summary.groups[0].value, 'jane@company.com');
    assert.equal(summary.totalGroups, 2);
    assert.equal(summary.truncated, true);
  });

  it('skips fully-blank trailing rows', () => {
    const parsed = parseCsv(LICENSE_USAGE_SAMPLE + ',,,,\n');
    const summary = summarizeRows(parsed, { groupBy: 'Username' });
    assert.equal(summary.totalRows, 4);
  });

  it('reports availableColumns for downstream discoverability', () => {
    const parsed = parseCsv(LICENSE_USAGE_SAMPLE);
    const summary = summarizeRows(parsed, { groupBy: 'Username' });
    assert.deepEqual(summary.availableColumns, [
      'Session Start Timestamp',
      'Session End Timestamp',
      'Session Duration (in hours)',
      'Username',
      'Project',
    ]);
  });
});

describe('multi-section usage reports (Users Usage, platform 26.2 User Tag column)', () => {
  const USERS_USAGE =
    'Project,Start Date,End Date,Total Reservation Time (hours),Tokens\n' +
    'Project A,2026-10-01 00:00,2026-10-07 23:59,58.22,no tokens\n' +
    'Acme POC,2026-10-01 00:00,2026-10-07 23:59,1.5,no tokens\n' +
    '\n' +
    "User ID,Username,User's first name,User's last name,User's email,Project,Total Duration (in hours),Tokens,User Tag\n" +
    '1,alice,Alice,A,alice@x.com,Project A,2.0,0,france\n' +
    '2,bob,Bob,B,bob@x.com,Project B,0.5,0,"team-a, team-b"\n' +
    '3,carol,Carol,C,carol@x.com,Acme POC,1.0,0,\n';

  it('picks the section that has the groupBy column; Project stays on the summary table', () => {
    const sections = parseCsvSections(USERS_USAGE);
    assert.equal(pickSection(sections, { groupBy: 'Project' }), sections[0]);
    assert.equal(pickSection(sections, { groupBy: 'username' }), sections[1]);
    // sumColumn only exists in section 2, so Project + sum must resolve there
    assert.equal(pickSection(sections, { groupBy: 'Project', sumColumn: 'Total Duration (in hours)' }), sections[1]);
  });

  it("lists every section's columns when no section has the column", () => {
    assert.throws(() => pickSection(parseCsvSections(USERS_USAGE), { groupBy: 'Nope' }), /section 1: Project.*section 2: User ID/);
  });

  it('splits comma-separated User Tag cells into one bucket per tag and says so', () => {
    const sec = pickSection(parseCsvSections(USERS_USAGE), { groupBy: 'User Tag' });
    const r = summarizeRows(sec, { groupBy: 'User Tag', sumColumn: 'Total Duration (in hours)' });
    assert.equal(r.valuesSplit, true);
    assert.equal(r.totalRows, 3);
    const byTag = Object.fromEntries(r.groups.map((g) => [g.value, g.sum]));
    assert.deepEqual(byTag, { france: 2, 'team-a': 0.5, 'team-b': 0.5, '': 1 });
  });

  it('splits comma-separated Device Group and Device Tag cells (Device Reservations, 26.10)', () => {
    const parsed = {
      headers: ['Device Name', 'Device Tag', 'Device Group'],
      rows: [['A', 'nv, demo', 'Monitoring, Default'], ['B', '', 'Monitoring']],
    };
    const g = summarizeRows(parsed, { groupBy: 'device group' });
    assert.equal(g.valuesSplit, true);
    assert.deepEqual(Object.fromEntries(g.groups.map((x) => [x.value, x.count])), { Monitoring: 2, Default: 1 });
    const t = summarizeRows(parsed, { groupBy: 'Device Tag' });
    assert.deepEqual(Object.fromEntries(t.groups.map((x) => [x.value, x.count])), { nv: 1, demo: 1, '': 1 });
  });

  it('does not split non-tag columns', () => {
    const r = summarizeRows({ headers: ['Project'], rows: [['A, B']] }, { groupBy: 'Project' });
    assert.equal(r.valuesSplit, undefined);
    assert.deepEqual(r.groups, [{ value: 'A, B', count: 1 }]);
  });
});
