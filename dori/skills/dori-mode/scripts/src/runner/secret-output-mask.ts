import { SECRET_NAME } from "../redact.ts";

const MASK = Buffer.from("***");
/** Shortest value masked where it is printed exactly as stored. */
const MIN_EXACT = 4;
/** Shortest line or JSON string masked on its own: shorter ones (`"type": "x",`, a region) are ordinary words. */
const MIN_PART = 16;
/** Shortest run of key characters masked when a key is printed in part or broken at other places. */
const KEY_RUN = 12;
/** Shortest line of a PEM body masked on its own; its last line is often shorter than a run. */
const MIN_PEM_LINE = 8;
/** The RSA algorithm identifier in base64: every RSA key holds it, public ones too. */
const PUBLIC_KEY_RUN = "ANBgkqhkiG9w0BAQEFAA";
const PEM = /-----BEGIN [A-Z0-9 ]+-----([\s\S]*?)(?:-----END [A-Z0-9 ]+-----|$)/g;
/** Where a value breaks into lines, as line breaks or as their escapes. */
const LINE_BREAK = /(?:\r?\n|\\+[nr])+/;
/** A line that is nothing but base64 or hex, such as a wrapped keystore or an encoded key. */
const KEY_LINE = /^[A-Za-z0-9+/]{40,}={0,2}$/;

const isSpace = (code: number): boolean => code === 0x20 || (code >= 0x09 && code <= 0x0d);

/**
 * Reads bytes as the characters they stand for, whatever the spacing and escaping: whitespace and escaped line breaks
 * and tabs are left out, and `\"`, `\\\"` and `\u0022` are all `"`. Each character is reported with the offsets it spans.
 */
class Unescaper {
  /** Offset of the first backslash of an escape still being read. */
  escape: number | undefined;
  #hex: string | undefined;
  readonly #emit: (byte: number, start: number, end: number) => void;

  constructor(emit: (byte: number, start: number, end: number) => void) { this.#emit = emit; }

  push(byte: number, at: number): void {
    if (this.#hex !== undefined && this.escape !== undefined) {
      if (/[0-9a-f]/i.test(String.fromCharCode(byte))) {
        this.#hex += String.fromCharCode(byte);
        if (this.#hex.length < 4) return;
        const code = Number.parseInt(this.#hex, 16);
        if (!isSpace(code)) for (const part of Buffer.from(String.fromCharCode(code))) this.#emit(part, this.escape, at + 1);
        this.#hex = this.escape = undefined;
        return;
      }
      this.flush(at);
    }
    if (byte === 0x5c) { this.escape ??= at; return; }
    if (this.escape !== undefined && byte === 0x75) { this.#hex = ""; return; }
    const lineOrTab = this.escape !== undefined && (byte === 0x6e || byte === 0x72 || byte === 0x74);
    if (!lineOrTab && !isSpace(byte)) this.#emit(byte, this.escape ?? at, at + 1);
    this.escape = undefined;
  }

  /** Report an unfinished `\u` escape as the characters it is written with. */
  flush(end: number): void {
    if (this.#hex !== undefined && this.escape !== undefined) {
      for (const part of Buffer.from(`u${this.#hex}`)) this.#emit(part, this.escape, end);
    }
    this.#hex = this.escape = undefined;
  }
}

const unescaped = (text: string): string => {
  const bytes: number[] = [];
  const reader = new Unescaper((byte) => { bytes.push(byte); });
  const source = Buffer.from(text);
  source.forEach((byte, at) => { reader.push(byte, at); });
  reader.flush(source.length);
  return Buffer.from(bytes).toString();
};

/**
 * Aho-Corasick automaton: finds every pattern in one pass and knows how much of the input may still become a match. A
 * reader starts at state 0 and steps it with each byte.
 */
class Matcher {
  readonly #next: Map<number, number>[] = [new Map()];
  readonly #fail: number[] = [0];
  readonly #depth: number[] = [0];
  /** Length of the longest pattern that ends at each state, 0 for none. */
  readonly #match: number[] = [0];

  constructor(patterns: Iterable<string>) {
    for (const pattern of patterns) {
      let state = 0;
      for (const byte of Buffer.from(pattern)) {
        let to = this.#next[state]?.get(byte);
        if (to === undefined) {
          to = this.#next.push(new Map()) - 1;
          this.#next[state]?.set(byte, to);
          this.#depth.push((this.#depth[state] ?? 0) + 1);
          this.#fail.push(0);
          this.#match.push(0);
        }
        state = to;
      }
      this.#match[state] = this.#depth[state] ?? 0;
    }
    // Breadth first, so a state's shorter suffixes are finished before it; the queue grows while it is walked.
    const queue = [0];
    for (const state of queue) {
      for (const [byte, to] of this.#next[state] ?? []) {
        const fail = state === 0 ? 0 : this.step(this.#fail[state] ?? 0, byte);
        this.#fail[to] = fail;
        this.#match[to] ||= this.#match[fail] ?? 0;
        queue.push(to);
      }
    }
  }

  step(from: number, byte: number): number {
    for (let state = from; ; state = this.#fail[state] ?? 0) {
      const to = this.#next[state]?.get(byte);
      if (to !== undefined || state === 0) return to ?? 0;
    }
  }

  /** Length of the longest pattern that ends at `state`, 0 for none. */
  matched(state: number): number { return this.#match[state] ?? 0; }

  /** How many of the last bytes a pattern may still begin with. */
  open(state: number): number { return this.#depth[state] ?? 0; }
}

const keyRuns = (key: string): string[] => Array
  .from({ length: Math.max(0, key.length - KEY_RUN + 1) }, (_, at) => key.slice(at, at + KEY_RUN))
  .filter((run) => !PUBLIC_KEY_RUN.includes(run) && new Set(run).size > 1);

const parseJson = (text: string): unknown => {
  if (!/^\s*[{["]/.test(text)) return undefined;
  try { return JSON.parse(text); } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

type Patterns = { readonly exact: Set<string>; readonly loose: Set<string> };

/** The patterns of `value`: the whole of it, any run of a key body, and each JSON string or line it is made of. */
const addValue = (value: string, patterns: Patterns): void => {
  const addPart = (text: string, least: number): void => {
    const part = unescaped(text);
    if (part.length >= least) patterns.loose.add(part);
  };
  const addKey = (text: string): void => { for (const run of keyRuns(unescaped(text))) patterns.loose.add(run); };
  addPart(value, MIN_PART);
  const json = parseJson(value);
  if (json !== undefined) { addJson(json, "", patterns); return; }
  const rest = value.replace(PEM, (_block, body: string) => {
    addKey(body);
    for (const line of body.split(LINE_BREAK)) addPart(line, MIN_PEM_LINE);
    return "\n";
  });
  for (const line of rest.split(LINE_BREAK)) {
    addPart(line, MIN_PART);
    if (KEY_LINE.test(line.trim())) addKey(line);
  }
};

const addJson = (node: unknown, name: string, patterns: Patterns): void => {
  if (typeof node === "string") {
    if (SECRET_NAME.test(name) && node.length >= MIN_EXACT) patterns.exact.add(node);
    addValue(node, patterns);
  } else if (Array.isArray(node)) {
    for (const item of node) addJson(item, name, patterns);
  } else if (typeof node === "object" && node !== null) {
    for (const [key, item] of Object.entries(node)) addJson(item, key, patterns);
  }
};

/**
 * Masks secret values in a stream of output, however it is cut into chunks. A value is found exactly as stored, and a
 * long one also with other spacing, line breaks or backslash escapes, or by one of its parts (see addValue). Other bytes
 * pass through unchanged, and only bytes that may still turn out to begin a secret wait for the next chunk.
 */
export const secretOutputMask = (
  values: Iterable<string>,
): ((source: AsyncIterable<Uint8Array>) => AsyncGenerator<Buffer>) => {
  const patterns: Patterns = { exact: new Set(), loose: new Set() };
  for (const value of values) {
    if (value.length >= MIN_EXACT) patterns.exact.add(value);
    addValue(value, patterns);
  }
  const exact = new Matcher(patterns.exact);
  const loose = new Matcher(patterns.loose);
  return async function* (source) {
    let exactState = 0;
    let looseState = 0;
    /** Bytes not yet passed on; `base` is the offset of the first one in the stream. */
    let held = Buffer.alloc(0);
    let base = 0;
    /** Offsets where the latest characters the loose matcher read begin. */
    let starts: number[] = [];
    /** Stretches to mask, in order and apart from each other. */
    let spans: { start: number; end: number }[] = [];
    const found = (start: number, end: number): void => {
      let from = start;
      let to = end;
      for (let last = spans.at(-1); last && last.end > from; last = spans.at(-1)) {
        from = Math.min(from, last.start);
        to = Math.max(to, last.end);
        spans.pop();
      }
      spans.push({ start: from, end: to });
    };
    const reader = new Unescaper((byte, start, end) => {
      starts.push(start);
      looseState = loose.step(looseState, byte);
      const length = loose.matched(looseState);
      if (length) found(starts[starts.length - length] ?? start, end);
    });
    /** Pass on everything before `limit`, except from a stretch that reaches past it and may still grow. */
    const release = function* (limit: number): Generator<Buffer> {
      let cursor = base;
      let to = limit;
      const open: typeof spans = [];
      for (const span of spans) {
        if (span.end > limit) { to = Math.min(to, span.start); open.push(span); continue; }
        if (span.start > cursor) yield held.subarray(cursor - base, span.start - base);
        yield MASK;
        cursor = span.end;
      }
      if (to > cursor) yield held.subarray(cursor - base, to - base);
      spans = open;
      held = held.subarray(Math.max(to, cursor) - base);
      base = Math.max(to, cursor);
    };
    for await (const chunk of source) {
      const from = base + held.length;
      held = Buffer.concat([held, chunk]);
      chunk.forEach((byte, index) => {
        const at = from + index;
        exactState = exact.step(exactState, byte);
        const length = exact.matched(exactState);
        if (length) found(at + 1 - length, at + 1);
        reader.push(byte, at);
      });
      starts = starts.slice(starts.length - loose.open(looseState));
      const end = base + held.length;
      yield* release(Math.min(end - exact.open(exactState), starts[0] ?? end, reader.escape ?? end));
    }
    const end = base + held.length;
    reader.flush(end);
    yield* release(end);
  };
};
