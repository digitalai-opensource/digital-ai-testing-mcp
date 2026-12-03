// Public-content guard: rules for text that must not reach this public repository.
// Used by tests/public-content.test.ts (CI, every push) and by the local pre-commit hook (staged lines only).
// A rule names a pattern and why it is a problem; a deliberate exception goes in scripts/public-content-allow.json
// with its reason. Names of customers, partners, employees, internal projects and lab devices are NOT listed here
// (listing them would publish them): they come from a private list, see privateNamePatterns().
import { readFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';

/**
 * The git directory that holds `info/` (where the local private name list lives). In a linked worktree `--git-dir` is
 * `<repo>/.git/worktrees/<name>`, which has no `info/`: the common directory is the one to read, and git may answer
 * with an absolute path. Undefined outside a git checkout.
 */
export function commonGitDir(root, run = (cmd) => execSync(cmd, { cwd: root, encoding: 'utf8' })) {
  try { return resolve(root, run('git rev-parse --git-common-dir').trim()); } catch { return undefined; }
}

/** Tracked files the guard reads. Binary and generated files are skipped. */
export const SCANNED = /\.(ts|mts|cts|js|mjs|cjs|json|md|py|java|robot|txt|yml|yaml|sh|html|gradle|xml|properties)$|(^|\/)(Dockerfile|\.env\.example|gradle|maven|maven-oss|gradle-oss|pip|pip-oss|Shell|Shell-oss)$/;
export const SKIPPED = /^(package-lock\.json|SUPPLEMENTAL_TERMS\.md|LICENSE|scripts\/public-content-(rules\.mjs|allow\.json))$|^tests\/public-content\.test\.ts$/;

export const RULES = [
  { id: 'history', why: 'development history (dated verification notes, test-round names) belongs in the private notes, not in public text',
    re: /\b([Vv]erified|[Cc]onfirmed|[Pp]robed|[Mm]easured) live\b|\blive (run|probe|test) (on|of) \d|\bUAT\b|\b[Rr]emediation intake\b|(?<![\w.$}]-)\bbeta\.\d+\b/ },
  { id: 'date', why: 'a dated note (YYYY-MM-DD) in a comment or document is development history',
    re: /\b20\d\d-[01]\d-[0-3]\d\b/, commentsOnly: true },
  { id: 'internal', why: 'internal process, tooling or tenant detail',
    re: /\bCSRF\b|\bCloudOps\b|cloud management team|\b(dev|our|internal) tenant\b|digital-ai-testing-mcp-remediation|\bremediation repo\b/i },
  { id: 'email', why: 'a real-looking e-mail address (use example.com)',
    re: /[A-Za-z0-9._%+-]+@(?!example\.(com|org|net)\b|(co|company)\.com\b|x\.(com|io)\b|users\.noreply\.github\.com\b|noreply\.github\.com\b|npm-oidc-no-reply@)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.(com|ai|io|net|org|co|de|uk)\b/ },
  { id: 'device', why: 'a lab device name or serial (use a made-up one such as LAB-01)',
    re: /\b(US|DE|SG|UK|IL)-\d{4}\b|\bsgdemo-\d+|\bspare-de-\d+|\bR5C[A-Z0-9]{8}\b|\bDE00\d\d\b/ },
  { id: 'unproven', why: 'public text never calls a feature unproven or offline-tested only: describe it, or call it a beta capability',
    re: /\bnot (yet )?(been )?(verified|proven|tested) (end to end|live|on a (real )?device)\b|\b(tested|checked|verified|proven) offline( only)?\b|\bstill to be (tried|verified|proven)( live)?\b|\bnot (yet )?proven\b/i },
  { id: 'stage', why: 'development stages are history: name the feature as it exists today',
    re: /\b[Ss]tages? [1-9]\b/ },
  { id: 'blunt', why: 'blunt wording about the platform (describe what happens and what to do instead)',
    re: /\bplatform (bug|defect)s?\b|\bkilled the\b|\bmisleading (error|message)\b|\bdeprioriti[sz]ed\b|\bthe platform (silently|wrongly)\b/i },
];

/** Lines that are comments, or any line of a document. */
export function isCommentLine(file, line) {
  if (/\.(md|txt|html)$/.test(file)) return true;
  return /^\s*(\/\/|\*|\/\*|#|<!--)/.test(line) || /\s\/\/\s/.test(line);
}

/** Private name patterns: PUBLIC_CONTENT_NAMES (CI secret) and .git/info/public-content-names (local). One per line:
 *  `<regex>` or `<regex>\t<file glob where it is allowed>`. Empty when neither exists (contributors without the list). */
export function privateNamePatterns(gitDir) {
  const sources = [process.env.PUBLIC_CONTENT_NAMES ?? ''];
  const local = gitDir ? `${gitDir}/info/public-content-names` : undefined;
  if (local && existsSync(local)) sources.push(readFileSync(local, 'utf8'));
  const out = [];
  for (const line of sources.join('\n').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const [pattern, allowIn] = line.split('\t');
    out.push({ re: new RegExp(pattern.trim(), 'i'), allowIn: allowIn?.trim() });
  }
  return out;
}

export function globMatch(glob, file) {
  const re = new RegExp('^' + glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return re.test(file);
}

/** Every hit in one file's text. allow: entries {file (glob), rule, text (substring of the line), reason}. */
export function scanText(file, text, allow = [], names = []) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const r of RULES) {
      if (r.commentsOnly && !isCommentLine(file, line)) continue;
      const m = r.re.exec(line);
      if (!m) continue;
      if (allow.some((a) => a.rule === r.id && globMatch(a.file, file) && (!a.text || line.includes(a.text)))) continue;
      hits.push({ file, line: i + 1, rule: r.id, match: m[0], why: r.why, text: line.trim().slice(0, 160) });
    }
    for (const n of names) {
      const m = n.re.exec(line);
      if (m && !(n.allowIn && globMatch(n.allowIn, file))) hits.push({ file, line: i + 1, rule: 'private-name', match: '(a name from the private list)', why: 'a customer, partner, employee, internal project or lab device name', text: '(hidden)' });
    }
  });
  return hits;
}
