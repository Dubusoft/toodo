/** A thrown value as text: an Error's message, anything else as String() renders it. */
export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Whitespace runs collapsed to one space and trimmed, then clipped to `max` characters when given. */
export const oneLine = (text: string, max?: number): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return max === undefined ? flat : flat.slice(0, max);
};

/** `text` single-quoted for a POSIX shell, each embedded `'` written as `'\''`. */
export const shellQuote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** A `\uXXXX` surrogate pair, or a single `\uXXXX`, whose backslash is not itself escaped. */
const UNICODE_ESCAPE = /(?<!\\)\\u(d[89ab][0-9a-f]{2})\\u(d[c-f][0-9a-f]{2})|(?<!\\)\\u([0-9a-f]{4})/gi;

/**
 * `text` with each literal `\uXXXX` escape of a non-ASCII character (a surrogate pair as one character) turned into that
 * character. A shell word quoted with a JSON encoder that escapes non-ASCII, such as Python's `json.dumps`, reaches argv
 * with these six characters in place of each letter. ASCII escapes and lone surrogates keep their text as written.
 */
export const realUnicode = (text: string): string => {
  if (!text.includes("\\u")) return text;
  return text.replace(UNICODE_ESCAPE, (escape, high?: string, low?: string, single?: string) => {
    if (high && low) return String.fromCharCode(parseInt(high, 16), parseInt(low, 16));
    const code = parseInt(single as string, 16);
    return code < 0x80 || (code >= 0xd800 && code <= 0xdfff) ? escape : String.fromCharCode(code);
  });
};

/** A thrown value as one line of at most `max` characters, for a log or status line. */
export const errLine = (e: unknown, max = 200): string => oneLine(errText(e), max);
