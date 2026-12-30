import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { SchedulesPanel } from "@/components/schedules-panel";
import type { ScheduledJob, ScheduleRequest } from "@/lib/supervisor-schedules";
import { chooseOption } from "@/test/app";

const TOKEN_KEY = "toodo-server-token";
const timeZone = { name: "Asia/Seoul", label: "KST" };

const digest: ScheduledJob = {
  name: "gmail-digest", kind: "GMAIL_DIGEST", description: "Gmail digest posted to #daily-reports", cron: "0 6 * * *", everySec: null, tz: "Asia/Seoul",
  text: null, command: ["sh", "-c", "zele digest"], cwd: null, machine: null, heavy: false, catchUp: "once", paused: false,
  nextRunAt: Date.UTC(2026, 10, 28, 21, 0), lastRunAt: Date.UTC(2026, 10, 27, 21, 0), lastResult: "ok", waiting: null, error: null,
};

const tidy: ScheduledJob = { ...digest, name: "memory-tidy", kind: "MEMORY_TIDY", description: null, cron: "0 4 * * *", lastResult: "failed exit 1", error: "memory-tidy exited 1" };

const office: ScheduledJob = { ...digest, name: "office-poll", kind: "OFFICE_POLL", cron: "*/15 9-18 * * 1-5", lastResult: null, error: null };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

/** The server: lists `jobs`; a POST is recorded and answered by `answer`. */
function serve(jobs: readonly ScheduledJob[], answer: (request: ScheduleRequest) => Response = () => Response.json({ ok: true, jobs, timeZone })) {
  localStorage.setItem(TOKEN_KEY, "secret");
  const posted: ScheduleRequest[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/host") return Response.json({ supervisor: { state: "running", starts: 1, lastHeartbeatAt: null, nextStartAt: null } });
    expect(path).toBe("/api/supervisor/schedules");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
    if (init?.method !== "POST") return Response.json({ ok: true, jobs, timeZone });
    const request = JSON.parse(String(init.body)) as ScheduleRequest;
    posted.push(request);
    return answer(request);
  }));
  return posted;
}

/** Chooses `action` in the More menu named `menu` on a routine's row. */
async function choose(row: HTMLElement, menu: string, action: string) {
  fireEvent.click(within(row).getByRole("button", { name: menu }));
  fireEvent.click(await screen.findByRole("menuitem", { name: action }));
}

function renderPanel(language = "ko-KR", onOpenChat: () => void = () => {}) {
  localStorage.setItem("toodo-locale", language.startsWith("ko") ? "ko" : "en");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nProvider>
      <QueryClientProvider client={queryClient}>
        <SchedulesPanel active onOpenChat={onOpenChat} />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe("SchedulesPanel", () => {
  it("stops loading and leaves the supervisor's refusal out while the host restarts it", async () => {
    localStorage.setItem(TOKEN_KEY, "secret");
    vi.stubGlobal("fetch", async (path: string) =>
      path === "/api/host"
        ? Response.json({ supervisor: { state: "backoff", starts: 2, lastHeartbeatAt: null, nextStartAt: Date.now() + 60_000 } })
        : Response.json({ ok: false, error: "the supervisor is backoff" }, { status: 503 }),
    );
    renderPanel("en-US");
    // The Agent section's status says why; the jobs only say they wait for Dori.
    expect(await screen.findByText("Routines show once the agent is running.")).toBeInTheDocument();
    expect(screen.queryByText("Loading routines...")).not.toBeInTheDocument();
    expect(screen.queryByText("the supervisor is backoff")).not.toBeInTheDocument();
  });

  it("lists every job with its schedule as a sentence, its description first and no command or event kind, its next and last run and result, and pauses one", async () => {
    const posted = serve([digest, tidy, office], () => Response.json({ ok: true, jobs: [{ ...digest, paused: true, nextRunAt: null }, tidy, office], timeZone }));
    renderPanel();

    const row = await screen.findByRole("listitem", { name: "루틴 gmail-digest" });
    expect(within(row).getByText("매일 오전 6:00 (KST)")).toBeInTheDocument();
    expect(within(row).getByText("Gmail digest posted to #daily-reports")).toBeInTheDocument();
    expect(within(row).getByText("gmail-digest")).toBeInTheDocument();
    expect(within(row).queryByText("zele digest")).not.toBeInTheDocument();
    expect(within(row).queryByText("GMAIL_DIGEST")).not.toBeInTheDocument();
    expect(within(row).getByText("성공")).toHaveAttribute("title", "자세한 내용: ok");
    const failing = screen.getByRole("listitem", { name: "루틴 memory-tidy" });
    expect(within(failing).getByText("매일 오전 4:00 (KST)")).toBeInTheDocument();
    expect(within(failing).queryByText("MEMORY_TIDY")).not.toBeInTheDocument();
    expect(within(failing).getByText("실패")).toHaveClass("text-destructive");
    expect(within(failing).getByRole("alert")).toHaveTextContent("memory-tidy exited 1");
    expect(within(screen.getByRole("listitem", { name: "루틴 office-poll" })).getByText("*/15 9-18 * * 1-5 (Asia/Seoul)")).toBeInTheDocument();

    // Its actions are in one menu, and the example requests show only while there is no routine.
    expect(within(row).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["gmail-digest 더보기"]);
    expect(screen.queryByRole("list", { name: "요청 예시" })).toBeNull();
    await choose(row, "gmail-digest 더보기", "gmail-digest 일시 중지");
    await vi.waitFor(() => expect(within(row).getAllByText("일시 중지됨")).toHaveLength(2));
    expect(posted).toEqual([{ op: "pause", name: "gmail-digest" }]);
  });

  it("edits only the schedule with the pickers, without the description or command, and saves the schedule as cron in the display time zone", async () => {
    const posted = serve([digest]);
    renderPanel();
    const row = await screen.findByRole("listitem", { name: "루틴 gmail-digest" });
    await choose(row, "gmail-digest 더보기", "gmail-digest 편집");
    const form = within(row).getByRole("form", { name: "gmail-digest 편집" });
    expect(within(form).queryByLabelText(/cron 식/)).not.toBeInTheDocument();
    expect(within(form).queryByText("zele digest")).not.toBeInTheDocument();
    expect(within(form).queryByLabelText(/^설명/)).not.toBeInTheDocument();
    chooseOption(within(form).getByRole("combobox", { name: "반복" }), "매주");
    fireEvent.click(within(form).getByRole("checkbox", { name: "수" }));
    chooseOption(within(form).getByRole("combobox", { name: "시" }), "오전 9시");
    chooseOption(within(form).getByRole("combobox", { name: "분" }), "30분");
    expect(within(form).getByRole("note")).toHaveTextContent("매주 월·수요일 오전 9:30 (KST)");
    fireEvent.click(within(form).getByRole("button", { name: "저장" }));
    await vi.waitFor(() =>
      expect(posted).toEqual([{ op: "edit", name: "gmail-digest", timing: { cron: "30 9 * * 1,3" }, tz: "Asia/Seoul" }]),
    );
  });

  it("turns rerunning an interrupted command on without the schedule, sends both when both change, and offers it for commands only", async () => {
    const command = { ...digest, rerunInterrupted: false };
    const posted = serve([command, { ...digest, name: "brief", command: null, text: "morning brief" }]);
    renderPanel();
    const row = await screen.findByRole("listitem", { name: "루틴 gmail-digest" });
    const open = async () => {
      await choose(row, "gmail-digest 더보기", "gmail-digest 편집");
      const form = within(row).getByRole("form", { name: "gmail-digest 편집" });
      const rerun = within(form).getByRole("checkbox", { name: /^재시작으로 끊기면 다시 실행/ });
      expect(rerun).not.toBeChecked();
      fireEvent.click(rerun);
      return form;
    };
    fireEvent.click(within(await open()).getByRole("button", { name: "저장" }));
    await vi.waitFor(() => expect(posted).toEqual([{ op: "edit", name: "gmail-digest", rerunInterrupted: true }]));
    await vi.waitFor(() => expect(within(row).queryByRole("form")).not.toBeInTheDocument());
    const form = await open();
    chooseOption(within(form).getByRole("combobox", { name: "분" }), "30분");
    fireEvent.click(within(form).getByRole("button", { name: "저장" }));
    await vi.waitFor(() =>
      expect(posted[1]).toEqual({ op: "edit", name: "gmail-digest", timing: { cron: "30 6 * * *" }, tz: "Asia/Seoul", rerunInterrupted: true }),
    );

    const brief = screen.getByRole("listitem", { name: "루틴 brief" });
    await choose(brief, "brief 더보기", "brief 편집");
    expect(within(brief).queryByRole("checkbox", { name: /^재시작으로/ })).not.toBeInTheDocument();
  });

  it("offers no form to add a routine, and asks Dori in the chat instead, also while there is none", async () => {
    serve([]);
    const onOpenChat = vi.fn();
    renderPanel("en-US", onOpenChat);
    expect(await screen.findByText("No routines yet.")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Example requests" })).toHaveTextContent("Every weekday at 9am, summarize my unread Gmail");
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /add/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ask the agent" }));
    expect(onOpenChat).toHaveBeenCalledTimes(1);
  });

  it("edits a cron expression the pickers cannot show under Advanced, and shows why the supervisor refused it", async () => {
    const posted = serve([office], () => Response.json({ ok: false, error: 'schedule office-poll: cron "0 0 31 2 *" never fires' }, { status: 400 }));
    renderPanel("en-US");
    const row = await screen.findByRole("listitem", { name: "Routine office-poll" });
    await choose(row, "Actions of office-poll", "Edit office-poll");
    const form = within(row).getByRole("form", { name: "Edit office-poll" });
    expect(within(form).queryByRole("combobox", { name: "Repeats" })).not.toBeInTheDocument();
    const raw = within(form).getByLabelText(/^A cron expression/);
    expect(raw).toHaveValue("*/15 9-18 * * 1-5");
    fireEvent.change(raw, { target: { value: "0 0 31 2 *" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("never fires");
    expect(posted).toEqual([{ op: "edit", name: "office-poll", timing: { cron: "0 0 31 2 *" }, tz: "Asia/Seoul" }]);
  });
});

