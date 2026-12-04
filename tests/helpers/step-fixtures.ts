/**
 * Step trees as GET /reporter/api/reports/{uuid}/testdata/steps returns them, in the shapes it returns (Android and
 * iOS, Appium Server and Appium Grid, generated and hand-written tests). Every value is made up: no app, device,
 * locator or text of a real report. The typed values (PASSWORD, USER) stand for what a real tree holds in plain text.
 */
export const PASSWORD = 'S3cret!Pass-42';
export const USER = 'demo.user@example.test';

type Node = { data: Record<string, unknown>; originalTimestamp?: number; accessibiltyReport?: boolean };
const T0 = 1_790_000_000_000;
const node = (id: number, parentId: number, title: string, status: string, at: number, extra: Record<string, unknown> = {}): Node => ({
  data: { id, parentId, title, logLine: title, text: null, status, timestamp: T0 + at, endTimestamp: T0 + at + 100, ...extra },
  originalTimestamp: T0 + at, accessibiltyReport: false,
});
const notFound = '{error=no such element, message=An element could not be located on the page using the given search parameters., stacktrace=NoSuchElementError: An element could not be located on the page using the given search parameters.\n    at AndroidUiautomator2Driver.findElOrEls (/root/driver/find.js:62:15)\n    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)}';

/** Appium Server, a test generated from a map: logs in (typing both fields), then "Bill Pay" is not found in phase 2. */
export function serverGeneratedFailure(): Node[] {
  const group1 = node(3, 0, "Start steps group 'Log in'", 'OK', 1_000);
  const group2 = node(9, 0, "Start steps group 'Go to Bill Pay'", 'OK', 6_000);
  const retries = [10, 11, 12].map((id, k) => node(id, 9, "Find Element [ xpath=//*[@text='Bill Pay'] ]", 'Failed', 6_100 + k * 900, { text: notFound }));
  return [
    node(1, 0, 'New Session', 'OK', 0, { text: '{capabilities={platformName=android, digitalai:appReleaseVersion=2.0, digitalai:appBuildVersion=7, udid=SER123}}' }),
    node(2, 0, 'addTestProperty [explorationFlow, open-bill-pay]', 'OK', 800),
    group1,
    node(4, 3, "Find Element [ xpath=(//*[contains(@class,'EditText')])[1] ]", 'OK', 1_100, { text: '{ELEMENT=1}' }),
    node(5, 3, `Send Keys To Element [ xpath=(//*[contains(@class,'EditText')])[1] ] [ text=${USER} ]`, 'OK', 1_300),
    node(6, 3, "Find Element [ xpath=(//*[contains(@class,'EditText')])[2] ]", 'OK', 1_600, { text: '{ELEMENT=2}' }),
    node(7, 3, `Send Keys To Element [ xpath=(//*[contains(@class,'EditText')])[2] ] [ text=${PASSWORD} ]`, 'OK', 1_800),
    node(8, 3, 'Click Element [ id=com.example.bank:id/login ]', 'OK', 2_200),
    { ...group1, data: { ...group1.data, endTimestamp: T0 + 5_900 } },
    group2,
    ...retries,
    node(13, 9, 'Client Side Failure', 'Failed', 9_000, { text: 'Error: Message: \nStacktrace:\nNoSuchElementError: An element could not be located on the page using the given search parameters.\n    at AndroidUiautomator2Driver.findElOrEls (/root/driver/find.js:62:15)' }),
    { ...group2, data: { ...group2.data, endTimestamp: T0 + 9_100 } },
    node(14, 0, 'Quit', 'OK', 9_200),
  ];
}

/** Appium Grid, hand-written: the platform's own session group, a typed field (no value in Grid lines), a failed find. */
export function gridHandWrittenFailure(): Node[] {
  const g = (id: number, parentId: number, title: string, logLine: string, status: string, at: number, text: string | null = null): Node => ({
    data: { id, type: null, title, logLine, text, status, timestamp: T0 + at, endTimestamp: T0 + at + 200, subSteps: null, extraInfo: { logLine, step: String(id) }, parentId, healed: null },
    originalTimestamp: T0 + at, accessibiltyReport: false,
  });
  const session = g(1, 0, 'startStepsGroup', "Start steps group 'New Session [iOS]'", 'OK', 0);
  return [
    session,
    g(2, 1, 'Init Actual Capabilities', 'Init Actual Capabilities', 'OK', 100, '{appPackage=com.example.bank, device.os=iOS}'),
    g(3, 1, 'launch', 'Launch native activity / URL com.example.bank', 'OK', 300),
    { ...session, data: { ...session.data, endTimestamp: T0 + 900 } },
    g(4, 0, 'findElement', 'Find Element [usernameField,accessibility id]', 'OK', 1_000, '{ELEMENT=11}'),
    g(5, 0, 'sendKeys', 'Send Keys [(//*[@name=\'usernameField\'])[1]]', 'OK', 1_300),
    g(6, 0, 'click', "Click [(//*[@name='loginButton'])[1]]", 'OK', 1_700),
    g(7, 0, 'findElement', 'Find Element [logoutButton,accessibility id]', 'Failed', 2_500, "{message=An element could not be located on the page using the given search parameters (ACCESSIBILITY_ID='logoutButton')}"),
    g(8, 0, 'quit', 'Quit', 'OK', 3_000),
  ];
}

/** Appium Server, pytest: the check looked for an element twice, then the test's own assertion failed. */
export function serverAssertionFailure(): Node[] {
  return [
    node(1, 0, 'New Session', 'OK', 0),
    node(2, 0, "Click Element [ xpath=//*[@name='loginButton'] ]", 'OK', 500),
    node(3, 0, "Find Element [ xpath=//*[@name='homeTitle'] ]", 'Failed', 1_000, { text: notFound }),
    node(4, 0, "Find Element [ xpath=//*[@name='homeTitle'] ]", 'Failed', 2_000, { text: notFound }),
    node(5, 0, 'Client Side Failure', 'Failed', 3_000, { text: 'Error: driver = <appium.webdriver.webdriver.WebDriver (session="abc")>\n\n    def test_login(driver):\n>       assert HomePage(driver).is_shown(), "Valid credentials did not lead to the home screen"\nE       AssertionError: Valid credentials did not lead to the home screen\nE       assert False' }),
    node(6, 0, 'Screenshot', 'OK', 3_200),
    node(7, 0, 'Get Page Source', 'OK', 3_400, { text: '<hierarchy><node text="Some screen text"/></hierarchy>' }),
    node(8, 0, 'Quit', 'OK', 3_600),
  ];
}

/** Appium Server: a locator the driver rejects (wrong strategy), retried by the wait helper. */
export function serverInvalidLocator(): Node[] {
  const bad = "{error=invalid selector, message=Invalid CSS selector 'android:id/button1'. Reason: 'parse error'., stacktrace=InvalidSelectorError: Invalid CSS selector\n    at CssConverter (/x.js:1:1)}";
  return [
    node(1, 0, 'New Session', 'OK', 0),
    node(2, 0, 'Click Element [ id=com.example.bank:id/send ]', 'OK', 500),
    node(3, 0, 'Find Element [ css selector=android:id/button1 ]', 'Failed', 1_000, { text: bad }),
    node(4, 0, 'Find Element [ css selector=android:id/button1 ]', 'Failed', 1_500, { text: bad }),
    node(5, 0, 'Quit', 'OK', 2_000),
  ];
}

/** A value typed every way a step tree records typing. */
export const TYPED = 'Zq9!xYw#Secret';
const chars = (v: string) => [...v].join(', ');
const b64 = (v: string) => Buffer.from(v).toString('base64');

/** One step per recorded typing form; the last one fails and its driver message repeats the value. */
export function serverTypingForms(): Node[] {
  const keys = [...TYPED].map((c) => `{type=keyDown, value=${c}}, {type=keyUp, value=${c}}`).join(', ');
  const lines = [
    `Send Keys To Element [ xpath=//*[@id='pw'] ] [ text=${TYPED}, value=${chars(TYPED)} ]`,
    `Execute Script: mobile: replaceElementValue [{elementId=00000000-0000-0000-0000-000000000001, text=${TYPED}}]`,
    `Execute Script: mobile: type [{text=${TYPED}}]`,
    `Execute Script: mobile: shell [{command=input, args=[text, ${TYPED}]}]`,
    `Actions [ actions={type=key, id=keyboard, actions=[${keys}]} ]`,
    `Execute Script: mobile: setClipboard [{content=${b64(TYPED)}, contentType=plaintext}]`,
  ];
  return [
    node(1, 0, 'New Session', 'OK', 0),
    ...lines.map((l, k) => node(k + 2, 0, l, 'OK', 500 + k * 300, { text: k === 0 ? `{value=${TYPED}}` : null })),
    node(20, 0, `sendText [${TYPED}]`, 'Failed', 4_000, { text: `{message=Failed to send text '${TYPED}' to the device}` }),
    node(21, 0, 'Quit', 'OK', 4_500),
  ];
}
