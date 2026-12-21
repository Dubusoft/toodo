import { describe, expect, test } from "bun:test";
import { OWNER_DECISION_KINDS, ownerDecisionKindProblem } from "./decision-text.ts";

const NEUTRAL = "Which pricing tier should the launch use?";

describe("ownerDecisionKindProblem", () => {
  test("refuses a missing or empty kind and names --kind", () => {
    expect(ownerDecisionKindProblem({ question: NEUTRAL })).toContain("--kind");
    expect(ownerDecisionKindProblem({ kind: "", question: NEUTRAL })).toContain("--kind");
  });

  test("refuses an unknown kind and names it", () => {
    const problem = ownerDecisionKindProblem({ kind: "tech", question: NEUTRAL });
    expect(problem).toContain("--kind");
    expect(problem).toContain("tech");
  });

  test("accepts every allowed kind with a neutral question", () => {
    for (const kind of OWNER_DECISION_KINDS) expect(ownerDecisionKindProblem({ kind, question: NEUTRAL })).toBeUndefined();
  });

  test("refuses retry wording in English and Korean for every kind", () => {
    for (const kind of OWNER_DECISION_KINDS) {
      expect(typeof ownerDecisionKindProblem({ kind, question: "Please try again after the build fails" })).toBe("string");
      expect(typeof ownerDecisionKindProblem({ kind, question: "빌드가 실패했으니 재시도 해주세요" })).toBe("string");
    }
  });

  test("refuses QA wording", () => {
    expect(typeof ownerDecisionKindProblem({ kind: "product", question: "Can you run QA on the new page?" })).toBe("string");
    expect(typeof ownerDecisionKindProblem({ kind: "product", question: "Please test it on your phone" })).toBe("string");
    expect(typeof ownerDecisionKindProblem({ kind: "product", question: "화면 검수 부탁드립니다" })).toBe("string");
  });

  test("refuses login wording except for a 2fa request", () => {
    expect(typeof ownerDecisionKindProblem({ kind: "cost", question: "Please log in to the dashboard" })).toBe("string");
    expect(typeof ownerDecisionKindProblem({ kind: "cost", question: "대시보드에 로그인 해주세요" })).toBe("string");
    expect(ownerDecisionKindProblem({ kind: "2fa", question: "Send the code for the login on the vendor dashboard" })).toBeUndefined();
  });

  test("refuses account and console setting changes for every kind", () => {
    const asks = [
      "GitHub App 설정에서 권한을 Pull requests·Contents 쓰기로 올리고, 조직 설치 화면에서 새 권한을 승인해 주세요.",
      "Please raise the GitHub App permissions to write and approve them on the org installation",
      "Change the webhook setting in the dashboard",
    ];
    for (const kind of OWNER_DECISION_KINDS) {
      for (const question of asks) expect(ownerDecisionKindProblem({ kind, question })).toContain("change an account or console setting");
    }
  });

  test("still accepts a cost, secret and 2fa question about accounts", () => {
    expect(ownerDecisionKindProblem({ kind: "cost", question: "Is the subscription upgrade to the Team plan worth the monthly cost?" })).toBeUndefined();
    expect(ownerDecisionKindProblem({ kind: "2fa", question: "Send the 2FA code that reaches your phone" })).toBeUndefined();
    expect(ownerDecisionKindProblem({ kind: "secret", question: "Provide the NPM API token for publishing" })).toBeUndefined();
  });

  test("still accepts a product question about permissions or settings", () => {
    expect(ownerDecisionKindProblem({ kind: "product", question: "Should we change the permission model for shared workspaces?" })).toBeUndefined();
    expect(ownerDecisionKindProblem({ kind: "product", question: "앱 설정 화면에 권한 관리 기능을 추가할까요?" })).toBeUndefined();
    expect(ownerDecisionKindProblem({ kind: "product", question: "새 사용자의 기본 설정을 어둡게 바꿀까요?" })).toBeUndefined();
  });
});
