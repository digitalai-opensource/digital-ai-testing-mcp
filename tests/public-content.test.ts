/**
 * Public-content guard: this repository is public, so no tracked file may carry development history, internal names,
 * tenant details, real e-mail addresses, lab device names or blunt wording about the platform. The rules live in
 * scripts/public-content-rules.mjs; a deliberate exception goes in scripts/public-content-allow.json with its reason.
 * Names of customers, partners, employees and internal projects come from a private list (CI secret
 * PUBLIC_CONTENT_NAMES, or .git/info/public-content-names locally) and are checked when it is present.
 */
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error -- plain ESM helper shared with the git hook
import { RULES, SCANNED, SKIPPED, scanText, privateNamePatterns, globMatch, commonGitDir } from '../scripts/public-content-rules.mjs';

const ROOT = join(__dirname, '..');
type Hit = { file: string; line: number; rule: string; match: string; why: string; text: string };

function trackedFiles(): string[] {
  try {
    return execSync('git ls-files', { cwd: ROOT, encoding: 'utf8' }).trim().split('\n')
      .filter((f) => SCANNED.test(f) && !SKIPPED.test(f) && existsSync(join(ROOT, f)));
  } catch {
    return [];
  }
}

const gitDir = (): string | undefined => commonGitDir(ROOT);

describe('public content', () => {
  const allow = JSON.parse(readFileSync(join(ROOT, 'scripts/public-content-allow.json'), 'utf8'));
  const files = trackedFiles();

  it('scans the tracked files', () => {
    assert.ok(files.length > 100 || files.length === 0, `only ${files.length} files found`);
  });

  it('no tracked file carries development history, internal detail, real e-mail addresses, lab device names or blunt platform wording', () => {
    const names = privateNamePatterns(gitDir());
    const hits: Hit[] = files.flatMap((f) => scanText(f, readFileSync(join(ROOT, f), 'utf8'), allow, names));
    const report = hits.slice(0, 40).map((h) => `${h.file}:${h.line} [${h.rule}] ${h.match} — ${h.why}\n    ${h.text}`).join('\n');
    assert.equal(hits.length, 0, `${hits.length} public-content problem(s). Reword them, or add a reasoned exception to scripts/public-content-allow.json:\n${report}`);
  });

  it('every exception is still needed and says why', () => {
    for (const a of allow) {
      assert.ok(a.reason && a.reason.length > 10, `exception without a reason: ${JSON.stringify(a)}`);
      assert.ok(RULES.some((r: { id: string }) => r.id === a.rule), `unknown rule in exception: ${a.rule}`);
      const used = files.some((f) => globMatch(a.file, f) && (!a.text || readFileSync(join(ROOT, f), 'utf8').includes(a.text)));
      assert.ok(used, `exception no longer matches anything, remove it: ${JSON.stringify(a)}`);
    }
  });

  it('the rules catch what they are for', () => {
    const t = (s: string, file = 'src/x.ts') => scanText(file, s).map((h: Hit) => h.rule);
    assert.deepEqual(t('// verified live 2026-11-13 on the dev tenant'), ['history', 'date', 'internal']);
    assert.deepEqual(t('const a = "jane.doe@acme-corp.com";'), ['email']);
    assert.deepEqual(t('const a = "jane@example.com";'), []);
    assert.deepEqual(t('// the phone was US-0311'), ['device']);
    assert.deepEqual(t('// a platform bug kills it'), ['blunt']);
    assert.deepEqual(t('XCUITest runs are not yet verified end to end.', 'README.md'), ['unproven']);
    assert.deepEqual(t('XCUITest runs are a beta capability.', 'README.md'), []);
    assert.deepEqual(t('// offline counts devices whose status is Offline only'), [], 'a device status, not a claim about testing');
    assert.deepEqual(t("const v = '2.4.0-beta.1';"), []);
    assert.deepEqual(t('// (D1 beta.19)'), ['history']);
    const names = [{ re: /acme corp/i }];
    assert.equal(scanText('src/x.ts', '// for Acme Corp', [], names)[0].rule, 'private-name');
    assert.equal(scanText('src/x.ts', '// for Acme Corp', [], [{ re: /acme corp/i, allowIn: 'src/*' }]).length, 0);
  });

  it('the private name list is read from the common git directory, also in a linked worktree', () => {
    // A worktree's own git directory (<repo>/.git/worktrees/<name>) has no info/ folder: the list would not be found
    // and the name check would pass without checking anything.
    const asked: string[] = [];
    const inWorktree = commonGitDir(join(ROOT, 'wt'), (cmd: string) => { asked.push(cmd); return `${join(ROOT, '.git')}\n`; });
    assert.equal(inWorktree, join(ROOT, '.git'), 'an absolute answer is used as it is, not joined onto the worktree');
    assert.match(asked[0], /--git-common-dir/);
    assert.equal(commonGitDir(ROOT, () => '.git\n'), join(ROOT, '.git'), 'a relative answer is resolved from the root');
    assert.equal(commonGitDir(ROOT, () => { throw new Error('not a git repository'); }), undefined);
  });
});
