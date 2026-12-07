import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DoriSecretsPanel } from "@/components/dori-secrets-panel";
import type { DoriSecretEntry, DoriSecretsPage, DoriSecretsView } from "@/lib/dori-secrets";
import { apiRequest } from "@/web/session";

vi.mock("@/web/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/web/session")>()),
  apiRequest: vi.fn(),
}));

const request = vi.mocked(apiRequest);

/** A value only these tests type: it may leave in a request body, and must never come back or stay on the page. */
const CANARY = "canary-3f9c1e7a-value";

const NOW = Date.UTC(2026, 11, 3, 9, 0);

const entry = (name: string, over: Partial<DoriSecretEntry> = {}): DoriSecretEntry => ({
  name,
  updatedAt: null,
  masked: "••••••",
  repos: [],
  lanes: [],
  ...over,
});

const ENTRIES = [
  entry("GH_TOKEN", { updatedAt: NOW - 5 * 60_000, masked: "gh…90", repos: ["Dubusoft/site", "Dubusoft/toodo"], lanes: ["ap-*"] }),
  entry("NPM_TOKEN"),
];

const view = (entries: readonly DoriSecretEntry[] = ENTRIES): DoriSecretsView => ({ dir: "/home/a/.dori/secrets", error: null, entries });

const page = (reauth: DoriSecretsPage["reauth"] = "none", reauthReason: string | null = null): DoriSecretsPage => ({
  ...view(),
  reauth,
  reauthReason,
});

type Sent = { path: string; method: string; body: unknown };

/**
 * Answers the panel's requests as the server would: `first` for the list, and each change with the
 * next of `changes`, a view or the refusal it throws. Keeps every change sent and every answer.
 */
function serve(first: DoriSecretsPage, changes: (DoriSecretsView | Error)[] = []) {
  const sent: Sent[] = [];
  const answers: string[] = [];
  request.mockImplementation(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    let answer: DoriSecretsPage | DoriSecretsView | Error = first;
    if (method !== "GET") {
      sent.push({ path, method, body: JSON.parse(String(init.body)) });
      answer = changes.shift() ?? new Error("no answer for this change");
    }
    if (answer instanceof Error) throw answer;
    const body = JSON.stringify(answer);
    answers.push(body);
    return new Response(body, { status: method === "POST" ? 201 : 200 });
  });
  return { sent, answers };
}

function renderPanel() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DoriSecretsPanel active />
    </QueryClientProvider>,
  );
}

function onPage(value: string): boolean {
  return document.body.innerHTML.includes(value) || [...document.querySelectorAll("input")].some((input) => input.value.includes(value));
}

beforeEach(() => {
  request.mockReset();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("DoriSecretsPanel", () => {
  it("lists each secret by name and masked form, with when it changed and what uses it", async () => {
    serve(page());
    renderPanel();
    const token = await screen.findByRole("listitem", { name: "GH_TOKEN" });
    expect(within(token).getByText("gh…90")).toBeInTheDocument();
    expect(within(token).getByText("5 min. ago")).toHaveAttribute("datetime", new Date(NOW - 5 * 60_000).toISOString());
    expect(token).toHaveTextContent("Dubusoft/site, Dubusoft/toodo");
    expect(token).toHaveTextContent("ap-*");
    expect(within(screen.getByRole("listitem", { name: "NPM_TOKEN" })).getByText("••••••")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Work secret keys" })).toBeInTheDocument();
    expect(screen.queryByText("dori secret exec -- <command>", { exact: false })).toBeNull();
    expect(screen.queryByText("/home/a/.dori/secrets", { exact: false })).toBeNull();
  });

  it("adds a secret from a hidden field that is empty again once the server answers, refusing or not", async () => {
    const { sent } = serve(page(), [
      new Error("SECRET_STORE_FAILED: the secret store cannot be written"),
      view([...ENTRIES, entry("DEPLOY_KEY", { masked: "ca…ue" })]),
    ]);
    renderPanel();
    const form = await screen.findByRole("form", { name: "Add a secret key" });
    const name = within(form).getByLabelText("Name");
    const value = within(form).getByLabelText("Value");
    expect(value).toHaveAttribute("type", "password");
    expect(value).toHaveAttribute("autocomplete", "new-password");
    expect(value).toHaveValue("");

    fireEvent.change(name, { target: { value: "DEPLOY_KEY" } });
    fireEvent.change(value, { target: { value: CANARY } });
    fireEvent.click(within(form).getByRole("button", { name: "Add secret key" }));
    expect(await within(form).findByText("SECRET_STORE_FAILED: the secret store cannot be written")).toBeInTheDocument();
    expect(value).toHaveValue("");
    expect(name).toHaveValue("DEPLOY_KEY");
    expect(onPage(CANARY)).toBe(false);

    fireEvent.change(value, { target: { value: CANARY } });
    fireEvent.click(within(form).getByRole("button", { name: "Add secret key" }));
    expect(await screen.findByRole("listitem", { name: "DEPLOY_KEY" })).toHaveTextContent("ca…ue");
    expect(value).toHaveValue("");
    expect(name).toHaveValue("");
    expect(sent).toEqual([
      { path: "/api/dori/secrets", method: "POST", body: { name: "DEPLOY_KEY", value: CANARY } },
      { path: "/api/dori/secrets", method: "POST", body: { name: "DEPLOY_KEY", value: CANARY } },
    ]);
  });

  it("asks for the server password only where the connection needs it, and changes nothing where none is allowed", async () => {
    serve(page("none"));
    const local = renderPanel();
    await screen.findByRole("listitem", { name: "GH_TOKEN" });
    expect(screen.queryByLabelText("Server password")).toBeNull();
    local.unmount();

    const { sent } = serve(page("password"), [view()]);
    const remote = renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Delete GH_TOKEN" }));
    const confirm = screen.getByRole("alertdialog", { name: "Confirm delete of GH_TOKEN" });
    expect(within(confirm).getByLabelText("Server password")).toHaveAttribute("type", "password");
    const form = screen.getByRole("form", { name: "Add a secret key" });
    const password = within(form).getByLabelText("Server password");
    expect(password).toHaveAttribute("autocomplete", "current-password");
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "DEPLOY_KEY" } });
    fireEvent.change(within(form).getByLabelText("Value"), { target: { value: CANARY } });
    expect(within(form).getByRole("button", { name: "Add secret key" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.change(password, { target: { value: "server-password" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add secret key" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ path: "/api/dori/secrets", method: "POST", body: { name: "DEPLOY_KEY", value: CANARY, password: "server-password" } });
    expect(password).toHaveValue("");
    remote.unmount();

    const reason = "use HTTPS or the relay to change secrets remotely";
    serve(page("refused", reason));
    renderPanel();
    const token = await screen.findByRole("listitem", { name: "GH_TOKEN" });
    expect(screen.getByRole("status")).toHaveTextContent("Can be changed only on the server computer.");
    expect(screen.queryByText(reason, { exact: false })).toBeNull();
    expect(within(token).getByText("gh…90")).toBeInTheDocument();
    expect(token).not.toHaveTextContent("Dubusoft/site");
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("form")).toBeNull();
    expect(screen.queryByLabelText("Server password")).toBeNull();
  });

  it("deletes a secret only once its confirmation is accepted", async () => {
    const { sent } = serve(page(), [view(ENTRIES.filter((e) => e.name !== "GH_TOKEN"))]);
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Delete GH_TOKEN" }));
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "Confirm delete of GH_TOKEN" })).getByRole("button", { name: "Keep" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("listitem", { name: "GH_TOKEN" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Delete GH_TOKEN" }));
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "Confirm delete of GH_TOKEN" })).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("listitem", { name: "GH_TOKEN" })).toBeNull());
    expect(sent).toEqual([{ path: "/api/dori/secrets/GH_TOKEN", method: "DELETE", body: {} }]);
  });

  it("never shows a value: the answers and the page hold masked forms only", async () => {
    const replaced = view(ENTRIES.map((e) => (e.name === "GH_TOKEN" ? { ...e, updatedAt: NOW, masked: "ca…ue" } : e)));
    const { sent, answers } = serve(page(), [replaced]);
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Replace GH_TOKEN" }));
    const form = screen.getByRole("form", { name: "Replace GH_TOKEN" });
    const field = within(form).getByLabelText("New value of GH_TOKEN");
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveValue("");
    fireEvent.change(field, { target: { value: CANARY } });
    expect(onPage(CANARY)).toBe(true);

    fireEvent.click(within(form).getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(screen.queryByRole("form", { name: "Replace GH_TOKEN" })).toBeNull());
    expect(within(screen.getByRole("listitem", { name: "GH_TOKEN" })).getByText("ca…ue")).toBeInTheDocument();
    expect(sent).toEqual([{ path: "/api/dori/secrets/GH_TOKEN", method: "PUT", body: { value: CANARY } }]);
    expect(answers).toHaveLength(2);
    expect(answers.filter((answer) => answer.includes(CANARY))).toEqual([]);
    expect(onPage(CANARY)).toBe(false);
  });
});
