import { expect, test } from "bun:test";
import { GITHUB_TOKEN_ERRORS, type GitHubTokenReply } from "../../src/lib/remote-access.ts";
import { GitHubTokenBroker } from "./github-token.ts";

const repo = "acme/app";
const reply: GitHubTokenReply = {
  token: "first", repo, purpose: "observe", installationId: 42, expiresAt: 600_000, botLogin: "app[bot]",
};

function setup(...responses: (Response | Promise<Response>)[]) {
  let now = 0;
  let machine: string | null = "machine";
  let notify = () => {};
  const sent: Request[] = [];
  const deadlines = new Map<unknown, number>();
  const broker = new GitHubTokenBroker({
    service: "https://toodo.example",
    remote: {
      machineToken: () => machine,
      subscribe(listener) {
        notify = () => listener({ state: "off", service: "https://toodo.example" });
        return () => { notify = () => {}; };
      },
    },
    timers: {
      now: () => now,
      setTimeout(run, ms) { deadlines.set(run, ms); return run; },
      clearTimeout(handle) { deadlines.delete(handle); },
    },
    fetch: async (url, init) => {
      sent.push(new Request(url.href, init));
      const response = responses.shift();
      if (!response) throw new Error("Unexpected request");
      return response;
    },
  });
  return {
    tokens: broker.tokens, sent, deadlines,
    signIn(value: string | null) { machine = value; notify(); },
    at(ms: number) { now = ms; },
  };
}

test("posts only the repository and purpose with machine authentication and a ten second deadline", async () => {
  const { tokens, sent, deadlines } = setup(Response.json({ ...reply, extra: "ignored" }));
  const result = tokens(repo, "observe");
  expect([...deadlines.values()]).toEqual([10_000]);
  expect(await result).toEqual({ ok: true, ...reply });
  expect(deadlines.size).toBe(0);
  const [request] = sent;
  expect(request.url).toBe("https://toodo.example/api/v1/github/installation-token");
  expect(request.method).toBe("POST");
  expect(request.redirect).toBe("error");
  expect(request.headers.get("authorization")).toBe("Bearer machine");
  expect(request.headers.get("content-type")).toBe("application/json");
  expect(await request.json()).toEqual({ repo, purpose: "observe" });
});

test("coalesces concurrent reads per repo and refreshes at exactly five minutes before expiry", async () => {
  const other = { ...reply, repo: "acme/tools", token: "other" };
  const next = { ...reply, token: "next", expiresAt: 900_000 };
  const { tokens, at, sent } = setup(Response.json(reply), Response.json(other), Response.json(next));
  const read = () => tokens(repo, "observe");
  expect(await Promise.all([read(), read(), tokens(other.repo, "observe")])).toEqual([
    { ok: true, ...reply }, { ok: true, ...reply }, { ok: true, ...other },
  ]);
  at(299_999);
  expect(await read()).toEqual({ ok: true, ...reply });
  at(300_000);
  expect(await read()).toEqual({ ok: true, ...next });
  expect(sent).toHaveLength(3);
});

for (const purpose of ["merge", "push", "pr-create", "issue-close"] as const) {
  test(`mints a separate ${purpose} token for every operation, even concurrent ones`, async () => {
    const replies = ["one", "two", "three"].map((token) => ({ ...reply, purpose, token }));
    const { tokens } = setup(...replies.map((value) => Response.json(value)));
    const write = () => tokens(repo, purpose);
    const results = await Promise.all([write(), write()]);
    expect([...results, await write()]).toEqual(replies.map((value) => ({ ok: true, ...value })));
  });
}

test("sign-out clears cached reads even if the same machine signs back in before the next request", async () => {
  const next = { ...reply, token: "new" };
  const { tokens, signIn, sent } = setup(Response.json(reply), Response.json(next));
  await tokens(repo, "observe");
  signIn(null);
  signIn("machine");
  expect(await tokens(repo, "observe")).toEqual({ ok: true, ...next });
  signIn(null);
  expect(await tokens(repo, "merge")).toMatchObject({ ok: false, error: "unavailable" });
  expect(sent).toHaveLength(2);
});

test("a late answer cannot replace or release a new account's pending read", async () => {
  const old = Promise.withResolvers<Response>();
  const fresh = Promise.withResolvers<Response>();
  const { tokens, signIn, sent } = setup(old.promise, fresh.promise);
  const first = tokens(repo, "observe");
  signIn("different");
  const second = tokens(repo, "observe");
  old.resolve(Response.json(reply));
  expect(await first).toMatchObject({ ok: false, error: "unavailable" });
  const third = tokens(repo, "observe");
  fresh.resolve(Response.json({ ...reply, token: "fresh" }));
  expect(await second).toMatchObject({ ok: true, token: "fresh" });
  expect(await third).toEqual(await second);
  expect(sent).toHaveLength(2);
});

test("refuses mismatched, expired or malformed answers without caching them", async () => {
  const bad = [{ repo: "acme/other" }, { purpose: "merge" }, { expiresAt: 0 }, { installationId: -1 },
    { token: "" }, { botLogin: null }];
  const { tokens } = setup(...bad.map((fields) => Response.json({ ...reply, ...fields })), Response.json(reply));
  for (const _ of bad) expect(await tokens(repo, "observe")).toMatchObject({ ok: false, error: "unavailable" });
  expect(await tokens(repo, "observe")).toEqual({ ok: true, ...reply });
});

test("passes through only recognized site error codes and never the service message", async () => {
  const codes = [...GITHUB_TOKEN_ERRORS, "unexpected"];
  const { tokens } = setup(...codes.map((error) => Response.json({ error, message: "private" }, { status: 403 })));
  for (const error of codes) {
    const result = await tokens(repo, "observe");
    expect(result).toMatchObject({ ok: false, error: error === "unexpected" ? "unavailable" : error });
    expect(JSON.stringify(result)).not.toContain("private");
  }
});
