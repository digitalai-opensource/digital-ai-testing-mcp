/**
 * Failure causes as the reporter stores them, made readable and countable.
 *
 * Seen in reports: Playwright causes carry terminal colour codes ("\u001b[31mTest timeout…\u001b[39m");
 * Appium wraps the real error ("Cannot start the '…' application. … Original error: <the informative part>"); a pytest
 * cause starts with the test's source lines ("driver = <appium.webdriver…> def test_login(driver): …") before the
 * "E   AssertionError" line that says what failed; and causes that differ only in a session id, a UUID or a time were
 * counted as different causes.
 */

/** Terminal colour and cursor codes, as Playwright and other runners write them into the failure text. */
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

export function stripAnsi<T extends string | null | undefined>(text: T): T {
  return (typeof text === 'string' ? text.replace(ANSI_RE, '') : text) as T;
}

/** A stack frame or a driver's native frame ("at …", "#0 0x55d1… <unknown>", "0x1234 …"): not what failed. */
const FRAME_RE = /^(?:at\s|#\d+\s|0x[0-9a-f]+\b|\(No symbol\)|<unknown>|$)/i;

/**
 * Selenium writes an exception with no message as "Message: " followed by "Stacktrace:" and the stack, so the cause
 * starts with an empty lead-in. Returns the text without it: the exception class (when one precedes "Message:") and the
 * first line of the stack that is not a frame (e.g. "NoSuchElementError: no such element: …"). null when the cause has
 * no such lead-in.
 */
function withoutEmptySeleniumMessage(text: string): string | null {
  const m = /^\s*(?:([\w.$]+(?:Exception|Error)):\s*)?Message:[ \t]*(?:\r?\n\s*)?Stacktrace:[ \t]*([\s\S]*)$/i.exec(text);
  if (!m) return null;
  const first = m[2].split(/\r?\n/).map((l) => l.trim()).find((l) => !FRAME_RE.test(l));
  return [m[1], first].filter(Boolean).join(': ') || 'error with no message';
}

/**
 * The informative part of a cause: colour codes removed; Selenium's empty "Message: Stacktrace:" lead-in skipped; for
 * a pytest traceback, its "E   …" lines (what failed, not the source around it); for a wrapped Appium error, what
 * follows "Original error:". Whitespace collapsed.
 */
export function causeText(cause: string | null | undefined): string {
  if (!cause) return '';
  const raw = stripAnsi(cause);
  const eLines = raw.split(/\r?\n/).filter((l) => /^E\s{1,}\S/.test(l)).map((l) => l.replace(/^E\s+/, ''));
  const picked = eLines.length ? eLines.join('\n') : raw;
  const text = withoutEmptySeleniumMessage(picked) ?? picked;
  const flat = text.replace(/\s+/g, ' ').trim();
  return /Original error:\s*(\S.*)$/i.exec(flat)?.[1]?.trim() ?? flat;
}

/** An iPhone UDID in its dashed form: 8 hex digits, a dash, 16 hex digits. */
const IOS_UDID_RE = /\b[0-9a-f]{8}-[0-9a-f]{16}\b/gi;

/**
 * The cause as a group key: its informative part with run-specific values replaced, so two causes that differ only in
 * a session id, a UUID, a timestamp or a long number count as one.
 */
export function causeGroupKey(cause: string | null | undefined): string {
  const t = causeText(cause);
  if (!t) return '(no cause recorded)';
  return t
    // Driver decoration around the same failure: a "no such element - " prefix, a "(Session info: …)" / "(Driver info: …)"
    // tail, and the build of the browser that reported it.
    .replace(/^no such element\s*-\s*/i, '')
    .replace(/\s*\((Session|Driver) info:[^)]*\)?.*$/i, '')
    // An iPhone UDID in its dashed form (00008101-001A2C3E0E21001E): one device, whichever way a text prints it.
    .replace(IOS_UDID_RE, '<device>')
    // An IP address, with its port: the same timeout to 172.18.2.36:4723 and to 172.18.2.41:4724 is one cause.
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{2,5})?\b/g, '<host>')
    // A port after a host name (a connection refused to localhost:<port>), and dotted build numbers (158.0.8127.42).
    .replace(/\b(localhost|[\w-]+(?:\.[\w-]+)+):\d{2,5}\b/g, '$1:…')
    // The device's SDK level in an install refusal: the same build refused on Android 12, 13 and 14 is one cause.
    .replace(/(current version is #)\d+/gi, '$1…')
    .replace(/\b\d+(?:\.\d+){2,}\b/g, (v) => (v.split('.').some((p) => Number(p) > 255) || v.split('.').length >= 5 ? '…' : v))
    .replace(/CLOUD-SID:[\w:.-]+/gi, 'CLOUD-SID:…')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '…')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[ T_]\d{1,2}[:-]\d{2}(?:[:-]\d{2})?(?:\.\d+)?Z?)?\b/g, '…')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '…')
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{12,}\b/gi, '…')
    .replace(/\b\d{6,}\b/g, '…')
    .slice(0, 300);
}

/**
 * Run-specific ids in a quoted cause, named for what they are: a cloud session id, a UUID, a device serial. The cause
 * groups already ignore them (causeGroupKey); quoted raw, one run's ids stood for every failure of the group. Ordinary
 * words, short numbers (HTTP codes, ports) and dotted versions are left as they are.
 */
export function maskCauseIds(text: string): string {
  return text
    .replace(/CLOUD-SID:[\w:.-]+/gi, '<session>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    // Whole, before the serial rule below would mask only its second half and leave "00008101-" in the quote.
    .replace(IOS_UDID_RE, '<device>')
    .replace(/\b((?:device(?:Id|UDID|_?serial(?:Number)?)?|udid|serial(?:Number)?)\s*=\s*)(?!<)[\w.:-]+/gi, '$1<device>')
    // A serial written on its own: 8 or more capitals AND digits (LAB01SER9X); words and plain numbers stay.
    .replace(/\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{8,}\b/g, '<device>');
}

/** A cause short enough for a table cell or a sentence: the informative part, cut at a word boundary at the END. */
export function causeQuote(cause: string, max = 120): string {
  const inner = maskCauseIds(causeText(cause) || cause.replace(/\s+/g, ' ').trim());
  if (inner.length <= max) return inner;
  const cut = inner.slice(0, max);
  const at = cut.lastIndexOf(' ');
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s.,;:]+$/, '')}…`;
}
