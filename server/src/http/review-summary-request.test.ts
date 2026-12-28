import { afterEach, describe, expect, test } from "bun:test";

import {
  REVIEW_SUMMARY_DEADLINE_SEC,
  REVIEW_SUMMARY_PATH,
  type ReviewSummaryOrder,
  type ReviewSummaryOrderReply,
} from "../../../src/lib/review-summary-request.ts";
import { setReviewTimeZone } from "../commands/review.ts";
import { saveReviewSummary } from "../commands/review-summaries.ts";
import { setSetting } from "../storage/settings.ts";
import { finish, newTask, workspace } from "../storage/storage-fixtures.ts";
import { AGENT, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";

/** Noon of a Wednesday. */
const NOON = Temporal.Instant.from("2026-11-04T12:00:00Z").epochMilliseconds / 1000;
const WEEK = { period: "week", from: "2026-11-02" } as const;
const WEEK_QUERY = `${REVIEW_SUMMARY_PATH}?period=week&from=2026-11-02`;

let servers: TestServer[] = [];

afterEach(() => {
  for (const server of servers) server.close();
  servers = [];
});

/** A server at `NOON` in UTC with the workspace `toodo`, whose supervisor answers each order with `reply`. */
async function start(reply: ((order: ReviewSummaryOrder) => Promise<ReviewSummaryOrderReply>) | null = async () => ({ ok: true })) {
  const orders: ReviewSummaryOrder[] = [];
  const server = await startTestServer(reply === null ? {} : {
    reviewSummary: {
      connected: () => true,
      request: (order) => {
        orders.push(order);
        return reply(order);
      },
    },
  });
  servers.push(server);
  const { storage, reader } = server.services;
  const setNow = (now: number) => {
    storage.setClock(() => now);
    reader.setClock(() => now);
  };
  setNow(NOON);
  setReviewTimeZone(storage, "UTC");
  const toodo = workspace(storage, "toodo");
  return {
    server, orders, toodo, setNow,
    press: (body: unknown = WEEK) => server.send("POST", REVIEW_SUMMARY_PATH, WEB, body),
    read: (path = WEEK_QUERY) => server.send("GET", path, WEB, undefined),
  };
}

const status = (pending: unknown, connected = true) => ({ status: 200, body: { ok: true, status: { connected, pending } } });
const writing = (requestedAt: number, secondsLeft = REVIEW_SUMMARY_DEADLINE_SEC) => ({ requestedAt, state: "writing", secondsLeft });

describe("asking for a review summary", () => {
  test("hands over one order for repeated and simultaneous presses, and reading hands over none", async () => {
    const { server, orders, toodo, setNow, press, read } = await start();
    expect((await server.fetch("GET", WEEK_QUERY)).status).toBe(401);
    expect((await server.fetch("POST", REVIEW_SUMMARY_PATH, { token: AGENT, body: JSON.stringify(WEEK) })).status).toBe(401);
    expect(await read()).toEqual(status(null));
    expect(orders).toEqual([]);

    let changes = 0;
    server.services.onChange(() => { changes++; });
    expect(await Promise.all([press(), press()])).toEqual([status(writing(NOON)), status(writing(NOON))]);
    expect(changes).toBe(1);
    setNow(NOON + 60);
    // The same week by a day in it.
    expect(await press({ period: "week", date: "2026-11-08" })).toEqual(status(writing(NOON, 540)));
    expect(await read()).toEqual(status(writing(NOON, 540)));
    const all = { period: "week", from: "2026-11-02", to: "2026-11-08", workspaceId: null, requestedAt: NOON } as const;
    expect(orders).toEqual([all]);

    expect(await read(`${WEEK_QUERY}&workspace_id=${toodo.id}`)).toEqual(status(null));
    expect(await press({ ...WEEK, workspaceId: toodo.id })).toEqual(status(writing(NOON + 60)));
    expect(await press({ period: "custom", from: "2026-11-03", to: "2026-11-04" })).toEqual(status(writing(NOON + 60)));
    expect(orders.slice(1)).toEqual([
      { ...all, workspaceId: toodo.id, requestedAt: NOON + 60 },
      { period: "custom", from: "2026-11-03", to: "2026-11-04", workspaceId: null, requestedAt: NOON + 60 },
    ]);
  });

  test("one press reaches the supervisor while it has not answered the first", async () => {
    const asked = Promise.withResolvers<void>();
    const taken = Promise.withResolvers<ReviewSummaryOrderReply>();
    const { orders, press } = await start(() => {
      asked.resolve();
      return taken.promise;
    });
    const first = press();
    await asked.promise;
    expect(await press()).toEqual(status(writing(NOON)));
    taken.resolve({ ok: true });
    expect(await first).toEqual(status(writing(NOON)));
    expect(orders).toHaveLength(1);
  });

  test("a request fails at the deadline, can be asked for again, and is forgotten after a day", async () => {
    const { orders, setNow, press, read } = await start();
    await press();
    setNow(NOON + REVIEW_SUMMARY_DEADLINE_SEC - 1);
    expect(await read()).toEqual(status(writing(NOON, 1)));
    const late = NOON + REVIEW_SUMMARY_DEADLINE_SEC;
    setNow(late);
    expect(await read()).toEqual(status({ requestedAt: NOON, state: "failed", secondsLeft: 0 }));
    expect(await press()).toEqual(status(writing(late)));
    expect(orders.map((order) => order.requestedAt)).toEqual([NOON, late]);
    setNow(late + 24 * 60 * 60 + 1);
    expect(await read()).toEqual(status(null));
  });

  test("saving the summary ends its request alone, and a refused summary does not", async () => {
    const { server, toodo, press, read } = await start();
    const { storage } = server.services;
    const task = storage.createTask(newTask(toodo, "Add login")).id;
    finish(storage, task);
    await press();
    await press({ ...WEEK, workspaceId: toodo.id });
    const save = (taskIds: number[]) => saveReviewSummary(storage, {
      ...WEEK, workspaceId: null, lines: [{ text: "Sign-in works.", taskIds, nothingLeft: false }], topics: [], asOf: null,
    });
    expect(() => save([])).toThrow("line 1 names no task");
    expect(await read()).toEqual(status(writing(NOON)));
    save([task]);
    expect(await read()).toEqual(status(null));
    expect(await read(`${WEEK_QUERY}&workspace_id=${toodo.id}`)).toEqual(status(writing(NOON)));
  });

  test("an order the supervisor does not take leaves nothing pending, or the failed request it replaced", async () => {
    const alone = await start(null);
    expect(await alone.press()).toEqual({ status: 503, body: { ok: false, error: "the Dori supervisor does not run in this server" } });
    expect(await alone.read()).toEqual(status(null, false));

    let reply = async (): Promise<ReviewSummaryOrderReply> => ({ ok: false, error: "no lead is set up" });
    const { setNow, press, read } = await start(() => reply());
    expect(await press()).toEqual({ status: 400, body: { ok: false, error: "no lead is set up" } });
    expect(await read()).toEqual(status(null));
    reply = async () => ({ ok: true });
    await press();
    setNow(NOON + REVIEW_SUMMARY_DEADLINE_SEC);
    reply = async () => { throw new Error("the supervisor is backoff"); };
    expect(await press()).toEqual({ status: 503, body: { ok: false, error: "the supervisor is backoff" } });
    expect(await read()).toEqual(status({ requestedAt: NOON, state: "failed", secondsLeft: 0 }));
  });

  test("refuses a request that names no period or workspace, and reads an unreadable setting as no requests", async () => {
    const { server, orders, press, read } = await start();
    for (const body of [
      null, [], {}, { period: "decade" }, { period: "custom", from: "2026-11-02" }, { period: "week", from: "2026-13-02" },
      { ...WEEK, to: "2026-11-08" }, { ...WEEK, workspaceId: "1" }, { ...WEEK, workspaceId: 999 },
    ]) {
      expect(await press(body)).toEqual({ status: 400, body: { ok: false, error: expect.any(String) } });
    }
    expect((await server.fetch("POST", REVIEW_SUMMARY_PATH, { token: WEB, body: "{" })).status).toBe(400);
    expect((await press({ ...WEEK, note: "x".repeat(16 * 1024) })).status).toBe(413);
    for (const query of ["", "?period=decade", "?period=custom", "?period=week&workspace_id=999", "?period=week&workspace_id=all"]) {
      expect((await read(`${REVIEW_SUMMARY_PATH}${query}`)).status).toBe(400);
    }
    expect(orders).toEqual([]);

    setSetting(server.services.storage.db, "review_summary_requests", "[{");
    expect(await read()).toEqual(status(null));
    expect(await press()).toEqual(status(writing(NOON)));
  });
});
