import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { diffRows, diffIsSmaller, summarizeScreen, formatScreenSummary } from '../src/utils/element-diff.js';

const node = (cls: string, a: Record<string, string>) =>
  `<${cls} ${Object.entries(a).map(([k, v]) => `${k}="${v}"`).join(' ')}/>`;
const rows = (n: number, prefix: string) => Array.from({ length: n }, (_, i) =>
  node('android.widget.TextView', { 'resource-id': 'com.x:id/row', text: `${prefix} ${i}`, clickable: 'true', enabled: 'true', bounds: `[0,${i * 100}][1080,${i * 100 + 99}]` })).join('');

// A form screen before and after a submit that only adds an error message.
const form = (error?: string) => '<hierarchy>' +
  node('android.widget.TextView', { text: 'Transfer', bounds: '[0,0][1080,100]', enabled: 'true' }) +
  node('android.widget.EditText', { 'resource-id': 'com.x:id/amount', text: '', clickable: 'true', enabled: 'true', bounds: '[0,100][1080,200]' }) +
  node('android.widget.EditText', { 'resource-id': 'com.x:id/to', text: '', clickable: 'true', enabled: 'true', bounds: '[0,200][1080,300]' }) +
  (error ? node('android.widget.TextView', { 'resource-id': 'com.x:id/error', text: error, enabled: 'true', bounds: '[0,300][1080,350]' }) : '') +
  node('android.widget.Button', { 'resource-id': 'com.x:id/send', text: 'Send', clickable: 'true', enabled: 'true', bounds: '[0,400][1080,500]' }) +
  rows(12, 'Recent') + '</hierarchy>';

describe('get_element_tree changedOnly', () => {
  it('diffRows counts added and removed rows as multisets', () => {
    const d = diffRows(['a', 'b', 'b', 'c'], ['b', 'c', 'c', 'd']);
    assert.deepEqual(d.added.sort(), ['c', 'd']);
    assert.deepEqual(d.removed.sort(), ['a', 'b']);
    assert.equal(d.unchanged, 2);
    assert.equal(diffIsSmaller(d, 4), false, '4 changed rows against a table of 4 is not smaller');
    assert.equal(diffIsSmaller(diffRows(['a', 'b', 'c'], ['a', 'b', 'c', 'd']), 4), true);
  });

  it('after a submit that only shows an error, the answer is the new row and is far shorter than the table', async () => {
    const { __elementTreeForTests: t } = await import('../src/tools/inspection-tools.js');
    const before = t.parseElementTree(form(), 'android');
    const prev = { rows: t.tableElements(before.elements, 'android').map((e) => t.tableRow(e, 'android')), at: 1_000 };
    const after = t.parseElementTree(form('Enter an amount'), 'android');
    const changed = t.formatChangedRows(prev, after.elements, 'android', 6_000)!;
    const full = t.formatElementTable(after.elements, after.totalNodes, 'android');
    assert.match(changed, /Changed since the last element tree \(5 s ago\): 1 added; 16 unchanged/);
    assert.match(changed, /^\+ TextView +error +- +Enter an amount/m);
    assert.match(changed, /TextView "Enter an amount" → id: com\.x:id\/error/);
    assert.ok(changed.length * 3 < full.length, `diff ${changed.length} chars vs table ${full.length}`);
  });

  it('a field whose value changed is one "~" line with what it was, not a removed and an added row', async () => {
    const { __elementTreeForTests: t } = await import('../src/tools/inspection-tools.js');
    const typed = form().replace('resource-id="com.x:id/amount" text=""', 'resource-id="com.x:id/amount" text="25"');
    const before = t.parseElementTree(form(), 'android');
    const prev = { rows: t.tableElements(before.elements, 'android').map((e) => t.tableRow(e, 'android')), at: Date.now() };
    const changed = t.formatChangedRows(prev, t.parseElementTree(typed, 'android').elements, 'android')!;
    assert.match(changed, /: 1 changed; 15 unchanged/);
    assert.match(changed, /^~ EditText +amount +- +25 +✓ +\(was: text "-"\)$/m);
    assert.doesNotMatch(changed, /^[+-] /m);
    assert.match(changed, /^Recommended locators \(unique on this screen\):$/m);
  });

  it('list rows that share an id are added and removed rows, never one row "changed"; a long type keeps its cells', async () => {
    const { __elementTreeForTests: t } = await import('../src/tools/inspection-tools.js');
    const remember = (xml: string) => {
      const els = t.parseElementTree(xml, 'android').elements;
      const shown = t.tableElements(els, 'android');
      const rows = shown.map((e) => t.tableRow(e, 'android'));
      return { rows, at: Date.now(), cells: new Map(shown.map((e, i) => [rows[i], t.tableCells(e, 'android')] as const)) };
    };
    // A scroll: "Recent 0" leaves, "Recent 12" arrives, both with the id com.x:id/row.
    const scrolled = form().replace(/<android\.widget\.TextView resource-id="com\.x:id\/row" text="Recent 0"[^>]*\/>/, '');
    const after = scrolled.replace('</hierarchy>', node('android.widget.TextView', { 'resource-id': 'com.x:id/row', text: 'Recent 12', clickable: 'true', enabled: 'true', bounds: '[0,1200][1080,1299]' }) + '</hierarchy>');
    const changed = t.formatChangedRows(remember(form()), t.parseElementTree(after, 'android').elements, 'android')!;
    assert.match(changed, /: 1 added, 1 removed;/);
    assert.doesNotMatch(changed, /^~ /m);
    // A type longer than its column (AutoCompleteTextView, 20 characters) and a field that gained text.
    const wide = (v: string) => `<hierarchy>${node('android.widget.AutoCompleteTextView', { 'resource-id': 'com.x:id/a_rather_long_search_field_id', text: v, clickable: 'true', enabled: 'true', bounds: '[0,0][1080,100]' })}${rows(6, 'Item')}</hierarchy>`;
    const typed = t.formatChangedRows(remember(wide('')), t.parseElementTree(wide('cafe'), 'android').elements, 'android')!;
    assert.match(typed, /\(was: text "-"\)$/m);
  });

  it('no change says so; a screen that changed throughout and no earlier tree give the whole table (null)', async () => {
    const { __elementTreeForTests: t } = await import('../src/tools/inspection-tools.js');
    const a = t.parseElementTree(form(), 'android');
    const prev = { rows: t.tableElements(a.elements, 'android').map((e) => t.tableRow(e, 'android')), at: Date.now() };
    assert.match(t.formatChangedRows(prev, a.elements, 'android')!, /No change since the last element tree .* the action may not have worked/);
    const other = t.parseElementTree(`<hierarchy>${rows(5, 'Other')}</hierarchy>`, 'android');
    assert.equal(t.formatChangedRows(prev, other.elements, 'android'), null);
    assert.equal(t.formatChangedRows(undefined, a.elements, 'android'), null);
  });
});

describe('tap_element screenSummary', () => {
  it('names the screen and lists controls with locators, never a password field text', () => {
    const xml = '<hierarchy>' +
      node('android.widget.TextView', { text: 'Sign in', bounds: '[0,0][1080,100]', enabled: 'true' }) +
      node('android.widget.EditText', { 'resource-id': 'com.x:id/user', text: 'jane', clickable: 'true', enabled: 'true', bounds: '[0,100][1080,200]' }) +
      node('android.widget.EditText', { 'resource-id': 'com.x:id/pass', text: 'secret-value', password: 'true', clickable: 'true', enabled: 'true', bounds: '[0,200][1080,300]' }) +
      node('android.widget.Button', { 'resource-id': 'com.x:id/login', text: 'Log in', clickable: 'true', enabled: 'true', bounds: '[0,300][1080,400]' }) +
      '</hierarchy>';
    const s = summarizeScreen(xml, 'android');
    assert.equal(s.title, 'Sign in');
    const text = formatScreenSummary(s, { added: ['x'], removed: [], unchanged: 3 });
    assert.match(text, /^Screen now: Sign in \(1 row added, 0 removed since the previous read\)/);
    assert.match(text, /Button "Log in" → id: com\.x:id\/login/);
    assert.match(text, /EditText \(password\) → id: com\.x:id\/pass/);
    assert.doesNotMatch(text, /secret-value/);
    assert.match(formatScreenSummary(s, { added: [], removed: [], unchanged: 4 }), /no change since the previous read: the tap may not have worked/);
  });

  it('caps a long list of controls and points to the element tree', () => {
    const s = summarizeScreen(`<hierarchy>${rows(40, 'Item')}</hierarchy>`, 'android', 25);
    assert.equal(s.controls.length, 25);
    assert.match(formatScreenSummary(s), /… \d+ more: get_element_tree for all of them\./);
  });
});
