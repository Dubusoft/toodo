// How a stored secret value is recognized in text that prints it in another shape. The masks of outbound text
// (redact.ts) and of `dori secret exec` output (runner/secret-output-mask.ts) both search with this.

/** Names whose values are credentials: a name ending in one of these words, or containing WEBHOOK/CREDENTIAL. */
export const SECRET_NAME = /(?:TOKEN|SECRET|KEY|COOKIE|PASSWORD|PASSWD)$|WEBHOOK|CREDENTIAL/i;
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
/** A line that is nothing but base64 or hex, such as a wrapped keystore or an encoded key; not a long file path. */
const KEY_LINE = /^(?!\/\w+\/\w+\/)[A-Za-z0-9+/]{40,}={0,2}$/;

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

export type PatternOptions = {
  /** Shortest value masked where it is printed exactly as stored. */
  readonly minExact: number;
  /** Mask each long string of a JSON value on its own, also one under an ordinary name (a URL, an email address). */
  readonly jsonStrings: boolean;
};

/** What to search text for: `exact` as written, `loose` whatever the spacing and escaping. */
export class SecretPatterns {
  readonly #exact = new Set<string>();
  readonly #loose = new Set<string>();
  readonly #options: PatternOptions;

  constructor(options: PatternOptions) { this.#options = options; }

  addExact(text: string): void { if (text.length >= this.#options.minExact) this.#exact.add(text); }

  /** Match `text` with any spacing and escaping when it has at least `least` characters without them. */
  addLoose(text: string, least: number): void {
    const part = unescaped(text);
    if (part.length >= least) this.#loose.add(part);
  }

  /** The patterns of `value`: the whole of it, any run of a key body, and each JSON string or line it is made of. */
  addValue(value: string): void { this.#addText(value, true); }

  matcher(): SecretMatcher { return { exact: new Matcher(this.#exact), loose: new Matcher(this.#loose) }; }

  /** The key bodies in `value`, and with `parts` also the whole of it and each of its long lines. */
  #addText(value: string, parts: boolean): void {
    if (parts) this.addLoose(value, MIN_PART);
    const json = parseJson(value);
    if (json !== undefined) { this.#addJson(json, ""); return; }
    const rest = value.replace(PEM, (_block, body: string) => {
      this.#addKey(body);
      for (const line of body.split(LINE_BREAK)) this.addLoose(line, MIN_PEM_LINE);
      return "\n";
    });
    for (const line of rest.split(LINE_BREAK)) {
      if (parts) this.addLoose(line, MIN_PART);
      if (KEY_LINE.test(line.trim())) this.#addKey(line);
    }
  }

  #addKey(text: string): void { for (const run of keyRuns(unescaped(text))) this.#loose.add(run); }

  #addJson(node: unknown, name: string): void {
    if (typeof node === "string") {
      const credential = SECRET_NAME.test(name);
      if (credential) this.addExact(node);
      this.#addText(node, credential || this.#options.jsonStrings);
    } else if (Array.isArray(node)) {
      for (const item of node) this.#addJson(item, name);
    } else if (typeof node === "object" && node !== null) {
      for (const [key, item] of Object.entries(node)) this.#addJson(item, key);
    }
  }
}

export type SecretMatcher = { readonly exact: Matcher; readonly loose: Matcher };

export type Span = { readonly start: number; readonly end: number };

/** Finds the stretches of a byte stream that show a secret. */
export class SecretScan {
  /** Stretches to mask, in order and apart from each other. */
  spans: Span[] = [];
  #exactState = 0;
  #looseState = 0;
  /** Offsets where the latest characters the loose matcher read begin. */
  #starts: number[] = [];
  readonly #matcher: SecretMatcher;
  readonly #reader: Unescaper;

  constructor(matcher: SecretMatcher) {
    this.#matcher = matcher;
    this.#reader = new Unescaper((byte, start, end) => {
      this.#starts.push(start);
      this.#looseState = matcher.loose.step(this.#looseState, byte);
      const length = matcher.loose.matched(this.#looseState);
      if (length) this.#found(this.#starts[this.#starts.length - length] ?? start, end);
    });
  }

  push(byte: number, at: number): void {
    this.#exactState = this.#matcher.exact.step(this.#exactState, byte);
    const length = this.#matcher.exact.matched(this.#exactState);
    if (length) this.#found(at + 1 - length, at + 1);
    this.#reader.push(byte, at);
  }

  /** The offset, at most `end`, from which bytes may still turn out to begin a secret. */
  settled(end: number): number {
    this.#starts = this.#starts.slice(this.#starts.length - this.#matcher.loose.open(this.#looseState));
    return Math.min(end - this.#matcher.exact.open(this.#exactState), this.#starts[0] ?? end, this.#reader.escape ?? end);
  }

  /** Read what is left of an escape the input ends in. */
  finish(end: number): void { this.#reader.flush(end); }

  #found(start: number, end: number): void {
    let from = start;
    let to = end;
    for (let last = this.spans.at(-1); last && last.end > from; last = this.spans.at(-1)) {
      from = Math.min(from, last.start);
      to = Math.max(to, last.end);
      this.spans.pop();
    }
    this.spans.push({ start: from, end: to });
  }
}
