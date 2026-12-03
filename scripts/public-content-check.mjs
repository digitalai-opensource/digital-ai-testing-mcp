#!/usr/bin/env node
// Public-content check for the lines a commit adds (used by the pre-commit hook):
//   node scripts/public-content-check.mjs --staged
// The full-tree check runs in CI as tests/public-content.test.ts. Rules: scripts/public-content-rules.mjs.
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCANNED, SKIPPED, scanText, privateNamePatterns, commonGitDir } from './public-content-rules.mjs';

const root = execSync('git rev-parse --show-toplevel', { encoding: 'utf8' }).trim();
const gitDir = commonGitDir(root);
const allow = JSON.parse(readFileSync(join(root, 'scripts/public-content-allow.json'), 'utf8'));
const names = privateNamePatterns(gitDir);
const diff = execSync('git diff --cached --no-color -U0 --diff-filter=ACMR', { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

let file;
const hits = [];
for (const line of diff.split('\n')) {
  if (line.startsWith('+++ ')) { file = line.slice(4).replace(/^b\//, ''); continue; }
  if (!file || !line.startsWith('+') || !SCANNED.test(file) || SKIPPED.test(file)) continue;
  hits.push(...scanText(file, line.slice(1), allow, names));
}
if (hits.length) {
  console.error('✖ Commit blocked: the staged changes add text that must not reach this public repository.');
  for (const h of hits.slice(0, 30)) console.error(`  ${h.file} [${h.rule}] ${h.match} — ${h.why}\n      ${h.text}`);
  console.error('  Reword it, or add a reasoned exception to scripts/public-content-allow.json.');
  process.exit(1);
}
