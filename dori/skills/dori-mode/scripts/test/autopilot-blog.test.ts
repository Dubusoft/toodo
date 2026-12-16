import { expect, test } from "bun:test";

import { blogCheck } from "../src/autopilot-blog.ts";

const check = (title: string, description = "", refs: string[] = []) => blogCheck({ title, description, refs });
const section = (body: string, heading = "## 겪은 일") => `## Purpose\nwrite it\n\n${heading}\n${body}\n\n## Background\nsee #99`;

test("a blog-post title applies, with nothing recorded yet", () => {
  expect(check("블로그 글: 마이그레이션 회고")).toEqual({ applies: true, reason: 'judged from the title: "블로그 글"', recorded: false });
  expect(check("Write a blog post about retries")).toEqual({ applies: true, reason: 'judged from the title: "blog post"', recorded: false });
});

test("a blog post named only in the description does not apply", () => {
  expect(check("Blog policy cleanup", "Every blog post must link its sources."))
    .toEqual({ applies: false, reason: "no blog-post signal", recorded: true });
});

test("a blog:none ref turns it off and blog:post turns it on, whatever the title", () => {
  expect(check("블로그 초안 쓰기", "", ["blog:none"])).toEqual({ applies: false, reason: "blog:none ref", recorded: true });
  expect(check("Release notes", "", ["blog:post"])).toEqual({ applies: true, reason: "blog:post ref", recorded: false });
});

test("an experience section with a link is recorded; one without a link, or a link outside it, is not", () => {
  expect(check("블로그 글", section("- 작업 기록: https://example.com/log")).recorded).toBe(true);
  expect(check("블로그 글", section("- 배포가 두 번 멈췄다")).recorded).toBe(false);
  expect(check("블로그 글", "## Purpose\nsee https://example.com/log").recorded).toBe(false);
});

test("an English or 경험 기록 heading at levels ## to #### counts, ending at the next heading of its level", () => {
  expect(check("blog post", section("- #12", "### Experience")).recorded).toBe(true);
  expect(check("blog post", section("- #12", "#### 경험 기록")).recorded).toBe(true);
  expect(check("blog post", "## 겪은 일\nno link\n## Later\nhttps://example.com").recorded).toBe(false);
});

test("an experience: ref with a value is recorded; an empty one is not", () => {
  expect(check("블로그 글", "", ["experience:toodo:channel/1/7646"]).recorded).toBe(true);
  expect(check("블로그 글", "", ["experience: "]).recorded).toBe(false);
});

test("each link kind counts: http(s) URL, task id, Toodo ref, file path with a directory and an extension", () => {
  for (const link of ["http://example.com/a", "https://example.com/a", "작업 #123", "toodo:channel/1/7646", "toodo:thread/9", "notes/history/2026-11-24.md:24"]) {
    expect(check("블로그 글", section(`- ${link}`)).recorded).toBe(true);
  }
  for (const text of ["notes without a path", "README.md", "and/or"]) expect(check("블로그 글", section(`- ${text}`)).recorded).toBe(false);
});
