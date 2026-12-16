import { expect, test } from "bun:test";
import { join } from "node:path";
import { clearAwaitingReply, readAwaitingReply, recordAwaitingReply, unansweredOwnerMessages } from "../src/inbox.ts";
import { withState } from "./fakes.ts";

const cli = async (home: string, args: string[]) => {
  const child = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: process.env.TMPDIR ?? home, DORI_CONFIG: join(home, "missing.json"), DORI_STATE_DIR: home },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
};

const DECISION = ["decision", "open", "--question", "Which plan?", "--option", "A", "--option", "B", "--recommend", "1", "--reason", "cheaper", "--waiting", "the rollout"];

test("an acked message awaits a reply until a send at its ref or a handled id clears it", () => {
  const state = withState();
  try {
    expect(unansweredOwnerMessages(state.dir)).toBeUndefined();
    recordAwaitingReply(state.dir, [{ ref: "toodo:thread/3", id: 10 }, { ref: "toodo:thread/3", id: 11 }, { ref: "toodo:channel/1", id: 12 }], 100);
    recordAwaitingReply(state.dir, [{ ref: "toodo:thread/3", id: 10 }], 200);
    expect(readAwaitingReply(state.dir)).toEqual([
      { id: "toodo-chat:10", ref: "toodo:thread/3", at: 100 },
      { id: "toodo-chat:11", ref: "toodo:thread/3", at: 100 },
      { id: "toodo-chat:12", ref: "toodo:channel/1", at: 100 },
    ]);
    expect(unansweredOwnerMessages(state.dir)).toBe(
      "owner message(s) toodo:thread/3 10, toodo:thread/3 11, toodo:channel/1 12 acked but not answered; reply first with dori send --to toodo:thread/3 --text TEXT --handles 10, or mark it handled with dori handled toodo:thread/3 10 --reply ID|--task N",
    );
    clearAwaitingReply(state.dir, "toodo:thread/3");
    expect(readAwaitingReply(state.dir).map((e) => e.id)).toEqual(["toodo-chat:12"]);
    clearAwaitingReply(state.dir, "toodo:thread/9", [12]);
    expect(readAwaitingReply(state.dir)).toEqual([]);
    expect(unansweredOwnerMessages(state.dir)).toBeUndefined();
  } finally { state.done(); }
});

test("dori launch refuses with LAUNCH_OWNER_UNANSWERED until the acked message is answered", async () => {
  const state = withState();
  try {
    recordAwaitingReply(state.dir, [{ ref: "toodo:thread/3", id: 10 }], 100);
    const refused = await cli(state.dir, ["launch", "k", "--task", "5"]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("LAUNCH_OWNER_UNANSWERED k: owner message(s) toodo:thread/3 10 acked but not answered; reply first with dori send --to toodo:thread/3 --text TEXT --handles 10");
    expect(refused.err).toContain("then launch again");
    clearAwaitingReply(state.dir, "toodo:thread/3");
    // A bad grant name fails before Toodo is read, so the check passing never reaches a server.
    const passed = await cli(state.dir, ["launch", "k", "--task", "5", "--grant", "Bad!"]);
    expect(passed.err).not.toContain("LAUNCH_OWNER_UNANSWERED");
    expect(passed.err).toContain("is not a grant name");
  } finally { state.done(); }
});

test("dori decision open refuses with DECISION_REFUSED until the acked message is answered", async () => {
  const state = withState();
  try {
    recordAwaitingReply(state.dir, [{ ref: "toodo:channel/1", id: 7 }], 100);
    const refused = await cli(state.dir, [...DECISION, "--kind", "product"]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("DECISION_REFUSED owner message(s) toodo:channel/1 7 acked but not answered; reply first with dori send --to toodo:channel/1 --text TEXT --handles 7");
    clearAwaitingReply(state.dir, undefined, [7]);
    // Without --kind the open is refused for that alone, before anything is posted.
    const passed = await cli(state.dir, DECISION);
    expect(passed.err).not.toContain("acked but not answered");
    expect(passed.err).toContain("DECISION_REFUSED");
  } finally { state.done(); }
});
