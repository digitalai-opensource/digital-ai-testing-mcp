/**
 * Text fields in an Android device log (logcat), read for a failed run that has no step tree (Appium Grid runs often
 * record only the device log). UiAutomator logs each matched node ("Matched selector: … className:
 * android.widget.EditText; text: …; viewIdResName: <id>; … password: <bool>") and each typing ("Setting text to '<value>'")
 * right after the node it types into. A field the test found but never typed into, still empty at its last read, while
 * another field WAS typed into, is a lead: the typing may not have reached it (seen on an Appium Grid run whose
 * user name field stayed empty and the next screen never came).
 *
 * Values are never returned: only field ids, counts and times.
 */

export interface LogField {
  id: string;
  /** Typings the log attributes to this field. */
  typed: number;
  /** The field's text was empty at its last read. */
  emptyAtLastRead: boolean;
  /** Time of its last read, as the log writes it (date, then "02:13:31.120"). */
  lastReadAt?: string;
  password: boolean;
}

const NODE_RE = /className: android\.widget\.EditText; text: (.*?); error: .*?viewIdResName: ([^;]+);.*?password: (true|false)/;
const TYPED_RE = /\bSetting text to /;
const TIME_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?)/;

/** Every EditText the log names, with its typings and its state at its last read. */
export function textFieldsInLog(log: string): LogField[] {
  const fields = new Map<string, LogField>();
  let last: LogField | undefined;
  for (const line of log.split('\n')) {
    const node = NODE_RE.exec(line);
    if (node) {
      const id = node[2].trim();
      if (!id || id === 'null') { last = undefined; continue; }
      const f = fields.get(id) ?? { id, typed: 0, emptyAtLastRead: false, password: node[3] === 'true' };
      f.emptyAtLastRead = node[1].trim() === '';
      const at = TIME_RE.exec(line)?.[1];
      if (at) f.lastReadAt = at;
      fields.set(id, f);
      last = f;
      continue;
    }
    if (TYPED_RE.test(line) && last) last.typed++;
  }
  return [...fields.values()];
}

/**
 * One evidence line, or undefined when the log shows nothing to say: some field was typed into AND another (not a
 * password field: those can read empty while holding text) was never typed into and was empty at its last read.
 */
export function untypedFieldsEvidence(log: string): string | undefined {
  const fields = textFieldsInLog(log);
  const typed = fields.filter((f) => f.typed > 0);
  const untyped = fields.filter((f) => f.typed === 0 && !f.password && f.emptyAtLastRead);
  if (!typed.length || !untyped.length) return undefined;
  const at = (f: LogField) => (f.lastReadAt ? ` at ${f.lastReadAt.slice(11, 19)}` : '');
  return `The device log shows text typed into ${typed.map((f) => f.id).join(', ')}, never into ${untyped.map((f) => `${f.id} (still empty at its last read${at(f)})`).join(', ')}: if the test types into ${untyped.length === 1 ? 'that field' : 'those fields'}, the typing did not reach ${untyped.length === 1 ? 'it' : 'them'} (a keyboard or device problem, or a locator that matched another field). get_test_log contains "${untyped[0].id}" shows the lines.`;
}
