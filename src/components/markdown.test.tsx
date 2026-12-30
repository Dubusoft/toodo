import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ShowMessageInChat } from "@/components/chat/conversation";
import { commands, type Task } from "@/lib/bindings";
import Markdown from "./markdown";

const openUrl = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@/web/opener", () => ({ openUrl }));
vi.mock("@/lib/bindings", () => ({ commands: { listTasks: vi.fn() } }));

describe("Markdown", () => {
  beforeEach(() => openUrl.mockClear());

  it("renders headings, task lists, and code blocks", () => {
    const { container } = render(<Markdown source={"## Plan\n\n- [x] done\n- [ ] next\n\n```ts\nconst a = 1;\n```"} />);

    expect(screen.getByRole("heading", { name: "Plan" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getAllByRole("img").map((glyph) => glyph.getAttribute("aria-label"))).toEqual(["Done", "Not done"]);
    expect(container.querySelector("pre")).toHaveTextContent("const a = 1;");
  });

  it("shows raw HTML as text instead of rendering it", () => {
    const { container } = render(
      <Markdown source={'<script>alert(1)</script>\n\n<img src="x" onerror="alert(2)">'} />,
    );

    expect(container.querySelector("script, img")).toBeNull();
    expect(container).toHaveTextContent("<script>alert(1)</script>");
  });

  it("strikes through only double tildes, so home paths and ranges stay plain", () => {
    const source = "Logs (~/.dori/out) and (~/.toodo/in) took 10~20 min, 30~40 min. ~~old plan~~ dropped";
    const { container } = render(<Markdown source={source} />);

    expect([...container.querySelectorAll("del")].map((del) => del.textContent)).toEqual(["old plan"]);
    expect(container).toHaveTextContent("Logs (~/.dori/out) and (~/.toodo/in) took 10~20 min, 30~40 min.");
  });

  it("keeps the backslashes of Windows paths, while other escapes still work", () => {
    const source =
      "Out in C:\\Users\\hsnam\\.toodo\\runner\\lanes\\ap-782-1\\out\\VFT and **%USERPROFILE%\\.toodo**. " +
      "\\*not emphasis\\* and `C:\\a\\.b`";
    const { container } = render(<Markdown source={source} />);

    expect(container).toHaveTextContent(
      "Out in C:\\Users\\hsnam\\.toodo\\runner\\lanes\\ap-782-1\\out\\VFT and %USERPROFILE%\\.toodo. *not emphasis* and C:\\a\\.b",
    );
    expect(container.querySelector("strong")).toHaveTextContent(/^%USERPROFILE%\\\.toodo$/);
    expect(container.querySelector("em")).toBeNull();
  });

  it("drops links that are not web or mail links", () => {
    const { container } = render(<Markdown source={"[run](javascript:alert(1)) and [file](docs/a.md)"} />);

    expect(container.querySelector("a")).toBeNull();
    expect(container).toHaveTextContent("run and file");
  });

  it("opens web links in the system browser instead of navigating", () => {
    render(<Markdown source={"See [docs](https://example.com/docs) and ![logo](https://example.com/a.png)"} />);

    const link = screen.getByRole("link", { name: "docs" });
    expect(fireEvent.click(link)).toBe(false);
    expect(openUrl).toHaveBeenCalledWith("https://example.com/docs");
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "logo" })).toHaveAttribute("href", "https://example.com/a.png");
  });

  describe("ordered list numbers", () => {
    // The numbers a reader sees, list by list: an item shows its own value, else one more than the item before it.
    const shownNumbers = (container: HTMLElement) =>
      [...container.querySelectorAll("ol")].map((list) => {
        let next = list.start;
        return [...list.children].map((item) => {
          const shown = item.hasAttribute("value") ? (item as HTMLLIElement).value : next;
          next = shown + 1;
          return shown;
        });
      });
    const numbersOf = (source: string) => shownNumbers(render(<Markdown source={source} />).container);

    it("resumes a list at the number written after a paragraph", () => {
      expect(numbersOf("1. one\n\nAside.\n\n2. two\n\nAside.\n\n3. three")).toEqual([[1], [2], [3]]);
    });

    it("keeps the written numbers of un-indented lists that Markdown merges into one", () => {
      const source = "1. Question\n1. Yes\n2. No\n2. Question\n1. Yes\n2. No";

      expect(numbersOf(source)).toEqual([[1, 1, 2, 2, 1, 2]]);
      expect(numbersOf(`> ${source.replaceAll("\n", "\n> ")}`)).toEqual([[1, 1, 2, 2, 1, 2]]);
    });

    it("counts up from the start when every item repeats one number", () => {
      expect(numbersOf("1. a\n1. b\n1. c")).toEqual([[1, 2, 3]]);
      expect(numbersOf("4. a\n4. b")).toEqual([[4, 5]]);
    });

    it("keeps the numbers of a list nested in an item", () => {
      expect(numbersOf("3. a\n   1. x\n   5. y\n4. b\n\n- c\n\n  7. z")).toEqual([[3, 4], [1, 5], [7]]);
    });

    it("gives bulleted and task lists no numbers", () => {
      const { container } = render(<Markdown source={"- a\n- b\n\n* [x] done\n* [ ] next"} />);

      expect(container.querySelectorAll("li")).toHaveLength(4);
      expect(container.querySelector("[value], [start], [style]")).toBeNull();
    });

    it("widens the padding by a character for each extra digit of the widest number shown", () => {
      const paddingOf = (source: string) =>
        render(<Markdown source={source} />).container.querySelector("ol")?.style.paddingLeft;

      expect(paddingOf("8. a\n9. b")).toBe("");
      expect(paddingOf("9. a\n10. b")).toBe("calc(var(--spacing) * 5 + 1ch)");
      // Counted automatically up to 10.
      expect(paddingOf("9. a\n9. b")).toBe("calc(var(--spacing) * 5 + 1ch)");
      expect(paddingOf("100. a")).toBe("calc(var(--spacing) * 5 + 2ch)");
    });
  });

  describe("un-indented lines right after a list item", () => {
    // What a reader sees from top to bottom: each block's tag and text, an ordered item's with the number written for it.
    const blocksOf = (source: string, variant?: "chat") => {
      const { container } = render(<Markdown source={source} variant={variant} />);
      const textOf = (element: Element) => element.textContent.trim().replace(/\n+/g, "\n");
      const describeBlock = (block: Element): unknown => {
        if (!block.matches("ol, ul, blockquote")) return `${block.localName}: ${textOf(block)}`;
        return [block.localName, ...[...block.children].map((child) => {
          if (child.localName !== "li") return describeBlock(child);
          const number = child.getAttribute("value") ?? (block as HTMLOListElement).start;
          return block.localName === "ol" ? `${number}. ${textOf(child)}` : textOf(child);
        })];
      };
      return [...container.firstElementChild!.children].map(describeBlock);
    };

    it("stand outside the list in a chat, between questions with numbered choices", () => {
      const source = "Q1. Keep the old photos?\n1. Keep\n2. Leave out\nQ2. Where to start?\n1. Cover\n2. Index\nTell me both.";

      expect(blocksOf(source, "chat")).toEqual([
        "p: Q1. Keep the old photos?",
        ["ol", "1. Keep", "2. Leave out"],
        "p: Q2. Where to start?",
        ["ol", "1. Cover", "2. Index"],
        "p: Tell me both.",
      ]);
      expect(blocksOf(`> ${source.replaceAll("\n", "\n> ")}`, "chat")).toEqual([
        ["blockquote", "p: Q1. Keep the old photos?", ["ol", "1. Keep", "2. Leave out"], "p: Q2. Where to start?",
          ["ol", "1. Cover", "2. Index"], "p: Tell me both."],
      ]);
    });

    it("leave a nested list, and the items after them keep their numbers", () => {
      expect(blocksOf("3. a\n   - x\nAside with **bold**\nand more.\n4. b\n5. c", "chat")).toEqual([
        ["ol", "3. a\nx"],
        "p: Aside with bold\nand more.",
        ["ol", "4. b", "5. c"],
      ]);
    });

    it("start a new line after a hard break too", () => {
      expect(blocksOf("- a  \nAside.", "chat")).toEqual([["ul", "a"], "p: Aside."]);
    });

    it.each([
      ["an indented line", "1. a\n   more\n2. b\n more"],
      ["a line indented to the outer item", "- a\n  - b\n  more"],
      ["nested lists", "1. a\n   - x\n   - y\n2. b"],
      ["a code block", "1. a\n   ```\n   1. x\n   Q\n   ```\n2. b\n\n```\n1. a\nQ\n```"],
      ["a quote", "- > a\nmore\n\n> b\nmore"],
    ])("change nothing but the line breaks for %s", (_, source) => {
      const html = (variant?: "chat") => render(<Markdown source={source} variant={variant} />).container.innerHTML;

      expect(html("chat").replaceAll("<br>", "")).toBe(html());
    });

    it("stay in the item outside a chat, where text may be wrapped at a fixed width", () => {
      expect(blocksOf("- a sentence that\ngoes on")).toEqual([["ul", "a sentence that\ngoes on"]]);
    });
  });

  describe("single newlines", () => {
    // The text of each block that holds text, with a "/" where a line break shows.
    const linesOf = (source: string, variant?: "chat" | "document") => {
      const { container } = render(<Markdown source={source} variant={variant} />);
      container.querySelectorAll("br").forEach((lineBreak) => lineBreak.replaceWith("/"));
      return [...container.querySelectorAll("p, li, pre, td")].map((block) => block.textContent.replace(/\s+/g, " ").trim());
    };

    it.each([
      ["a paragraph", "Two questions.\nQ1. Which cover?\r\nQ2. Which size?\n\nThanks.", ["Two questions./ Q1. Which cover?/ Q2. Which size?", "Thanks."]],
      ["bold text and links", "**a\nb** and [c\nd](https://example.com)", ["a/ b and c/ d"]],
      ["a list item's indented line", "- a\n  more\n- b", ["a/ more", "b"]],
      ["a quote", "> a\n> b", ["a/ b"]],
      ["a hard break, once", "a  \nb\\\nc", ["a/ b/ c"]],
    ])("start a new line in a chat in %s", (_, source, lines) => {
      expect(linesOf(source, "chat")).toEqual(lines);
    });

    it("add no line breaks to code blocks and tables in a chat", () => {
      expect(linesOf("```\na\nb\n```\n\n| h |\n| - |\n| c |\n| d |", "chat")).toEqual(["a b", "c", "d"]);
    });

    it.each([undefined, "document"] as const)("run on outside a chat (%s)", (variant) => {
      expect(linesOf("wrapped at a\nfixed width", variant)).toEqual(["wrapped at a fixed width"]);
    });
  });

  describe("document images", () => {
    const source = "![a](http://example.com/a.png)";
    afterEach(() => vi.unstubAllGlobals());

    it("requests an http image over https on an https page", () => {
      vi.stubGlobal("location", { ...window.location, protocol: "https:" });
      render(<Markdown source={source} variant="document" />);

      expect(screen.getByRole("img", { name: "a" })).toHaveAttribute("src", "https://example.com/a.png");
    });

    it("keeps the http address on an http page", () => {
      render(<Markdown source={source} variant="document" />);

      expect(screen.getByRole("img", { name: "a" })).toHaveAttribute("src", "http://example.com/a.png");
    });

    it("becomes a link to the original address when the image fails to load", () => {
      vi.stubGlobal("location", { ...window.location, protocol: "https:" });
      render(<Markdown source={source} variant="document" />);

      fireEvent.error(screen.getByRole("img", { name: "a" }));

      expect(screen.queryByRole("img")).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: "a" })).toHaveAttribute("href", "http://example.com/a.png");
    });
  });

  describe("task numbers", () => {
    const source = "Done in #12, not #99. `#12` and [docs](https://example.com/a#12) and https://example.com/b#12";

    it("stay text without onShowTask", () => {
      const { container } = render(<Markdown source={source} />);

      expect(screen.queryByRole("button")).toBeNull();
      expect(container).toHaveTextContent("Done in #12, not #99.");
    });

    it("link to tasks that exist, outside code and links", async () => {
      vi.mocked(commands.listTasks).mockResolvedValue({
        status: "ok",
        data: [{ id: 12, title: "Fix login" } as Task],
      });
      const onShowTask = vi.fn();
      const { container } = render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <Markdown source={source} onShowTask={onShowTask} />
        </QueryClientProvider>,
      );

      const link = await screen.findByRole("button", { name: "Open task #12: Fix login" });
      expect(link).toHaveTextContent(/^#12$/);
      expect(screen.getAllByRole("button")).toHaveLength(1);
      expect(container.querySelector("code")).toHaveTextContent("#12");
      expect(screen.getByRole("link", { name: "docs" })).toHaveAttribute("href", "https://example.com/a#12");
      expect(screen.getByRole("link", { name: "https://example.com/b#12" })).toBeInTheDocument();
      expect(container).toHaveTextContent("not #99.");
      fireEvent.click(link);
      expect(onShowTask).toHaveBeenCalledWith(12);
    });
  });

  describe("chat message references", () => {
    const address = `${location.origin}${location.pathname}?chat=2&thread=5&message=9`;
    const source = `Asked in msg:1485에서, not \`msg:7\` or [msg:8](https://example.com/a), and [there](${address}) or [docs](https://example.com/docs)`;

    it("stay as written where the app provides no chat", () => {
      const { container } = render(<Markdown source={source} />);

      expect(screen.queryByRole("button")).toBeNull();
      expect(container).toHaveTextContent("Asked in msg:1485에서, not msg:7");
      expect(screen.getByRole("link", { name: "there" })).toHaveAttribute("href", address);
    });

    it("open the chat at their message, outside code and link text", () => {
      const showMessage = vi.fn();
      const { container } = render(
        <ShowMessageInChat value={showMessage}>
          <Markdown source={source} />
        </ShowMessageInChat>,
      );

      expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["msg:1485", "there"]);
      fireEvent.click(screen.getByRole("button", { name: "msg:1485" }));
      expect(showMessage).toHaveBeenLastCalledWith({ message: 1485, place: null, text: "msg:1485" });
      fireEvent.click(screen.getByRole("button", { name: "there" }));
      expect(showMessage).toHaveBeenLastCalledWith({ message: 9, place: { channel: 2, thread: 5 }, text: address });
      expect(openUrl).not.toHaveBeenCalled();
      expect(container.querySelector("code")).toHaveTextContent("msg:7");
      expect(screen.getByRole("link", { name: "msg:8" })).toHaveAttribute("href", "https://example.com/a");
      expect(screen.getByRole("link", { name: "docs" })).toHaveAttribute("href", "https://example.com/docs");
    });
  });
});
