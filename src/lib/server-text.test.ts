import { describe, expect, it } from "vitest";
import { messagesFor } from "@/lib/i18n";
import { restatesStatusReason, serverText } from "@/lib/server-text";

const ko = messagesFor("ko");
const en = messagesFor("en");

describe("serverText", () => {
  it("shows the notes the server records on its own in Korean", () => {
    expect(serverText("Paused: Waiting for the API design", ko, "ko")).toBe("일시 중지: Waiting for the API design");
    expect(serverText("Resumed: Ready again", ko, "ko")).toBe("재개: Ready again");
    expect(serverText("Paused: waiting on #3 Build API (in_progress), #4 (planned)", ko, "ko")).toBe(
      "일시 중지: #3 Build API (진행 중), #4 (차단됨) 대기 중",
    );
    expect(serverText("Reopened: Broke the login\nIt was done as merged: Shipped in #12", ko, "ko")).toBe(
      "다시 열림: Broke the login\n이전 결과(반영됨): Shipped in #12",
    );
    expect(serverText("Wait ended early", ko, "ko")).toBe("대기를 일찍 끝냄");
  });

  it("shows the time of a wait in the app's language, after words so Markdown does not read it as a list", () => {
    const shown = serverText("Waiting until 2026-11-10T00:00:00Z: Vendor reply", ko, "ko");

    expect(shown).toMatch(/^대기 중\(.+까지\): Vendor reply$/);
    expect(shown).not.toContain("2026-11-10T00:00:00Z");
    expect(serverText("Wait until 2026-11-10T00:00:00Z ended", ko, "ko")).toMatch(/^대기가 끝남\(.+까지\)$/);
  });

  it("shows a failed automatic backup and push delivery in Korean, keeping their details", () => {
    expect(
      serverText(
        "could not back up into /srv/backups: file error: Not a directory (os error 20); make that directory writable for the toodo-server user, or choose another one under Settings > Backup & restore",
        ko,
        "ko",
      ),
    ).toBe(
      "/srv/backups에 백업하지 못했습니다(file error: Not a directory (os error 20)). toodo-server 사용자가 이 디렉터리에 쓸 수 있게 하거나, 설정 > 백업 및 복원에서 다른 디렉터리를 선택하세요.",
    );
    expect(serverText("the push service refused the notification (403): nope", ko, "ko")).toBe(
      "푸시 서비스가 알림을 거부했습니다(403): nope",
    );
  });

  it("shows why a source checkout cannot be compared with a release in Korean, keeping its version", () => {
    expect(
      serverText(
        "Toodo 0.9.0+abc123 runs from a source checkout, which toodo update updates from git; no release is built from it to compare it with",
        ko,
        "ko",
      ),
    ).toBe("Toodo(0.9.0+abc123)는 소스 체크아웃에서 실행 중이라 toodo update가 git으로 업데이트합니다. 비교할 릴리스가 없습니다.");
  });

  it("tells the notes that repeat a status change reason recorded at the same time", () => {
    const timeline = [
      { status: "in_progress" as const, at: 100, reopened: false, reason: null },
      { status: "planned" as const, at: 200, reopened: false, reason: "Waiting for the API design" },
      { status: "in_progress" as const, at: 300, reopened: false, reason: "Ready again" },
      { status: "planned" as const, at: 400, reopened: false, reason: "Waiting on #3 Build API (in_progress)" },
      { status: "planned" as const, at: 500, reopened: false, reason: "Waiting until 2026-12-09T03:33:00Z: Apple review" },
      { status: "in_progress" as const, at: 600, reopened: false, reason: "Wait until 2026-12-09T03:33:00Z ended" },
      { status: "in_progress" as const, at: 700, reopened: false, reason: "Wait ended early: approved" },
    ];
    const restates = (body: string, at: number) => restatesStatusReason({ kind: "progress", body, at }, timeline);

    expect(restates("Paused: Waiting for the API design", 200)).toBe(true);
    expect(restates("Resumed: Ready again", 300)).toBe(true);
    expect(restates("Paused: waiting on #3 Build API (in_progress)", 400)).toBe(true);
    expect(restates("Paused: Waiting for the API design", 250)).toBe(false);
    expect(restates("Paused: Something else", 200)).toBe(false);
    expect(restates("Resumed: ", 100)).toBe(false);
    expect(restates("Waiting until 2026-12-09T03:33:00Z: Apple review", 500)).toBe(true);
    expect(restates("Waiting until 2026-12-09T03:33:00Z: Apple review", 200)).toBe(false);
    expect(restates("Wait until 2026-12-09T03:33:00Z ended", 600)).toBe(true);
    expect(restates("Wait ended early: approved", 700)).toBe(true);
  });

  it("keeps text it does not know, and the server's English in English", () => {
    expect(serverText("Rebased onto dev; CI is green", ko, "ko")).toBe("Rebased onto dev; CI is green");
    expect(serverText("Paused: Waiting for the API design", en, "en")).toBe("Paused: Waiting for the API design");
  });
});
