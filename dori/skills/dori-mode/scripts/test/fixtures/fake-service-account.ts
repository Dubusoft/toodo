import { createHash } from "node:crypto";

// A made-up service account key and the shapes a program may print it in.
const digest = (n: number): Buffer => createHash("sha512").update(`fake key ${n}`).digest();
/** The base64 every RSA private key in PKCS #8 begins with, then bytes that are no key; its last line has 10 characters. */
const BODY = `MIIEvQIBADANBgkqhkiG9w0BAQEFAASC${Buffer.concat(Array.from({ length: 12 }, (_, n) => digest(n))).toString("base64")}`.slice(0, 1034);
export const LINES = BODY.match(/.{1,64}/g) ?? [];
export const PEM = `-----BEGIN PRIVATE KEY-----\n${LINES.join("\n")}\n-----END PRIVATE KEY-----\n`;
export const ACCOUNT = {
  type: "service_account", project_id: "example", private_key_id: digest(99).toString("hex").slice(0, 40), private_key: PEM,
  client_email: "robot@example.iam.gserviceaccount.com", api_token: "s3cr3t!",
};
export const STORED = JSON.stringify(ACCOUNT, null, 2);

/** Runs of 12 key characters `out` still shows, with its line breaks and escapes undone. */
export const readable = (out: string): string[] => {
  const flat = out.replace(/\\+u([0-9a-f]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).replace(/\\+[nr]|[\s\\]/g, "");
  return Array.from({ length: BODY.length - 11 }, (_, at) => BODY.slice(at, at + 12)).filter((run) => out.includes(run) || flat.includes(run));
};

const eachLine = (text: string, prefix: (n: number) => string): string => text.split("\n").map((line, n) => prefix(n) + line).join("\n");

export const SHAPES: Readonly<Record<string, string>> = {
  "as stored": STORED,
  "minified JSON": JSON.stringify(ACCOUNT),
  "sorted JSON with another indent": JSON.stringify(Object.fromEntries(Object.entries(ACCOUNT).sort()), null, 4),
  "JSON with numbered lines": eachLine(STORED, (n) => `${n}: `),
  "JSON escaped twice": JSON.stringify(JSON.stringify({ env: STORED })),
  "JSON with \\u escapes": STORED.replace(/[=+/]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`),
  "the key": PEM,
  "the key with CRLF": PEM.replaceAll("\n", "\r\n"),
  "the key on one line": PEM.replaceAll("\n", " "),
  "the key behind a log prefix": eachLine(PEM, (n) => `app[${n}] `),
  "the key broken at other places": eachLine(BODY.replace(/.{50}/g, "$&\n"), (n) => `${n}: `),
  "the key without its BEGIN line": LINES.join("\n"),
  "the key without its BEGIN line, escaped twice": JSON.stringify(JSON.stringify(LINES.join("\n"))),
  "a part of one key line": `part=${LINES[5]?.slice(9, 41)};`,
};
