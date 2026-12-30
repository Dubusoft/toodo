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

test("an acked message awaits a reply until a send at its ref or a handled id clears it", () => {
  const state = withState();
  try {
    expect(unansweredOwnerMessages(state.dir)).toBeUndefined();
    recordAwaitingReply(state.dir, [{ ref: "toodo:thread/3", id: 10 }, { ref: "toodo:thread/3", id: 11 }, { ref: "toodo:channel/1", id: 12 }], 100);
    // Acked again by another lead session, which then owes the answer.
    recordAwaitingReply(state.dir, [{ ref: "toodo:thread/3", id: 10 }], 200, "next-lead");
    expect(readAwaitingReply(state.dir)).toEqual([
      { id: "toodo-chat:10", ref: "toodo:thread/3", at: 100, session: "next-lead" },
      { id: "toodo-chat:11", ref: "toodo:thread/3", at: 100 },
      { id: "toodo-chat:12", ref: "toodo:channel/1", at: 100 },
    ]);
    expect(unansweredOwnerMessages(state.dir)).toBe(
      "owner message(s) toodo:thread/3 10, toodo:thread/3 11, toodo:channel/1 12 acked but not answered; answer it, or say which task the work goes to, with dori send --to toodo:thread/3 --text TEXT --handles 10, or mark it handled with dori handled toodo:thread/3 10 --reply ID|--task N",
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
    expect(refused.err).toContain("LAUNCH_OWNER_UNANSWERED k: owner message(s) toodo:thread/3 10 acked but not answered; answer it, or say which task the work goes to, with dori send --to toodo:thread/3 --text TEXT --handles 10");
    expect(refused.err).toContain("then launch again");
    clearAwaitingReply(state.dir, "toodo:thread/3");
    // A bad grant name fails before Toodo is read, so the check passing never reaches a server.
    const passed = await cli(state.dir, ["launch", "k", "--task", "5", "--grant", "Bad!"]);
    expect(passed.err).not.toContain("LAUNCH_OWNER_UNANSWERED");
    expect(passed.err).toContain("is not a grant name");
  } finally { state.done(); }
});

test("dori decision is no command: any subcommand prints what an unknown command prints", async () => {
  const state = withState();
  try {
    const unknown = await cli(state.dir, ["frobnicate", "open"]);
    expect(unknown.code).toBe(1);
    for (const sub of ["open", "interview", "close", "list"]) expect(await cli(state.dir, ["decision", sub]), sub).toEqual(unknown);
  } finally { state.done(); }
});
