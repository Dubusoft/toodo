import { existsSync, readFileSync, statSync } from "node:fs";
import { MASK, maskCredentials } from "../../../../../src/lib/credentials.ts";
import { envFilePath, parseEnvFile } from "./credentials.ts";
import { SECRET_NAME, SecretPatterns, SecretScan, type SecretMatcher } from "./secret-match.ts";

// Decision: store values keep this floor too (a PIN would mask every match in ordinary text); `dori secret add/update` warn SECRET_NOT_MASKED instead.
export const MIN_KNOWN_SECRET = 8;
/**
 * Shortest line of a multiline secret (a JSON service account key, a PEM body) masked when it shows up on its own: a log
 * printed line by line leaks the value one line at a time. Shorter lines (`{`, `},`, `"type": "x",`) say nothing secret.
 */
const MIN_SECRET_LINE = 16;

let storeSecrets = new Set<string>();

/** Register secret-store values read by the supervisor or local runner for masking. */
export const addKnownSecrets = (values: Iterable<string>): void => {
  for (const value of values) if (value.length >= MIN_KNOWN_SECRET) storeSecrets.add(value);
};

/** Replace registered secret-store values read by the supervisor or local runner. */
export const replaceKnownSecrets = (values: Iterable<string>): void => {
  storeSecrets = new Set([...values].filter((value) => value.length >= MIN_KNOWN_SECRET));
};

let envCache: { readonly key: string; readonly values: readonly string[] } | undefined;

/** Secret values of the dori env file (`env` in the Toodo root, envFilePath), re-read when the file changes; none when it is absent or unreadable. */
const envFileSecrets = (): readonly string[] => {
  let path: string;
  try { path = envFilePath(process.env.HOME || undefined); } catch { return []; }
  if (!existsSync(path)) return [];
  try {
    const st = statSync(path);
    const key = `${path}:${st.mtimeMs}:${st.size}`;
    if (envCache?.key === key) return envCache.values;
    const values = parseEnvFile(readFileSync(path, "utf8"))
      .filter(([name, value]) => SECRET_NAME.test(name) && value.length >= MIN_KNOWN_SECRET)
      .map(([, value]) => value);
    envCache = { key, values };
    return values;
  } catch { return []; }
};

/**
 * What to search text for to find `values`: each as stored, with other spacing, line breaks or backslash escapes, and by
 * its long lines, its key bodies and its JSON strings under a credential name. The other strings of a JSON value (a
 * project id, a public URL) are ordinary words in a message, so they are masked only with the line that holds them.
 */
const matcherOf = (values: Iterable<string>): SecretMatcher => {
  const patterns = new SecretPatterns({ minExact: MIN_KNOWN_SECRET, jsonStrings: false });
  for (const value of values) {
    const trimmed = value.trim();
    // A value that is mostly whitespace is matched only as stored: without its whitespace it would match (almost) anything.
    patterns.addExact(trimmed.length >= MIN_KNOWN_SECRET ? trimmed : value);
    if (/\s/.test(trimmed)) patterns.addLoose(trimmed, MIN_KNOWN_SECRET);
    patterns.addValue(value);
    const lines = value.split(/\r?\n/);
    if (lines.length > 1) for (const line of lines) if (line.trim().length >= MIN_SECRET_LINE) patterns.addLoose(line, MIN_KNOWN_SECRET);
  }
  return patterns.matcher();
};

let matcherCache: { readonly key: string; readonly matcher: SecretMatcher } | undefined;

/** Masking of the secret values the env file, the secret store and the process environment carry (see matcherOf). */
const maskKnownSecrets = (text: string): string => {
  const known = new Set([...envFileSecrets(), ...storeSecrets]);
  for (const [name, value] of Object.entries(process.env)) {
    if (value && value.length >= MIN_KNOWN_SECRET && SECRET_NAME.test(name)) known.add(value);
  }
  const key = JSON.stringify([...known]);
  if (matcherCache?.key !== key) matcherCache = { key, matcher: matcherOf(known) };
  const scan = new SecretScan(matcherCache.matcher);
  const bytes = Buffer.from(text);
  bytes.forEach((byte, at) => { scan.push(byte, at); });
  scan.finish(bytes.length);
  if (!scan.spans.length) return text;
  let out = "";
  let cursor = 0;
  for (const { start, end } of scan.spans) {
    out += bytes.toString("utf8", cursor, start) + MASK;
    cursor = end;
  }
  return out + bytes.toString("utf8", cursor);
};

/** Mask common credential shapes in outbound text. Ordinary text is returned unchanged. */
export const redactSecrets = (text: string): string => maskCredentials(maskKnownSecrets(text));

export type SecretKind = "stored" | "credential";

/** The kind of secret `text` holds: a stored value, else a credential shape (or, with `marked`, the mask itself); undefined when none. */
const secretIn = (text: string, marked: boolean): SecretKind | undefined => {
  if (maskKnownSecrets(text) !== text) return "stored";
  if (maskCredentials(text) !== text) return "credential";
  return marked && text.includes(MASK) ? "credential" : undefined;
};

/** The kind of secret outbound `text` holds, or undefined. A text already masked upstream counts as a credential. */
export const secretKind = (text: string): SecretKind | undefined => secretIn(text, true);

/** The kind of secret a file holds: a text-like file by its text, a binary one only by stored values in its bytes. */
export const fileSecretKind = (file: { readonly data: Uint8Array; readonly contentType: string }): SecretKind | undefined => {
  const type = file.contentType.toLowerCase();
  const textual = /^text\/|json|xml|yaml|javascript|x-sh|toml/.test(type)
    || (!/^(?:image|video|audio)\//.test(type) && !file.data.subarray(0, 8192).includes(0));
  if (textual) return secretIn(Buffer.from(file.data).toString("utf8"), false);
  const bytes = Buffer.from(file.data).toString("latin1");
  return maskKnownSecrets(bytes) !== bytes ? "stored" : undefined;
};

/** `redactSecrets` over every string value of an event's structured context. */
export const redactMeta = <T extends Readonly<Record<string, string | undefined>>>(meta: T): T =>
  Object.fromEntries(Object.entries(meta).map(([key, value]) => [key, typeof value === "string" ? redactSecrets(value) : value])) as T;
