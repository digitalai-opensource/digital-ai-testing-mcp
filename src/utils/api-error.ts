/**
 * Pull a human-readable message out of a Digital.ai error response body.
 *
 * Bodies vary by endpoint: `{ message }`, `{ status, code, data: "text" }`, `{ data: { message } }`,
 * `{ error }`, `[ { message } ]` validation lists, a bare string, an HTML page, or — for
 * `responseType: 'arraybuffer'` downloads — a Buffer. Interpolating an object directly produced
 * "Digital.ai API Error [403]: [object Object]" and lost the platform's real reason, so every
 * candidate goes through `describe()`, which only ever returns a string.
 */
const MAX_DETAIL_CHARS = 300;

const MESSAGE_FIELDS = ['message', 'error', 'errorMessage', 'description', 'detail', 'data'] as const;

// Android installer codes come last in a long chain of "Failed to install application - …" prefixes; the reason (and,
// for INSTALL_FAILED_OLDER_SDK, the two SDK numbers callers parse) was cut off by the length cap.
const INSTALLER_CODE_RE = /INSTALL_(?:FAILED|PARSE_FAILED)_[A-Z_]+/;

function truncate(s: string): string {
  if (s.length <= MAX_DETAIL_CHARS) return s;
  const code = INSTALLER_CODE_RE.exec(s);
  if (code && code.index + 120 > MAX_DETAIL_CHARS) {
    const head = s.slice(0, Math.max(0, MAX_DETAIL_CHARS - 200)).trimEnd();
    const tail = s.slice(code.index, code.index + 200);
    return `${head} … ${tail}${code.index + 200 < s.length ? '…' : ''}`;
  }
  return `${s.slice(0, MAX_DETAIL_CHARS)}…`;
}

function isBinary(value: unknown): value is ArrayBuffer | ArrayBufferView {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

/** Decode a binary body as UTF-8 and try to read it as JSON, so download errors get the same treatment. */
function decodeBinary(value: ArrayBuffer | ArrayBufferView): unknown {
  const bytes = value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  // Cap the decode — a multi-MB binary body is never an error message.
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 4096));
  if (/[\u0000�]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function describe(value: unknown, depth = 0): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    // An HTML error page carries no useful detail and would flood the message.
    if (/^<(!doctype|html)/i.test(trimmed)) return undefined;
    return truncate(trimmed);
  }
  // Primitives in an envelope (`error: true`, `code: 403`) are flags, not messages.
  if (typeof value !== 'object' || depth > 2) return undefined;
  if (isBinary(value)) return describe(decodeBinary(value), depth);

  if (Array.isArray(value)) {
    // Validation-error lists: `[ { field, message }, … ]` — join the messages; undefined when none yields one.
    const messages = value.map((item) => describe(item, depth + 1)).filter((m): m is string => !!m);
    return messages.length ? truncate(messages.join('; ')) : undefined;
  }

  const obj = value as Record<string, unknown>;
  for (const field of MESSAGE_FIELDS) {
    const found = describe(obj[field], depth + 1);
    if (found) return found;
  }
  try {
    const json = JSON.stringify(value);
    return json && json !== '{}' ? truncate(json) : undefined;
  } catch {
    return undefined;
  }
}

/** Best message for an axios error: the response body first, then axios's own message. */
export function extractApiErrorMessage(body: unknown, fallback?: string): string {
  return describe(body) ?? describe(fallback) ?? 'Unknown error';
}
