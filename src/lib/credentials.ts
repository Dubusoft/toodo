// The shapes of credentials in text: private keys, the tokens of known services, and assignments such as `token=...`.
// Dori masks them in what it sends (`redact.ts`), and the server keeps texts that hold one out of its documents.

/** What a masked credential is replaced with. */
export const MASK = "[REDACTED]";

/**
 * A `key=value` / `"key": "value"` assignment. A count or an ordinary word stays. Masked: any value of 16+ characters, a
 * password made of 4+ digits (a PIN), and anything of 5+ characters mixing letters and nonletters. A quoted JSON key keeps
 * the value's quotes so the surrounding JSON stays well formed.
 */
const assignment = (match: string, prefix: string, raw: string): string => {
  const value = /^["']/.test(raw) ? raw.slice(1, -1) : raw;
  const long = value.length >= 16;
  const pin = /^(?:password|passwd|pwd)/i.test(prefix) && /^\d{4,}$/.test(value);
  const mixed = value.length >= 5 && /\p{L}/u.test(value) && /[^\p{L}]/u.test(value);
  if (value === MASK || !(long || pin || mixed)) return match;
  return `${prefix}${/["']\s*[=:]\s*$/.test(prefix) && /^["']/.test(raw) ? `${raw[0]}${MASK}${raw[0]}` : MASK}`;
};

// Order matters: block/prefixed forms first, generic assignments last.
const RULES: readonly (readonly [RegExp, string | ((...m: string[]) => string)])[] = [
  [/-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, `[REDACTED PRIVATE KEY]`],
  [/\b((?:enroll-code|enrollment-code)\s*[:=]\s*)[A-Za-z0-9_-]{8,}/gi, (_m, prefix) => `${prefix}${MASK}`],
  // A connect user code (XXXX-XXXX) is shown to the owner to approve a device and passes; any other code value is masked.
  [/\b(code\s*[:=]\s*)(?![2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}(?![A-Za-z0-9_-]))[A-Za-z0-9_-]{8,}/gi, (_m, prefix) => `${prefix}${MASK}`],
  [/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, MASK],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/g, MASK],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK],
  // Slack `d` cookie: the value is URL-encoded, so it runs past the characters other xox tokens use.
  [/\bxoxd-[^\s"';,]{10,}/g, MASK],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\bxapp-[A-Za-z0-9-]{10,}/g, MASK],
  // Telegram bot token: <bot id>:<35 chars>, also inside /bot<token>/ URLs.
  [/(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g, MASK],
  // Discord bot token: three base64url segments, first starts with a snowflake encoding (M/N/O).
  [/\b[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}/g, MASK],
  // Discord webhook URL: its last segment is the token that lets anyone post.
  [/(\bdiscord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/)[\w-]{20,}/g, (_m, p) => `${p}${MASK}`],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, (_m, p) => `${p}${MASK}`],
  // Prefixed names (EXPO_TOKEN, DORI_SLACK_COOKIE, client_secret): `\b` cannot start inside `_`.
  [/(?<![A-Za-z0-9])((?:[A-Za-z0-9]+_)+(?:token|secret|key|cookie|password|passwd)["']?\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;&}]+)/gi, assignment],
  // The key may be a quoted JSON key ("token": "...").
  [/\b((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)["']?\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;&}]+)/gi, assignment],
];

/** Masks what looks like a credential. A text without one is returned unchanged. */
export const maskCredentials = (text: string): string => {
  let out = text;
  for (const [re, to] of RULES) out = out.replace(re, to as never);
  return out;
};
