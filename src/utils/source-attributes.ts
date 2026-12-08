/**
 * Element attributes read from an Android page source. Pure: in the XML, out the nodes by their bounds.
 *
 * Why: on an Appium Grid session every command takes about a second and the commands of a session run one after the
 * other, so the seven attribute reads of ONE element use up a find's whole attribute budget, while the page source of
 * the whole screen is one command. A find there reads the page source once and each match's bounds, and takes the rest
 * of the match's attributes from the source node with those bounds.
 */
import { decodeXmlValue } from './app-exploration.js';

export interface SourceNode {
  className: string | null;
  resourceId: string | null;
  contentDesc: string | null;
  text: string | null;
  bounds: string;
  clickable: boolean | null;
  enabled: boolean | null;
}

const flag = (v: string | null): boolean | null => (v === 'true' ? true : v === 'false' ? false : null);

/** Every node of an Android page source that has bounds, grouped by the bounds text ("[x1,y1][x2,y2]"). */
export function androidNodesByBounds(xml: string): Map<string, SourceNode[]> {
  const out = new Map<string, SourceNode[]>();
  const tagRe = /<([\w.$]+)((?:\s[^<>]*?)?)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(xml)) !== null) {
    const [, tag, attrs] = m;
    if (tag === 'hierarchy' || !attrs) continue;
    const read = (name: string): string | null => {
      const a = new RegExp(`\\s${name}="([^"]*)"`).exec(attrs);
      return a ? decodeXmlValue(a[1]) : null;
    };
    const bounds = read('bounds');
    if (!bounds) continue;
    const node: SourceNode = {
      className: read('class') ?? tag, resourceId: read('resource-id') || null, contentDesc: read('content-desc') || null,
      text: read('text') || null, bounds, clickable: flag(read('clickable')), enabled: flag(read('enabled')),
    };
    out.set(bounds, [...(out.get(bounds) ?? []), node]);
  }
  return out;
}

/** The attributes that can tell two nodes with the same bounds apart, in the order they are read from the element. */
const TELLING = ['class', 'resource-id', 'text', 'content-desc', 'clickable', 'enabled'] as const;
export type TellingAttribute = (typeof TELLING)[number];
const valueOf = (n: SourceNode, a: TellingAttribute): string | null =>
  a === 'class' ? n.className : a === 'resource-id' ? n.resourceId : a === 'text' ? n.text : a === 'content-desc' ? n.contentDesc
    : a === 'clickable' ? (n.clickable == null ? null : String(n.clickable)) : n.enabled == null ? null : String(n.enabled);
const same = (a: SourceNode, b: SourceNode) => TELLING.every((k) => valueOf(a, k) === valueOf(b, k));

/**
 * The source node of an element, from what was read of the element itself: its bounds, and as many further attributes
 * (`known`, by attribute name; an empty value counts as none) as it takes to tell the nodes with those bounds apart.
 * Returns the node; or `{ read }` = the attribute to read from the element next (nested containers often share their
 * bounds, and the class or the id settles it); or `undefined` = no node has those bounds, or none fits what was read
 * (the screen moved on since the source was read): the caller then reads the element's attributes one by one.
 */
export function sourceNodeFor(nodes: Map<string, SourceNode[]>, bounds: string | null, known: Partial<Record<TellingAttribute, string | null>> = {}): SourceNode | { read: TellingAttribute } | undefined {
  const fits = (n: SourceNode) => TELLING.every((k) => !(k in known) || valueOf(n, k) === (known[k] || null));
  const at = (bounds ? nodes.get(bounds) ?? [] : []).filter(fits);
  if (!at.length) return undefined;
  if (at.every((n) => same(n, at[0]))) return at[0];
  const next = TELLING.find((k) => !(k in known) && at.some((n) => valueOf(n, k) !== valueOf(at[0], k)));
  return next ? { read: next } : undefined;
}
