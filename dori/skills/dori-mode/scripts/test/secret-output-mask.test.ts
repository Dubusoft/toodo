import { describe, expect, test } from "bun:test";
import { secretOutputMask } from "../src/runner/secret-output-mask.ts";
import { ACCOUNT, LINES, PEM, readable, SHAPES, STORED } from "./fixtures/fake-service-account.ts";

const run = async (masked: ReturnType<typeof secretOutputMask>, chunks: Iterable<string | Uint8Array>): Promise<Buffer> => {
  const source = async function* () { for (const chunk of chunks) yield Buffer.from(chunk); };
  return Buffer.concat(await Array.fromAsync(masked(source())));
};
const mask = (value: string, chunks: Iterable<string | Uint8Array>): Promise<Buffer> => run(secretOutputMask([value]), chunks);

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
