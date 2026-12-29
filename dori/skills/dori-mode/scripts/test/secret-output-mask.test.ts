import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { secretOutputMask } from "../src/runner/secret-output-mask.ts";

const digest = (n: number): Buffer => createHash("sha512").update(`fake key ${n}`).digest();
/** The base64 every RSA private key in PKCS #8 begins with, then bytes that are no key; its last line has 10 characters. */
const BODY = `MIIEvQIBADANBgkqhkiG9w0BAQEFAASC${Buffer.concat(Array.from({ length: 12 }, (_, n) => digest(n))).toString("base64")}`.slice(0, 1034);
const LINES = BODY.match(/.{1,64}/g) ?? [];
const PEM = `-----BEGIN PRIVATE KEY-----\n${LINES.join("\n")}\n-----END PRIVATE KEY-----\n`;
const ACCOUNT = {
  type: "service_account", project_id: "example", private_key_id: digest(99).toString("hex").slice(0, 40), private_key: PEM,
  client_email: "robot@example.iam.gserviceaccount.com", api_token: "s3cr3t!",
};
const STORED = JSON.stringify(ACCOUNT, null, 2);

const run = async (masked: ReturnType<typeof secretOutputMask>, chunks: Iterable<string | Uint8Array>): Promise<Buffer> => {
  const source = async function* () { for (const chunk of chunks) yield Buffer.from(chunk); };
  return Buffer.concat(await Array.fromAsync(masked(source())));
};
const mask = (value: string, chunks: Iterable<string | Uint8Array>): Promise<Buffer> => run(secretOutputMask([value]), chunks);

/** Runs of 12 key characters `out` still shows, with its line breaks and escapes undone. */
const readable = (out: string): string[] => {
  const flat = out.replace(/\\+u([0-9a-f]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).replace(/\\+[nr]|[\s\\]/g, "");
  return Array.from({ length: BODY.length - 11 }, (_, at) => BODY.slice(at, at + 12)).filter((run) => out.includes(run) || flat.includes(run));
};

const eachLine = (text: string, prefix: (n: number) => string): string => text.split("\n").map((line, n) => prefix(n) + line).join("\n");

const SHAPES: Readonly<Record<string, string>> = {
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
  "a part of one key line": `part=${LINES[5]?.slice(9, 41)};`,
};

describe("a stored service account", () => {
  test.each(Object.entries(SHAPES))("shows no key when printed as %s, whole or byte by byte", async (_shape, text) => {
    const whole = (await mask(STORED, [text])).toString();
    expect(readable(text)).not.toEqual([]);
    expect(readable(whole)).toEqual([]);
    expect((await mask(STORED, Buffer.from(text).toString("latin1").split(""))).toString()).toBe(whole);
  });

  test("is one mask wherever the output is cut", async () => {
    const masked = secretOutputMask([STORED]);
    const json = JSON.stringify(ACCOUNT);
    for (const text of [`out: ${json} after`, `out: \\u007b${json.slice(1)} after`]) {
      for (let cut = 0; cut <= text.length; cut += 1) {
        expect((await run(masked, [text.slice(0, cut), text.slice(cut)])).toString()).toBe("out: *** after");
      }
    }
  });

  test("masks its long strings and its short credentials on their own, not its ordinary words", async () => {
    const { type, project_id, client_email, private_key_id, api_token } = ACCOUNT;
    expect((await mask(STORED, [`${type} ${project_id} ${client_email} ${private_key_id} ${api_token}`])).toString())
      .toBe("service_account example *** *** ***");
  });
});

test("a stored PEM file and other multi-line values are masked line by line", async () => {
  expect((await mask(PEM, [`> ${LINES[2]}\n> ${LINES.at(-1)}\n`])).toString()).toBe("> ***\n> ***\n");
  expect((await mask("user=robot\nconnection=example-host-1", ["1: user=robot\n2: connection=example-host-1\n"])).toString())
    .toBe("1: user=robot\n2: ***\n");
});

test("a short value is masked only as stored", async () => {
  expect((await mask("ab cd", ["ab cd abcd ab  cd"])).toString()).toBe("*** abcd ab  cd");
});

test("values that overlap in the output are masked to the end of the last one", async () => {
  const masked = secretOutputMask(["0123456789abcdefuu12", "u12z"]);
  expect((await run(masked, ["0123456789abcdefu\\u12z!"])).toString()).toBe("***!");
});

test("ordinary output passes unchanged, byte for byte", async () => {
  const text = Buffer.concat([
    Buffer.from('{"type": "service_account"}\r\n\tC:\\new\\users \\u00zz \\\\n é 🟢\n-----BEGIN PRIVATE KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n'),
    Buffer.from([0, 0xff, 0xc3, 0x28]), Buffer.from("ends in \\u00"),
  ]);
  expect(await mask(STORED, [text])).toEqual(text);
  expect(await mask(STORED, Array.from(text, (byte) => Uint8Array.of(byte)))).toEqual(text);
});

test("output that cannot begin a secret is passed on before the next chunk", async () => {
  const pulled: string[] = [];
  const source = async function* () { for (const chunk of ["ready? ", "yes"]) { pulled.push(chunk); yield Buffer.from(chunk); } };
  const first = await secretOutputMask([STORED])(source()).next();
  expect(first.value?.toString()).toBe("ready? ");
  expect(pulled).toEqual(["ready? "]);
});
