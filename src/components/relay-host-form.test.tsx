import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayHostForm } from "@/components/relay-host-form";

const openUrl = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@/web/opener", () => ({ openUrl }));

describe("RelayHostForm", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("opens the toodo.dev account deletion page before any host is set", () => {
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Manage or delete your toodo.dev account" }));

    expect(openUrl).toHaveBeenCalledWith("https://toodo.dev/account/#delete");
  });

  it("turns the demo on and reloads into it", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload });
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Try the demo" }));

    expect(localStorage.getItem("toodo-demo")).not.toBeNull();
    expect(reload).toHaveBeenCalledOnce();
  });
});
