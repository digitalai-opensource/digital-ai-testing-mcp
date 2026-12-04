import { describe, it, expect } from 'vitest';
import { textFieldsInLog, untypedFieldsEvidence } from '../src/utils/device-log-fields.js';

const node = (at: string, id: string, text: string, password = false) =>
  `${at}: I/QueryController(17425):Matched selector: UiSelector[CLASS=android.widget.EditText, INSTANCE=0] <<==>> [android.view.accessibility.AccessibilityNodeInfo@84e6; boundsInScreen: Rect(84, 982 - 996, 1150); packageName: com.example.app; className: android.widget.EditText; text: ${text}; error: null; maxTextLength: -1; contentDescription: null; viewIdResName: ${id}; uniqueId: null; checkable: false; focusable: true; enabled: true; password: ${password}; scrollable: false]`;
const typed = (at: string) => `${at}: D/UiObject(17425):Setting text to 'SECRET-VALUE'.`;

// The shape of the Appium Grid run that ended UNKNOWN: the user name field found, never typed, still empty;
// the password field typed into; the next screen never came.
const gridRun = [
  '2026-12-04 02:13:28.776: D/UiObject(17425):Waiting 0ms for UiSelector[CLASS=android.widget.EditText, INSTANCE=0].',
  node('2026-12-04 02:13:28.790', 'login.username', ''),
  node('2026-12-04 02:13:28.799', 'login.password', '', true),
  node('2026-12-04 02:13:31.120', 'login.username', ''),
  node('2026-12-04 02:13:31.134', 'login.password', '', true),
  typed('2026-12-04 02:13:31.140'),
  '2026-12-04 02:14:02.532: D/ExtendedEditText(3460):onWindowFocusChanged: hasWindowFocus=true',
].join('\n');

describe('text fields in a device log', () => {
  it('attributes each typing to the field matched just before it and keeps each field\'s last state', () => {
    const f = textFieldsInLog(gridRun);
    expect(f).toEqual([
      { id: 'login.username', typed: 0, emptyAtLastRead: true, lastReadAt: '2026-12-04 02:13:31.120', password: false },
      { id: 'login.password', typed: 1, emptyAtLastRead: true, lastReadAt: '2026-12-04 02:13:31.134', password: true },
    ]);
  });

  it('names the field that was never typed into, and never the typed value', () => {
    const line = untypedFieldsEvidence(gridRun)!;
    expect(line).toContain('typed into login.password, never into login.username (still empty at its last read at 02:13:31)');
    expect(line).toContain('get_test_log contains "login.username"');
    expect(line).not.toContain('SECRET');
  });

  it('says nothing when the log shows no typing at all, or when every untyped field held text', () => {
    expect(untypedFieldsEvidence(gridRun.replace(/.*Setting text.*\n?/, ''))).toBeUndefined();
    const filled = [node('2026-12-04 02:13:28.790', 'login.username', 'someone'), node('2026-12-04 02:13:28.799', 'login.password', '', true), typed('2026-12-04 02:13:29.000')].join('\n');
    expect(untypedFieldsEvidence(filled)).toBeUndefined();
  });

  it('never calls a password field empty (a password field can read empty while holding text)', () => {
    const log = [node('2026-12-04 02:13:28.790', 'login.username', ''), typed('2026-12-04 02:13:28.800'), node('2026-12-04 02:13:28.900', 'login.password', '', true)].join('\n');
    expect(untypedFieldsEvidence(log)).toBeUndefined();
  });
});
