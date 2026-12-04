/**
 * The step tree of a test report, read without the Reporter UI: GET /reporter/api/reports/{uuid}/testdata/steps
 * (works for Cloud Admin, Project Admin and
 * Project User keys). Pure: in the raw array, out the failure point, the phases and the typed values masked.
 *
 * Two formats:
 *  - Appium Server: `title` = `logLine` = "Find Element [ xpath=//x ]"; statuses OK / Failed; a steps group is a node
 *    "Start steps group 'Log in'" whose commands carry its id as parentId; the group node is listed TWICE (at its start,
 *    and again at its end with the final endTimestamp). A wait helper's retries are consecutive Failed "Find Element"
 *    nodes; the client's own error is a last node "Client Side Failure" whose `text` is the client's message (a pytest
 *    assertion arrives there as its traceback with "E   AssertionError" lines). Typed text is in the title:
 *    "Send Keys To Element [ xpath=… ] [ text=<the value> ]", which is masked below.
 *  - Appium Grid: `title` = the bare command ("findElement", "click", "startStepsGroup"); `logLine` = the readable form
 *    "Find Element [<value>,<strategy>]", "Click [(<locator>)[1]]", "Start steps group '<name>'"; extra fields type,
 *    extraInfo, subSteps, healed. The platform opens its own group "New Session [Android]" around session start. Grid
 *    "Send Keys [<locator>]" carries no typed value. An error can be its own node: title = the message, logLine "Error".
 *  - Reports made before step trees existed, and some runs, return an empty array.
 *
 * Nothing that leaves this module carries a typed value: titles of typing commands keep only their locator, and
 * messages pass through `redact()` and the same masking.
 */
import { redact } from './remediation.js';
import { causeText, stripAnsi } from './failure-cause.js';

export interface RawStepNode { data?: Record<string, unknown>; originalTimestamp?: number }

export type StepFormat = 'server' | 'grid' | 'empty';
export interface StepLocator { using?: string; value: string }

export interface ParsedStep {
  id: number;
  parentId: number;
  /** The command, masked: "Find Element", "Click Element", "Send Keys To Element". */
  command: string;
  /** The readable line, masked ("Find Element [ xpath=//x ]", "Send Keys To Element [ id=a ] [ ‹8 chars› ]"). */
  line: string;
  locator?: StepLocator;
  ok: boolean;
  status: string;
  startMs?: number;
  endMs?: number;
  /** Steps group name, for a group node. */
  group?: string;
  /** The platform's own group (Grid "New Session [...]"). */
  platformGroup?: boolean;
  /** The raw text of the node, NOT masked: read only through `stepMessage`. */
  rawText?: string;
}

export type FailureKind = 'not-found' | 'assertion' | 'invalid-locator' | 'session-lost' | 'app-crashed' | 'app-install'
  | 'no-device' | 'stale-element' | 'not-interactable' | 'server-error' | 'other' | 'test-code';

export interface Phase {
  name: string;
  /** passed = ended before the failure; failed = the failure happened inside it; not-reached = after it. */
  outcome: 'passed' | 'failed' | 'not-reached';
  platform?: boolean;
  startMs?: number;
  endMs?: number;
  commands: number;
}

export interface StepFailure {
  kind: FailureKind;
  /** The failing command (masked) and its locator. Absent when only the client failed (an assertion after passing steps). */
  command?: string;
  line?: string;
  locator?: StepLocator;
  /** How many times the command was tried in a row (a wait helper's retries), and over how long. */
  tries: number;
  lookedMs?: number;
  /** The driver's message for the command, and the client's error (masked, short). */
  message?: string;
  clientError?: string;
  /** The phase it broke in, 1-based among the test's own phases, and how many phases the test has. */
  phase?: string;
  phaseIndex?: number;
  phaseCount?: number;
  /** The failing command was the first command of its phase. */
  firstInPhase?: boolean;
  /** When it happened, ms after the first step, and the absolute time (ms). */
  atMs?: number;
  at?: number;
  /** The last command that worked before it (masked). */
  lastPassed?: string;
  /** Failed commands earlier in the run that the test got past (optional waits, retries that later worked). */
  earlierFailures: number;
}

export interface StepTreeSummary {
  format: StepFormat;
  steps: number;
  /** Commands (groups and properties excluded). */
  commands: number;
  phases: Phase[];
  failure?: StepFailure;
  /** addTestProperty name → value, as the run reported them (Server). */
  properties: Record<string, string>;
  startMs?: number;
  endMs?: number;
}

const STRATEGIES = ['xpath', 'id', 'accessibility id', 'class name', 'css selector', 'name', 'link text', 'partial link text', 'tag name',
  '-android uiautomator', '-android viewtag', '-android datamatcher', '-ios predicate string', '-ios class chain', '-image', 'accessibility_id'];
const STRATEGY_RE = new RegExp(`^(${STRATEGIES.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\s*=\\s*([\\s\\S]*)$`, 'i');
/**
 * Typed text in step lines, every known form (Android Appium Server and Grid). Nothing in a
 * step says a value was secret, so the WHOLE argument of these steps is masked:
 *  - "Send Keys To Element [ <locator> ] [ text=VALUE, value=V, A, L, U, E ]" (the value again as characters)
 *  - "Set Value / Replace Value [ <locator> ] [ … ]", Grid "Send Keys [<locator>]" (no value, kept)
 *  - "Execute Script: mobile: replaceElementValue [{elementId=…, text=VALUE}]", "mobile: type [{text=VALUE}]",
 *    "mobile: setClipboard [{content=<base64>, …}]", "mobile: shell [{command=input, args=[text, VALUE]}]"
 *  - "Actions [ actions={type=key, …, actions=[{type=keyDown, value=V}, {type=keyUp, value=V}, …]} ]"
 *  - "sendText [VALUE]" (seetest:client.sendText, a failed one included), "Type [ … ]", "Set Clipboard [ … ]"
 */
/** Commands with a locator first, then the typed value. */
const LOCATOR_TYPING_RE = /^(send ?keys( to element)?|element ?send ?keys|set ?value|replace ?value|set ?text|elementSendText)$/i;
/** Commands whose whole argument is typed text (no locator). */
const VALUE_ONLY_RE = /^(send ?text|type|keys|set ?clipboard|seetest:client\.sendText)$/i;
/** Execute Script commands that carry typed text. */
const SCRIPT_TYPING_RE = /mobile:\s*(replaceElementValue|type|setClipboard|setValue|sendKeys|keys)\b/i;
/** Key=value arguments that carry a typed value, whatever the command. */
const TYPED_ARG_RE = /(\[\s*(?:text|value|keys|content|password|secret)\s*=\s*)([\s\S]*?)(\s*\])(?=\s*(?:\[|$))/gi;

/** "‹N chars›" in place of a typed value: the length helps (an empty password is a finding), the value never leaves. */
export const typedPlaceholder = (v: string): string => `‹${v.length} chars›`;

/** The first bracket group of a line (its locator), balanced, or null. */
function firstBracket(line: string, from = 0): { start: number; end: number; inner: string } | null {
  const start = line.indexOf('[', from);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < line.length; i++) {
    if (line[i] === '[') depth++;
    else if (line[i] === ']' && --depth === 0) return { start, end: i, inner: line.slice(start + 1, i) };
  }
  return { start, end: line.length - 1, inner: line.slice(start + 1) };
}

/** The typed value of a "[ text=VALUE, value=V, A, L … ]" argument (the first form), else the argument. */
function typedValueOf(arg: string): string {
  const a = arg.trim().replace(/^\[\s*|\s*\]$/g, '').replace(/^\{\s*|\s*\}$/g, '');
  const t = /^(?:text|value|keys|content)\s*=\s*([\s\S]*?)(?:,\s*value=[\s\S]*)?$/i.exec(a);
  return t ? t[1] : a;
}

/** The command of a line: what comes before its first bracket ("Execute Script: mobile: type"). */
const commandOf = (line: string): string => line.split('[')[0].trim();

/**
 * A step line with every typed value replaced by its length, and the raw values found (so a message can be scrubbed of
 * them too). Applied before anything is formatted, returned or logged.
 */
export function maskTyped(line: string): { line: string; values: string[] } {
  const cmd = commandOf(line);
  const values: string[] = [];
  const b = firstBracket(line);
  let out = line;
  if (b && VALUE_ONLY_RE.test(cmd)) {
    const v = typedValueOf(line.slice(b.start + 1, line.lastIndexOf(']') > b.start ? line.lastIndexOf(']') : undefined));
    values.push(v);
    out = `${line.slice(0, b.start)}[ ${typedPlaceholder(v)} ]`;
  } else if (b && LOCATOR_TYPING_RE.test(cmd)) {
    const rest = line.slice(b.end + 1).trim();
    if (rest) { const v = typedValueOf(rest); values.push(v); out = `${line.slice(0, b.end + 1)} [ ${typedPlaceholder(v)} ]`; }
  } else if (b && /^execute ?script/i.test(cmd) && (SCRIPT_TYPING_RE.test(cmd) || (/mobile:\s*shell/i.test(cmd) && /command\s*=\s*input\b/i.test(line)))) {
    const arg = line.slice(b.start);
    const v = /\btext\s*=\s*([^,}\]]*)/i.exec(arg)?.[1] ?? /\bcontent\s*=\s*([^,}\]]*)/i.exec(arg)?.[1] ?? /args\s*=\s*\[\s*text\s*,\s*([^\]]*)\]/i.exec(arg)?.[1] ?? arg;
    values.push(v.trim());
    out = `${line.slice(0, b.start)}[ ${typedPlaceholder(v.trim())} ]`;
  } else if (b && /^actions$/i.test(cmd) && /type\s*=\s*key\b/i.test(line)) {
    const keys = [...line.matchAll(/type\s*=\s*keyDown\s*,\s*value\s*=\s*([^}]*)\}/gi)].map((m) => m[1]);
    values.push(...keys.filter((k) => k.length > 1));
    out = `${line.slice(0, b.start)}[ ‹${keys.length} key${keys.length === 1 ? '' : 's'} typed› ]`;
  }
  out = out.replace(TYPED_ARG_RE, (_m, a: string, v: string, c: string) => { values.push(v.trim()); return `${a}${typedPlaceholder(v.trim())}${c}`; });
  return { line: out, values: values.filter((v) => v.length > 0) };
}

export function maskStepLine(line: string): string {
  return maskTyped(line).line;
}

/** The locator of a step line, both formats. Grid wraps clicks as "(<locator>)[1]": unwrapped. */
export function parseStepLocator(line: string, format: StepFormat): StepLocator | undefined {
  const b = firstBracket(line);
  if (!b) return undefined;
  const inner = b.inner.trim();
  if (!inner) return undefined;
  const server = STRATEGY_RE.exec(inner);
  if (server) return { using: server[1].toLowerCase().replace('accessibility_id', 'accessibility id'), value: server[2].trim() };
  if (format === 'grid') {
    const comma = inner.lastIndexOf(',');
    if (comma > 0) {
      const using = inner.slice(comma + 1).trim().toLowerCase();
      if (STRATEGIES.includes(using)) return { using, value: inner.slice(0, comma).trim() };
    }
    const unwrapped = /^\(([\s\S]+)\)\[1\]$/.exec(inner)?.[1] ?? inner;
    return { ...(/^[/(]/.test(unwrapped) ? { using: 'xpath' } : {}), value: unwrapped };
  }
  return undefined;
}

/** Same locator, whatever the wrapping and spacing (Grid "(x)[1]", quotes, whitespace). */
export function sameLocator(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const n = (s: string) => (/^\(([\s\S]+)\)\[1\]$/.exec(s.trim())?.[1] ?? s).replace(/\s+/g, '').replace(/"/g, "'");
  return n(a) === n(b);
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
const str = (v: unknown): string => (v == null ? '' : String(v));

function detectFormat(nodes: RawStepNode[]): StepFormat {
  if (!nodes.length) return 'empty';
  const grid = nodes.filter((n) => n.data && ('extraInfo' in n.data || 'subSteps' in n.data || /^[a-z][A-Za-z]+$/.test(str(n.data.title)))).length;
  return grid > nodes.length / 2 ? 'grid' : 'server';
}

const GROUP_RE = /^Start steps group '([\s\S]*)'$/;
/** The statuses of a step that succeeded: one rule for a node's first appearance and for its second (a group's end). */
const OK_STATUS = /^(ok|passed|success|true)$/i;

/** Parse the raw array: one entry per step (group nodes de-duplicated, their end time kept), typed values masked. */
export function parseSteps(raw: unknown): { format: StepFormat; steps: ParsedStep[]; typedValues: string[] } {
  const typedValues = new Set<string>();
  const nodes = (Array.isArray(raw) ? raw : []) as RawStepNode[];
  const format = detectFormat(nodes);
  const byId = new Map<number, ParsedStep>();
  const steps: ParsedStep[] = [];
  for (const n of nodes) {
    const d = n.data ?? {};
    const id = num(d.id) ?? -1;
    const title = stripAnsi(str(d.title));
    const logLine = stripAnsi(str(d.logLine));
    // Grid: the readable line is logLine, except an error node (title = the message, logLine "Error").
    const rawLine = format === 'grid' ? (logLine && logLine !== 'Error' ? logLine : title) : (title || logLine);
    // Every recorded form of the line is masked (title, logLine), and its raw values kept only to scrub messages.
    const typed = [rawLine, title, logLine].map(maskTyped);
    for (const m of typed) for (const v of m.values) typedValues.add(v);
    const line = typed[0].line;
    const groupName = GROUP_RE.exec(format === 'grid' ? logLine : title)?.[1] ?? GROUP_RE.exec(logLine)?.[1];
    const status = str(d.status) || 'OK';
    const endMs = num(d.endTimestamp);
    const prev = id >= 0 ? byId.get(id) : undefined;
    if (prev) { // the group node again, at its end
      if (endMs != null && (prev.endMs == null || endMs > prev.endMs)) prev.endMs = endMs;
      if (!OK_STATUS.test(status)) { prev.ok = false; prev.status = status; }
      continue;
    }
    const step: ParsedStep = {
      id, parentId: num(d.parentId) ?? 0,
      command: format === 'grid' && logLine === 'Error' ? 'Error' : line.split('[')[0].trim() || str(d.title),
      line, ok: OK_STATUS.test(status), status,
      ...(num(d.timestamp) != null ? { startMs: num(d.timestamp) } : {}),
      ...(endMs != null ? { endMs } : {}),
      ...(groupName != null ? { group: maskStepLine(groupName), ...(/^New Session \[/.test(groupName) ? { platformGroup: true } : {}) } : {}),
      ...(d.text != null && d.text !== '' ? { rawText: str(d.text) } : {}),
    };
    if (groupName == null) { const loc = parseStepLocator(line, format); if (loc) step.locator = { ...loc, value: maskStepLine(loc.value) }; }
    if (id >= 0) byId.set(id, step);
    steps.push(step);
  }
  return { format, steps, typedValues: [...typedValues].sort((a, b) => b.length - a.length) };
}

const isClientFailure = (s: ParsedStep): boolean => /^Client Side Failure$/i.test(s.command) || s.command === 'Error';
const isMeta = (s: ParsedStep): boolean => s.group != null || /^addTestProperty|^New Session$|^Init Actual Capabilities$|^Quit$|^quit$/i.test(s.command);

/** The message of a step for a human: the driver's "message=…" (no stack trace), else the client error's informative part. */
export function stepMessage(s: ParsedStep | undefined, max = 300, typedValues: string[] = []): string | undefined {
  if (!s?.rawText) return undefined;
  const t = stripAnsi(s.rawText);
  let m = /message=([\s\S]*?)(?:,\s*stacktrace=|\}\s*$)/.exec(t)?.[1];
  if (!m) m = causeText(t.replace(/^Error:\s*/, ''));
  // A client that forwards the driver's error writes "Message: Stacktrace: NoSuchElementError: … at Driver.fn (/path…)":
  // keep the error line, drop the stack.
  m = m.replace(/^\s*Message:\s*(?=Stacktrace:)/i, '').replace(/^\s*Stacktrace:\s*/i, '')
    .replace(/\s+at [\w$.<>]+ \([\s\S]*$/, '').replace(/\n\s+at [\s\S]*$/, '').replace(/\s+/g, ' ').trim();
  if (!m) return undefined;
  // A driver or client message can repeat what was typed ("failed to type 'x'"): every typed value of the run is cut out.
  for (const v of typedValues) if (v.length >= 2) m = m.split(v).join(typedPlaceholder(v));
  const masked = redact(maskStepLine(m));
  return masked.length > max ? `${masked.slice(0, max - 1)}…` : masked;
}

/** What kind of failure a message describes, from the wording of real failure messages. */
export function classifyFailure(text: string): FailureKind {
  const t = text.toLowerCase();
  if (/assertionerror|assertionfailederror|\bassert\b|expected:? .*but (was|found)|==> expected/.test(t)) return 'assertion';
  // The driver's own words for a locator it cannot even parse (UiAutomator2 answers an XPath syntax error with its parser's
  // exception, XCUITest and Selenium with "invalid selector").
  if (/invalid ?(css |xpath )?selector|locator strategy .* is not supported|invalid locator|not a valid (xpath|expression)|xpathparserexception|cup parser error|xpath.*(syntax|parse) error|unable to compile|xpath expression .* is invalid/.test(t)) return 'invalid-locator';
  if (/no available device matching|cannot lock device|no reservation is available/.test(t)) return 'no-device';
  if (/failed to install|was not found on cloud server|application with .* was not found/.test(t)) return 'app-install';
  if (/is not running, possibly crashed|application .* crashed|app(lication)? crash/.test(t)) return 'app-crashed';
  if (/invalid session id|session .* (not found|terminated|could not be found)|socket hang up|econnreset|could not find session information/.test(t)) return 'session-lost';
  if (/stale element/.test(t)) return 'stale-element';
  if (/not interactable|not visible|cannot click|element click intercepted/.test(t)) return 'not-interactable';
  if (/no such element|could not be located|nosuchelement|waiting for (presence|visibility)|unable to (find|locate)/.test(t)) return 'not-found';
  if (/unknown server-side error|internal server error|failed to complete internal method/.test(t)) return 'server-error';
  return 'other';
}

/** Errors a test's own code raises when the code itself is wrong (not the app): a test-logic problem, not a failed check. */
const TEST_CODE_ERROR = /\b(TypeError|NameError|AttributeError|KeyError|IndexError|SyntaxError|ImportError|ModuleNotFoundError|UnboundLocalError|ZeroDivisionError|NullPointerException|ClassCastException|IllegalArgumentException|IllegalStateException|ReferenceError|RangeError)\b|is not a function|is not defined|cannot read propert/i;

/** The run's failure point, phases and properties, from the parsed steps. */
export function summarizeSteps(raw: unknown): StepTreeSummary {
  const { format, steps, typedValues } = parseSteps(raw);
  const properties: Record<string, string> = {};
  for (const s of steps) {
    const p = /^addTestProperty \[\s*([^,\]]+),\s*([\s\S]*?)\s*\]$/.exec(s.line);
    if (p) properties[p[1].trim()] = p[2].trim();
  }
  const cmds = steps.filter((s) => !isMeta(s));
  const startMs = steps.find((s) => s.startMs != null)?.startMs;
  const endMs = steps.reduce<number | undefined>((m, s) => (s.endMs != null && (m == null || s.endMs > m) ? s.endMs : m), undefined);
  const groups = steps.filter((s) => s.group != null);

  // The decisive failure: the client's own failure (Server "Client Side Failure", Grid "Error" node) and the failed command
  // right before it with no working command in between; without a client failure, the last failed command.
  let failure: StepFailure | undefined;
  // A failed command that the SAME command later succeeds at is a retry that worked (a wait helper polls with finds that
  // fail until the element appears): not a failure point. Only failures that were never retried successfully count.
  const okLater = (i: number) => steps.slice(i + 1).some((t) => t.ok && t.line === steps[i].line);
  const failedIdx = steps.map((s, i) => (!s.ok && s.group == null && !okLater(i) ? i : -1)).filter((i) => i >= 0);
  if (failedIdx.length) {
    const clientIdx = [...failedIdx].reverse().find((i) => isClientFailure(steps[i]));
    let cmdIdx: number | undefined;
    const candidates = failedIdx.filter((i) => !isClientFailure(steps[i]) && (clientIdx == null || i < clientIdx));
    const lastCmd = candidates.at(-1);
    if (lastCmd != null) {
      const between = clientIdx == null ? [] : steps.slice(lastCmd + 1, clientIdx).filter((s) => s.ok && !isMeta(s));
      if (!between.length) cmdIdx = lastCmd;
    }
    const cmd = cmdIdx != null ? steps[cmdIdx] : undefined;
    let firstTry = cmdIdx;
    if (cmd && cmdIdx != null) while (firstTry! > 0 && !steps[firstTry! - 1].ok && steps[firstTry! - 1].line === cmd.line) firstTry!--;
    const tries = cmd && cmdIdx != null ? cmdIdx - firstTry! + 1 : 0;
    const client = clientIdx != null ? steps[clientIdx] : undefined;
    const message = stepMessage(cmd, 300, typedValues);
    const clientError = stepMessage(client, 300, typedValues);
    const anchor = steps[firstTry ?? clientIdx ?? failedIdx.at(-1)!];
    let kind = classifyFailure(`${clientError ?? ''} ${message ?? ''} ${cmd?.line ?? ''}`.trim());
    // No driver command failed: the test's OWN code raised the error after the app did what it was asked. That is a
    // failed check (the app showed something other than expected), unless the error is a bug in the test's code.
    if (!cmd && client && kind === 'other') kind = TEST_CODE_ERROR.test(clientError ?? '') ? 'test-code' : 'assertion';
    // The phase: a group the failing step belongs to (parentId), else the last group started before it.
    const userGroups = groups.filter((g) => !g.platformGroup);
    const inGroup = groups.find((g) => g.id === anchor.parentId && anchor.parentId !== 0)
      ?? [...groups].reverse().find((g) => g.startMs != null && anchor.startMs != null && g.startMs <= anchor.startMs && (g.endMs == null || g.endMs >= anchor.startMs));
    const phaseCmds = inGroup ? cmds.filter((s) => s.parentId === inGroup.id || (s.parentId === 0 && inGroup.startMs != null && s.startMs != null && s.startMs >= inGroup.startMs && (inGroup.endMs == null || s.startMs <= inGroup.endMs))) : [];
    const before = steps.slice(0, firstTry ?? clientIdx ?? 0).filter((s) => s.ok && !isMeta(s));
    const lastPassed = before.at(-1);
    const decisive = new Set<number>([...(cmdIdx != null ? Array.from({ length: tries }, (_, k) => firstTry! + k) : []), ...(clientIdx != null ? [clientIdx] : [])]);
    failure = {
      kind,
      ...(cmd ? { command: cmd.command, line: cmd.line, ...(cmd.locator ? { locator: cmd.locator } : {}) } : {}),
      tries: Math.max(tries, cmd ? 1 : 0),
      ...(cmd && steps[firstTry!].startMs != null && cmd.endMs != null ? { lookedMs: cmd.endMs - steps[firstTry!].startMs! } : {}),
      ...(message ? { message } : {}),
      ...(clientError ? { clientError } : {}),
      ...(inGroup ? {
        phase: inGroup.group!,
        ...(inGroup.platformGroup ? {} : { phaseIndex: userGroups.indexOf(inGroup) + 1, phaseCount: userGroups.length }),
        firstInPhase: phaseCmds.length > 0 && (phaseCmds[0] === anchor || phaseCmds.indexOf(anchor) === 0 || (cmd != null && phaseCmds.findIndex((s) => s.line === cmd.line) === 0)),
      } : {}),
      ...(anchor.startMs != null ? { at: anchor.startMs, ...(startMs != null ? { atMs: anchor.startMs - startMs } : {}) } : {}),
      ...(lastPassed ? { lastPassed: lastPassed.line } : {}),
      earlierFailures: failedIdx.filter((i) => !decisive.has(i) && i < (firstTry ?? clientIdx ?? Infinity)).length,
    };
  }

  const failAt = failure?.at;
  const phases: Phase[] = groups.map((g) => {
    const failed = failure?.phase != null && g.group === failure.phase && (g.startMs == null || failAt == null || (g.startMs <= failAt && (g.endMs == null || g.endMs >= failAt)));
    const outcome: Phase['outcome'] = failed ? 'failed' : failAt == null || (g.startMs != null && g.startMs < failAt) ? 'passed' : 'not-reached';
    return {
      name: g.group!, outcome, ...(g.platformGroup ? { platform: true } : {}),
      ...(g.startMs != null ? { startMs: g.startMs } : {}), ...(g.endMs != null ? { endMs: g.endMs } : {}),
      commands: cmds.filter((s) => s.parentId === g.id).length,
    };
  });

  return { format, steps: steps.length, commands: cmds.length, phases, ...(failure ? { failure } : {}), properties, ...(startMs != null ? { startMs } : {}), ...(endMs != null ? { endMs } : {}) };
}
