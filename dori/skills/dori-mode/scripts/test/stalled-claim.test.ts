import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { conversationPosts } from "../src/conversation-posts.ts";
import { attachLaneOutput, OwnerPostRefused } from "../src/lane-toodo.ts";
import { renderOwnerPost } from "../src/owner-post.ts";
import { stalledClaim, stalledClaimPost } from "../src/stalled-claim.ts";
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

test("a stalled claim's post is built from the claim's verified facts: the task as its subject, its PRs as links, and never the claim text", () => {
  expect(stalledClaimPost(lane, claim, "Korean")).toEqual({ subject: "로그인 버그", stage: "pr-open", links: [PR1, PR9] });
  // A title not in the owner's language gives way to the task number.
  expect(stalledClaimPost(lane, claim, "English").subject).toBe("Task #12");
  const rendered = renderOwnerPost(stalledClaimPost(lane, claim, "Korean"), "Korean");
  expect(rendered).toBe([
    "로그인 버그: 수정안이 자동 검사를 통과했습니다. 아직 병합 전입니다.",
    "리뷰와 병합 조건이 맞으면 수퍼바이저가 병합합니다.",
    `${PR1} ${PR9}`,
  ].join("\n"));
  expect(rendered).not.toContain(claim.text ?? "");
});

test("a stalled claim's post carries the lane's follow-up suggestions when it made any, and none when the list is empty", () => {
  const followUps = [{ what: "로그아웃 화면도 같은 방식으로 고칩니다", why: "같은 오류가 날 수 있습니다" }];
  expect(stalledClaimPost(lane, claim, "Korean", undefined, followUps).followUps).toEqual(followUps);
  expect(stalledClaimPost(lane, claim, "Korean", undefined, [])).not.toHaveProperty("followUps");
});

type Rpc = { id: unknown; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };

/**
 * A fake toodo-server for task 12 (thread 7): `reply_in_chat` records each post, uploads are numbered in order (an
 * upload named in `tooLarge` is refused 413), and the task lists `attachments` until attach_to_task adds more. With
 * `documents` it has put_task_document, which records each call in `puts` and keeps one body per name and source, listed
 * by the task; `"refused"` refuses every one.
 */
const fakeToodo = (dir: string, opts: { readonly attachments?: unknown[]; readonly tooLarge?: string; readonly documents?: true | "refused" } = {}) => {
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
      const reply = tool("reply_in_chat", "thread_id", "body", "effect_key");
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [reply, ...(opts.documents ? [tool("put_task_document", "task_id")] : [])] } });
    }
    const args = rpc.params?.arguments ?? {};
    switch (rpc.params?.name) {
      case "list_threads": return answer(rpc.id, [{ id: 7, taskId: 12, status: "open" }]);
      case "reply_in_chat":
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

test("a lane that continues a closed one says in its conversation, once per claim, that its PR is open, with what the lane wrote", async () => {
  const state = withState();
  cleanups.push(state.done);
  const { task: _none, ...rest } = lane;
  const continued: Lane = { ...rest, continues: "ap-11-1" };
  const stateDir = join(state.dir, "state"), out = join(state.dir, "research", lane.key);
  mkdirSync(stateDir);
  mkdirSync(out, { recursive: true });
  const summary = { what: "로그인 버그를 고쳤습니다", how: "세션 만료 처리를 바꾸고 다시 로그인해 봤습니다", result: "만료 후에도 다시 로그인되는 것을 확인했습니다" };
  writeFileSync(join(out, "summary.md"), `what: ${summary.what}\nhow: ${summary.how}\nresult: ${summary.result}\n`);
  const toodo = fakeToodo(state.dir);
  const show = stalledClaim(depsFor(newWorld(), fakeClock(T0), stateDir, { toodoWriter: toodo.toodoWriter, ownerLanguage: "Korean" }));
  await show(continued, claim);
  await show(continued, claim);
  expect(conversationPosts(stateDir, lane.key)).toEqual([{ fact: "pr-open:claim-1", text: renderOwnerPost(stalledClaimPost(continued, claim, "Korean", summary), "Korean"), at: T0 }]);
  // A PR link that is not one https link is refused by the check.
  await expect(show(continued, { ...claim, id: "claim-2", pulls: [{ repo: "acme/app pull", number: 1, sha: "abc1234567890" }] })).rejects.toThrow(OwnerPostRefused);
  expect(conversationPosts(stateDir, lane.key)).toHaveLength(1);
  expect([toodo.posts, toodo.uploads]).toEqual([[], []]);
});

test("a stalled claim of a lane with a task posts nothing and gives the task the outputs it lacks, leaving out a file the server rejects", async () => {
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
  await stalledClaim(depsFor(newWorld(), fakeClock(T0), stateDir, { toodoWriter: toodo.toodoWriter }))(lane, claim);
  expect(toodo.posts).toEqual([]);
  expect(conversationPosts(stateDir, lane.key)).toEqual([]);
  expect(toodo.uploads).toEqual(["huge.mp4", "report.md", "preview.gif"]);
  expect(toodo.attached).toEqual([{ task_id: 12, attachments: [2, 3] }]);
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
  // The close sends again what a stalled claim did: the same documents, no attachment.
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
