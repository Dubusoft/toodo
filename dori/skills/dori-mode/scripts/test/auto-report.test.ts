import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { autoReportPost, autoReportPoster, writtenIn } from "../src/auto-report.ts";
import { pendingReported } from "../src/lane-outcomes.ts";
import { attachLaneOutput } from "../src/lane-toodo.ts";
import { fixedNext, renderOwnerPost } from "../src/owner-post.ts";
import type { Claim, Lane } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const PR1 = "https://github.com/acme/app/pull/1";
const PR9 = "https://github.com/acme/web/pull/9";
const claim: Claim = {
  at: new Date(T0).toISOString(), id: "claim-1", evidence: `${PR1} abc1234`, text: "로그인 버그를 고쳤습니다",
  pulls: [{ repo: "acme/app", number: 1, sha: "abc1234567890" }, { repo: "acme/web", number: 9, sha: "def5678901234" }],
};
const lane: Lane = {
  key: "ap-12-1", title: "로그인 버그", thread: "discord:900/901", brief: "/briefs/ap.md", done: "merged acme/app#1", task: 12,
  openedAt: new Date(T0).toISOString(), status: "done-claimed", claim,
};

test("a done text counts as the owner's language by the share of its letters in that script, links and code aside", () => {
  expect(writtenIn("로그인 버그를 고친 PR을 열었고 CI가 통과했습니다 https://github.com/acme/app/pull/1", "Korean")).toBe(true);
  expect(writtenIn("Fixed the login bug; PR https://github.com/acme/app/pull/1 is green", "Korean")).toBe(false);
  expect(writtenIn("https://github.com/acme/app/pull/1 `abc1234`", "Korean")).toBe(false);
  expect(writtenIn("Fixed the login bug", undefined)).toBe(true);
  expect(writtenIn("로그인 버그를 고쳤습니다", "English")).toBe(false);
  expect(writtenIn("ログインのバグを直しました", "Japanese")).toBe(true);
  expect(writtenIn("修复了登录错误", "Japanese")).toBe(false);
  expect(writtenIn("修复了登录错误", "Chinese")).toBe(true);
});

test("the auto report is built from the claim's verified facts: the task as its subject, its PRs as links, nothing for the owner, and never the claim text", () => {
  expect(autoReportPost(lane, claim, "passed", "Korean")).toEqual({
    subject: "로그인 버그", form: "title", state: { stage: "pr-open", checks: "passed", task: "open" },
    links: [PR1, PR9], owner: null, next: { by: "auto", what: fixedNext("autoMerge", "Korean") },
  });
  // A title not in the owner's language gives way to the task number.
  expect(autoReportPost(lane, claim, "passed", "English")).toMatchObject({ subject: "Task #12", next: { by: "auto", what: fixedNext("autoMerge", "English") } });
  const rendered = renderOwnerPost(autoReportPost(lane, claim, "passed", "Korean"), "Korean");
  expect(rendered).toBe([
    "로그인 버그: 수정안이 자동 검사를 통과했습니다. 아직 병합 전입니다.",
    "리뷰와 병합 조건이 맞으면 수퍼바이저가 병합합니다.",
    `${PR1} ${PR9}`,
  ].join("\n"));
  expect(rendered).not.toContain(claim.text ?? "");
});

test("the auto report carries the lane's follow-up suggestions when it made any, and none when the list is empty", () => {
  const followUps = [{ what: "로그아웃 화면도 같은 방식으로 고칩니다", why: "같은 오류가 날 수 있습니다" }];
  expect(autoReportPost(lane, claim, "passed", "Korean", undefined, followUps).followUps).toEqual(followUps);
  expect(autoReportPost(lane, claim, "passed", "Korean", undefined, [])).not.toHaveProperty("followUps");
});

type Rpc = { id: unknown; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };

/**
 * A fake toodo-server for task 12 (thread 7): `tools/list` advertises effect keys unless `effectKey` is false,
 * `reply_in_chat` records each post (or fails with HTTP 503 when `replyFails`), uploads are numbered in order (an
 * upload named in `tooLarge` is refused 413), and the task lists `attachments` until attach_to_task adds more. With
 * `documents` it has put_task_document, which records each call in `puts` and keeps one body per name and source, listed
 * by the task; `"refused"` refuses every one.
 */
const fakeToodo = (dir: string, opts: { readonly effectKey?: boolean; readonly replyFails?: boolean; readonly attachments?: unknown[]; readonly tooLarge?: string; readonly documents?: true | "refused" } = {}) => {
  const tokenFile = join(dir, "mcp-token");
  writeFileSync(tokenFile, "mcp-1\n");
  const posts: Record<string, unknown>[] = [];
  const uploads: string[] = [];
  const sizes: number[] = [];
  const attached: unknown[] = [];
  const puts: Record<string, unknown>[] = [];
  const documents = new Map<string, string>();
  const attachments = [...(opts.attachments ?? [])];
  const tool = (name: string, ...args: string[]) => ({ name, inputSchema: { type: "object", properties: Object.fromEntries(args.map((a) => [a, {}])) } });
  const answer = (id: unknown, result: unknown) => Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/mcp/attachments") {
      const name = url.searchParams.get("name") ?? "";
      uploads.push(name);
      if (name === opts.tooLarge) return new Response(null, { status: 413 });
      const size = (await req.arrayBuffer()).byteLength;
      sizes.push(size);
      return Response.json({ id: uploads.length, name, contentType: req.headers.get("content-type"), size }, { status: 201 });
    }
    const rpc = await req.json() as Rpc;
    if (rpc.method === "tools/list") {
      const reply = opts.effectKey === false ? tool("reply_in_chat", "thread_id", "body") : tool("reply_in_chat", "thread_id", "body", "effect_key");
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [reply, ...(opts.documents ? [tool("put_task_document", "task_id")] : [])] } });
    }
    const args = rpc.params?.arguments ?? {};
    switch (rpc.params?.name) {
      case "list_threads": return answer(rpc.id, [{ id: 7, taskId: 12, status: "open" }]);
      case "reply_in_chat":
        if (opts.replyFails) return new Response("unavailable", { status: 503 });
        posts.push(args);
        return answer(rpc.id, { id: 31, channelId: 1, threadId: args.thread_id, author: "agent", body: args.body, attachments: [] });
      case "get_task": return answer(rpc.id, {
        task: { id: 12 }, attachments,
        documents: [...documents].map(([key, body]) => ({ name: key.split(" ")[0], source: key.split(" ")[1], length: [...body].length })),
      });
      case "put_task_document":
        puts.push(args);
        if (opts.documents !== true) return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "Rejected: task 12 has 20 documents" }] } });
        documents.set(`${args.name} ${args.source}`, String(args.body));
        return answer(rpc.id, { document: {}, changed: true });
      case "attach_to_task": {
        attached.push(args);
        const ids = Array.isArray(args.attachments) ? args.attachments : [];
        // The task lists what was attached, by the names uploaded under those ids.
        for (const id of ids) attachments.push({ id, name: uploads[Number(id) - 1], contentType: "application/octet-stream", size: sizes[Number(id) - 1] });
        return answer(rpc.id, { task: { id: 12 }, attachments });
      }
      default: return new Response(null, { status: 400 });
    }
  } });
  cleanups.push(() => { server.stop(true); });
  return { toodoWriter: { url: server.url.href, tokenFile }, posts, uploads, attached, puts, documents };
};

/** The supervisor's poster over a fresh state dir holding `lane`, talking to `toodo`, in Korean. */
const posterFor = async (stateDir: string, toodo: ReturnType<typeof fakeToodo>, subject: Lane = lane) => {
  const deps = depsFor(newWorld(), fakeClock(T0), stateDir, { toodoWriter: toodo.toodoWriter, ownerLanguage: "Korean" });
  await deps.registry.write(subject);
  return autoReportPoster(deps);
};

test("an auto report is posted keyed into the lane's Toodo task thread and records its receipt for the claim it answered", async () => {
  const state = withState();
  cleanups.push(state.done);
  const toodo = fakeToodo(state.dir);
  expect(await (await posterFor(state.dir, toodo))(lane, claim)).toBe("toodo:31");
  expect(toodo.posts).toEqual([{
    thread_id: 7, handles: [], body: renderOwnerPost(autoReportPost(lane, claim, "passed", "Korean"), "Korean"),
    effect_key: "owner-post:7:ap-12-1:pr-open:passed:open:claim-1",
  }]);
  expect(pendingReported(state.dir)).toMatchObject([{
    lane: "ap-12-1", message: "toodo:31", target: "toodo:thread/7", note: "auto-reported by the supervisor", claim: "claim-1",
  }]);
});

test("an auto report carries the summary lines the lane wrote in summary.md", async () => {
  const state = withState();
  cleanups.push(state.done);
  const stateDir = join(state.dir, "state"), out = join(state.dir, "research", lane.key);
  mkdirSync(stateDir);
  mkdirSync(out, { recursive: true });
  const summary = { what: "로그인 버그를 고쳤습니다", how: "세션 만료 처리를 바꾸고 다시 로그인해 봤습니다", result: "만료 후에도 다시 로그인되는 것을 확인했습니다" };
  writeFileSync(join(out, "summary.md"), `what: ${summary.what}\nhow: ${summary.how}\nresult: ${summary.result}\n`);
  const toodo = fakeToodo(state.dir);
  expect(await (await posterFor(stateDir, toodo))(lane, claim)).toBe("toodo:31");
  expect(toodo.posts).toEqual([expect.objectContaining({ body: renderOwnerPost(autoReportPost(lane, claim, "passed", "Korean", summary), "Korean") })]);
  expect(String(toodo.posts[0]?.body).split("\n").slice(1, 2)).toEqual([`${summary.result}. ${summary.what}. ${summary.how}.`]);
});

test("a server that cannot dedupe posts gets no auto report: nothing is posted or recorded, and the claim goes to the lead", async () => {
  const state = withState();
  cleanups.push(state.done);
  const toodo = fakeToodo(state.dir, { effectKey: false });
  expect(await (await posterFor(state.dir, toodo))(lane, claim)).toBeUndefined();
  expect(toodo.posts).toEqual([]);
  expect(pendingReported(state.dir)).toEqual([]);
});

test("an auto report the contract refuses posts nothing and leaves the claim to the lead", async () => {
  const state = withState();
  cleanups.push(state.done);
  const toodo = fakeToodo(state.dir);
  // A lane with no Toodo task has no thread to post in.
  const { task: _none, ...untasked } = lane;
  expect(await (await posterFor(state.dir, toodo, untasked))(untasked, claim)).toBeUndefined();
  // A PR link that is not one https link is refused by the check.
  const badLink: Claim = { ...claim, pulls: [{ repo: "acme/app pull", number: 1, sha: "abc1234567890" }] };
  expect(await (await posterFor(state.dir, toodo))(lane, badLink)).toBeUndefined();
  expect(toodo.posts).toEqual([]);
  expect(pendingReported(state.dir)).toEqual([]);
});

test("an auto report whose post fails throws and records nothing", async () => {
  const state = withState();
  cleanups.push(state.done);
  const toodo = fakeToodo(state.dir, { replyFails: true });
  await expect((await posterFor(state.dir, toodo))(lane, claim)).rejects.toThrow();
  expect(pendingReported(state.dir)).toEqual([]);
});

test("the auto report attaches lane review files, leaves out any file the Toodo server rejects, and gives the task the outputs it lacks", async () => {
  const state = withState();
  cleanups.push(state.done);
  const stateDir = join(state.dir, "state"), out = join(state.dir, "research", lane.key);
  mkdirSync(stateDir);
  mkdirSync(join(out, "shots"), { recursive: true });
  writeFileSync(join(out, "sheet.webp"), "webp");
  writeFileSync(join(out, "shots", "preview.gif"), "gif");
  writeFileSync(join(out, "report.md"), "# report");
  writeFileSync(join(out, "app-password"), "secret");
  writeFileSync(join(out, "huge.mp4"), "too large");
  const toodo = fakeToodo(state.dir, { tooLarge: "huge.mp4", attachments: [{ id: 90, name: "sheet.webp", contentType: "image/webp", size: 4 }] });
  expect(await (await posterFor(stateDir, toodo))(lane, claim)).toBe("toodo:31");
  // The thread gets the review files; the task, which has sheet.webp already, gets the report and the rest.
  expect(toodo.uploads).toEqual(["huge.mp4", "sheet.webp", "preview.gif", "huge.mp4", "report.md", "preview.gif"]);
  expect(toodo.posts).toEqual([expect.objectContaining({ thread_id: 7, attachments: [2, 3] })]);
  expect(toodo.attached).toEqual([{ task_id: 12, attachments: [5, 6] }]);
  // The secret beside them is never uploaded.
  expect(toodo.uploads).not.toContain("app-password");
});

test("attaching a lane's outputs again, as a merge or not-adopted close does after its claim, adds nothing the task has already", async () => {
  const state = withState();
  cleanups.push(state.done);
  const stateDir = join(state.dir, "state"), out = join(state.dir, "research", lane.key);
  mkdirSync(stateDir);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "report.md"), "# report");
  writeFileSync(join(out, "not-adopted.md"), "# Not adopted\nnothing to change\n");
  writeFileSync(join(out, "shot.png"), "png");
  const toodo = fakeToodo(state.dir);
  const deps = depsFor(newWorld(), fakeClock(T0), stateDir, { toodoWriter: toodo.toodoWriter });
  expect(await attachLaneOutput(deps, lane)).toBe("attachment");
  expect(await attachLaneOutput(deps, lane)).toBe("attachment");
  expect(toodo.uploads.toSorted()).toEqual(["not-adopted.md", "report.md", "shot.png"]);
  expect(toodo.attached).toEqual([{ task_id: 12, attachments: [1, 2, 3] }]);
  // A report rewritten to another size is a new file and is attached beside the old one.
  writeFileSync(join(out, "report.md"), "# report, revised");
  expect(await attachLaneOutput(deps, lane)).toBe("attachment");
  expect(toodo.attached).toEqual([{ task_id: 12, attachments: [1, 2, 3] }, { task_id: 12, attachments: [4] }]);
});

/** A lane's output directory with `files`, and what attaching it to the task on `toodo` needs. */
const outputsFor = (files: Record<string, string>, opts: Parameters<typeof fakeToodo>[1]) => {
  const state = withState();
  cleanups.push(state.done);
  const stateDir = join(state.dir, "state"), out = join(state.dir, "research", lane.key);
  mkdirSync(stateDir);
  mkdirSync(out, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(out, name), text);
  const toodo = fakeToodo(state.dir, opts);
  return { out, toodo, deps: depsFor(newWorld(), fakeClock(T0), stateDir, { toodoWriter: toodo.toodoWriter }) };
};
const runOf = (id: string): Lane => ({ ...lane, fileRun: { id, requiredReport: false } });

test("a lane's reports are stored as documents of its task, one per lane run, and only its review files are attached", async () => {
  const { out, toodo, deps } = outputsFor({ "report.md": "# report", "not-adopted.md": "# none", "notes.md": "# notes", "shot.png": "png" }, { documents: true });
  expect(await attachLaneOutput(deps, runOf("run-1"))).toBe("document");
  expect(toodo.puts).toEqual([
    { task_id: 12, name: "not-adopted.md", source: "lane:ap-12-1:run-1", body: "# none" },
    { task_id: 12, name: "report.md", source: "lane:ap-12-1:run-1", body: "# report" },
  ]);
  expect(toodo.uploads).toEqual(["shot.png"]);
  // The close sends again what the auto report did: the same documents, no attachment.
  await attachLaneOutput(deps, runOf("run-1"));
  expect(toodo.documents.size).toBe(2);
  expect(toodo.uploads).toHaveLength(1);
  // The document of one run is not the report of another.
  rmSync(join(out, "report.md"));
  expect(await attachLaneOutput(deps, runOf("run-2"))).toBeUndefined();
  writeFileSync(join(out, "report.md"), "# second");
  await attachLaneOutput(deps, runOf("run-2"));
  expect(toodo.documents.get("report.md lane:ap-12-1:run-1")).toBe("# report");
  expect(toodo.documents.get("report.md lane:ap-12-1:run-2")).toBe("# second");
});

test("a report that could not be stored as a document is attached: a server without documents, a refused one", async () => {
  for (const documents of [undefined, "refused"] as const) {
    const { toodo, deps } = outputsFor({ "report.md": "# report" }, documents ? { documents } : {});
    expect(await attachLaneOutput(deps, lane)).toBe("attachment");
    expect(toodo.puts).toHaveLength(documents ? 1 : 0);
    expect(toodo.attached).toEqual([{ task_id: 12, attachments: [1] }]);
  }
});

test("a document refused on a later call is attached only when its text is not stored yet", async () => {
  const opts: { documents: true | "refused" } = { documents: true };
  const { out, toodo, deps } = outputsFor({ "report.md": "# Café 🙂" }, opts);
  await attachLaneOutput(deps, lane);
  opts.documents = "refused";
  expect(await attachLaneOutput(deps, lane)).toBe("document");
  expect(toodo.uploads).toEqual([]);
  writeFileSync(join(out, "report.md"), "# second report");
  await attachLaneOutput(deps, lane);
  expect(toodo.uploads).toEqual(["report.md"]);
});

test("a report that is too long or not UTF-8 is attached instead, and one that holds a secret goes nowhere", async () => {
  const { out, toodo, deps } = outputsFor({ "report.md": `token ghp_${"a1B2".repeat(9)}`, "not-adopted.md": "x".repeat(256 * 1024 + 1) }, { documents: true });
  expect(await attachLaneOutput(deps, lane)).toBeUndefined();
  expect(toodo.puts).toEqual([]);
  expect(toodo.uploads).toEqual(["not-adopted.md"]);
  writeFileSync(join(out, "report.md"), new Uint8Array([0x23, 0x20, 0xff]));
  expect(await attachLaneOutput(deps, lane)).toBe("attachment");
  expect(toodo.puts).toEqual([]);
});
