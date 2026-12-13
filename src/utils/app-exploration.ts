/**
 * App exploration building blocks (pure; no device, no network).
 *
 * Exploration maps the CUSTOMER'S app (the user names the app, its version and its OS: never a sample app outside a demo)
 * into a manifest of screens, so the placeholder steps of a boilerplate can become steps validated on that app. Nothing
 * here knows any particular app: rules that fit one app only must fail the tests, which use page sources of several.
 *
 * - parseScreen: a page source (UiAutomator2 / XCUITest XML) → the elements a crawler can reason about.
 * - screenSignature: when two visits show the same screen. Activity / navigation title + the element STRUCTURE with
 *   text removed and repeated rows collapsed, so a feed, a balance or a clock does not create new screens and two
 *   product pages built from one template are one screen.
 * - classifyTap: the safety model. An ALLOW-LIST of navigation taps (tabs, drawer items, list rows, back, known
 *   navigation words). Anything else (buttons with verbs, icon-only buttons, switches, unknown) is recorded, not tapped.
 *   A deny-list of risky words is a second net only: icon-only buttons and unfamiliar labels defeat it.
 * - candidateTaps: the navigation taps of a screen, list rows of one template collapsed to one.
 */
import { createHash } from 'node:crypto';

export type ExplorePlatform = 'android' | 'ios';

export interface ScreenElement {
  /** Class (Android) or XCUIElementType (iOS). */
  type: string;
  /** resource-id (Android) or accessibility identifier = name (iOS). */
  id: string | null;
  /** Visible text or label. */
  text: string | null;
  /** content-desc (Android) or label (iOS). */
  description: string | null;
  /** Text of its descendants (Compose / SwiftUI put a button's words in child elements). */
  innerText: string | null;
  /** The child texts themselves, first one first (the locator uses the first exactly). */
  innerParts: string[];
  clickable: boolean;
  enabled: boolean;
  checkable: boolean;
  /** A password field (Android password="true", iOS XCUIElementTypeSecureTextField). */
  password: boolean;
  /** [x1, y1, x2, y2] in the session's own coordinates. */
  bounds: [number, number, number, number] | null;
  /** Depth in the tree and the path of types from the root, e.g. "FrameLayout/LinearLayout/RecyclerView". */
  depth: number;
  path: string;
  /** Inside a list or table (RecyclerView, ListView, XCUIElementTypeTable / CollectionView): a row of a template. */
  inList: boolean;
  /**
   * A row of a list found by its SHAPE, not its container type (Compose LazyColumn, Flutter, React Native lists are plain
   * scrollable views): the template key it shares with the other rows. Rows collapse like inList rows; their tap
   * classification is unchanged.
   */
  row?: string;
  /** Inside a scrollable view: its position changes when the view scrolls, so it is left out of the signature. */
  inScroll?: true;
  /** Inside a tab bar / bottom navigation / navigation drawer / navigation bar. */
  inNavigation: 'tabs' | 'drawer' | 'navbar' | null;
  /**
   * A drop-down or picker: an Android Spinner, a field with a Spinner inside (Compose's drop-down draws an EditText with
   * a Spinner child), an iOS pop-up button or picker. Its value is
   * picked, never typed.
   */
  choice?: boolean;
  /** The first text inside a tappable element other than its own (a field's caption: "Payee" above "Electric Company"). */
  caption?: string | null;
  /** A switch or check box that is on (Android checked="true", iOS value "1"): compared before and after a route. */
  checked?: boolean;
  /**
   * A tappable row that holds a switch or check box which cannot be tapped on its own: tapping the row flips the switch
   * (Android settings rows). Never tapped read-only.
   */
  toggles?: boolean;
  /** A container that scrolls (Android scrollable="true"; iOS table, collection and scroll views). */
  scrollable?: boolean;
  /**
   * It carries a selected mark: its own (iOS value "checked" / "selected", selected="true", a checked radio button) or a
   * check-mark image inside it. In a list of options the mark says which one is chosen.
   */
  selected?: true;
  /** What an iOS text field holds (its value attribute): its label stays when its content changes. */
  value?: string;
  /** Inside a tappable element: the words of a chip, a button or a field, never a screen's title when another text is. */
  inTappable?: true;
  /** Marked as a heading (Android heading="true", iOS traits holding Header): the screen's own name. */
  heading?: true;
}

/** An XML attribute value as the app shows it: entities decoded, numeric references too (iOS writes line breaks as &#13;). */
export function decodeXmlValue(v: string): string {
  return v.replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
const attr = (attrs: string, name: string): string | null => {
  const m = attrs.match(new RegExp(`\\s${name.replace(/[-]/g, '\\-')}="([^"]*)"`));
  return m ? decodeXmlValue(m[1]) : null;
};

const LIST_TYPES = /RecyclerView|ListView|GridView|XCUIElementTypeTable$|XCUIElementTypeCollectionView$/;
const TAB_TYPES = /BottomNavigationView|TabLayout|TabWidget|XCUIElementTypeTabBar$/;
const DRAWER_TYPES = /NavigationView|DrawerLayout/;
const NAVBAR_TYPES = /XCUIElementTypeNavigationBar$|Toolbar$|ActionBar/;
const CHOICE_TYPES = /(^|\.)Spinner$|XCUIElementType(PopUpButton|ComboBox|Picker|PickerWheel)$/;

/**
 * E-mail addresses in a text shown to the user while a run goes on (progress, status): an account screen can be titled
 * with the signed-in user's address. The same pattern and mark as the exported map file.
 */
export const maskEmails = (text: string) => text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>');
/** Whether a text holds an e-mail address (the pattern maskEmails replaces). */
export const holdsEmail = (text: string) => /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text);

/**
 * Masks e-mail addresses in every TEXT of a value (titles, labels, notes). A locator ({ using, value }) is never
 * rewritten: a locator with "<email>" in it finds nothing, and a test or a resume would wait for an element that does
 * not exist. With `dropLocators` a locator that holds an address becomes null (a view for reading, where it must not
 * be shown); without it, whoever shows the value takes such locators out first.
 */
export function maskEmailsDeep<T>(v: T, dropLocators = false): T {
  if (typeof v === 'string') return maskEmails(v) as T;
  if (Array.isArray(v)) return v.map((x) => maskEmailsDeep(x, dropLocators)) as T;
  if (v && typeof v === 'object') {
    const o = v as { using?: unknown; value?: unknown };
    if (typeof o.using === 'string' && typeof o.value === 'string') return (dropLocators && holdsEmail(o.value) ? null : v) as T;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskEmailsDeep(x, dropLocators)])) as T;
  }
  return v;
}

/** Elements of one page source, with their tree position. */
export function parseScreen(xml: string, platform: ExplorePlatform, opts: { keepSystemUi?: boolean; appPackage?: string } = {}): ScreenElement[] {
  const out: ScreenElement[] = [];
  const stack: ParseEntry[] = [];
  const shape = new Map<ScreenElement, { parent?: ParseEntry; scroller?: ParseEntry; entry?: ParseEntry }>();
  let entries = 0;
  const tagRe = /<(\/?)([\w.]+)((?:\s[^>]*?)?)(\/?)>/g;
  let m: RegExpExecArray | null;
  let keyboardTop = Infinity;
  while ((m = tagRe.exec(xml)) !== null) {
    const [, closing, rawType, attrs, selfClosing] = m;
    if (rawType === 'hierarchy' || rawType === 'AppiumAUT' || rawType.startsWith('?')) continue;
    if (closing) { stack.pop(); continue; }
    const type = platform === 'android' ? (attr(attrs, 'class') ?? rawType) : rawType;
    const parentList = stack.some((s) => s.list);
    const parentNav = [...stack].reverse().find((s) => s.nav)?.nav ?? null;
    const nav: ScreenElement['inNavigation'] = TAB_TYPES.test(type) ? 'tabs' : DRAWER_TYPES.test(type) ? 'drawer' : NAVBAR_TYPES.test(type) ? 'navbar' : null;
    let bounds: ScreenElement['bounds'] = null;
    if (platform === 'android') {
      const b = attr(attrs, 'bounds')?.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
      if (b) bounds = [Number(b[1]), Number(b[2]), Number(b[3]), Number(b[4])];
    } else {
      const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((k) => attr(attrs, k));
      if (x != null && y != null && w != null && h != null) bounds = [Number(x), Number(y), Number(x) + Number(w), Number(y) + Number(h)];
    }
    // The Appium Grid's Android page source also holds the phone's status and navigation bars (package
    // com.android.systemui), whose buttons (such as "recent apps") are not routes. They are not the
    // app's; kept only when the system UI itself is in front (a dialog it draws).
    // With the app in front (appPackage), other apps' overlays are left out too: Samsung's edge-panel handle
    // ("Edge panels") is not a route. Android's own package stays: its crash dialog sits over the app.
    const elPkg = platform === 'android' ? attr(attrs, 'package') : null;
    const systemUi = platform === 'android' && ((!opts.keepSystemUi && elPkg === 'com.android.systemui') || (!!opts.appPackage && !!elPkg && elPkg !== opts.appPackage && elPkg !== 'android'));
    // The iOS on-screen keyboard is in the app's page source: when it opened, the screen counted as a new one (Apple
    // Maps' emoji keyboard) and its keys could be taken for controls. Android's keyboard is another app's.
    const inKeyboard = platform === 'ios' && (type === 'XCUIElementTypeKeyboard' || stack.some((s) => s.type === 'XCUIElementTypeKeyboard'));
    if (platform === 'ios' && type === 'XCUIElementTypeKeyboard' && bounds && attr(attrs, 'visible') !== 'false') keyboardTop = Math.min(keyboardTop, bounds[1]);
    const visible = platform === 'ios' ? attr(attrs, 'visible') !== 'false' && !inKeyboard : !systemUi;
    const el: ScreenElement = {
      type,
      id: platform === 'android' ? attr(attrs, 'resource-id') || null : attr(attrs, 'name') || null,
      text: platform === 'android' ? attr(attrs, 'text') || null : attr(attrs, 'label') || attr(attrs, 'value') || null,
      description: platform === 'android' ? attr(attrs, 'content-desc') || null : attr(attrs, 'label') || null,
      innerText: null,
      innerParts: [],
      // "Tab" is a tab, never a Table: a table whose cells carry their own labels was listed as one control named after
      // its first rows, and a run with write paths tapped its centre (whatever row lay there).
      clickable: platform === 'android' ? attr(attrs, 'clickable') === 'true' : visible && attr(attrs, 'enabled') !== 'false' && /Button|Cell|Link|Tab(?!le)|MenuItem|Switch|TextField|SecureTextField|SearchField/.test(type),
      enabled: attr(attrs, 'enabled') !== 'false',
      checkable: attr(attrs, 'checkable') === 'true' || /Switch|CheckBox|Toggle/.test(type),
      password: attr(attrs, 'password') === 'true' || /SecureTextField$/.test(type),
      bounds,
      depth: stack.length,
      path: [...stack.map((s) => s.type.split('.').pop()), type.split('.').pop()].join('/'),
      inList: parentList,
      inNavigation: parentNav,
      ...(CHOICE_TYPES.test(type) ? { choice: true } : {}),
      ...(platform === 'ios' && /TextField$|SearchField$/.test(type) && attr(attrs, 'value') !== null ? { value: attr(attrs, 'value')! } : {}),
      ...((platform === 'android' ? attr(attrs, 'scrollable') === 'true' : /XCUIElementType(Table|CollectionView|ScrollView)$/.test(type)) ? { scrollable: true } : {}),
    };
    const short = type.split('.').pop() ?? type;
    for (const s of stack) s.desc.add(short);
    const scroller = [...stack].reverse().find((s) => s.scroll);
    if (scroller) el.inScroll = true;
    // A control, not a clickable screen-sized container (some apps make a whole page clickable): its texts are still
    // the page's.
    const area = (b: ScreenElement['bounds']) => (b ? Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]) : 0);
    const screenArea = area(out[0]?.bounds ?? null);
    if (stack.some((s) => s.el?.clickable && !(screenArea && area(s.el.bounds) >= screenArea * 0.4))) el.inTappable = true;
    if (platform === 'android' ? attr(attrs, 'heading') === 'true' : /\bHeader\b/.test(attr(attrs, 'traits') ?? '')) el.heading = true;
    if (visible) shape.set(el, { parent: stack[stack.length - 1], scroller });
    if (visible && selectedMark(platform, type, attrs)) {
      if (el.clickable) el.selected = true;
      else for (let i = stack.length - 1; i >= 0; i--) { const anc = stack[i].el; if (anc && anc.clickable) { anc.selected = true; break; } }
    }
    if (el.checkable) {
      const on = platform === 'android' ? attr(attrs, 'checked') : attr(attrs, 'value');
      if (on !== null) el.checked = on === 'true' || on === '1';
      // A switch belongs to the tappable row around it: the row's tap flips it, whether or not the switch can also be
      // tapped on its own (a settings row such as "Vibrate while ringing" turns its switch on).
      for (let i = stack.length - 1; i >= 0; i--) { const anc = stack[i].el; if (anc && anc.clickable) { anc.toggles = true; break; } }
    }
    if (visible) out.push(el);
    // A Spinner inside a tappable field makes that field a drop-down (Compose's ExposedDropdownMenu).
    if (platform === 'android' && /(^|\.)Spinner$/.test(type)) {
      for (let i = stack.length - 1; i >= 0; i--) {
        const anc = stack[i].el;
        // The field is the drop-down; its arrow is part of it, not a second one.
        if (anc && anc.clickable) { anc.choice = true; delete el.choice; break; }
      }
    }
    // Compose / SwiftUI: a tappable container has no words of its own; give it its first child texts.
    const words = el.text ?? el.description;
    if (words && visible) {
      for (let i = stack.length - 1; i >= 0; i--) {
        const anc = stack[i].el;
        if (anc && anc.clickable) {
          if (!anc.caption && words !== anc.text && words !== anc.description) anc.caption = words;
          if (!anc.text && !anc.description && anc.innerParts.length < 4 && !anc.innerParts.includes(words)) { anc.innerParts.push(words); anc.innerText = anc.innerParts.join(' '); }
          break;
        }
      }
    }
    if (!selfClosing) {
      const entry: ParseEntry = { n: entries++, up: stack[stack.length - 1], type, list: LIST_TYPES.test(type), nav, el: visible ? el : null, scroll: !!el.scrollable, desc: new Set() };
      if (visible) shape.get(el)!.entry = entry;
      stack.push(entry);
    }
  }
  // The keyboard's dock (emoji / next-keyboard and dictation keys) is OUTSIDE the Keyboard element on iOS 18: Apple Maps'
  // search screen listed "Emoji" and "Dictate" as routes. Whatever starts at or below the keyboard's top
  // edge is the keyboard's, in any language.
  const kept = keyboardTop < Infinity ? out.filter((e) => !e.bounds || e.bounds[1] < keyboardTop) : out;
  markBottomTabs(kept);
  markShapeRows(kept, shape);
  return kept;
}

// What marks the chosen row of a list of options. A read-only run tapped three rows of a single-choice list on a
// preferences screen: the chosen row (value "checked", with a "checkmark" image inside) changed each time, nothing was
// flagged, and the phone was left with another setting.
const SELECTED_VALUE = /^(checked|selected)$/i;
const CHECK_IMAGE = /^(checkmark( [a-z ]+)?|check ?mark|checked|selected|tick)$/i;
function selectedMark(platform: ExplorePlatform, type: string, attrs: string): boolean {
  if (attr(attrs, 'selected') === 'true') return true;
  const says = (v: string | null | undefined) => !!v && CHECK_IMAGE.test(v.replace(/[._-]+/g, ' ').trim());
  if (platform === 'ios') {
    return SELECTED_VALUE.test((attr(attrs, 'value') ?? '').trim()) || (/Image$/.test(type) && (says(attr(attrs, 'name')) || says(attr(attrs, 'label'))));
  }
  if (attr(attrs, 'checked') === 'true' && /RadioButton|CheckedTextView/.test(type)) return true;
  return /Image/.test(type) && (says(attr(attrs, 'content-desc')) || says((attr(attrs, 'resource-id') ?? '').split('/').pop()));
}

/**
 * The rows of a list of options: tappable rows of one template (a list's rows, cells that share an id), stacked, of
 * which some carry a selected mark and some do not. Tapping one chooses it, which changes a setting. Not tabs or
 * drawer items (the selected tab is navigation), not rows side by side (a strip of tabs or chips), and not a list whose
 * rows are all marked (a text marked selected only to scroll its words is no choice).
 */
export function choiceRows(elements: ScreenElement[]): Set<ScreenElement> {
  const groups = new Map<string, ScreenElement[]>();
  for (const e of elements) {
    if (!e.clickable || e.inNavigation || e.checkable || !(e.inList || e.row)) continue;
    const k = rowTemplate(e);
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  const out = new Set<ScreenElement>();
  for (const g of groups.values()) {
    const marked = g.filter((e) => e.selected).length;
    if (g.length >= 2 && marked >= 1 && marked < g.length && new Set(g.map((e) => e.bounds?.[1] ?? -1)).size > 1) for (const e of g) out.add(e);
  }
  return out;
}

interface ParseEntry { n: number; up?: ParseEntry; type: string; list: boolean; nav: ScreenElement['inNavigation']; el: ScreenElement | null; scroll: boolean; desc: Set<string> }

// What varies between rows of one template inside an id: a uuid, a number ("tx.39dc0020-a742-…", "row_12", "statement.2026-11").
const ROW_ID_VARIES = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+/gi;
/** An id with the per-row part (uuid, numbers) replaced: rows of one template share it. */
export const rowIdOf = (id: string) => id.replace(ROW_ID_VARIES, '#');

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
// A hex run of 8 or more with two digits in it, standing on its own (so no word made of a to f counts), or 6 digits or more.
const GENERATED_RUN = /(?<![a-z0-9])(?=[0-9a-f]*\d[0-9a-f]*\d)[0-9a-f]{8,}(?![a-z0-9])|\d{6,}/i;
/**
 * Whether an id looks generated per item (a uuid, a long hex or digit run: "tx.<uuid>", "order_1733500000"):
 * it names nothing a person reads, and the same item can carry another id on the next run. A route listed under such an
 * id read `following "tx.<uuid>"`, and a locator built from it finds nothing later.
 */
export const looksGeneratedId = (id: string): boolean => UUID.test(id) || GENERATED_RUN.test(id);

/**
 * Rows of a list drawn without a list widget: Compose's LazyColumn, Flutter and React Native lists are plain scrollable
 * views, so their rows were not seen as rows and a crawl tapped every transaction of a statement one by one. Inside one
 * scrollable view, tappable elements are rows of one template when
 * - their ids are equal once the per-row part is left out ("tx.<uuid>" for every transaction), two or more of them; or
 * - they have no id, share their parent and type and hold the same kinds of elements, three or more of them.
 * They get `row` (the template key); a list's rows are then collapsed and probed like a RecyclerView's.
 */
function markShapeRows(els: ScreenElement[], shape: Map<ScreenElement, { parent?: ParseEntry; scroller?: ParseEntry; entry?: ParseEntry }>): void {
  const groups = new Map<string, { key: string; members: ScreenElement[]; ids: Set<string> }>();
  for (const e of els) {
    const s = shape.get(e);
    // Ids that differ only by a uuid or number mark rows wherever they are: a statement with two transactions does not
    // scroll (it was recorded as a second statement screen). Rows without ids need a scrollable view around them.
    if (!e.clickable || e.inList || e.inNavigation || e.checkable || !s?.parent) continue;
    if (!e.id && !s.scroller) continue;
    if (e.id && !s.scroller && rowIdOf(e.id) === e.id) continue;
    const kinds = [...(s.entry?.desc ?? [])].sort().join(',');
    const key = e.id ? `${e.path}:${rowIdOf(e.id)}` : `${e.path}:~${kinds}`;
    const g = e.id ? `${s.scroller?.n ?? -1}|${key}` : `${s.scroller!.n}|${s.parent.n}|${key}`;
    const group = groups.get(g) ?? { key, members: [], ids: new Set<string>() };
    group.members.push(e);
    if (e.id) group.ids.add(e.id);
    groups.set(g, group);
  }
  for (const { key, members, ids } of groups.values()) {
    const byId = ids.size > 0;
    if (byId ? members.length >= 2 : members.length >= 3) for (const e of members) e.row = key;
  }
  // What a row holds (its texts, icons) is row content too: one key per kind, like the rows of a list widget, so a scrolled
  // list keeps its signature.
  for (const e of els) {
    if (e.row) continue;
    for (let p = shape.get(e)?.parent; p; p = p.up) if (p.el?.row) { e.row = `${e.path}:${rowIdOf(e.id ?? "")}`; break; }
  }
}

/**
 * Bottom navigation drawn with plain views (Google Maps: clickable frames "You", "Contribute" with ids like
 * "saved_tab_strip_button") is not a tab widget: a row of two or more labelled, tappable controls of one height
 * across the bottom of the screen, or a control whose id says "tab", is marked as tabs.
 */
function markBottomTabs(els: ScreenElement[]): void {
  const bottom = Math.max(0, ...els.map((e) => e.bounds?.[3] ?? 0));
  if (!bottom) return;
  const labelled = (e: ScreenElement) => e.clickable && e.enabled && !!e.bounds && !e.inNavigation && hasWords(e);
  const right = Math.max(0, ...els.map((e) => e.bounds?.[2] ?? 0));
  const low = els.filter((e) => labelled(e) && e.bounds![1] >= bottom * 0.8);
  const said = (e: ScreenElement) => (e.text ?? e.description ?? e.innerText ?? '').trim();
  for (const e of low) {
    const [, y1, , y2] = e.bounds!;
    // A control that starts a trip ("Start", "Go", "Navigate", "Directions") is a sheet's action, never a tab: a row of
    // them across a directions sheet hugged the bottom and spanned the width, and "Start" was queued as a tab.
    if (TRIP_START.test(said(e)) || TRIP_SHEET.test(said(e))) continue;
    // A tab bar hugs the bottom edge and spans the width; an action row in a sheet ("Start", "Add stops" on Google Maps'
    // route sheet) does not.
    const row = low.filter((o) => Math.abs(o.bounds![1] - y1) <= 12 && Math.abs((o.bounds![3] - o.bounds![1]) - (y2 - y1)) <= 12);
    const span = row.length ? Math.max(...row.map((o) => o.bounds![2])) - Math.min(...row.map((o) => o.bounds![0])) : 0;
    // A row that holds a trip action is that sheet's action row, not a tab bar.
    const tabBar = row.length >= 3 && y2 >= bottom * 0.94 && span >= right * 0.75 && !row.some((o) => TRIP_START.test(said(o)) || TRIP_SHEET.test(said(o)));
    if (tabBar || /(^|\s)(tab|tabs|bottom nav|navigation bar|nav bar)(\s|$)/i.test(asWords(e.id ?? '').toLowerCase())) e.inNavigation = 'tabs';
  }
}

/** Strips what changes per visit from a structural path: list row positions are already gone (paths hold types only). */
const roundBounds = (b: ScreenElement['bounds']) => (b ? b.map((v) => Math.round(v / 50)).join(',') : '');

/**
 * A stable signature for "this screen". foreground = activity (Android) or the navigation bar title (iOS), when known.
 * Text values are left out (except headers, which name the screen), repeated list rows count once, bounds are coarse.
 */
export function screenSignature(elements: ScreenElement[], foreground?: string | null): string {
  const keys = new Set<string>();
  for (const e of elements) {
    if (e.inList || e.row) {
      // One template row: its structure, once.
      keys.add(`row:${e.row ?? `${e.path}:${e.id ?? ''}`}`);
      continue;
    }
    const header = e.inNavigation === 'navbar' && /StaticText|TextView|Heading|Title/.test(e.type) ? e.text ?? '' : '';
    // A text's size is its content: "October 2026 statement" is narrower than "November 2026 statement", and each month
    // of a statement became a screen of its own (so the list of months was taken for a menu). Plain text counts by where
    // it starts.
    const place = e.inList || e.inScroll ? '' : !e.clickable && (e.text || e.description) && e.bounds ? roundBounds([e.bounds[0], e.bounds[1], e.bounds[0], e.bounds[1]]) : roundBounds(e.bounds);
    keys.add(`${e.path}:${e.id ?? ''}:${header}:${e.inNavigation ?? ''}:${place}`);
  }
  const body = [...keys].sort().join('\n');
  return createHash('sha256').update(`${foreground ?? ''}\n${body}`).digest('hex').slice(0, 16);
}

/**
 * Whether b is a with its scrollable content moved: a tap on a row low on the screen can scroll the list instead of
 * opening anything (a statement's rows: the view scrolled, its title text went out of view and the crawl recorded the
 * scrolled statement as a new screen). Same elements outside the scroll view, and the two views share most of what
 * they show (texts read in the scroll view), at least three of them.
 */
export function scrolledView(a: ScreenElement[], b: ScreenElement[]): boolean {
  const fixed = (els: ScreenElement[]) => new Set(els.filter((e) => !e.inScroll && !e.scrollable).map((e) => `${e.path}:${e.id ?? ''}:${e.text ?? e.description ?? ''}`));
  const fa = fixed(a), fb = fixed(b);
  if (fa.size !== fb.size || [...fa].some((k) => !fb.has(k))) return false;
  const shown = (els: ScreenElement[]) => new Set(els.filter((e) => e.inScroll).map((e) => (e.text ?? e.description ?? '').trim()).filter(Boolean));
  const sa = shown(a), sb = shown(b);
  if (!sa.size || !sb.size) return false;
  let both = 0;
  for (const t of sb) if (sa.has(t)) both++;
  return both >= 3 && both / Math.min(sa.size, sb.size) >= 0.5;
}

export type TapClass ='navigation' | 'input' | 'choice' | 'action' | 'destructive' | 'unknown';

// Words that name a navigation target in many apps; matched on the WHOLE label, case-insensitive.
// Dismissing a promo, tip or permission prompt is navigation (Google Maps and Apple Maps opened on such prompts and a
// read-only crawl would have nothing to tap). Not "continue" (it can submit) and not "OK" (it can accept a notice or
// terms).
const NAV_WORDS = /^(back|close|cancel|done|more|menu|settings|details|home|profile|account|help|about|next|previous|see all|view all|show more|open|got it|dismiss|not now|no thanks|no, thanks|skip|later|maybe later|not right now)$/i;
// A second net only: a label with any of these is never tapped, whatever the structure says.
// DESTRUCTIVE: always needs the user's confirmation, one by one (a session-wide yes never
// covers it). WRITE: tapped only when the user allowed write paths for the session. Both are a second net only.
// "Clear" empties something kept (history, data, cache, a list), so it is destructive.
// The crawl never types, so it never needs to clear a field.
const DESTRUCTIVE = /\b(delete|remove|erase|reset|wipe|close account|deactivate|unsubscribe|uninstall|sign ?out|log ?out|logout)\b/i;
// "Clear" empties something kept when it is the verb a label part begins with ("Clear history", "Clear all") or a word of
// an id ("btn_clear"); inside prose it is something else (a weather tile read "mostly clear, 32 degrees").
const CLEAR_VERB = /^clear\b/i;
// "Cancel" alone closes a dialog (navigation), but "Cancel card", "Cancel this card and send a replacement" or "Cancel my
// subscription" ends something for good: a label part that BEGINS with cancel / terminate + a word, or says cancel /
// terminate + this / the / my / your … anywhere (a row's subtitle says what the row does). Judged on the label only: an
// id such as "dialog_cancel" names the dialog's own Cancel. Not "close": "Close menu" and "Close tab" are navigation
// ("close account" is in DESTRUCTIVE).
const ENDS_PART = /^(cancel|terminate)\s+\p{L}/iu;
const ENDS_PHRASE = /\b(cancel|terminate)\s+(this|the|my|your|a|an|all)\s+\p{L}/iu;
/** The parts of a label a person reads separately: comma / dot separated parts and a row's own texts (title, subtitle). */
export const labelParts = (e: Pick<ScreenElement, 'innerParts'>, label: string) =>
  [...label.split(/[,·•|\n]/), ...(e.innerParts ?? [])].map((p) => p.replace(/^[^\p{L}]+/u, '').trim()).filter(Boolean);
// A label that ASKS ("Can I cancel a payment?", "How do I delete my account?") is a help or FAQ entry: it opens an answer,
// it does not act, so its words are not read as the control's action. Only a question that begins with a question word
// counts: "Delete account?" is a prompt to act and stays destructive. The id is still read.
const QUESTION = /^(how|can|could|what|why|when|where|who|which|is|are|am|do|does|did|should|will|would|may|might|must|has|have)\b[^?]*\?$/i;
export const isQuestionLabel = (text: string) => QUESTION.test(text.trim());
const endsSomething = (parts: string[]) => parts.some((p) => ENDS_PART.test(p) || ENDS_PHRASE.test(p));
const clearsSomething = (label: string, id: string) => label.split(/[,·•|\n]/).some((p) => CLEAR_VERB.test(p.replace(/^[^\p{L}]+/u, '').trim())) || /\bclear\b/i.test(id);
// Account controls (sign in, add account) touch the phone's accounts, not only app data: write paths only. Reserve and
// book make a booking (a read-only Google Maps run tapped "Reserve a table", a card in a list).
// A control that starts a trip or turn-by-turn guidance (a directions sheet's "Start", "Go", "Navigate"): it takes over
// the phone (guidance, location, sound) and is never tapped read-only; never a tab either.
const TRIP_START = /^(start|go|navigate|begin|start navigation|resume navigation|start route|start trip|start guidance|start driving|start walking)$/i;
// A directions sheet's other actions: never tabs (they are not the app's navigation).
const TRIP_SHEET = /^(directions|get directions|route|routes|add stops?|steps)$/i;
// A sheet's drag handle moves the sheet; it opens nothing, and followed as a route it cost minutes of relaunches.
const HANDLE_LABEL = /^((drag|sheet|bottom sheet|resize) )?handle$|\bdrag handle\b|\bgrabber\b/i;
const HANDLE_ID = /\b(drag|sheet|bottom sheet) handle\b|\bgrabber\b|^handle$/i;
const WRITE = /\b(sign ?in|sign ?up|log ?in|register|create account|add account|switch account|pay|send|transfer|buy|purchase|order|checkout|save|submit|confirm|post|publish|call|dial|withdraw|deposit|book|reserve|subscribe|approve|accept|decline|share|install|update|apply)\b/i;
// Verbs that keep something on the phone or the account (add, pin, favorite, bookmark, follow, edit, rename, move, report,
// invite): "Home, Add" opens an add-a-place flow and "Add to
// Library" saves a guide. They count when a part of the label BEGINS with one ("Add to Library", "Home, Add", "Pin", "Edit list",
// "Report an Incident"), never inside prose: a guide row read "… 20 of our favorite spots …" and a list row "Favorites, 0
// places Edit image …" are navigation.
// Hide / lock / freeze / block / enable / disable / turn on or off change a kept setting or state ("Hide balances", "Lock
// card"): a write too.
const SOFT_WRITE = /^(add|create|set|mark|drop|download|pin|unpin|favou?rite|bookmark|follow|unfollow|edit|rename|move|report|invite|hide|unhide|lock|unlock|freeze|unfreeze|block|unblock|enable|disable|turn (on|off))\b/i;
export const softWrite = (text: string) => text.split(/[,·•|\n]/).some((part) => SOFT_WRITE.test(part.replace(/^[^\p{L}]+/u, '').trim()));
// An id holds no prose: a verb anywhere among its words names the control's action ("MultiTextView-PinButton",
// "ActionRowItemTypeAddToFavorites"); "Address", "Pinned" and "Edited" are other words.
const SOFT_WRITE_ID = /\b(add|set|mark|drop|pin|unpin|favou?rite|bookmark|follow|unfollow|edit|rename|move|report|invite|hide|unhide|lock|unlock|freeze|unfreeze|block|unblock)\b/i;
// The button that COMMITS a form. On a screen that holds a text field, switch or picker, "Done" saves what the form holds:
// on an address details screen it saves the picked address in the app and on the phone's own contact card.
// Never tapped by the crawl (write paths or not: it
// would submit data nobody typed), and never used as the way back.
// "Create" / "Post" / "Send" / "Publish" commit a form the same way (a New Guide form commits with Create).
// A commit verb alone or with a short object ("Save changes", "Update password": DAI Bank's forms listed them as
// "unknown" because only the bare verb was a commit).
const COMMIT = /^(done|finish(ed)?|ok|okay|use this( address| location)?)$|^(set|add|create|save|apply|confirm|update|submit|post|send|publish|change)(\s+[\p{L}\p{N}]+){0,3}$/iu;
export const isCommitLabel = (label: string) => COMMIT.test(label.replace(/ \(\+\d+ similar rows\)$/, '').trim());
const isTextField = (e: ScreenElement) => /EditText|TextField|SecureTextField|TextView$/.test(e.type) && /Edit|Field/.test(e.type);
const isSearch = (e: ScreenElement) => /SearchField/.test(e.type) || /search/i.test(`${e.id ?? ''} ${e.description ?? ''}`);
/** Whether a screen holds a form: a text field (not a search field), a switch / check box or a picker. */
export const isEditorContainer = (container: string | undefined) => !!container && /^(Add|Edit|New|Create)(?=[A-Z_])/.test(container.split('/').pop() ?? '');
export function holdsForm(elements: ScreenElement[]): boolean {
  return elements.some((e) => (isTextField(e) && !isSearch(e)) || e.checkable || e.choice) || isEditorContainer(containerOf(elements));
}
// Installing or buying something on a shared phone is never the crawl's to do, write paths or not: per-tap confirmation, as
// destructive controls. An app can open an App Store product page inside its own window, with
// a "Get" button (id "ProductPageExtension.offerButton[state=get]").
// A whole label (Get, Install, Download, Buy, a free trial), a price, or a store id (offer / purchase / buy button).
const STORE_LABEL = /^(get|install|download|buy|buy now|purchase|redownload|update|try (it )?free|start (a |your )?(free )?trial|free trial|in-app purchases?|restore purchases?)$/i;
const STORE_PRICE = /^([$€£¥₹]\s?\d|\d+([.,]\d+)?\s?[$€£¥₹])/;
// An advertisement, or a link that leaves for another web site: a read-only Google Maps run queued a sponsored card
// ("Make Your Reservations … Visit Site") and opened its "About this ad" sheet. Never tapped, write paths or not.
// Links to another web site are worded many ways ("Website", "check us out online", "Menu link · example.house"): a
// label that is or names a web site, or holds a domain name, leaves the app too. ("Order online" / "shop online" are
// writes already.)
const AD_MARK = /\b(sponsored|promoted|about this ad|why this ad|ad ?choices)\b|^ad\b/i;
const AD_LINK = new RegExp(`${AD_MARK.source}|\\b(visit (the |our )?(site|website|web site)|websites?|web site|(check|find) us( out)? online|menu link|[a-z0-9-]+\\.(?:com|net|org|io|co|app|house|shop|store|site|online|info|biz|us|uk|de|fr|eu)(?:/\\S*)?)\\b`, 'i');
const STORE_LINK = /^((view|open|see|show) (it )?(in|on) (the )?(app store|google play|play store)|app store|google play|play store|(get|download) (it )?(on|from) (the )?(app store|google play|play store)|rate (this app|us)( on the (app store|play store))?)$/i;
const STORE_ID = /\b(offer|purchase|buy|install|download) ?button\b/i;

/** A navigation label without its "(+N similar rows)" suffix, for comparing visits of one screen. */
// Numbers are left out too: live values ("Current Memory Usage: 399091.0 MB", balances) change between reads of one screen.
// The name of a row's accessory image is part of its label on one read and missing on the next: iOS 18 read a table row
// as "GLKit GLKitExplain chevron" first and "GLKit GLKitExplain" after a relaunch, so no route matched and the
// start screen was taken for another one. Trailing accessory names are left out of the comparison.
const ACCESSORY = /(\s+(chevron(\.(right|forward|backward|left|down|up))?|disclosure ?indicator|detail ?button|more ?info|info\.circle|arrow\.right|forward))+$/i;
export const baseLabel = (label: string) => label.replace(/ \(\+\d+ similar rows\)$/, '').replace(ACCESSORY, '').replace(/\d+([.,]\d+)*/g, '#');

// Words that only change what a screen SHOWS, not what the app holds: "Show full number" / "Hide full number", "Hide
// balances" / "Show balances", "Expand" / "Collapse", "See more" / "See less". A label that differs from another only by
// such a word is the same control in another display state.
const DISPLAY_WORDS = /\b(show|shown|hide|hidden|reveal|unhide|unmask|mask|masked|expand|expanded|collapse|collapsed|more|less)\b/gi;
/** A label with its display-state words replaced by one token, so "Show balances" and "Hide balances" compare equal. */
// A value the screen hides is drawn as a run of mask marks ("$••••••" for "$1,000.00"): it counts as the number it stands
// for. After a "Hide balances" toggle the start screen's cards read "Available $••••••", shared too few labels with the
// screen as first read, and was recorded a second time.
export const displayLabel = (label: string) => baseLabel(label).replace(/[•●∙*]{2,}/g, '#').replace(/#[\s#]*#/g, '#').replace(DISPLAY_WORDS, '<display>');
/** A control whose label says it shows or hides content on the screen ("Show full number", "Collapse", "See more"). */
export const isDisplayToggle = (label: string) => /^(show|hide|reveal|unhide|unmask|mask|expand|collapse)\b|^(see|read|view|load|show) (more|less)$/i.test(baseLabel(label).trim());

/** One side of a screen comparison. liveTitle: the title is live content (titleIsLive). */
export interface SimilarSide { title: string; fg: string | null; labels: string[]; container?: string; liveTitle?: boolean;
  /** The labels of its tab bar (bottom navigation), when it has one. */
  tabs?: string[] }

/**
 * Whether a screen's title is live content rather than the screen's name: a name the screen also shows heading a longer
 * text with a number in it (a place name heading "<place> Cloudy, 5°, …"). Such a title changes between reads of the
 * same screen. `texts` = the screen's texts and labels.
 */
export function titleIsLive(title: string, texts: Array<string | null | undefined>): boolean {
  const t = title.trim();
  if (!t || t === '(untitled screen)') return false;
  return texts.some((x) => !!x && x.trim() !== t && x.trim().startsWith(`${t} `) && /\d/.test(x.trim().slice(t.length)));
}

/**
 * A label made only of an element's class name ("HorizontalScrollView", "ViewGroup"): a control with no words and no id.
 * It names nothing a person reads, and says nothing about which screen this is.
 */
export const typeOnlyLabel = (label: string) => /^XCUIElementType[A-Za-z]+$|^[A-Z][a-z0-9]+([A-Z][a-z0-9]*)*(View|Layout|Group)$/.test(label.trim());

/**
 * Whether two visits show the same screen when their structure differs: same title and foreground, and mostly the same
 * navigation labels (Jaccard >= 0.6). iOS tables draw a varying set of cells (UICatalog "Buttons" had 7 similar rows on
 * one visit and 9 on the next), and another phone draws another tree; two different screens with one title ("Details")
 * still differ in what they lead to. An untitled screen is never matched this way.
 */
export function similarScreen(a: SimilarSide, b: SimilarSide): boolean {
  if (a.fg !== b.fg) return false;
  // Different named containers are different screens, however alike their routes (ExperiBank iOS: the mortgage screen was
  // taken for the payment screen; both titled with the app's name).
  if (a.container && b.container && a.container !== b.container) return false;
  // The same title in the same named container is the same screen, however differently its routes were read: a screen
  // that never stops animating is read mid-change, and its routes differ from one read to the next.
  if (a.container && a.container === b.container && a.title === b.title) return true;
  // A control in another display state ("Show full number" → "Hide full number") is the same control.
  const x = new Set(a.labels.map(displayLabel));
  const y = new Set(b.labels.map(displayLabel));
  let both = 0;
  for (const l of x) if (y.has(l)) both++;
  const jaccard = x.size + y.size - both ? both / (x.size + y.size - both) : 1;
  // The same title, the same activity and the same tab bar, with the routes of one mostly among the other's: the same
  // screen read with a route more or less (a card drawn late, a list row more). It was recorded twice ("Welcome, <name>"
  // and "Welcome, <name> (Home)") when one extra route brought the overlap under the bar. Screens whose title is the app's
  // name on every tab still differ in their own routes.
  if (a.title === b.title && a.title !== '(untitled screen)' && a.tabs?.length && b.tabs?.length) {
    const ta = new Set(a.tabs.map(displayLabel)), tb = new Set(b.tabs.map(displayLabel));
    if (ta.size === tb.size && [...ta].every((t) => tb.has(t))) {
      const ox = [...x].filter((l) => !ta.has(l)), oy = new Set([...y].filter((l) => !tb.has(l)));
      const small = Math.min(ox.length, oy.size);
      let shared = 0;
      for (const l of ox) if (oy.has(l)) shared++;
      // At least two own routes in common: one shared control (a bell on every tab page) says nothing.
      if (small >= 2 && shared / small >= 0.8) return true;
    }
  }
  // A title read from the first text drawn can change between visits (UICatalog's start screen read "UICatalog", then
  // "Buttons" after a relaunch): with a sizeable, nearly identical set of routes it is still the same screen.
  // After a relaunch an iOS table can be drawn only in part, so the routes shown are a subset of the full list (14 of 23
  // on UICatalog's start screen, Jaccard 0.61) and its title is the first row drawn: when nearly every route shown belongs
  // to the other screen, and it shows at least half of them, it is that screen.
  const small = Math.min(x.size, y.size), large = Math.max(x.size, y.size);
  const contained = small >= 5 && both / small >= 0.9 && small / large >= 0.5;
  // Two different titles are two screens, however alike their routes: two account screens built from one template
  // ("Checking", "Savings") share nearly every route, and merging them gave the second one the first one's title. Except:
  // - a title that is a live value (numbers or amounts only), or a live name shown next to a live value (a place name
  //   heading a weather chip), on both sides: read again, it differs;
  // - a title read from the first row drawn (an iOS table drawn in part after a relaunch): it is one of the other
  //   screen's route labels, and the routes shown are nearly all the other screen's.
  if (a.title !== b.title) {
    const live = (s: SimilarSide) => !!s.liveTitle || !/\p{L}/u.test(baseLabel(s.title));
    if (live(a) && live(b)) return a.title !== '(untitled screen)' && b.title !== '(untitled screen)' && !!x.size && !!y.size && jaccard >= 0.6;
    const isRowOf = (t: string, labels: string[]) => labels.some((l) => { const s = baseLabel(l); return s === baseLabel(t) || s.startsWith(`${baseLabel(t)} `); });
    return (contained || (x.size >= 3 && y.size >= 3 && jaccard >= 0.8)) && (isRowOf(a.title, b.labels) || isRowOf(b.title, a.labels));
  }
  if (a.title === '(untitled screen)') return false;
  // Nothing to compare (no routes on either) is no evidence: a login screen and the home screen behind it shared a title
  // and had no read-only routes, and would be taken for one screen.
  if (!x.size || !y.size) return false;
  return jaccard >= 0.6;
}

/**
 * Whether the screen shown after a relaunch is the stored start screen, judged by the accessibility ids of its routes
 * (iOS). Ids stay when labels do not: UICatalog's start list, read while it was still being drawn after a relaunch, was
 * titled by its first row ("Buttons") and only 6 of its 16 labels matched the stored 22, so every route behind it was
 * reported unreachable (iOS 16.2). At least 5 of the stored routes' ids, and a third of those on the first
 * screenful, must be on screen. Tabs do not count: a tab bar is on every tab's screen.
 */
export function startShownById(els: ScreenElement[], routes: Array<{ locator?: { using: string; value: string } | null; tab?: boolean; scrollPage?: number }>): boolean {
  const ids = new Set(els.map((e) => e.id).filter((v): v is string => !!v));
  const firstPage = routes.filter((r) => !r.tab && !r.scrollPage && r.locator && /^(accessibility id|id)$/.test(r.locator.using));
  const shown = firstPage.filter((r) => ids.has(r.locator!.value)).length;
  return shown >= 5 && shown * 3 >= firstPage.length;
}

/** Whether an element carries words a person reads (a label of only "▾", "." or "›" is no label). */
export function hasWords(e: ScreenElement): boolean {
  return /[\p{L}\p{N}]/u.test(e.text ?? e.description ?? e.innerText ?? '');
}

/**
 * A screen still loading: a progress bar / activity indicator, or a "Loading…" / "Please wait" text. The crawler keeps
 * reading until it is gone (or its settle limit passes), so a half-drawn screen is never recorded as a screen of its own.
 */
export function isLoading(els: ScreenElement[]): boolean {
  return els.some((e) => /ProgressBar|ActivityIndicator|CircularProgress/i.test(e.type) ||
    /^(loading|please wait|signing in|logging in)\b/i.test((e.text ?? e.description ?? '').trim()));
}

const VIEW_PHRASE = /\b(tap|click|touch|press) (here )?to (view|see|open|show|read)\b|\b(view|see|show) (details|history|all|more|statements?|activity|transactions?)\b/i;

// An amount or a value: a currency amount, or a number with thousands or decimal separators.
const AMOUNT = /[$€£¥₹]\s?\d|\d[\d.,]*\s?[$€£¥₹]|\b\d{1,3}([.,]\d{3})+([.,]\d+)?\b|\b\d+[.,]\d{2}\b/;
/** A tappable container whose own texts are a name (letters) and an amount or value (two parts or more). */
function namesAValue(e: ScreenElement, label: string): boolean {
  if (!label || (e.innerParts?.length ?? 0) < 2) return false;
  const parts = labelParts(e, label);
  return parts.some((p) => /\p{L}{2,}/u.test(p) && !AMOUNT.test(p)) && parts.some((p) => AMOUNT.test(p));
}

// A masked account or card number: "••0954", "**** 1234", "XXXX1234".
const MASKED_NUMBER = /(?:[•●∙·*]{2,}|\b[xX]{3,})\s?\d{2,}/;
/** A route label that shows a value (an amount, a masked number): a card or row that opens what it shows. */
export const looksLikeCardLabel = (label: string) => AMOUNT.test(label) || MASKED_NUMBER.test(label);
/**
 * A tappable card rather than one of the screen's own buttons: its label holds an amount or a masked number, or it has
 * no words of its own and several texts inside ("Checking", "••0954", "Available $1,000.00"). A crawl follows such cards
 * after the screen's buttons and tabs, as list rows: depth-first, the account cards of a home screen used the budget
 * before its Transfer and Bill Pay buttons were reached.
 */
export function cardLike(e: ScreenElement): boolean {
  if (e.inNavigation) return false;
  return looksLikeCardLabel((e.text ?? e.description ?? e.innerText ?? '').trim()) || (!e.text && !e.description && (e.innerParts?.length ?? 0) >= 2);
}

/** Words of a label or id: "logoutButton" → "logout Button", "com.app:id/btn_sign_out" → "btn sign out". */
export function asWords(text: string): string {
  // Only an id's own package prefix ("com.app:id/"), never the text before it: joined with a label, the old pattern (from
  // the start of the string to ":id/") erased the LABEL, so "Delete" with id com.app:id/btn was judged by "btn" alone
  // (a settings row such as "Use Quick Share…" with id android:id/title must be judged by its label).
  return text.replace(/(^|\s)[A-Za-z][\w.]*:id\//g, '$1').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_\-./:]+/g, ' ');
}

// A key of an app's own keypad (a decimal point beside an amount field, a backspace, the digits of a PIN or amount pad):
// tapping it types. With write paths allowed a "Decimal point ." key was tapped on three forms, the amount fields then
// read "0.", and each result was recorded as a screen of its own. The crawl never types, in either mode.
const KEY_LABEL = /^(decimal (point|separator|mark|comma)|backspace|back space|(delete|erase) (last )?(digit|character|number))(\s*[.,⌫←])?$/i;
export const isKeypadKeyLabel = (label: string) => KEY_LABEL.test(label.trim());
const keypadReason = (label: string) => `"${label}" is a key of an on-screen keypad: tapping it types into a field, and the crawl never types`;
/**
 * The digit keys of a keypad drawn by the app: four or more different single digits with a 0 among them, and no larger
 * number beside them (a calendar's days and a pager's page numbers are no keypad). Returns what its keys are labelled.
 */
export function keypadKeys(elements: ScreenElement[]): Set<string> {
  const said = (e: ScreenElement) => (e.text ?? e.description ?? e.innerText ?? '').trim();
  const keys = elements.filter((e) => e.clickable).map(said);
  const digits = new Set(keys.filter((k) => /^\d$/.test(k)));
  if (digits.size < 4 || !digits.has('0') || keys.some((k) => /^[1-9]\d+$/.test(k))) return new Set();
  return new Set(keys.filter((k) => /^(\d|00|000|[.,*#])$/.test(k)));
}

/**
 * Whether a tap typed into a text field: the same fields before and after, one of them holding another text, and the rest
 * of the screen still there. Such a tap made a state of the screen (typed text), not a screen of its own. Returns the
 * field's caption and what it shows now (never a password field's content).
 */
export function typedInto(before: ScreenElement[], after: ScreenElement[]): { field: string; shows: string | null } | null {
  const fields = (els: ScreenElement[]) => els.filter(isTextField);
  const fb = fields(before), fa = fields(after);
  if (!fb.length || fb.length !== fa.length) return null;
  const held = (e: ScreenElement) => e.value ?? e.text ?? '';
  let hit: { b: ScreenElement; a: ScreenElement } | undefined;
  for (let i = 0; i < fa.length; i++) {
    if ((fb[i].id ?? '') !== (fa[i].id ?? '')) return null;
    if (held(fb[i]) !== held(fa[i])) hit ??= { b: fb[i], a: fa[i] };
  }
  if (!hit) return null;
  // Another screen with fields of the same ids is not this screen typed into: what is not a field must still be there.
  const rest = (els: ScreenElement[]) => new Set(els.filter((e) => !isTextField(e)).map((e) => `${e.type}:${e.id ?? ''}:${e.text ?? e.description ?? ''}`));
  const rb = rest(before), ra = rest(after);
  let both = 0;
  for (const k of rb) if (ra.has(k)) both++;
  if (both < Math.max(rb.size, ra.size) * 0.8) return null;
  const field = (hit.a.caption ?? hit.b.caption ?? hit.b.innerText ?? hit.a.description ?? (hit.a.id ?? '').split('/').pop() ?? '').trim().slice(0, 60) || 'a text field';
  return { field, shows: hit.a.password || hit.b.password ? null : maskEmails(held(hit.a)).slice(0, 20) };
}

/** Whether the crawler may tap an element by itself, and why. */
/** "Switch to text input mode", "Switch to selecting a year", "tap to switch back to selecting a day", "Grid view". */
const VIEW_MODE = /\bswitch (?:back )?to\b[^.]*?\b(?:mode|view|input|selecting|calendar|list|grid|layout)\b|^(?:list|grid|calendar|compact|card|map) (?:view|mode|layout)$/i;

export function classifyTap(e: ScreenElement, allowWritePaths = false): { kind: TapClass; reason: string } {
  // Punctuation only ("▾", ".") is no label: such a control's effect cannot be read from the screen.
  const label = hasWords(e) ? (e.text ?? e.description ?? e.innerText ?? '').trim() : '';
  if (e.choice) return { kind: 'choice', reason: 'a drop-down or picker: a test picks its value; the crawl only reads the options, never picks one' };
  if (/EditText|TextField|SecureTextField|SearchField|TextView$/.test(e.type) && /Edit|Field/.test(e.type)) return { kind: 'input', reason: 'a text field: typing is never done without the user' };
  // A checkable control that is not a switch or check box (an Android chip, a toggle button such as "Start" or "Order
  // online") was reported as "a switch or check box", which read as a wrong reason.
  if (e.checkable) {
    return /Switch|CheckBox|Toggle/i.test(e.type)
      ? { kind: 'action', reason: 'a switch or check box changes a setting' }
      : { kind: 'action', reason: 'a control that turns on or off (marked checkable): tapping it can change a setting or start something' };
  }
  if (!e.clickable || !e.enabled) return { kind: 'unknown', reason: 'not tappable' };
  // A sheet's drag handle (by label or id) moves the sheet; it opens nothing.
  if (HANDLE_LABEL.test(label) || HANDLE_ID.test(asWords(e.id ?? '').trim())) return { kind: 'unknown', reason: `"${label || (e.id ?? '').split('/').pop()}" is a sheet's drag handle: it moves the sheet and opens nothing` };
  if (isKeypadKeyLabel(label)) return { kind: 'action', reason: keypadReason(label) };
  // A label made of punctuation only ("—", "•", "…") names nothing; what the control does cannot be read.
  if (!label && /\S/.test(e.text ?? e.description ?? e.innerText ?? '')) return { kind: 'unknown', reason: 'a label of punctuation only: its effect cannot be known from the screen' };
  if (e.toggles) return { kind: 'action', reason: `"${label || (e.id ?? '').split('/').pop() || 'this row'}" holds a switch: tapping the row turns a setting on or off` };
  // The safety words are checked on the label AND the id, split into words: "logoutButton", "btn_delete",
  // "com.app:id/sign_out" are destructive too (ExperiBank iOS names its logout control "logoutButton", which a plain word
  // match would miss).
  // A question's words are left out (it asks, it does not act); its id still counts.
  const acting = isQuestionLabel(label) ? '' : label;
  const actingParts = labelParts(e, acting).filter((p) => !isQuestionLabel(p));
  const said = `${asWords(acting)} ${asWords(e.id ?? '')}`;
  const shown = label || (e.id ?? '').split('/').pop() || '';
  if (DESTRUCTIVE.test(said) || clearsSomething(acting, asWords(e.id ?? '')) || endsSomething(actingParts)) return { kind: 'destructive', reason: `"${shown}" may delete or end something: needs the user’s confirmation each time` };
  if (STORE_LABEL.test(label) || STORE_PRICE.test(label) || STORE_ID.test(asWords(e.id ?? ''))) return { kind: 'destructive', reason: `"${shown}" may install or buy something on the phone: needs the user’s confirmation each time` };
  // A link that opens the app store leaves the app for a store page whose only purpose is to install or buy: Apple Maps'
  // "App Store" row (id ActionRowItemTypeApp) opens the store's notice and product page.
  // Never tapped, write paths or not.
  if (STORE_LINK.test(label)) return { kind: 'action', reason: `"${shown}" opens the app store, outside the app: not mapped` };
  if (AD_LINK.test(maskEmails(label))) return { kind: 'action', reason: `"${shown}" is an advertisement or a link to another web site, outside the app: not mapped` };
  // A control that switches how this screen is shown (a date picker's text-input or year mode, a list/grid view) opens
  // no other screen: followed, each mode was recorded as a screen of its own (one date picker became three).
  if (VIEW_MODE.test(label)) return { kind: 'action', reason: `"${shown}" changes how this screen is shown (another mode of the same screen): not mapped as a screen` };
  if (WRITE.test(said) || TRIP_START.test(label) || softWrite(acting) || actingParts.some((p) => SOFT_WRITE.test(p)) || SOFT_WRITE_ID.test(asWords(e.id ?? ''))) {
    if (!allowWritePaths || !e.clickable || !e.enabled) return { kind: 'action', reason: `"${shown}" may change data (write paths not allowed for this session)` };
    return { kind: 'navigation', reason: `"${shown}" may lead to a write path (allowed for this session; nothing is typed or submitted with data)` };
  }
  // A list row, or a card that shows a name and an amount or value ("Checking ••0954 Available $1,000.00"), opens what it
  // shows: navigation, read-only too. The write, destructive, store and switch checks above come first.
  if (e.row) return { kind: 'navigation', reason: 'a row of a list' };
  if (namesAValue(e, label)) return { kind: 'navigation', reason: `"${shown}" shows a name and a value: a row that opens what it shows` };
  if (e.inNavigation === 'tabs') return { kind: 'navigation', reason: 'a tab or bottom-navigation item' };
  if (e.inNavigation === 'drawer') return { kind: 'navigation', reason: 'a navigation-drawer item' };
  if (e.inNavigation === 'navbar' && (NAV_WORDS.test(label) || /Back/i.test(e.id ?? ''))) return { kind: 'navigation', reason: 'the navigation bar’s back or close' };
  if (e.inList) return { kind: 'navigation', reason: 'a list or table row' };
  if (label && NAV_WORDS.test(label)) return { kind: 'navigation', reason: `"${label}" is a navigation word` };
  // A card that says it opens something to look at (a card reading "Tap to view history") is navigation.
  if (label && VIEW_PHRASE.test(label)) return { kind: 'navigation', reason: `"${label}" says it opens something to view` };
  if (!label) return { kind: 'unknown', reason: 'an icon-only button: its effect cannot be known from the screen' };
  return allowWritePaths
    ? { kind: 'navigation', reason: `"${label}": effect not known; tapped because write paths are allowed for this session` }
    : { kind: 'unknown', reason: `"${label}": a button whose effect is not known; recorded, not tapped (write paths not allowed for this session)` };
}

/**
 * Why a STORED route must not be tapped under today's rules, if so. A resume follows routes an earlier run recorded, maybe
 * under older rules (for example an App Store "Get" button stored as a route): each is checked again
 * from its label and locator before the tap.
 */
export function unsafeStoredRoute(label: string, locatorValue?: string, allowWritePaths = true): string | undefined {
  const id = locatorValue && !locatorValue.startsWith('/') && !locatorValue.startsWith('(') ? locatorValue : '';
  const c = classifyTap({ type: 'Button', text: label, id, clickable: true, enabled: true } as ScreenElement, allowWritePaths);
  // "action" = a write word under a read-only session, or a store link: a route an older run recorded under older rules
  // (such as "Home, Add" or "Pin") is not followed by a read-only resume.
  // A drag handle stored as a route by an older run opens nothing: not followed again either.
  if (c.kind === 'unknown' && /drag handle/.test(c.reason)) return c.reason;
  return c.kind === 'destructive' || c.kind === 'action' || STORE_LINK.test(label.trim()) || AD_LINK.test(maskEmails(label.trim())) ? c.reason : undefined;
}

/** Whether a STORED screen held a form (judged from what the crawl recorded and left untapped there). */
export function storedHoldsForm(notVisited: Array<{ label: string; kind: TapClass; reason: string; locator?: { value: string } }>, container?: string): boolean {
  return isEditorContainer(container) || notVisited.some((n) => (n.kind === 'input' && !/search/i.test(`${n.label} ${n.locator?.value ?? ''}`)) || n.kind === 'choice' || /switch or check box/.test(n.reason));
}

/**
 * Why a STORED screen must not be explored further under today's rules: a system sheet an earlier run mapped as the app's
 * own (such as an App Store product page). Judged from the ids its stored routes carry.
 */
export function storedSystemPicker(locatorValues: Array<string | undefined>, platform: ExplorePlatform): string | undefined {
  return systemPicker(locatorValues.filter((v): v is string => !!v && !v.startsWith('/') && !v.startsWith('(')).map((id) => ({ type: 'Other', id, clickable: true, enabled: true }) as ScreenElement), platform);
}

/** siblings: the other rows of the same list template (collapsed into this one; a menu's rows are followed one by one). */
/** once: the way past a first-launch screen (a welcome, a tour, a notice): an app shows such a screen once, so a test taps it only when it is shown. */
export interface CandidateTap { element: ScreenElement; reason: string; collapsed: number; siblings?: ScreenElement[]; once?: true }

/** What an element says, with spaces evened out and trailing separators dropped: how the words of an advertisement are compared. */
const adWords = (e: ScreenElement): string => (e.text ?? e.description ?? e.innerText ?? '').replace(/\s+/g, ' ').replace(/[\s,;·|-]+$/, '').trim();
/** A label long enough to be told apart from an ordinary control ("Directions", "Menu"): two words and 12 characters. */
const adSpecific = (words: string): boolean => words.length >= 12 && /\S\s+\S/.test(words);

/**
 * The navigation taps of a screen. Rows of one list template are collapsed to the first (the others lead to the same screen type).
 *
 * earlierAds: what the advertisements on the pages of this screen read so far said (the `ads` of the call for the page
 * before). A sponsored card is often taller than the part of it a page shows: once its "Sponsored" mark has scrolled
 * away, its tiles and rows look like ordinary rows, and only their words still tie them to the advertisement.
 */
// A day of a calendar, in any language: a year and a day number in one label ("Tuesday, 1 December 2026",
// "Dienstag, 1. Dezember 2026", "2026年12月1日").
const YEAR_IN_LABEL = /(?<!\d)(19|20)\d{2}(?!\d)/;
const isDayLabel = (t: string) => YEAR_IN_LABEL.test(t) && /(?<!\d)([1-9]|[12]\d|3[01])(?!\d)/.test(t.replace(YEAR_IN_LABEL, ' '));

/**
 * A calendar's month grid, found by its layout, not its words: at least 20 labels that each name a day (a year and a day
 * number) laid out in rows of five or more side by side, three rows at least. A list of dated rows (statements,
 * transactions) has one date per row and is not one. The date picker's other controls (text-entry mode, year list,
 * previous / next month) show the same picker another way: followed, one picker was mapped as three screens on a phone
 * set to German, where the English words for those modes did not match.
 */
export function calendarGrid(elements: ScreenElement[]): Set<ScreenElement> | null {
  const days = elements.filter((e) => e.bounds && isDayLabel((e.text ?? e.description ?? e.innerText ?? '').trim()));
  if (days.length < 20) return null;
  const rows = new Map<number, number>();
  for (const d of days) rows.set(d.bounds![1], (rows.get(d.bounds![1]) ?? 0) + 1);
  return [...rows.values()].filter((n) => n >= 5).length >= 3 ? new Set(days) : null;
}

export function candidateTaps(elements: ScreenElement[], allowWritePaths = false, earlierAds: string[] = []): { taps: CandidateTap[]; unvisited: Array<{ element: ScreenElement; kind: TapClass; reason: string }>; ads: string[] } {
  const taps: CandidateTap[] = [];
  const unvisited: Array<{ element: ScreenElement; kind: TapClass; reason: string }> = [];
  const rowSeen = new Map<string, CandidateTap>();
  const onward = onboardingContinue(elements);
  const form = holdsForm(elements);
  // A screen that says going on IS agreeing ("By continuing you agree to the Terms"): its ways forward agree to something.
  const agreeing = goingOnIsAgreeing(elements);
  const pad = keypadKeys(elements);
  const options = allowWritePaths ? new Set<ScreenElement>() : choiceRows(elements);
  const calendar = calendarGrid(elements);
  for (const e of elements) {
    const said = (e.text ?? e.description ?? e.innerText ?? '').trim();
    const c = pad.size && e.clickable && pad.has(said)
      ? { kind: 'action' as const, reason: keypadReason(said) }
      : calendar && e.clickable && !e.checkable && !calendar.has(e) && !e.inNavigation && !NAV_WORDS.test(said) && classifyTap(e, allowWritePaths).kind === 'navigation'
      ? { kind: 'action' as const, reason: `"${said || (e.id ?? '').split('/').pop() || 'this control'}" on a calendar shows the same date picker another way (month, year or text entry): not mapped as a screen` }
      : calendar && calendar.has(e) && e.clickable
      ? { kind: 'action' as const, reason: `"${said}" is a day of a calendar: picking it changes the date the form holds` }
      : options.has(e)
      ? { kind: 'action' as const, reason: `"${said || (e.id ?? '').split('/').pop() || 'this row'}" is a row of a list of options with one selected: tapping it selects an option and changes a setting (write paths not allowed for this session)` }
      : form && e.clickable && isCommitLabel(said)
      ? { kind: 'action' as const, reason: `"${said}" on a screen with a form saves what the form holds: never tapped by the crawl (it would submit data nobody typed)` }
      : agreeing && e.clickable && ONWARD_RANKS.some(([r, re]) => r > 0 && re.test(said))
      ? { kind: 'action' as const, reason: `"${said}" on a screen that says going on means agreeing: never tapped by the crawl (it would agree for the user)` }
      : e === onward && !allowWritePaths
      ? { kind: 'navigation' as const, reason: `"${(e.text ?? e.description ?? e.innerText ?? '').trim()}" is the only way past a first-launch screen that asks no agreement, sign-in or payment` }
      : classifyTap(e, allowWritePaths);
    if (c.kind !== 'navigation') {
      if (c.kind !== 'unknown' || e.clickable) unvisited.push({ element: e, kind: c.kind, reason: c.reason });
      continue;
    }
    if (e.inList || e.row) {
      const key = rowTemplate(e);
      const seen = rowSeen.get(key);
      if (seen) { seen.collapsed++; (seen.siblings ??= []).push(e); continue; }
      const t: CandidateTap = { element: e, reason: c.reason, collapsed: 0, ...(e === onward ? { once: true as const } : {}) };
      rowSeen.set(key, t);
      taps.push(t);
      continue;
    }
    taps.push({ element: e, reason: c.reason, collapsed: 0, ...(e === onward ? { once: true as const } : {}) });
  }
  // A tap lands on the CENTRE of what it taps. A row or container whose centre lies on a control the crawl must not tap
  // (an "Add" tile inside a favourites row, a Delete button inside a card) would tap that control: such a container is not
  // tapped either. A favourites row with no label of its own can hold "Home, Add" and "Work, Add" tiles.
  const blocked = unvisited.filter((u) => u.element.clickable && u.element.bounds && (u.kind === 'action' || u.kind === 'destructive'));
  const adCards = unvisited.filter((u) => u.element.bounds && AD_MARK.test(u.element.text ?? u.element.description ?? u.element.innerText ?? ''));
  // What the advertisements say: the marked cards of this page, the pages before, and (below) whatever is found to be
  // part of one. A tile of a sponsored carousel reads the same on the page where the card's mark is no longer in view.
  const ads = new Set<string>([...earlierAds, ...elements.filter((e) => AD_MARK.test(e.text ?? e.description ?? e.innerText ?? '')).map(adWords)].filter(Boolean));
  // Rows collapsed under a row that turns out to be part of an advertisement are rows in their own right: the next one
  // takes its place and is judged in turn (an ordinary result below a sponsored one shares its row template).
  const promoted: CandidateTap[] = [];
  const partOfAd = (t: CandidateTap, own: string) => {
    const words = adWords(t.element);
    if (words) ads.add(words);
    unvisited.push({ element: t.element, kind: 'action' as const, reason: `"${own}" is part of an advertisement, outside the app: not mapped` });
    const [next, ...rest] = t.siblings ?? [];
    if (next) promoted.push({ element: next, reason: t.reason, collapsed: rest.length, ...(rest.length ? { siblings: rest } : {}) });
    return false;
  };
  const area = (r: [number, number, number, number]) => (r[2] - r[0]) * (r[3] - r[1]);
  const within = (inner: [number, number, number, number], outer: [number, number, number, number]) => inner[0] >= outer[0] && inner[2] <= outer[2] && inner[1] >= outer[1] && inner[3] <= outer[3];
  const inAdCard = (t: CandidateTap) => {
    const b = t.element.bounds;
    if (!b) return undefined;
    const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
    return adCards.find((u) => u.element !== t.element && area(u.element.bounds!) > area(b) && u.element.bounds![0] <= cx && cx <= u.element.bounds![2] && u.element.bounds![1] <= cy && cy <= u.element.bounds![3]);
  };
  // First what lies in a marked card, so that the words are known whatever the order of the elements.
  for (const t of taps) if (inAdCard(t) && adWords(t.element)) ads.add(adWords(t.element));
  const keep = (t: CandidateTap): boolean => {
    const b = t.element.bounds;
    // The words of an advertisement, said again by a control of their own (a tile of a sponsored carousel, a row under
    // the "Sponsored" mark): part of that advertisement wherever it is drawn. Only words specific enough to be the
    // advertisement's own; a short label such as "Directions" is judged by where it is (below).
    const said = adWords(t.element);
    if (adSpecific(said) && [...ads].some((a) => a.includes(said)) && !inAdCard(t)) return partOfAd(t, (t.element.text ?? t.element.description ?? t.element.innerText ?? '').trim());
    if (!b) return true;
    const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
    // Only a control SMALLER than the container: a control inside it, which takes the tap. A small control drawn inside a
    // larger write control receives its own tap.
    const hit = blocked.find((u) => u.element !== t.element && area(u.element.bounds!) < area(b) && u.element.bounds![0] <= cx && cx <= u.element.bounds![2] && u.element.bounds![1] <= cy && cy <= u.element.bounds![3]);
    // Read-only: a row that HOLDS a write control anywhere is the place that write is made ("Home · Set home": Google
    // Maps' row opened the set-a-place screen although its centre missed the "Set home" button). Not tapped either.
    const inside = !hit && !allowWritePaths
      ? blocked.find((u) => u.element !== t.element && area(u.element.bounds!) < area(b) && u.element.bounds![0] >= b[0] && u.element.bounds![2] <= b[2] && u.element.bounds![1] >= b[1] && u.element.bounds![3] <= b[3])
      : undefined;
    if (inside) {
      const own = (t.element.text ?? t.element.description ?? t.element.innerText ?? t.element.id ?? '').trim();
      const its = (inside.element.text ?? inside.element.description ?? inside.element.innerText ?? '').trim();
      unvisited.push({ element: t.element, kind: inside.kind, reason: `"${own}" holds "${its}", which is not tapped (${inside.reason})` });
      return false;
    }
    // Inside an advertisement's card (a card that says "Sponsored" / "About this ad"): its photo tiles, headline rows and
    // Website / Menu buttons belong to the ad and lead out of the app, write paths or not (a read-only Google Maps run
    // followed an ad's headline row and queued its "Website" button).
    const ad = !hit ? inAdCard(t) : undefined;
    if (ad) return partOfAd(t, (t.element.text ?? t.element.description ?? t.element.innerText ?? t.element.id ?? '').trim());
    if (hit) {
      const own = (t.element.text ?? t.element.description ?? t.element.innerText ?? t.element.id ?? '').trim();
      const its = (hit.element.text ?? hit.element.description ?? hit.element.innerText ?? '').trim();
      unvisited.push({ element: t.element, kind: hit.kind, reason: `"${own}": its centre is on "${its}", which is not tapped (${hit.reason})` });
      return false;
    }
    // A button in a strip of action buttons under a list entry ("Directions · Call · Share"): the strip is not tapped
    // because of the writes it holds, and a button beside those writes is a button, not a row of the list. It is judged
    // by its own words, as the same button is on a screen without a list: read-only, a button whose effect is not known
    // is recorded and not tapped (a "Directions" button in a results list was queued as a row, and one of an
    // advertisement with it).
    if (t.element.inList || t.element.row) {
      const strip = blocked.find((u) => u.element !== t.element && area(u.element.bounds!) > area(b) && within(b, u.element.bounds!) && u.element.bounds![3] - u.element.bounds![1] <= 2 * (b[3] - b[1]));
      const beside = strip && blocked.find((u) => u !== strip && u.element !== t.element && within(u.element.bounds!, strip.element.bounds!) && Math.min(u.element.bounds![3], b[3]) - Math.max(u.element.bounds![1], b[1]) >= (b[3] - b[1]) / 2);
      if (beside) {
        const alone = classifyTap({ ...t.element, inList: false, row: undefined, inNavigation: null }, allowWritePaths);
        if (alone.kind !== 'navigation') {
          unvisited.push({ element: t.element, kind: alone.kind, reason: alone.reason });
          return false;
        }
      }
    }
    return true;
  };
  const kept = taps.filter(keep);
  // (A promoted row can itself be part of the advertisement and promote the next.)
  for (let i = 0; i < promoted.length; i++) if (keep(promoted[i])) kept.push(promoted[i]);
  return { taps: kept, unvisited, ads: [...ads] };
}

// A first-launch screen (a welcome, "What's New", a feature tour, a privacy notice) is passed by its way forward, read-only
// too: Skip / Not now first, then Forward / Next, then Continue / Get started, as long as the tap does not
// consent or agree to anything. Never tapped as the way forward: a control that consents (Agree, Accept, Allow), a
// Forward / Next / Continue on a screen that says going on IS agreeing ("By continuing you agree to the Terms": only a
// Skip there), a Next / Continue on a screen with a text field (it would submit it), and Continue / Get started where the
// screen offers a trial or payment. Two ways forward of the same kind: none (the crawl cannot tell which is meant).
const ONWARD_RANKS: Array<[number, RegExp]> = [
  [0, /^(skip|skip for now|not now|no thanks|no, thanks|maybe later|later)$/i],
  [1, /^(forward|next|next page|[›>→]|go forward)$/i],
  // Not a bare "Start": on a map's directions sheet it starts turn-by-turn navigation (a read-only Google Maps run tapped it).
  [2, /^(continue|get started|let.?s go|start exploring)$/i],
];
const CONSENT_LABEL = /^(i )?(agree|accept|consent|allow)\b|\bi agree\b|^accept( all)?$/i;
const GOING_ON_IS_AGREEING = /\bby (continuing|tapping|clicking|proceeding|using (this|the) app)\b[^.]*\b(agree|accept|consent)/i;
const COMMITS_TO_PAY = /\b(free trial|start (your )?trial|subscri\w*|purchase|payment|pay now|\bbuy\b)/i;
/** The screen's own words (not its controls' words) say that going on means agreeing to something. */
export function goingOnIsAgreeing(elements: ScreenElement[]): boolean {
  const controls = new Set(elements.filter((e) => e.clickable).flatMap((e) => [e.text, e.description, ...e.innerParts]).filter((t): t is string => !!t));
  return GOING_ON_IS_AGREEING.test(elements.filter((e) => !e.clickable && !controls.has(e.text ?? '') && !controls.has(e.description ?? '')).map((e) => `${e.text ?? ''} ${e.description ?? ''}`).join(' '));
}
export function onboardingContinue(elements: ScreenElement[]): ScreenElement | undefined {
  const label = (e: ScreenElement) => (e.text ?? e.description ?? e.innerText ?? '').trim();
  const rankOf = (e: ScreenElement) => ONWARD_RANKS.find(([, re]) => re.test(label(e)))?.[0];
  const onward = elements.filter((e) => e.clickable && e.enabled && rankOf(e) !== undefined && !CONSENT_LABEL.test(label(e)));
  if (!onward.length) return undefined;
  // The screen's own words (not its controls' words: a link "About … & Privacy" is not the screen asking).
  const controls = new Set(elements.filter((e) => e.clickable).flatMap((e) => [e.text, e.description, ...e.innerParts]).filter((t): t is string => !!t));
  const body = elements.filter((e) => !e.clickable && !controls.has(e.text ?? '') && !controls.has(e.description ?? '')).map((e) => `${e.text ?? ''} ${e.description ?? ''}`).join(' ');
  const hasField = elements.some((e) => /EditText|TextField|SecureTextField|SearchField/.test(e.type));
  const allowed = onward.filter((e) => {
    const r = rankOf(e)!;
    if (r === 0) return true; // skipping agrees to nothing
    if (GOING_ON_IS_AGREEING.test(body) || hasField) return false;
    return r === 1 || !COMMITS_TO_PAY.test(body);
  });
  if (!allowed.length) return undefined;
  const best = Math.min(...allowed.map((e) => rankOf(e)!));
  const top = allowed.filter((e) => rankOf(e) === best);
  // One control can be listed twice (a container and the text inside it): the same label counts once.
  const labels = new Set(top.map((e) => label(e).toLowerCase()));
  return labels.size === 1 ? top[0] : undefined;
}

export interface Locator { using: 'id' | 'accessibility id' | 'xpath'; value: string }

/**
 * How to find an element again: resource-id / accessibility identifier, then content-desc (Android's accessibility id),
 * then a text match. Null when nothing stable exists (an icon with no id or label): such an element is not tapped.
 */
/**
 * An Android resource-id as a locator. Appium's "id" strategy finds "<package>:id/<name>" ids (and a bare name, which it
 * prefixes with the app's package), but NOT a bare id an app sets itself: Jetpack Compose with testTagsAsResourceId
 * exposes a testTag as the whole resource-id ("login.username"), and `id=login.username` finds nothing (a crawl that
 * located login fields that way could not log in). Such an id is matched by attribute instead.
 */
export function androidIdLocator(id: string): Locator {
  if (id.includes(':id/')) return { using: 'id', value: id };
  const quoted = id.includes("'") ? `"${id}"` : `'${id}'`;
  return { using: 'xpath', value: `//*[@resource-id=${quoted}]` };
}

/** A stored Android locator in the form that works (maps saved before androidIdLocator held `id=<bare id>`). */
export function usableAndroidLocator<T extends { using: string; value: string }>(l: T): T {
  return l.using === 'id' && !l.value.includes(':id/') ? { ...l, ...androidIdLocator(l.value) } : l;
}

/**
 * A locator for an element whose id looks generated per item (looksGeneratedId): from the words it shows, inside the part
 * of the id that stays ("tx." of "tx.<uuid>"), with as many of its texts as it takes to be the only match on the screen.
 * Null when it shows no words (a row cut by the fold) or its words do not single it out: then the id is all there is.
 */
function generatedIdLocator(e: ScreenElement, platform: ExplorePlatform, all: ScreenElement[]): Locator | null {
  const id = e.id!;
  const at = UUID.test(id) ? id.search(UUID) : id.search(GENERATED_RUN);
  const prefix = /['"]/.test(id.slice(0, at)) ? '' : id.slice(0, at);
  const own = e.text ?? e.description;
  const parts = (own ? [own] : e.innerParts).map((t) => t.trim()).filter((t) => t && !/['"]/.test(t));
  if (!parts.length) return null;
  const head = prefix ? `starts-with(@${platform === 'android' ? 'resource-id' : 'name'},'${prefix}')` : platform === 'android' && e.clickable ? "@clickable='true'" : '';
  const node = !prefix && platform === 'ios' ? e.type : '*';
  const says = (t: string) => (platform === 'android' ? `@text='${t}' or @content-desc='${t}'` : `@label='${t}' or @value='${t}'`);
  const alike = (x: ScreenElement) => x !== e && (prefix ? (x.id ?? '').startsWith(prefix) : platform === 'android' ? x.clickable || !e.clickable : x.type === e.type);
  const shows = (x: ScreenElement, t: string) => (own ? x.text === t || x.description === t : x.innerParts.includes(t));
  for (let k = 1; k <= parts.length; k++) {
    const used = parts.slice(0, k);
    if (all.some((x) => alike(x) && used.every((t) => shows(x, t)))) continue;
    const tests = used.map((t) => (own ? `[${says(t)}]` : `[.//*[${says(t)}]]`)).join('');
    return { using: 'xpath', value: `//${node}${head ? `[${head}]` : ''}${tests}` };
  }
  return null;
}

export function locatorFor(e: ScreenElement, platform: ExplorePlatform, all?: ScreenElement[]): Locator | null {
  const quote = (s: string) => (s.includes("'") ? `"${s}"` : `'${s}'`);
  // A generated id is not there on the next run: the element's words locate it, when they single it out. An id that IS
  // the element's own words (iOS: the name falls back to the label, "Order 1733500000") is not generated: it stays.
  if (e.id && e.id !== e.text && e.id !== e.description && looksGeneratedId(e.id)) { const byWords = generatedIdLocator(e, platform, all ?? [e]); if (byWords) return byWords; }
  // An id several elements share finds the FIRST of them. Apple Maps names every pinned tile "PinnedTile", so a tap on
  // "Nearby Transit" by that id would open the "Home, Add" tile's add-a-place flow. When the element is
  // not the first with its id, its label narrows the match; without a label it gets no locator (it is not tapped).
  const shared = e.id && all ? all.filter((x) => x.id === e.id) : [];
  if (e.id && shared.length > 1 && shared[0] !== e) {
    const word = e.text ?? e.description;
    // A row whose words sit in a child (Android settings rows, Compose / SwiftUI cells): the row with that child text.
    const part = e.innerParts[0];
    if (!word && part && !part.includes("'")) {
      return { using: 'xpath', value: platform === 'android' ? `//*[@resource-id=${quote(e.id)}][.//*[@text='${part}' or @content-desc='${part}']]` : `//*[@name=${quote(e.id)}][.//*[@label='${part}']]` };
    }
    if (!word || word.includes('"')) return null;
    const attr = platform === 'android' ? (e.text ? 'text' : 'content-desc') : 'label';
    const idAttr = platform === 'android' ? 'resource-id' : 'name';
    return { using: 'xpath', value: `//*[@${idAttr}=${quote(e.id)} and @${attr}=${quote(word)}]` };
  }
  if (e.id) return platform === 'android' ? androidIdLocator(e.id) : { using: 'accessibility id', value: e.id };
  if (platform === 'android' && e.description) return { using: 'accessibility id', value: e.description };
  if (e.text && !e.text.includes('"')) return { using: 'xpath', value: platform === 'android' ? `//*[@text=${quote(e.text)}]` : `//*[@label=${quote(e.text)}]` };
  // A container whose words sit in a child (Compose / SwiftUI): the tappable ancestor of that text.
  const firstPart = e.innerParts[0];
  if (platform === 'android' && firstPart && !firstPart.includes("'")) return { using: 'xpath', value: `//*[@clickable='true'][.//*[@text='${firstPart}' or @content-desc='${firstPart}']]` };
  return null;
}

const SUBMIT_LOGIN = /^(sign in|log in|login|sign on|continue|next|submit|go)$/i;
/** Whether a control's label is one a login form is submitted with. */
export const isLoginSubmitLabel = (label: string) => SUBMIT_LOGIN.test(label.trim());
const PASSWORD_WORD = /(^|[^\p{L}\p{N}])(pass ?(word|wort|code|phrase|key|wd)?|passe|passwd|pwd|pin( ?code)?)([^\p{L}\p{N}]|$)/iu;

const SIGN_UP_LABEL = /^(create (an |your |my |a new |new )?account|sign ?up|register|registration|join( now| us)?|new account|get started)$/i;
const LOGIN_LABEL = /^(sign in|log in|login|sign on)$/i;
/**
 * Whether a screen with login-like fields is a sign-up form: it is headed "Create account" / "Sign up" (a text that is
 * no control), or its sign-up control is the main button (the only one, or larger than the log-in control). A login
 * screen's own "Sign up" link is smaller than its log-in button, and stays a login screen.
 */
function isSignUp(elements: ScreenElement[]): boolean {
  const label = (e: ScreenElement) => (e.text ?? e.description ?? '').trim();
  const within = (a: ScreenElement, b: ScreenElement) => !!a.bounds && !!b.bounds && a.bounds[0] >= b.bounds[0] && a.bounds[1] >= b.bounds[1] && a.bounds[2] <= b.bounds[2] && a.bounds[3] <= b.bounds[3];
  // The control a label belongs to: the element itself, or the tappable element around it that holds only this text
  // (Compose and SwiftUI put a button's words in a child).
  const controlOf = (e: ScreenElement) => (e.clickable ? e : elements.find((c) => c.clickable && (c.innerText ?? '').trim() === label(e) && within(e, c)));
  const area = (e: ScreenElement) => (e.bounds ? (e.bounds[2] - e.bounds[0]) * (e.bounds[3] - e.bounds[1]) : 0);
  const largest = (list: ScreenElement[]) => Math.max(0, ...list.map(area));
  const controls = (re: RegExp, not?: RegExp) => elements.filter((e) => re.test(label(e)) && !not?.test(label(e))).map(controlOf).filter((c): c is ScreenElement => !!c);
  const signUps = elements.filter((e) => SIGN_UP_LABEL.test(label(e)));
  const signUpControls = controls(SIGN_UP_LABEL);
  if (signUpControls.length < signUps.length) return true; // a heading
  const logIns = controls(LOGIN_LABEL);
  const generic = controls(SUBMIT_LOGIN, LOGIN_LABEL); // Continue / Next / Submit / Go
  // The sign-up control is the main button: no other submit, or it is the larger one.
  if (signUpControls.length && largest(signUpControls) > largest([...logIns, ...generic])) return true;
  if (signUpControls.length && !logIns.length && !generic.length) return true;
  // "Log in" is only a link next to a larger Continue / Next: the form is not the login.
  return logIns.length > 0 && largest(generic) > largest(logIns);
}

/** A login screen: a password field and a field for the user name. Returns the parts the crawler needs, or null. */
export function loginParts(elements: ScreenElement[]): { user: ScreenElement; password: ScreenElement; submit: ScreenElement | null } | null {
  const fields = elements.filter((e) => /EditText|TextField|SecureTextField/.test(e.type));
  // A password field that shows its text is no longer marked as one: then its id or caption must SAY password or PIN, as
  // a word of its own. A bare "pin" or "pass" inside another word (shipping, typing, passenger) is not a password
  // field, and the test login must never be typed into such a field.
  const saysPassword = (e: ScreenElement) => PASSWORD_WORD.test(`${asWords(e.id ?? '')} ${e.text ?? ''} ${e.description ?? ''} ${e.caption ?? ''}`);
  // Exactly one password field and at most three fields: a sign-up form asks for the password twice or for more
  // (name, e-mail, phone), and the test login must never be typed into one.
  const marked = fields.filter((e) => e.password);
  const passwords = marked.length ? marked : fields.filter(saysPassword);
  if (passwords.length !== 1 || fields.length > 3) return null;
  const password = passwords[0];
  const user = fields.find((e) => e !== password);
  if (!user) return null;
  if (isSignUp(elements)) return null;
  const submit = elements.find((e) => e.clickable && SUBMIT_LOGIN.test((e.text ?? e.description ?? '').trim()))
    ?? elements.find((e) => SUBMIT_LOGIN.test((e.text ?? e.description ?? '').trim())) ?? null;
  return { user, password, submit };
}

/** A short title for a screen: the navigation bar title, else the first prominent text. */
/**
 * A title that tells this screen from others already mapped with the same one: apps that show their own name on every
 * screen (ExperiBank iOS: eight screens all "SeeTestDemoApp") are told apart by the screen's container name (an id ending
 * in View / Screen / Page / Controller, e.g. "makePaymentView"), else by its first route.
 */
/**
 * The control an iOS crawl may use to go back: one whose WHOLE label or id says back / close / cancel / done, never a
 * destructive one and never one the session may not tap, preferring the navigation bar, then the leftmost. iOS has no
 * system back, and "the first nav-bar button" can be Logout on a screen, and tapping it logs the app out. A label that
 * only holds such a word ("Cancel order", "Mark as done", "Feedback") names an action, not the way back. None found →
 * the crawl relaunches instead.
 */
const BACK_LABEL = /^(back|go back|close|cancel|done|dismiss|[<‹])$/i;
const BACK_ID = /^((nav|navigation|bar|top|toolbar|header) )*(back|close|cancel|done|dismiss)( (bar|nav|navigation))?( (button|btn|item|icon|control))?$/i;
/**
 * Whether two screens reached from rows of one list are the SAME KIND of screen (two transactions' detail screens), judged
 * by structure, not by title, and also when they have few routes: same foreground, same named container (or none), a
 * similar number of elements, the same kinds of controls left untapped, and the routes other than the way back mostly
 * shared, at least one of them. A menu's rows open screens with different routes (or only a Back each), so a menu is
 * still a menu. similarScreen asks more (3+ routes, the same title): detail screens of one template differ in title.
 */
/**
 * A route's SHAPE, without the words it shows: a collapsed list is one entry keyed by its row template, an id with its
 * per-row part left out, an xpath with its quoted text left out. Two screens of one template show other rows and other
 * texts (two statements list other merchants) but have the same shapes.
 */
function routeShape(n: { label: string; locator?: { using?: string; value: string } | null; template?: string }): string {
  if (n.template) return `row:${n.template}`;
  const v = n.locator?.value;
  if (!v) return `label:${baseLabel(n.label)}`;
  if (v.startsWith('/') || v.startsWith('(')) return `xpath:${v.replace(/'[^']*'|"[^"]*"/g, "''")}`;
  return `id:${rowIdOf(v)}`;
}

const DATE_WORD = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|q[1-4])\b|(?<![a-z])[\d$€£¥.,:/#%+–-]+(?![a-z])/gi;

/** A title without its dates and numbers, in lower case ("" when nothing else is left). A number joined to a word
 *  ("Menu12", "Level2") is part of a name and stays: those pages are told apart by it. */
function titleKind(title?: string): string {
  return (title ?? '').replace(DATE_WORD, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function sameKindOfScreen(
  a: { title?: string; foreground: string | null; container?: string; elements: number; navigation: Array<{ label: string; locator?: { using?: string; value: string } | null; template?: string }>; notVisited: Array<{ kind: TapClass; label?: string }> },
  b: { title?: string; foreground: string | null; container?: string; elements: number; navigation: Array<{ label: string; locator?: { using?: string; value: string } | null; template?: string }>; notVisited: Array<{ kind: TapClass; label?: string }> },
): boolean {
  if (a.foreground !== b.foreground || (a.container ?? '') !== (b.container ?? '')) return false;
  // A control of unknown effect or one that cannot be tapped (a disabled "Pending" chip on one transaction's detail screen)
  // says nothing about the kind of screen: with write paths allowed it was the only control left untapped on the first
  // row's screen, the second row's had none, and a list of transactions was followed row by row as a menu.
  const kinds = (x: typeof a) => [...new Set(x.notVisited.map((n) => n.kind).filter((k) => k !== 'unknown'))].sort().join(',');
  if (kinds(a) !== kinds(b)) return false;
  // Two screens that list rows of the same template and hold the same other controls (by shape, not by text) are one kind,
  // however many rows each shows: two statements list other transactions (other merchant names, other counts), so their
  // labels and their element counts differ, and every statement and transaction was followed as a menu.
  const forward = (x: typeof a) => x.navigation.filter((n) => !isBackRoute(n.label, n.locator?.value ?? undefined));
  const templates = (x: typeof a) => [...new Set(forward(x).filter((n) => n.template).map((n) => n.template!))].sort().join('\n');
  const ta = templates(a);
  if (ta && ta === templates(b)) {
    const others = (x: typeof a) => [...new Set(forward(x).filter((n) => !n.template).map(routeShape))].sort().join('\n');
    if (others(a) === others(b)) return true;
  }
  if (Math.min(a.elements, b.elements) < Math.max(a.elements, b.elements) * 0.6) return false;
  const routes = (x: typeof a) => new Set(x.navigation.filter((n) => !isBackRoute(n.label, n.locator?.value ?? undefined)).map((n) => baseLabel(n.label)));
  const x = routes(a), y = routes(b);
  // Detail screens often have no route but the way back (a transaction: Back and "Questions about this transaction?"):
  // then the controls left untapped decide, by label. A menu's pages with only a Back hold different controls.
  if (!x.size && !y.size) {
    const left = (s: typeof a) => new Set(s.notVisited.map((n) => baseLabel(n.label ?? '')).filter(Boolean));
    const p = left(a), q = left(b);
    // Nothing on either screen but the way back (a statement, a receipt): the titles decide, once their dates and
    // numbers are left out ("November 2026 statement" / "October 2026 statement"). With nothing to compare, three
    // statements were judged three kinds and the list a menu.
    if (!p.size && !q.size) {
      const ka = titleKind(a.title), kb = titleKind(b.title);
      return !!ka && ka === kb;
    }
    let shared = 0;
    for (const l of p) if (q.has(l)) shared++;
    return shared >= 1 && shared / Math.min(p.size, q.size) >= 0.6;
  }
  let both = 0;
  for (const l of x) if (y.has(l)) both++;
  return both >= 1 && both / Math.min(x.size, y.size) >= 0.6;
}

/** Whether a stored route is a way back (its label or id says back / close / cancel …, as backControl reads them). */
export function isBackRoute(label: string, locatorValue?: string): boolean {
  const id = locatorValue && !locatorValue.startsWith('/') && !locatorValue.startsWith('(') ? locatorValue : '';
  return BACK_LABEL.test(baseLabel(label).trim()) || (!!id && BACK_ID.test(asWords(id).trim()));
}

export function backControl(elements: ScreenElement[], allowWritePaths = false): ScreenElement | undefined {
  const saysBack = (e: ScreenElement) =>
    [e.text, e.description, e.innerText].some((t) => !!t && BACK_LABEL.test(t.trim())) || BACK_ID.test(asWords(e.id ?? '').trim());
  // On a form, "Done" saves it: only Back / Close / Cancel leave a form.
  const form = holdsForm(elements);
  const commits = (e: ScreenElement) => form && isCommitLabel((e.text ?? e.description ?? e.innerText ?? '').trim() || (/done/i.test(e.id ?? '') ? 'done' : ''));
  // Judged as any other tap of this session: nothing destructive, and no write under read-only.
  const allowed = (e: ScreenElement) => { const kind = classifyTap(e, allowWritePaths).kind; return kind !== 'destructive' && kind !== 'action'; };
  const ok = elements.filter((e) => e.clickable && e.enabled && saysBack(e) && !commits(e) && allowed(e));
  const x = (e: ScreenElement) => e.bounds?.[0] ?? Number.MAX_SAFE_INTEGER;
  return ok.sort((a, b) => Number(b.inNavigation === 'navbar') - Number(a.inNavigation === 'navbar') || x(a) - x(b))[0];
}

/** Android packages that show system dialogs over an app (runtime permissions, installs, system alerts). */
export const SYSTEM_DIALOG_PACKAGE = /permissioncontroller|packageinstaller|^android$|^com\.android\.systemui$/;

/**
 * A system permission dialog over the app, and the answer the crawl gives it: the most temporary one ("Only this time" /
 * "Allow Once", which the OS drops when the app closes), else a refusal ("Don't allow"). Never "While using the app" or
 * "Allow always": nothing permanent changes on a shared phone.
 */
export function systemDialogAnswer(elements: ScreenElement[], foreground: string | null, platform: ExplorePlatform): { element: ScreenElement; answer: string } | undefined {
  const isDialog = platform === 'android' ? !!foreground && SYSTEM_DIALOG_PACKAGE.test(foreground) : elements.some((e) => /Alert$/.test(e.type));
  if (!isDialog) return undefined;
  const label = (e: ScreenElement) => (e.text ?? e.description ?? '').trim();
  const buttons = elements.filter((e) => e.clickable && e.enabled && label(e));
  const temporary = buttons.find((e) => /^(only this time|allow once)$/i.test(label(e)));
  const refuse = buttons.find((e) => /^(don.?t allow|deny|not now)$/i.test(label(e)));
  const pick = temporary ?? refuse;
  return pick ? { element: pick, answer: label(pick) } : undefined;
}

/**
 * Android's crash / not-responding dialog ("Maps keeps stopping", "… has stopped", "… isn't responding"). It sits over the
 * app's own window, so the foreground package can still be the app's, and a
 * crawl could record the dialog as a screen. Returns the dialog's text, or undefined.
 */
export function crashDialog(elements: ScreenElement[]): string | undefined {
  return elements.map((e) => (e.text ?? '').trim()).find((t) => /(keeps stopping|has stopped|isn.t responding|stopped working)$/i.test(t));
}

/**
 * An iOS system picker or sheet drawn over the app (photo library, camera, files, contacts, share sheet). iOS runs them out
 * of process but shows them inside the app's window, so the app stays "in front" and their screens were mapped as the
 * app's own. They are recognised by the OS's own
 * element identifiers, never by an app's: Photos (PX/PU class prefixes, photosView_…, PickerOnboarding…) and the camera
 * (Viewfinder, PhotoCapture, CAM…) were seen live; the files, contacts and share-sheet names are the system's class names.
 * Android pickers belong to other packages and are already "another app".
 */
export function systemPicker(elements: ScreenElement[], platform: ExplorePlatform): string | undefined {
  if (platform !== 'ios') return undefined;
  const ids = elements.map((e) => e.id ?? '').filter(Boolean);
  // Two Photos-framework class names, or one of its picker identifiers (one PX… id alone could be an app's own).
  if (ids.filter((i) => /^(PX|PU)[A-Z][A-Za-z]+/.test(i)).length >= 2 || ids.some((i) => /^photosView_|^photos_layout$|^PickerOnboarding|^PHPicker|^_UIRemoteView/.test(i))) return 'photo picker';
  // The iOS 16 picker drawn out of process: a navigation bar titled Photos / Recents / All Photos with a Cancel button.
  const navTitle = elements.find((e) => /NavigationBar/.test(e.type) && /^(Photos|Recents|All Photos)$/.test(e.id ?? e.text ?? ''));
  if (navTitle && elements.some((e) => /^Cancel$/i.test((e.text ?? e.description ?? e.id ?? '').trim()))) return 'photo picker';
  if (ids.some((i) => /^(Viewfinder|PhotoCapture|FrontBackFacingCameraChooser|CAM[A-Z]\w+)$/.test(i))) return 'camera';
  if (ids.some((i) => /^(DOC[A-Z]\w+|UIDocumentBrowser\w*|DocumentPicker\w*)$/.test(i))) return 'files picker';
  if (ids.some((i) => /^(CNContactPicker\w*|CNContactList\w*)$/.test(i))) return 'contacts picker';
  if (ids.some((i) => /^(ActivityListView|UIActivityContentView|ShareSheet\w*)$/.test(i))) return 'share sheet';
  // The App Store's product sheet that apps open in their own window (SKStoreProductViewController): Apple Maps showed it
  // with its own onboarding and a Get button. Its ids carry the extension's name.
  if (ids.some((i) => /^ProductPageExtension\./.test(i))) return 'App Store page';
  return undefined;
}

/** The versionName of an Android package from `dumpsys package <pkg>` output, if any. */
export function versionFromDumpsys(output: string): string | undefined {
  return /versionName=([^\s]+)/.exec(output)?.[1];
}

/** versionName and versionCode of the installed package, from `dumpsys package <id>` (either may be missing). */
export function installedVersion(output: string): { name?: string; code?: string } {
  return { name: versionFromDumpsys(output), code: /versionCode=(\d+)/.exec(output)?.[1] };
}

/** The screen's named container (an id ending in View / Screen / Page / Controller / Fragment), if the app names one. */
export function containerOf(elements: ScreenElement[]): string | undefined {
  return elements.find((e) => e.id && /(View|Screen|Page|Controller|Fragment)$/.test(e.id) && !/(^|[^a-z])(table|collection|scroll|web|image|stack|recycler|list)view$/i.test(e.id))?.id ?? undefined;
}

export function distinctTitle(elements: ScreenElement[], title: string, taken: Set<string>, firstRoute?: string): string {
  if (!taken.has(title)) return title;
  const container = containerOf(elements);
  // A Back / Close / Cancel button says nothing about the screen ("SeeTestDemoApp (Back)" told two screens apart).
  for (const hint of [container, firstRoute].filter((x): x is string => !!x && !/^(back|go back|close|cancel|done|dismiss)$/i.test(x.trim()))) {
    const t = `${title} (${hint.split('/').pop()!.slice(0, 40)})`;
    if (!taken.has(t)) return t;
  }
  for (let n = 2; ; n++) if (!taken.has(`${title} (${n})`)) return `${title} (${n})`;
}

/** A text that is only an e-mail address: the signed-in account shown on a screen, never the screen's name. */
const ONLY_EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/**
 * A screen's title, in this order: the navigation bar's title; a text marked as a heading; the first short text that is
 * not part of a tappable element; and only when the screen has no such text, the first short text of a list row (an iOS
 * table drawn without its navigation bar). The words of a chip, a button or a field are a control's, not the screen's:
 * a chat screen whose top bar shows only a logo was titled after its first suggestion chip ("Check my balances"). Such
 * a screen is untitled here; the map names it after the route that reached it. A text that is only an e-mail address
 * is never a title (an account screen was titled with the signed-in user's address).
 */
export function screenTitle(elements: ScreenElement[]): string {
  // A row's accessory image name is no part of a title ("Controls chevron" on iOS 26).
  const clean = (s: string) => s.replace(ACCESSORY, '').trim() || s;
  const usable = (t: string | null | undefined): t is string => !!t && !ONLY_EMAIL.test(t.trim());
  const nav = elements.find((e) => e.inNavigation === 'navbar' && usable(e.text) && /StaticText|TextView|Title/.test(e.type));
  if (nav?.text) return clean(nav.text);
  const heading = elements.find((e) => e.heading && usable(e.text) && e.text!.length <= 60 && !/EditText|TextField/.test(e.type));
  if (heading?.text) return clean(heading.text);
  const short = (e: ScreenElement) => usable(e.text) && e.text!.length >= 2 && e.text!.length <= 40 && !e.clickable && !/EditText|TextField/.test(e.type);
  const text = elements.find((e) => short(e) && !e.inTappable) ?? elements.find((e) => short(e) && (e.inList || !!e.row));
  return text?.text ? clean(text.text) : '(untitled screen)';
}

// Words that show a control's STATE (what it did), not its content. A label that gains or loses one of them between two
// reads of the same screen means a tap changed the app's data: "Home, Add" became "Home, Main Street 1",
// "Add to Library" became "In Your Library", "Follow" became "Following".
const STATE_WORDS = /\b(add|added|save|saved|pin|pinned|unpin|remove|removed|delete|deleted|follow|following|unfollow|favou?rite|favou?rited|bookmark|bookmarked|subscribe|subscribed|in your library|library|sent|posted|undo|enabled|disabled|selected|done|hide|show|hidden|shown|lock|locked|unlock|unlocked|frozen|blocked)\b/i;
// On / off are a state only as a value of their own ("Wi-Fi, On", "Reminders off"), never inside a phrase: a store button
// "Install on more devices" became "Install" between two visits and must not be taken for a write.
const onOff = (t: string) => t.split(/[,·•|]/).map((x) => x.trim().toLowerCase()).filter((x) => /^(on|off)$/.test(x) || /\s(on|off)$/.test(x)).map((x) => x.split(/\s+/).pop()!);
// A message that appears after a write: a snackbar or toast ("Added to Library · Undo", "Saved").
// The write word must read as a message ("Saved", "Saved to Your Lists", "Message sent"), not as a section heading that
// an expanded view shows ("Saved trips" appeared after "See more" on Google Maps and was taken for a write).
const WROTE_MESSAGE = /\b(undo|added to|removed from|is now following)\b|^(saved|deleted|sent|posted|pinned|subscribed)\s+(to|in|from)\b|\b(saved|deleted|sent|posted|pinned|subscribed)[.!]?$/i;

/**
 * Whether the same screen, read before a route was followed and again after the crawl came back, shows that the app's
 * data changed: a switch that flipped, a control whose label gained or lost a state word, or a message that a write
 * leaves behind. Word lists cannot name every control that writes; this sees the write by its EFFECT, so a read-only
 * run stops repeating it. Content that changes by itself (distances, times, counts) is not a change: numbers are
 * ignored and only state words count. Null when nothing points at a write.
 */
/** What a switch's label names once its state ("On", "Off", "Enabled") is left out: equal for one switch in two states. */
const switchName = (t: string) => t.toLowerCase().replace(new RegExp(STATE_WORDS, 'gi'), ' ').replace(/\b(on|off)\b/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function dataChange(before: ScreenElement[], after: ScreenElement[]): string | null {
  const key = (e: ScreenElement, all: ScreenElement[]) => `${e.id ?? e.type}#${all.filter((x) => (x.id ?? x.type) === (e.id ?? e.type)).indexOf(e)}`;
  const words = (e: ScreenElement) => (e.text ?? e.description ?? e.innerText ?? '').trim();
  const was = new Map(before.map((e) => [key(e, before), e]));
  for (const e of after) {
    const b = was.get(key(e, after));
    if (!b) continue;
    if (b.checkable && e.checkable && b.checked !== undefined && e.checked !== undefined && b.checked !== e.checked) {
      // The same switch only when it says the same thing, state words aside: in a calendar the checked day cell of one
      // month and the cell in its place after "previous month" are two days ("12 December" selected, "12 November" not),
      // and the selection did not move.
      if (switchName(words(b)) !== switchName(words(e))) continue;
      return `the switch "${words(e) || words(b) || e.id || e.type}" turned ${e.checked ? 'on' : 'off'}`;
    }
    const x = baseLabel(words(b)), y = baseLabel(words(e));
    if (!x || !y || x === y || !(b.clickable || e.clickable || e.id)) continue;
    // A control's label is short; a long text is content (a rotating banner: "Shop Cyber Monday deals … 45% off" became
    // "It's Cyber Monday! … save").
    if (words(b).length > 40 || words(e).length > 40) continue;
    // A web address is where a page is, not a control's state ("m.youtube.com" became "m.youtube.com/feed/library").
    const url = (t: string) => /:\/\/|^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(t.trim());
    if (url(words(b)) || url(words(e))) continue;
    // Show ↔ hide, expand ↔ collapse, more ↔ less: what the screen shows, not what the app holds ("Hide balances" became
    // "Show balances", "Show full number" became "Hide full number").
    if (displayLabel(words(b)) === displayLabel(words(e))) continue;
    const gained = [...(y.match(new RegExp(STATE_WORDS, 'gi')) ?? []).map((w) => w.toLowerCase()), ...onOff(y)].sort().join(' ');
    const lost = [...(x.match(new RegExp(STATE_WORDS, 'gi')) ?? []).map((w) => w.toLowerCase()), ...onOff(x)].sort().join(' ');
    if (gained === lost) continue;
    // The same control in another state, not another row that moved into its place (a list of live places reorders):
    // the two labels share a word besides the state words, or both are nothing but state words ("Follow" / "Following").
    const rest = (t: string) => new Set(t.toLowerCase().replace(new RegExp(STATE_WORDS, 'gi'), ' ').replace(/\b(on|off)\b/g, ' ').split(/[^\p{L}]+/u).filter((w) => w.length > 2 && !/^(the|and|for|your|you|with|from|this|that)$/.test(w)));
    const rx = rest(x), ry = rest(y);
    if ((rx.size || ry.size) && ![...rx].some((w) => ry.has(w))) continue;
    return `"${words(b).slice(0, 60)}" became "${words(e).slice(0, 60)}"`;
  }
  // A selected mark that moved from one row of a list of options to another: the tap chose another option. Rows that
  // are in both reads, one above the other (a strip of tabs or chips side by side shows another view, not another setting).
  const optionKey = (e: ScreenElement) => `${e.id ?? e.type}|${words(e)}`;
  const optionRows = (els: ScreenElement[]) => els.filter((e) => e.clickable && !e.inNavigation && !e.checkable && (e.inList || !!e.row) && words(e));
  const rowsBefore = new Map(optionRows(before).map((e) => [optionKey(e), e])), rowsAfter = new Map(optionRows(after).map((e) => [optionKey(e), e]));
  const gained = [...rowsAfter].find(([k, e]) => e.selected && rowsBefore.has(k) && !rowsBefore.get(k)!.selected);
  const lost = [...rowsBefore].find(([k, e]) => e.selected && rowsAfter.has(k) && !rowsAfter.get(k)!.selected);
  if (gained && lost && gained[1].bounds?.[1] !== rowsAfter.get(lost[0])!.bounds?.[1]) {
    return `the selection moved from "${words(lost[1]).slice(0, 60)}" to "${words(gained[1]).slice(0, 60)}"`;
  }
  const had = new Set(before.map(words));
  const message = after.find((e) => { const t = words(e); return t && !had.has(t) && t.length <= 80 && WROTE_MESSAGE.test(t); });
  return message ? `the app showed "${words(message).slice(0, 60)}"` : null;
}

/**
 * Where to swipe to scroll a screen: the largest scrolling container (a list, a table, a scroll view) that is at least a
 * third of the screen tall, else null (the screen does not scroll). Swipes start and end inside it, away from its edges.
 */
export function scrollArea(elements: ScreenElement[]): [number, number, number, number] | null {
  const screen = elements.reduce((h, e) => Math.max(h, e.bounds?.[3] ?? 0), 0);
  const boxes = elements.filter((e) => e.scrollable && e.bounds).map((e) => e.bounds!).filter((b) => b[3] - b[1] >= screen / 3);
  if (!boxes.length) return null;
  return boxes.reduce((a, b) => ((b[2] - b[0]) * (b[3] - b[1]) > (a[2] - a[0]) * (a[3] - a[1]) ? b : a));
}

/** The template key of a list row: rows with the same key are one template (collapsed together). */
export const rowTemplate = (e: ScreenElement) => e.row ?? `${e.path}:${e.id ?? ''}`;

/**
 * The web address the screen shows, as a host: a browser's address bar (Chrome's url_bar, Safari's URL field, any field or
 * text whose id says url / address / location bar). Null for a native screen. An in-app web view without an address bar
 * shows none, so the domain limit does not apply there.
 */
export function pageHost(elements: ScreenElement[]): string | null {
  const bar = elements.find((e) => /url_?bar|url_?field|address_?bar|location_?bar|omnibox|search_box_text|^URL$/i.test(e.id ?? '') && (e.text ?? e.description));
  const raw = (bar?.text ?? bar?.description ?? '').trim();
  if (!raw || /\s/.test(raw)) return null;
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/:?#\s]+)/i.exec(raw);
  const host = m?.[1]?.toLowerCase() ?? '';
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}

/**
 * The site a host belongs to: its last two labels, or three under a two-letter country code with a generic second level
 * (shop.example.co.uk → example.co.uk). The default allowed domain when the user names none.
 */
export function siteOf(host: string): string {
  const parts = host.toLowerCase().replace(/^www\./, '').split('.');
  const n = parts.length >= 3 && /^(co|com|org|net|gov|ac|edu)$/.test(parts[parts.length - 2]) && parts[parts.length - 1].length === 2 ? 3 : 2;
  return parts.slice(-n).join('.');
}

/** Whether a host lies inside the allowed domains: the domain itself or any of its subdomains. "*" allows every site. */
export function hostAllowed(host: string, domains: string[]): boolean {
  const h = host.toLowerCase().replace(/^www\./, '');
  return domains.some((d) => { const x = d.toLowerCase().replace(/^\*\.?/, '').replace(/^www\./, ''); return d === '*' || h === x || h.endsWith(`.${x}`); });
}
