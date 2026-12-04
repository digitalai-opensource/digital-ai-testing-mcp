/**
 * Test debugging, repair: the guard on a repaired test against the file before the repair. A repair may change HOW a
 * step is done (a locator, a route); it may never change WHAT the test checks or what it is for. Blocked: a check that
 * was removed or changed (an assertion, an expected value, a generated "Check:" step), a changed use case or expected
 * outcome, a new skip. Warned: new exception handling (it can swallow a failing check). Pure: two texts in, issues out.
 */
export interface GuardIssue { severity: 'high' | 'warn'; label: string; detail: string }

const INTENT = /^\s*(?:\*|#|\/\/|"""|''')?\s*(Use case|Expected outcome)\s*:\s*(.*?)\s*(?:\*\/|"""|''')?\s*$/i;
// A generated check step carries its intent in a comment: "Check: "Library" is shown, which proves …".
const GENERATED_CHECK = /(?:#|\/\/)\s*Check:\s*(.+)$/;
// Assertions in the supported languages (Java JUnit/TestNG/Hamcrest, Python, JavaScript/WebdriverIO, Robot Framework).
const ASSERTION = /\b(assert(?:Equals|True|False|That|NotNull|Null|Same|NotSame|Throws|ArrayEquals)?\s*\(|assert\s+[^=]|expect\s*\(|\.should\b|should(?:Be|Equal|Contain|Have)|Should (?:Be|Contain|Not)|Page Should Contain|Element (?:Should|Text Should)|Wait Until (?:Page Contains|Element Contains))/;
const SKIP = /(@Disabled|@Ignore|@pytest\.mark\.skip|pytest\.skip\(|unittest\.skip|self\.skipTest\(|this\.skip\(\)|\bit\.skip\(|\bxit\(|describe\.skip\(|Skip(?: If)?\s{2,}|\[Tags\].*\bskip\b)/i;
const HANDLER = /^\s*(?:except\b|catch\s*\(|} catch\b|try\s*[:{]|Run Keyword And Ignore Error|Run Keyword And Return Status)/;

const norm = (l: string) => l.replace(/\s+/g, ' ').trim();
const lines = (t: string) => t.split(/\r?\n/);

/** Issues in `repaired` against `original` (both the full text of one test file). */
export function repairGuardIssues(original: string, repaired: string): GuardIssue[] {
  const issues: GuardIssue[] = [];
  const a = lines(original), b = lines(repaired);
  // The intent block, word for word.
  const intentOf = (ls: string[]) => ls.map((l) => INTENT.exec(l)).filter((m): m is RegExpExecArray => !!m).map((m) => `${m[1].toLowerCase()}: ${norm(m[2])}`);
  const ia = intentOf(a), ib = intentOf(b);
  for (const x of ia) if (!ib.includes(x)) issues.push({ severity: 'high', label: 'intent changed', detail: `"${x}" is not in the repaired test word for word: a repair keeps what the test is for and its expected outcome; only the user changes them.` });
  // Generated checks, by their stated intent (the locator inside the line may change).
  const checksOf = (ls: string[]) => ls.map((l) => GENERATED_CHECK.exec(l)?.[1]).filter((x): x is string => !!x).map(norm);
  const ca = checksOf(a), cb = checksOf(b);
  for (const x of ca) if (!cb.includes(x)) issues.push({ severity: 'high', label: 'check removed or changed', detail: `The check "${x}" is gone or reworded: a repair never removes or changes a check. If the app now shows something else on purpose, the user decides the new expected result.` });
  // Assertions, as written (an expected value is part of the line).
  const assertsOf = (ls: string[]) => ls.filter((l) => ASSERTION.test(l) && !/^\s*(#|\/\/|\*)/.test(l)).map(norm);
  const aa = assertsOf(a), ab = assertsOf(b);
  for (const x of aa) if (!ab.includes(x)) issues.push({ severity: 'high', label: 'assertion removed or changed', detail: `"${x.slice(0, 160)}" is gone or changed (a different expected value or a looser comparison): a repair never weakens a check.` });
  // New skips.
  const skips = (ls: string[]) => ls.filter((l) => SKIP.test(l)).map(norm);
  for (const x of skips(b)) if (!skips(a).includes(x)) issues.push({ severity: 'high', label: 'skip added', detail: `"${x.slice(0, 120)}" skips the test or a step: a repair never skips what failed.` });
  // New exception handling: it can swallow a check that fails.
  const handlers = (ls: string[]) => ls.filter((l) => HANDLER.test(l)).length;
  if (handlers(b) > handlers(a)) issues.push({ severity: 'warn', label: 'new exception handling', detail: `${handlers(b) - handlers(a)} new try / except / catch (or Robot "ignore error") block(s): make sure none catches a failing check, or the test passes when it should fail.` });
  return issues;
}
