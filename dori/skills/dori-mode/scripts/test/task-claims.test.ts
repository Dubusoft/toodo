import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { tasksReadIn } from "../src/lead-wakes.ts";
import { tasksStated, unreadTaskClaims } from "../src/task-claims.ts";
import { withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const record = (message: Record<string, unknown>): string => JSON.stringify({ type: "message", timestamp: "2026-12-16T10:00:00.000Z", message });
const call = (id: string, name: string, args: Record<string, unknown>): string =>
  record({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
const result = (toolCallId: string, text: string, extra: Record<string, unknown> = {}): string =>
  record({ role: "toolResult", toolCallId, content: [{ type: "text", text }], isError: false, ...extra });
const session = (...records: string[]): string => {
  const state = withState();
  cleanups.push(state.done);
  const file = join(state.dir, "lead.jsonl");
  writeFileSync(file, records.join("\n"));
  return file;
};

test("a reply that says why, what was decided or what is left states the task's content", () => {
  expect(tasksStated("#12는 세션 만료를 30분으로 늘렸습니다.")).toEqual([12]);
  expect(tasksStated("#12는 캐시 때문에 채택하지 않기로 했고, #13은 진행 중입니다.")).toEqual([12]);
  expect(tasksStated("#12는 읽고 보낸 메일이 태스크 시작을 막지 않게 했습니다.")).toEqual([12]);
  expect(tasksStated("원인은 #12에 적힌 대로 캐시입니다.")).toEqual([12]);
  expect(tasksStated("#12 is done.\n- it replaced the poller because of the rate limit")).toEqual([12]);
});

test("a status, a next step, a pull request or another repository's number states no content", () => {
  for (const text of [
    "#12는 진행 중입니다.", "#12는 완료됐고 #13은 검토 중입니다.", "#12를 읽어 보고 말씀드리겠습니다.", "#12로 등록했습니다.", "#12 is in review.",
    "PR #40에서 원인을 고쳤습니다.", "example/portal#40 때문입니다.", "번호 없이 결정한 이유입니다.",
  ]) expect(tasksStated(text)).toEqual([]);
});

test("a claim is refused until the session has read that task, and another task's read does not count", () => {
  const claim = "#12는 비용 때문에 접었습니다.";
  const other = session(call("a", "mcp_toodo_get_task_context", { id: 120 }), result("a", '{"id":120,"related":[{"id":12}]}'));
  expect(unreadTaskClaims(claim, other)).toStartWith("SEND_TASK_UNREAD #12: nothing was posted.");
  expect(unreadTaskClaims(claim, other)).toContain('get_task_context {"id": 12}');
  const read = session(call("a", "mcp_toodo_get_task_context", { id: 12 }), result("a", '{"id":12}'));
  expect(unreadTaskClaims(claim, read)).toBeUndefined();
  expect(unreadTaskClaims("#12는 진행 중입니다.", other)).toBeUndefined();
  expect(unreadTaskClaims(claim, undefined)).toBeUndefined();
  expect(unreadTaskClaims(claim, "/nonexistent/lead.jsonl")).toBeUndefined();
});

test("reads in an eval cell count by the calls omo recorded, failed ones and searches do not", () => {
  const nested = (name: string, args: Record<string, unknown>, status = "ok") => ({ name, arguments: args, status });
  const file = session(
    call("a", "eval", { code: "await parallel(ids.map((id) => () => tool.mcp_toodo_get_task_context({ id })))" }),
    result("a", "...", { nestedCalls: { calls: [
      nested("mcp_toodo_get_task_context", { id: 12 }), nested("mcp_toodo_get_task", { id: 13 }),
      nested("mcp_toodo_get_task_context", { id: 14 }, "error"), nested("mcp_toodo_search_tasks", { query: "15" }),
    ] } }),
    call("b", "mcp_toodo_get_task", { id: 16 }), result("b", "no such task", { isError: true }),
    call("c", "eval", { code: 'print(await mcp("get_task_context", { id: 17 }))' }), result("c", "{}"),
    call("d", "mcp_toodo_create_task", { title: "x" }), result("d", '{"id":18}'),
  );
  expect([...tasksReadIn(file)].sort()).toEqual([12, 13, 17, 18]);
});
