import { afterEach, expect, test } from "bun:test";

import { toodoChatMain } from "../src/toodo-chat-cli.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const done of cleanup.splice(0).reverse()) done(); });

const send = (text: string) => {
  const state = withState();
  cleanup.push(state.done);
  const deps = depsFor(newWorld(), fakeClock(2_000), state.dir, {});
  // Nothing listens on this port: a send that passes the checks fails on the connection, not on a refusal.
  const flow = { ...deps, tunables: { ...deps.tunables, toodoWriter: { ...deps.tunables.toodoWriter, url: "http://127.0.0.1:1" } } };
  return toodoChatMain(["send", "--force"], {
    flow,
    opt: (name) => ({ to: "toodo:channel/1", text })[name as "to"],
    need: (name) => { throw Error(`unexpected option ${name}`); },
    die: (message) => { throw Error(message); },
  });
};

test("a free text send refuses a landed claim that cites no task or PR", async () => {
  await expect(send("로그인 버그는 해결됐습니다")).rejects.toThrow(/SEND_REFUSED text UNSUPPORTED_CLAIM/);
});

test("a free text send that cites a task passes the claim check", async () => {
  const outcome = await send("로그인 버그는 해결됐습니다 (#2679)").then(() => "", (e: Error) => e.message);
  expect(outcome).not.toMatch(/SEND_REFUSED/);
});
