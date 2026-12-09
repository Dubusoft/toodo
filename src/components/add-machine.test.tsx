import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AddMachineDialog } from "@/components/add-machine";
import { I18nProvider } from "@/lib/i18n";
import type { Enrollment, MachineRequest, MachineRow } from "@/lib/machines";
import type { RemoteAccessView } from "@/lib/remote-access";

const TOKEN_KEY = "toodo-server-token";

const host: MachineRow = {
  label: "local", name: null, state: "connected", version: "137aa4c", os: "linux", tools: { hc: "0.1.22", omo: null }, toolsError: null, git: { git: "2.47.1", gh: "2.63.0", ghAuth: true }, jobsUnavailable: null,
  accounts: null, config: true, omo: true,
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

const HOST_ID = "gmxaar7rvennbds4pbv2qt5uo4";

const online: RemoteAccessView = { state: "online", handle: "me", service: "https://toodo.dev", relayHost: HOST_ID };

/**
 * The server: lists `machines`, its remote access (`remote`, or none: 404) and its own `addresses` (none by default);
 * a POST is recorded and answered with `answers.enrollment` for an enrollment code.
 */
function serve(
  machines: readonly MachineRow[],
  answers: { enrollment?: Enrollment; remote?: RemoteAccessView; addresses?: readonly string[] } = {},
) {
  localStorage.setItem(TOKEN_KEY, "secret");
  const posted: MachineRequest[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
    if (path === "/api/remote") return answers.remote ? Response.json(answers.remote) : new Response("Not Found", { status: 404 });
    if (path === "/api/machines/addresses") return Response.json({ ok: true, addresses: answers.addresses ?? [] });
    expect(path).toBe("/api/machines");
    if (init?.method !== "POST") return Response.json({ ok: true, machines, jobs: [] });
    const request = JSON.parse(String(init.body)) as MachineRequest;
    posted.push(request);
    return Response.json({ ok: true, enrollment: answers.enrollment && request.op === "enroll-code" ? { ...answers.enrollment, label: request.label } : undefined });
  }));
  return posted;
}

function renderDialog(onClose: () => void = () => {}) {
  localStorage.setItem("toodo-locale", "en");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nProvider>
      <QueryClientProvider client={queryClient}>
        <AddMachineDialog onClose={onClose} />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe("AddMachineDialog", () => {
  it("opens on the pasted commands for macOS or Linux and for PowerShell through toodo.dev and the relay, made for a free name with no other input, and how long they still work", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const opened = Date.now();
    const enrollment: Enrollment = {
      label: "computer-2", code: "Q29kZS1mb3ItdGVzdHMtb25seS0zMi1ieXRlcy1sb25nIQ", fingerprint: "sha256:ab12", listen: null,
      relay: true, relayError: null, expiresAt: opened + 60_000 + 10 * 60_000,
    };
    const posted = serve([host], { enrollment, remote: online });
    renderDialog();
    // The command is made a minute after the dialog opened: its countdown starts from then.
    vi.setSystemTime(opened + 60_000);

    expect(posted).toEqual([]);
    const form = await screen.findByRole("form", { name: "Paste a command" });
    const posix = await within(form).findByLabelText("macOS or Linux (Terminal)");
    expect(posted).toEqual([{ op: "enroll-code", label: "computer-2" }]);
    expect(posix.textContent).toBe(
      `curl -fsSL 'https://toodo.dev/runner-enroll.sh' | DORI_HOST='${HOST_ID}' DORI_LABEL='computer-2' DORI_CODE='${enrollment.code}' DORI_FINGERPRINT='sha256:ab12' sh`,
    );
    expect(within(form).getByLabelText("Windows (PowerShell)").textContent).toBe(
      `$env:DORI_HOST='${HOST_ID}'; $env:DORI_LABEL='computer-2'; $env:DORI_CODE='${enrollment.code}'; $env:DORI_FINGERPRINT='sha256:ab12'; irm 'https://toodo.dev/runner-enroll.ps1' | iex`,
    );
    expect(screen.getByText("Waiting for computer-2 to connect...")).toBeInTheDocument();
    expect(await screen.findByText("It works once, for 10:00 more.")).toBeInTheDocument();
    expect(within(form).getAllByRole("button").map((button) => button.textContent)).toEqual(["Copy", "Copy"]);
    // The name is the only thing to enter: no address, and nothing folded away under Advanced.
    expect(screen.getAllByRole("textbox")).toEqual([within(form).getByLabelText("Name")]);
    expect(screen.queryByText(/Advanced/)).not.toBeInTheDocument();

    // A new name gets its own commands by itself, once it stays put.
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "stu" } });
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "studio" } });
    expect(within(form).queryByLabelText("macOS or Linux (Terminal)")).not.toBeInTheDocument();
    const renamed = await within(form).findByLabelText("macOS or Linux (Terminal)", {}, { timeout: 3000 });
    expect(renamed.textContent).toContain("DORI_LABEL='studio'");
    expect(posted).toEqual([{ op: "enroll-code", label: "computer-2" }, { op: "enroll-code", label: "studio" }]);
  });

  it("closes by itself once the computer its command is for connects, and not for a machine connected before", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const enrollment: Enrollment = {
      label: "computer-2", code: "Q29kZS1mb3ItdGVzdHMtb25seS0zMi1ieXRlcy1sb25nIQ", fingerprint: "sha256:ab12", listen: null,
      relay: true, relayError: null, expiresAt: Date.now() + 10 * 60_000,
    };
    const machines: MachineRow[] = [host, { ...host, label: "studio" }];
    serve(machines, { enrollment, remote: online });
    const onClose = vi.fn();
    renderDialog(onClose);
    const form = await screen.findByRole("form", { name: "Paste a command" });

    // A name already connected gets its command, but that machine being connected does not close the dialog.
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "studio" } });
    expect((await within(form).findByLabelText("macOS or Linux (Terminal)", {}, { timeout: 3000 })).textContent).toContain("DORI_LABEL='studio'");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "computer-2" } });
    expect((await within(form).findByLabelText("macOS or Linux (Terminal)", {}, { timeout: 3000 })).textContent).toContain("DORI_LABEL='computer-2'");
    expect(onClose).not.toHaveBeenCalled();
    machines.push({ ...host, label: "computer-2" });
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("without remote access, opened at the server on a private address, makes the command from that address", async () => {
    vi.stubGlobal("location", { ...window.location, origin: "http://192.168.1.10:47616" });
    const enrollment: Enrollment = {
      label: "computer-2", code: "Q29kZS1mb3ItdGVzdHMtb25seS0zMi1ieXRlcy1sb25nIQ", fingerprint: "sha256:ab12", listen: null,
      relay: false, relayError: null, expiresAt: Date.now() + 10 * 60_000,
    };
    const posted = serve([host], { enrollment, remote: { state: "off", service: "https://toodo.dev" } });
    renderDialog();
    const form = await screen.findByRole("form", { name: "Paste a command" });
    const posix = await within(form).findByLabelText("macOS or Linux (Terminal)");
    expect(posix.textContent).toContain("curl -fsSL 'http://192.168.1.10:47616/runner-enroll/install.sh' | DORI_SERVER='http://192.168.1.10:47616'");
    expect(posted).toEqual([{ op: "enroll-code", label: "computer-2" }]);
  });

  it("without remote access, opened on the server's loopback, uses the first private address it found for itself, and with none asks for remote access instead of an address", async () => {
    vi.stubGlobal("location", { ...window.location, origin: "http://127.0.0.1:47616" });
    const enrollment: Enrollment = {
      label: "computer-2", code: "Q29kZS1mb3ItdGVzdHMtb25seS0zMi1ieXRlcy1sb25nIQ", fingerprint: "sha256:ab12", listen: null,
      relay: false, relayError: null, expiresAt: Date.now() + 10 * 60_000,
    };
    serve([host], { enrollment, addresses: ["http://192.168.1.10:47616", "http://100.101.2.3:47616"] });
    renderDialog();
    const posix = await within(await screen.findByRole("form", { name: "Paste a command" })).findByLabelText("macOS or Linux (Terminal)");
    expect(posix.textContent).toContain("curl -fsSL 'http://192.168.1.10:47616/runner-enroll/install.sh'");
    cleanup();

    const posted = serve([host], { enrollment });
    renderDialog();
    const form = await screen.findByRole("form", { name: "Paste a command" });
    expect(await screen.findByText(/^Link this server to your toodo.dev account/)).toBeInTheDocument();
    expect(within(form).queryByLabelText("macOS or Linux (Terminal)")).not.toBeInTheDocument();
    expect(screen.queryAllByRole("textbox")).toHaveLength(0);
    expect(posted).toEqual([]);
  });
});
