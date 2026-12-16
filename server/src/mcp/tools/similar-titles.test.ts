import { expect, test } from "bun:test";
import { dice, normalizeTitle, similarTitles, titleSimilarity } from "./similar-titles.ts";

test("Titles are compared without case, whitespace, or punctuation, in any script", () => {
  expect(normalizeTitle("Add  search, to the API!").join("")).toBe("addsearchtotheapi");
  expect(normalizeTitle("검색 기능 추가 (API)").join("")).toBe("검색기능추가api");
});

test("The Dice coefficient counts shared character bigrams", () => {
  expect(dice(normalizeTitle("night"), normalizeTitle("nacht"))).toBe(0.25);
  expect(dice(normalizeTitle("Search"), normalizeTitle("search."))).toBe(1);
  expect(dice(normalizeTitle("a"), normalizeTitle("b"))).toBe(0);
});

test("Titles are similar at a Dice of 0.6, or when one contains the other at 4 characters", () => {
  expect(titleSimilarity("Add search to the API", "Add search to API")).toBeGreaterThanOrEqual(0.6);
  expect(titleSimilarity("검색 기능 추가", "검색 기능을 추가")).toBeGreaterThanOrEqual(0.6);
  expect(titleSimilarity("Login", "Fix the login page redirect after OAuth sign-in")).not.toBeNull();
  expect(titleSimilarity("로그인 수정", "로그인 수정 후 리다이렉트 오류와 세션 만료 처리 개선")).not.toBeNull();
  expect(titleSimilarity("API", "Rewrite the API client for mobile")).toBeNull();
  expect(titleSimilarity("Add search", "Write release notes")).toBeNull();
  expect(titleSimilarity("검색 기능 추가", "배포 스크립트 정리")).toBeNull();
});

test("Similar candidates come most similar first, at most the limit", () => {
  const candidates = [
    { title: "Add search to the web app" },
    { title: "Add search" },
    { title: "Write release notes" },
    { title: "Add search to the web app and API" },
    { title: "add search!" },
  ];
  expect(similarTitles("Add search", candidates, 3).map((candidate) => candidate.title))
    .toEqual(["Add search", "add search!", "Add search to the web app"]);
});
