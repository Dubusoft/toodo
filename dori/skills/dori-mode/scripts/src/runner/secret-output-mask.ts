import { SecretPatterns, SecretScan, type Span } from "../secret-match.ts";

const MASK = Buffer.from("***");
/** Shortest value masked where it is printed exactly as stored. */
const MIN_EXACT = 4;

/**
 * Masks secret values in a stream of output, however it is cut into chunks. A value is found exactly as stored, and a
 * long one also with other spacing, line breaks or backslash escapes, or by one of its parts (see SecretPatterns).
 * Other bytes pass through unchanged, and only bytes that may still turn out to begin a secret wait for the next chunk.
 */
export const secretOutputMask = (
  values: Iterable<string>,
): ((source: AsyncIterable<Uint8Array>) => AsyncGenerator<Buffer>) => {
  const patterns = new SecretPatterns({ minExact: MIN_EXACT, jsonStrings: true });
  for (const value of values) {
    patterns.addExact(value);
    patterns.addValue(value);
  }
  const matcher = patterns.matcher();
  return async function* (source) {
    const scan = new SecretScan(matcher);
    /** Bytes not yet passed on; `base` is the offset of the first one in the stream. */
    let held = Buffer.alloc(0);
    let base = 0;
    /** Pass on everything before `limit`, except from a stretch that reaches past it and may still grow. */
    const release = function* (limit: number): Generator<Buffer> {
      let cursor = base;
      let to = limit;
      const open: Span[] = [];
      for (const span of scan.spans) {
        if (span.end > limit) { to = Math.min(to, span.start); open.push(span); continue; }
        if (span.start > cursor) yield held.subarray(cursor - base, span.start - base);
        yield MASK;
        cursor = span.end;
      }
      if (to > cursor) yield held.subarray(cursor - base, to - base);
      scan.spans = open;
      held = held.subarray(Math.max(to, cursor) - base);
      base = Math.max(to, cursor);
    };
    for await (const chunk of source) {
      const from = base + held.length;
      held = Buffer.concat([held, chunk]);
      chunk.forEach((byte, index) => { scan.push(byte, from + index); });
      yield* release(scan.settled(base + held.length));
    }
    const end = base + held.length;
    scan.finish(end);
    yield* release(end);
  };
};
