import { afterEach, expect, test } from "bun:test";

import { toodoChatMain } from "../src/toodo-chat-cli.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const done of cleanup.splice(0).reverse()) done(); });

const send = (text: string, bannedTerms?: readonly string[]) => {
  const state = withState();
  cleanup.push(state.done);
  const deps = depsFor(newWorld(), fakeClock(2_000), state.dir, {});
  // Nothing listens on this port: a send that passes the checks fails on the connection, not on a refusal.
  const config = bannedTerms ? { ...deps.config, ownerBannedTerms: bannedTerms } : deps.config;
  const flow = { ...deps, config, tunables: { ...deps.tunables, toodoWriter: { ...deps.tunables.toodoWriter, url: "http://127.0.0.1:1" } } };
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

test("a free text send refuses a banned term, from the default list or the configured one", async () => {
  await expect(send("사장님, 검색 정렬을 확인해 주세요")).rejects.toThrow(/SEND_REFUSED text BANNED_TERM: "사장님"/);
  await expect(send("대표님, 검색 정렬을 확인해 주세요", ["대표님"])).rejects.toThrow(/SEND_REFUSED text BANNED_TERM: "대표님"/);
  const outcome = await send("사장님, 검색 정렬을 확인해 주세요", ["대표님"]).then(() => "", (e: Error) => e.message);
  expect(outcome).not.toMatch(/SEND_REFUSED/);
});

test("a free text send refuses a phrase that puts off an approved decision", async () => {
  await expect(send("반대 없으시면 내일 병합하겠습니다")).rejects.toThrow(/SEND_REFUSED text DEFERRED_DECISION/);
});

test("a free text send that cites a task passes the claim check", async () => {
  const outcome = await send("로그인 버그는 해결됐습니다 (#2679)").then(() => "", (e: Error) => e.message);
  expect(outcome).not.toMatch(/SEND_REFUSED/);
});
