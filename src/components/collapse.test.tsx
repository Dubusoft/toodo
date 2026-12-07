import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Collapse, COLLAPSE_EASING, COLLAPSE_MS } from "@/components/collapse";

type FakeAnimation = { onfinish: (() => void) | null; cancel: () => void };

describe("Collapse", () => {
  let animations: FakeAnimation[];
  let animate: ReturnType<typeof vi.fn>;

  const reduceMotion = (reduce: boolean) =>
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduce && query === "(prefers-reduced-motion: reduce)" }));

  beforeEach(() => {
    animations = [];
    animate = vi.fn(() => {
      const animation: FakeAnimation = { onfinish: null, cancel: vi.fn() };
      animations.push(animation);
      return animation;
    });
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });
  });

  afterEach(() => {
    delete (Element.prototype as { animate?: unknown }).animate;
    vi.unstubAllGlobals();
  });

  it("folds at once, starting no animation, when reduced motion is asked for", () => {
    reduceMotion(true);
    const { rerender } = render(<Collapse open>{<p>Listed</p>}</Collapse>);
    rerender(<Collapse open={false}>{<p>Listed</p>}</Collapse>);
    expect(animate).not.toHaveBeenCalled();
    expect(screen.queryByText("Listed")).toBeNull();
  });

  it("keeps folding content inert until its slide ends, then removes it", () => {
    reduceMotion(false);
    const { rerender } = render(<Collapse open>{<p>Listed</p>}</Collapse>);
    rerender(<Collapse open={false}>{<p>Listed</p>}</Collapse>);
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate.mock.calls[0][1]).toMatchObject({ duration: COLLAPSE_MS, easing: COLLAPSE_EASING });
    expect(screen.getByText("Listed").parentElement).toHaveAttribute("inert");
    act(() => animations[0].onfinish?.());
    expect(screen.queryByText("Listed")).toBeNull();
    expect(animations[0].cancel).toHaveBeenCalled();
  });

  it("starts no animation when its content changes while it stays open or folded", () => {
    reduceMotion(false);
    const { rerender } = render(<Collapse open closed={<p>One running</p>}>{<p>Two listed</p>}</Collapse>);
    rerender(<Collapse open closed={<p>One running</p>}>{<p>Three listed</p>}</Collapse>);
    expect(animate).not.toHaveBeenCalled();
    rerender(<Collapse open={false} closed={<p>One running</p>}>{<p>Three listed</p>}</Collapse>);
    act(() => animations[0].onfinish?.());
    rerender(<Collapse open={false} closed={<p>Two running</p>}>{<p>Three listed</p>}</Collapse>);
    expect(animate).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Two running")).toBeInTheDocument();
  });
});
