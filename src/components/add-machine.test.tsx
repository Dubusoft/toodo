import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AddMachineDialog } from "@/components/add-machine";
import { I18nProvider } from "@/lib/i18n";
import type { Enrollment, MachineRequest, MachineRow, RunnerPrecheck } from "@/lib/machines";

const TOKEN_KEY = "toodo-server-token";

const host: MachineRow = {
  label: "local", name: null, state: "connected", version: "137aa4c", os: "linux", tools: { hc: "0.1.22", omo: null }, toolsError: null, jobsUnavailable: null,
  accounts: null, config: true,
};

beforeAll(() => {
  // jsdom has no modal dialogs; Astryx Dialog opens its <dialog> with showModal.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

/**
 * The server: lists `machines` and its own `addresses` (none by default); a POST is recorded and answered with
 * `answers` for a pre-check or an enrollment code.
 */
function serve(
  machines: readonly MachineRow[],
  answers: { precheck?: RunnerPrecheck; enrollment?: Enrollment; addresses?: readonly string[] } = {},
) {
  localStorage.setItem(TOKEN_KEY, "secret");
  const posted: MachineRequest[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
    if (path === "/api/machines/addresses") return Response.json({ ok: true, addresses: answers.addresses ?? [] });
    expect(path).toBe("/api/machines");
    if (init?.method !== "POST") return Response.json({ ok: true, machines, jobs: [] });
    const request = JSON.parse(String(init.body)) as MachineRequest;
    posted.push(request);
    if (request.op === "precheck") return Response.json({ ok: true, precheck: answers.precheck });
    return Response.json({ ok: true, enrollment: answers.enrollment && request.op === "enroll-code" ? { ...answers.enrollment, label: request.label } : undefined });
  }));
  return posted;
}

function renderDialog() {
  localStorage.setItem("toodo-locale", "en");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nProvider>
      <QueryClientProvider client={queryClient}>
        <AddMachineDialog onClose={() => {}} />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe("AddMachineDialog", () => {
  it("explains each failed pre-check of an ssh target, and installs only once the checks pass", async () => {
    const failed: RunnerPrecheck = {
      target: "me@studio", label: "studio", os: "linux", listen: "192.168.1.20:7411",
      problems: [{ code: "no-hc", detail: "hc is not on the login PATH there" }, { code: "no-bun", detail: "bun is not on the PATH there" }],
    };
    const posted = serve([host], { precheck: failed });
    renderDialog();
    // The paste form makes its command as soon as the machines are known.
    await vi.waitFor(() => expect(posted).toEqual([expect.objectContaining({ op: "enroll-code" })]));

    fireEvent.click(screen.getByText(/^Advanced:/));
    const form = screen.getByRole("form", { name: "Over ssh from this server" });
    fireEvent.change(within(form).getByLabelText("ssh target"), { target: { value: "me@studio" } });
    fireEvent.click(within(form).getByRole("button", { name: "Check" }));
    const problems = await screen.findByRole("alert");
    expect(within(problems).getByText(/hc is missing there/)).toBeInTheDocument();
    expect(within(problems).getByText("curl -fsSL https://releases.herdr.dev/core/install.sh | sh")).toBeInTheDocument();
    expect(within(problems).getByText(/Bun is missing there/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Install the runner on studio" })).not.toBeInTheDocument();
    expect(posted).toEqual([expect.objectContaining({ op: "enroll-code" }), { op: "precheck", target: "me@studio", label: "" }]);
  });

  it("opens on the pasted commands for macOS or Linux and for PowerShell, made for a free name with no other input, and how long they still work", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const opened = Date.now();
    const enrollment: Enrollment = {
      label: "computer-2", code: "Q29kZS1mb3ItdGVzdHMtb25seS0zMi1ieXRlcy1sb25nIQ", fingerprint: "sha256:ab12", listen: null,
      relay: true, relayError: null, expiresAt: opened + 60_000 + 10 * 60_000,
    };
    const posted = serve([host], { enrollment });
    renderDialog();
    // The command is made a minute after the dialog opened: its countdown starts from then.
    vi.setSystemTime(opened + 60_000);

    expect(posted).toEqual([]);
    const form = await screen.findByRole("form", { name: "Paste a command" });
    const posix = await within(form).findByLabelText("macOS or Linux (Terminal)");
    expect(posted).toEqual([{ op: "enroll-code", label: "computer-2" }]);
    expect(posix.textContent).toBe(
      `curl -fsSL '${location.origin}/runner-enroll/install.sh' | DORI_SERVER='${location.origin}' DORI_LABEL='computer-2' DORI_CODE='${enrollment.code}' DORI_FINGERPRINT='sha256:ab12' sh`,
    );
    expect(within(form).getByLabelText("Windows (PowerShell)").textContent).toContain(`irm '${location.origin}/runner-enroll/install.ps1' | iex`);
    expect(screen.getByText("Waiting for computer-2 to connect...")).toBeInTheDocument();
    expect(screen.getByText(/connects through the toodo\.dev relay\.$/)).toBeInTheDocument();
    expect(await screen.findByText("It works once, for 10:00 more.")).toBeInTheDocument();
    expect(within(form).getAllByRole("button").map((button) => button.textContent)).toEqual(["Copy", "Copy"]);

    // A new name gets its own commands by itself, once it stays put.
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "stu" } });
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "studio" } });
    expect(within(form).queryByLabelText("macOS or Linux (Terminal)")).not.toBeInTheDocument();
    const renamed = await within(form).findByLabelText("macOS or Linux (Terminal)", {}, { timeout: 3000 });
    expect(renamed.textContent).toContain("DORI_LABEL='studio'");
    expect(posted).toEqual([{ op: "enroll-code", label: "computer-2" }, { op: "enroll-code", label: "studio" }]);
  });

  it("opened through toodo.dev, makes the command with the server's first own address, and under Advanced another or any typed", async () => {
    vi.stubGlobal("location", { ...window.location, origin: "https://dev.toodo.dev" });
    const enrollment: Enrollment = {
      label: "computer-2", code: "Q29kZS1mb3ItdGVzdHMtb25seS0zMi1ieXRlcy1sb25nIQ", fingerprint: "sha256:ab12", listen: null,
      relay: true, relayError: null, expiresAt: Date.now() + 10 * 60_000,
    };
    const posted = serve([host], { enrollment, addresses: ["http://192.168.1.10:47616", "http://100.101.2.3:47616"] });
    renderDialog();
    const form = await screen.findByRole("form", { name: "Paste a command" });
    const posix = await within(form).findByLabelText("macOS or Linux (Terminal)");
    expect(posix.textContent).toContain("curl -fsSL 'http://192.168.1.10:47616/runner-enroll/install.sh'");
    expect(posted).toEqual([{ op: "enroll-code", label: "computer-2" }]);
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(screen.queryByText(/found no address of its own/)).not.toBeInTheDocument();
    expect(screen.getByText(/^Advanced:/).closest("details")).not.toHaveAttribute("open");

    fireEvent.change(screen.getByLabelText("This server's address"), { target: { value: "http://studio.lan:47616" } });
    expect(posix.textContent).toContain("curl -fsSL 'http://studio.lan:47616/runner-enroll/install.sh'");
    expect(posted).toEqual([{ op: "enroll-code", label: "computer-2" }]);
  });

  it("opened through toodo.dev on a server that found no address of its own, asks for one under Advanced before it makes a command", async () => {
    vi.stubGlobal("location", { ...window.location, origin: "https://dev.toodo.dev" });
    const enrollment: Enrollment = {
      label: "computer-2", code: "Q29kZS1mb3ItdGVzdHMtb25seS0zMi1ieXRlcy1sb25nIQ", fingerprint: "sha256:ab12", listen: null,
      relay: false, relayError: null, expiresAt: Date.now() + 10 * 60_000,
    };
    const posted = serve([host], { enrollment });
    renderDialog();
    const form = await screen.findByRole("form", { name: "Paste a command" });
    expect(await screen.findByText(/found no address of its own/)).toBeInTheDocument();
    await vi.waitFor(() => expect(screen.getByText(/^Advanced:/).closest("details")).toHaveAttribute("open"));
    expect(within(form).queryByLabelText("macOS or Linux (Terminal)")).not.toBeInTheDocument();
    expect(posted).toEqual([]);
    fireEvent.change(screen.getByLabelText("This server's address"), { target: { value: "http://192.168.1.10:47616" } });
    const posix = await within(form).findByLabelText("macOS or Linux (Terminal)");
    expect(posix.textContent).toContain("curl -fsSL 'http://192.168.1.10:47616/runner-enroll/install.sh'");
    expect(posted).toEqual([{ op: "enroll-code", label: "computer-2" }]);
  });
});
