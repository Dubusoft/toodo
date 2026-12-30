import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServerCompatBanner } from "@/components/server-compat-banner";
import { en } from "@/locales/en";
import { MIN_SERVER_VERSION } from "@/platform/server-compat";
import { setToken } from "@/web/session";

const region = en.app.serverTooOld.region;

/** Stands in for the server, whose `app_info` answers `info`; it serves nothing else. */
function answer(info: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url === "/api/rpc/app_info" ? new Response(JSON.stringify(info)) : new Response(null, { status: 404 }),
    ),
  );
}

/** Stands in for a server the request never reaches. */
function fail() {
  vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
}

function renderBanner() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ServerCompatBanner />
    </QueryClientProvider>,
  );
  return client;
}

describe("ServerCompatBanner", () => {
  beforeEach(() => setToken("secret"));
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("warns while the server is older than this build supports, naming both versions", async () => {
    answer({ name: "toodo", version: "1.9.3" });
    renderBanner();

    const warning = await screen.findByRole("alert", { name: region });
    expect(warning).toHaveTextContent("1.9.3");
    expect(warning).toHaveTextContent(MIN_SERVER_VERSION);
  });

  // Each starts from an out-of-date server and checks again, as the reconnect after a restart does (`src/main.tsx`),
  // so the warning going away shows that the check answered and the banner rendered that answer.
  it.each([
    ["a server at or above the minimum", () => answer({ name: "toodo", version: "2.1.1" })],
    ["the demo, which reports no release version", () => answer({ name: "toodo", version: "demo" })],
    ["a request that fails", fail],
  ])("shows nothing once the check finds %s", async (_, nextAnswer) => {
    answer({ name: "toodo", version: "1.9.3" });
    const client = renderBanner();
    await screen.findByRole("alert", { name: region });

    nextAnswer();
    await act(() => client.invalidateQueries());

    await waitFor(() => expect(screen.queryByRole("alert", { name: region })).not.toBeInTheDocument());
  });
});
