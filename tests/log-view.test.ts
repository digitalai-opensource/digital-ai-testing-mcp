/**
 * get_test_log line selection (src/utils/log-view.ts). Regression target: debug-mode intake —
 * get_test_log averaged ~66k characters per call (maxLines 400 → ~80k, 2000 → ~119k) because Appium log lines
 * are long; contains + maxChars bound the response.
 */
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { selectLogLines } from '../src/utils/log-view.js';

const LOG = Array.from({ length: 20 }, (_, i) => `line ${i}${i === 5 || i === 15 ? ' ERROR boom' : ''}`).join('\n');

describe('selectLogLines', () => {
  it('without a filter returns the last maxLines lines', () => {
    const v = selectLogLines(LOG, { maxLines: 3 });
    assert.equal(v.text, 'line 17\nline 18\nline 19');
    assert.equal(v.totalLines, 20);
    assert.equal(v.shownLines, 3);
    assert.equal(v.truncated, true);
    assert.equal(v.charCapped, false);
  });

  it('contains keeps matches plus context, case-insensitively, with "--" between groups', () => {
    const v = selectLogLines(LOG, { maxLines: 200, contains: 'error', context: 1 });
    assert.equal(v.text, 'line 4\nline 5 ERROR boom\nline 6\n--\nline 14\nline 15 ERROR boom\nline 16');
    assert.equal(v.matches, 2);
    assert.equal(v.shownLines, 6);
    assert.equal(v.truncated, false);
  });

  it('with contains, maxLines counts matches — context lines are free', () => {
    const last = selectLogLines(LOG, { maxLines: 1, contains: 'error', context: 1 });
    assert.equal(last.text, 'line 14\nline 15 ERROR boom\nline 16');
    assert.equal(last.truncated, true);
    // The header words the cut by matches: 1 of 2 matches shown, in 3 lines with context.
    assert.equal(last.matches, 2);
    assert.equal(last.shownMatches, 1);
    assert.equal(last.shownLines, 3);
    assert.equal(selectLogLines(LOG, { maxLines: 3 }).shownMatches, undefined, 'only with contains');
    const both = selectLogLines(LOG, { maxLines: 2, contains: 'error', context: 3 });
    assert.equal(both.shownLines, 14, 'two matches with 3 lines of context each');
    assert.equal(both.truncated, false);
  });

  it('maxChars keeps whole lines from the end and says it cut', () => {
    const long = Array.from({ length: 10 }, (_, i) => `${i}:${'x'.repeat(98)}`).join('\n'); // 100 chars + newline each
    const v = selectLogLines(long, { maxLines: 200, maxChars: 350 });
    assert.equal(v.shownLines, 3);
    assert.ok(v.text.startsWith('7:'));
    assert.equal(v.charCapped, true);
    assert.equal(v.truncated, true);
  });

  it('a single line longer than maxChars is cut to its end rather than dropped', () => {
    const v = selectLogLines(`short\n${'y'.repeat(5000)}END`, { maxLines: 200, maxChars: 1000 });
    assert.equal(v.shownLines, 1);
    assert.equal(v.text.length, 1000);
    assert.ok(v.text.endsWith('END'));
    assert.equal(v.charCapped, true, 'a sliced line is a cut and must be reported as one');
    assert.equal(v.truncated, true);
  });

  it('maxLineChars cuts long lines, marks them and keeps the match in view', () => {
    const body = `response ${'z'.repeat(1000)}`;
    const far = `${'a'.repeat(600)} ERROR deep inside ${'b'.repeat(400)}`;
    const v = selectLogLines(['short ERROR', body, far].join('\n'), { maxLines: 200, contains: 'error', context: 1, maxLineChars: 300 });
    const [first, second, third] = v.text.split('\n');
    assert.equal(first, 'short ERROR', 'a short line is left as it is');
    assert.equal(second, `${body.slice(0, 300)}… [+709 chars]`);
    assert.ok(third.startsWith('…') && third.includes('ERROR deep inside') && third.endsWith('… [+719 chars]'), third);
    assert.equal(v.linesCut, 2);
    assert.equal(v.shownMatches, 2, 'a cut line still counts as a match');
    const whole = selectLogLines(body, { maxLines: 200, maxLineChars: 0 });
    assert.equal(whole.text, body);
    assert.equal(whole.linesCut, 0);
  });

  it('a log ending with a newline has no extra empty line in its counts', () => {
    const v = selectLogLines('a\nb\nc\n', { maxLines: 2 });
    assert.equal(v.totalLines, 3);
    assert.equal(v.shownLines, 2);
    assert.equal(v.text, 'b\nc');
  });

  it('a filter with no matches returns nothing, not the whole log', () => {
    const v = selectLogLines(LOG, { maxLines: 200, contains: 'nope' });
    assert.equal(v.text, '');
    assert.equal(v.matches, 0);
  });
});
