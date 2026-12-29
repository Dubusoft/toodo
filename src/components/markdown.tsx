import { openUrl } from "@/web/opener";
import { Square, SquareCheck } from "lucide-react";
import type { List, Paragraph, Parent, Root, RootContent } from "mdast";
import { Children, memo, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";

import { breakAtHyphens } from "@/components/break-at-hyphens";
import { ShowMessageInChat } from "@/components/chat/conversation";
import { MessageRefLink, TaskLinks, TaskNumberLink } from "@/components/task-links";
import type { TaskId } from "@/lib/bindings";
import { useMessages } from "@/lib/i18n";
import { isMessageRef, messageLinkAt, taskIdsOf, taskTextParts } from "@/lib/task-links";
import { cn } from "@/lib/utils";

// Only these open in the system browser; anything else (relative paths) stays plain text.
const external = /^(https?:|mailto:)/i;

function Link({ href, children }: { href?: string; children: ReactNode }) {
  // This app's own address of a chat message opens the chat at it, in place, while there is a chat to open.
  const message = useContext(ShowMessageInChat) === null || href === undefined ? null : messageLinkAt(href);
  if (message !== null) return <MessageRefLink reference={message}>{children}</MessageRefLink>;
  if (!href || !external.test(href)) return <span>{children}</span>;
  // The WebView must never navigate away from the app, so clicks go to the opener plugin.
  const open = (event: { preventDefault: () => void }) => {
    event.preventDefault();
    openUrl(href).catch((error: unknown) => console.error(`Failed to open ${href}`, error));
  };
  return (
    <a
      href={href}
      title={href}
      onClick={open}
      onAuxClick={open}
      className="rounded-sm text-primary underline underline-offset-2 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      {children}
    </a>
  );
}

// Text is sized with the Astryx type tokens, not Tailwind's fixed sizes: Astryx scales its tokens
// with the reader's text size (the system font scale on Android, Dynamic Type on iOS) and gives
// every paragraph its body size, so list items, headings, code, and tables follow the same scale.
const body = "text-(length:--text-body-size) leading-(--text-body-leading)";
const small = "text-(length:--font-size-sm)";

// The extra space above a heading ties it to the text it introduces rather than the text before it.
const headingLook = "font-semibold text-foreground not-first:mt-1";
const heading = cn(body, headingLook);

// The text children of an element with a break opportunity after each "-", "/" and "\" (see `breakAtHyphens`), so a
// long name wraps between its parts under `.break-words-keep`; elements among the children are kept as they are.
const breakable = (children: ReactNode) =>
  Children.map(children, (child) => (typeof child === "string" ? breakAtHyphens(child) : child));

// A code block or table wider than the text scrolls sideways, and WebKit lets the keyboard reach such a box only
// when the box takes the focus itself. The ring is drawn inside it: the viewer's body scrolls with no side padding
// and would cut off a ring drawn outside.
const scrollerFocus = "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

// Only these images are fetched, and only in a document (see `documentComponents`).
const webImage = /^https?:/i;

function ImageLink({ src, alt }: { src?: unknown; alt?: string }) {
  const href = typeof src === "string" ? src : undefined;
  return <Link href={href}>{alt || href}</Link>;
}

/**
 * A document's web image. On an https page an http image is mixed content: the browser upgrades it and warns, and
 * the image fails where the host has no https. So it is requested over https there, and if it still fails to load,
 * it becomes a link to the original address.
 */
function DocumentImage({ src, alt }: { src: string; alt?: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <ImageLink src={src} alt={alt} />;
  const shown = location.protocol === "https:" ? src.replace(/^http:/i, "https:") : src;
  return (
    <img
      src={shown}
      alt={alt ?? ""}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="inline max-w-full"
    />
  );
}

function Checkbox({ checked }: { checked?: boolean }) {
  const m = useMessages();
  return (
    <span role="img" aria-label={checked ? m.app.markdownDone : m.app.markdownNotDone} className="mr-1.5 inline-block align-middle">
      {checked ? <SquareCheck className="size-4 text-foreground" /> : <Square className="size-4" />}
    </span>
  );
}

/**
 * Marks the sides of a box that scrolls sideways where some of its content is hidden, `data-more-left` and
 * `data-more-right`, for `hiddenSideShades` to shade. It marks them again when the box scrolls, when it or its
 * content changes size (a table widens once its font loads), and after every render, which may bring longer or
 * shorter lines.
 */
function useHiddenSides<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const box = ref.current;
    if (box === null) return;
    // A pixel of slack: the widths are whole pixels and the scroll offset need not be.
    const mark = () => {
      box.toggleAttribute("data-more-left", box.scrollLeft >= 1);
      box.toggleAttribute("data-more-right", box.scrollWidth - box.clientWidth - box.scrollLeft >= 1);
    };
    mark();
    box.addEventListener("scroll", mark);
    const observer = new ResizeObserver(mark);
    for (const part of [box, ...box.children]) observer.observe(part);
    return () => {
      box.removeEventListener("scroll", mark);
      observer.disconnect();
    };
  });
  return ref;
}

/**
 * Shades the sides of a box that scrolls sideways where `useHiddenSides` finds content hidden: a phone shows no
 * scrollbar until the box scrolls, so a long line or a wide table would look cut off. The shade is the text color at
 * 20%: like the muted tint of a code block (`bg-muted`) it darkens the light theme and lightens the dark one, so it
 * shows on any surface in either theme. It fades out behind the text within `--spacing-6`, leaving the text readable.
 */
const hiddenSideShades = cn(
  "[--shade:color-mix(in_oklab,var(--foreground)_20%,transparent)]",
  "[background-image:linear-gradient(to_right,var(--shade-left,transparent),transparent_var(--spacing-6)),linear-gradient(to_left,var(--shade-right,transparent),transparent_var(--spacing-6))]",
  "data-more-left:[--shade-left:var(--shade)] data-more-right:[--shade-right:var(--shade)]",
);

function CodeBlock({ children }: { children: ReactNode }) {
  const ref = useHiddenSides<HTMLPreElement>();
  return (
    // The block sets the size of its code, which would otherwise shrink again by the inline code's 0.85em.
    <pre
      ref={ref}
      tabIndex={0}
      className={cn(
        "overflow-x-auto rounded-md bg-muted p-2 font-mono [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-[1em]",
        scrollerFocus,
        small,
        hiddenSideShades,
      )}
    >
      {children}
    </pre>
  );
}

function Table({ children }: { children: ReactNode }) {
  const ref = useHiddenSides<HTMLDivElement>();
  return (
    <div ref={ref} tabIndex={0} className={cn("overflow-x-auto", scrollerFocus, hiddenSideShades)}>
      <table className={cn("border-collapse", small)}>{children}</table>
    </div>
  );
}

// Descriptions come from users and agents; raw HTML is shown as text (react-markdown's
// default without rehype-raw) and images become links instead of remote fetches.
const components: Components = {
  h1: ({ children }) => <h4 className={heading}>{children}</h4>,
  h2: ({ children }) => <h4 className={heading}>{children}</h4>,
  h3: ({ children }) => <h5 className={heading}>{children}</h5>,
  h4: ({ children }) => <h5 className={heading}>{children}</h5>,
  h5: ({ children }) => <h6 className={heading}>{children}</h6>,
  h6: ({ children }) => <h6 className={heading}>{children}</h6>,
  p: ({ children }) => <p>{breakable(children)}</p>,
  li: ({ className, value, children }) => (
    <li className={className} value={value}>
      {breakable(children)}
    </li>
  ),
  a: ({ href, children }) => <Link href={href}>{breakable(children)}</Link>,
  img: ({ src, alt }) => <ImageLink src={src} alt={alt} />,
  ul: ({ className, children }) => (
    <ul className={cn("list-disc pl-5", className === "contains-task-list" && "list-none pl-0.5")}>{children}</ul>
  ),
  ol: ({ node, start, children }) => {
    // The numbers hang in the left padding, which holds one digit; `remarkListNumbers` counts the digits.
    const extra = Number(node?.properties.dataNumberDigits ?? 1) - 1;
    return (
      <ol
        start={start}
        className="list-decimal pl-5"
        style={extra > 0 ? { paddingLeft: `calc(var(--spacing) * 5 + ${extra}ch)` } : undefined}
      >
        {children}
      </ol>
    );
  },
  input: ({ type, checked }) => type === "checkbox" ? <Checkbox checked={checked} /> : null,
  blockquote: ({ children }) => (
    // Its paragraphs take its muted color rather than the color the theme gives every paragraph.
    <blockquote className="border-l-2 border-input pl-3 text-muted-foreground [&_p]:text-inherit">{children}</blockquote>
  ),
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  code: ({ children }) => (
    <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">{breakable(children)}</code>
  ),
  table: ({ children }) => <Table>{children}</Table>,
  // `break-word` rather than the container's `anywhere`: a cell keeps its words whole, so a wide
  // table scrolls sideways instead of squeezing its columns until words break mid-letter.
  th: ({ children }) => (
    <th className="border px-2 py-1 text-left font-medium [overflow-wrap:break-word]">{breakable(children)}</th>
  ),
  td: ({ children }) => <td className="border px-2 py-1 [overflow-wrap:break-word]">{breakable(children)}</td>,
  hr: () => <hr className="border-border" />,
  // Only `remarkTaskNumbers` makes spans, each holding one task number or one chat message's token.
  span: ({ node, children }) => {
    const message = node?.properties.dataMessageId;
    return message === undefined ? (
      <TaskNumberLink number={{ id: Number(node?.properties.dataTaskId), text: String(children) }} />
    ) : (
      <MessageRefLink reference={{ message: Number(message), place: null, text: String(children) }} />
    );
  },
};

// Code and links keep their text as written, so a URL's #fragment is never a task number.
const keepsText = new Set<RootContent["type"]>(["code", "inlineCode", "link", "linkReference"]);

function linkTaskNumbers(parent: Parent) {
  parent.children = parent.children.flatMap((child): RootContent[] => {
    if (child.type === "text") {
      return taskTextParts(child.value).map((part) =>
        typeof part === "string"
          ? { type: "text", value: part }
          : {
              type: "text",
              value: part.text,
              data: { hName: "span", hProperties: isMessageRef(part) ? { dataMessageId: part.message } : { dataTaskId: part.id } },
            },
      );
    }
    if ("children" in child && !keepsText.has(child.type)) linkTaskNumbers(child);
    return [child];
  }) as Parent["children"];
}

/**
 * Turns each task number and chat message's token in the text into a span `components.span` renders as a
 * `TaskNumberLink` or a `MessageRefLink`.
 */
function remarkTaskNumbers() {
  return linkTaskNumbers;
}

// A word that names a Windows path: one starting with a drive (C:\), a share (\\host), a variable (%USERPROFILE%\),
// or ., .., or ~ and a backslash, or one with two backslashes, at least one before a letter or digit (runner\lanes\x).
const windowsPathStart = /(?:^|[^\w\\])(?:[A-Za-z]:|%\w+%|\.{1,2}|~)\\|^\W*\\\\\w/;
const isWindowsPath = (word: string) =>
  windowsPathStart.test(word) || (/\\\w/.test(word) && word.split("\\").length > 2);
// The characters Markdown lets a backslash escape: every ASCII punctuation mark.
const escapedPunctuation = /\\([!-/:-@[-`{-~])/g;

function keepPathBackslashes(parent: Parent, source: string) {
  for (const child of parent.children) {
    if (child.type === "text") {
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      if (start === undefined || end === undefined) continue;
      let value = child.value;
      let from = 0;
      for (const [word] of source.slice(start, end).matchAll(/\S+/g)) {
        const shown = word.replace(escapedPunctuation, "$1");
        if (shown === word || !isWindowsPath(word)) continue;
        const at = value.indexOf(shown, from);
        if (at === -1) continue;
        value = value.slice(0, at) + word + value.slice(at + shown.length);
        from = at + word.length;
      }
      child.value = value;
    } else if ("children" in child) {
      keepPathBackslashes(child, source);
    }
  }
}

/**
 * Puts back the backslashes Markdown's escapes took out of Windows paths, so `%USERPROFILE%\.toodo` does not show
 * as `%USERPROFILE%.toodo`. Elsewhere a backslash still escapes, and code keeps its text as written anyway.
 */
function remarkPathBackslashes() {
  return (tree: Root, file: { value: unknown }) => keepPathBackslashes(tree, String(file.value));
}

const writtenNumber = (item: List["children"][number], source: string) =>
  parseInt(source.slice(item.position?.start.offset), 10);

/**
 * Cuts a paragraph of a list item before its first line that is not indented past `column`, the column of the list's
 * marker. Null when it has none, or only inside other markup, such as bold text that spans lines.
 */
function cutAtUnindentedLine(paragraph: Paragraph, column: number, lines: string[]): [Paragraph, Paragraph] | null {
  const { children } = paragraph;
  const cut = (before: Paragraph["children"], after: Paragraph["children"]): [Paragraph, Paragraph] => [
    { ...paragraph, children: before },
    { type: "paragraph", children: after },
  ];
  // The `>` of a quote around the list stands before the line's own indentation.
  const unindented = (line: number) => {
    const [margin] = /^[\s>]*/.exec(lines[line - 1] ?? "") ?? [""];
    return margin.replaceAll("\t", "    ").length < column;
  };
  let line = paragraph.position?.start.line ?? 0;
  for (const [index, child] of children.entries()) {
    if (child.type === "text") {
      const parts = child.value.split("\n");
      for (let part = 1; part < parts.length; part++) {
        if (!unindented(++line)) continue;
        return cut(
          [...children.slice(0, index), { type: "text", value: parts.slice(0, part).join("\n") }],
          [{ type: "text", value: parts.slice(part).join("\n") }, ...children.slice(index + 1)],
        );
      }
    } else if (child.type === "break") {
      if (unindented(++line)) return cut(children.slice(0, index), children.slice(index + 1));
    } else if (child.position) {
      line += child.position.end.line - child.position.start.line;
    }
  }
  return null;
}

/** The blocks to show for `list`: itself, or its parts with the un-indented lines between them as paragraphs. */
function splitList(list: List, column: number, source: string, lines: string[]): RootContent[] {
  const blocks: RootContent[] = [];
  let items: List["children"] = [];
  const endPart = () => {
    if (items.length === 0) return;
    const start = list.ordered ? writtenNumber(items[0], source) : list.start;
    blocks.push({ ...list, start, children: items });
    items = [];
  };
  for (const item of list.children) {
    let kept = item;
    let after: RootContent[] = [];
    for (const [index, child] of item.children.entries()) {
      const parts: RootContent[] =
        child.type === "paragraph"
          ? (cutAtUnindentedLine(child, column, lines) ?? [child])
          : child.type === "list"
            ? splitList(child, column, source, lines)
            : [child];
      if (parts.length === 1) continue;
      // The first part is of the child's own type; the rest of the item follows the line out of the list.
      kept = { ...item, children: [...item.children.slice(0, index), parts[0] as typeof child] };
      after = [...parts.slice(1), ...item.children.slice(index + 1)];
      break;
    }
    items.push(kept);
    if (after.length === 0) continue;
    endPart();
    blocks.push(...after.flatMap((block) => (block.type === "list" ? splitList(block, column, source, lines) : [block])));
  }
  endPart();
  return blocks;
}

function endListsAtUnindentedLines(parent: Parent, source: string, lines: string[]) {
  parent.children = parent.children.flatMap((child): RootContent[] => {
    if (child.type === "list") return splitList(child, child.position?.start.column ?? 1, source, lines);
    if ("children" in child) endListsAtUnindentedLines(child, source, lines);
    return [child];
  }) as Parent["children"];
}

/**
 * Ends a list at a line written right after an item without indentation. CommonMark reads such a line as more of the
 * item's paragraph, which in a chat runs the next question into the last choice of the one before it.
 */
function remarkUnindentedLines() {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value);
    endListsAtUnindentedLines(tree, source, source.split(/\r\n|\r|\n/));
  };
}

function breakAtNewlines(parent: Parent) {
  parent.children = parent.children.flatMap((child): RootContent[] => {
    if (child.type === "text") {
      return child.value
        .split(/\r\n|\r|\n/)
        .flatMap((value, index): RootContent[] => [...(index > 0 ? [{ type: "break" as const }] : []), { type: "text", value }]);
    }
    if ("children" in child) breakAtNewlines(child);
    return [child];
  }) as Parent["children"];
}

/**
 * Starts a new line wherever the text does. CommonMark shows a single newline as a space, which in a chat runs lines
 * their writer kept apart into one.
 */
function remarkLineBreaks() {
  return breakAtNewlines;
}

function keepListNumbers(parent: Parent, source: string) {
  for (const child of parent.children) {
    if (child.type === "list" && child.ordered) {
      const written = child.children.map((item) => writtenNumber(item, source));
      // Repeating one number ("1. 1. 1.") is Markdown's way to ask for automatic numbering.
      const automatic = written.every((number) => number === written[0]);
      if (!automatic) {
        child.children.forEach((item, index) => {
          item.data = { ...item.data, hProperties: { value: String(written[index]) } };
        });
      }
      const widest = automatic ? (child.start ?? 1) + written.length - 1 : Math.max(...written);
      child.data = { ...child.data, hProperties: { dataNumberDigits: String(widest).length } };
    }
    if ("children" in child) keepListNumbers(child, source);
  }
}

/**
 * Shows the items of an ordered list under the numbers written for them: a list may resume at 2 after a paragraph,
 * and CommonMark merges un-indented lists that each start at 1 into one that would count straight through.
 */
function remarkListNumbers() {
  return (tree: Root, file: { value: unknown }) => keepListNumbers(tree, String(file.value));
}

// A Markdown file read on its own, under the title of the dialog that shows it: its top two heading
// levels stand out as a document's, and its web images show, requested without the app's address
// as the referrer and, on an https page, over https (see `DocumentImage`). Raw HTML stays text here too.
const documentComponents: Components = {
  ...components,
  h1: ({ children }) => (
    <h3 className={cn("text-(length:--text-heading-2-size) leading-(--text-heading-2-leading)", headingLook)}>{children}</h3>
  ),
  h2: ({ children }) => (
    <h4 className={cn("text-(length:--text-heading-3-size) leading-(--text-heading-3-leading)", headingLook)}>{children}</h4>
  ),
  img: ({ src, alt }) =>
    typeof src === "string" && webImage.test(src) ? (
      <DocumentImage src={src} alt={alt} />
    ) : (
      <ImageLink src={src} alt={alt} />
    ),
};

// Only ~~double~~ tildes strike through: a single tilde shows up in home paths (~/.dori)
// and ranges (10~20), and remark-gfm's default strikes everything between two of them.
// The plugin lists are constants, so react-markdown keeps its processor between renders. Backslashes go back
// before un-indented lines, line breaks, and task numbers split the text, while its nodes still point into the source,
// and lists are numbered once they are split.
const gfm: NonNullable<Options["remarkPlugins"]> = [[remarkGfm, { singleTilde: false }], remarkPathBackslashes];
const textPlugins = [...gfm, remarkListNumbers];
const chatPlugins = [...gfm, remarkUnindentedLines, remarkListNumbers, remarkLineBreaks];
const plugins = { text: textPlugins, document: textPlugins, chat: chatPlugins };
const taskNumberPlugins = {
  text: [...textPlugins, remarkTaskNumbers],
  document: [...textPlugins, remarkTaskNumbers],
  chat: [...chatPlugins, remarkTaskNumbers],
};

/**
 * GitHub-flavored Markdown: a task description or note, with `variant="document"` a Markdown file read on its own,
 * or with `variant="chat"` a message, where each line of a paragraph starts a new line and an un-indented line right
 * after a list item stands outside the list. Elsewhere such lines run on, as text wrapped at a fixed width means them
 * to. With `onShowTask`, each task number in its text (`#12`) of a task that exists links to that task. Where the app
 * provides a chat, each chat message's token (`msg:1485`) and this app's own address of a message link to that message
 * (see `ShowMessageInChat`).
 */
export default memo(function Markdown({
  source,
  className,
  variant = "text",
  onShowTask,
}: {
  source: string;
  className?: string;
  variant?: "text" | "document" | "chat";
  onShowTask?: (id: TaskId) => void;
}) {
  const linksMessages = useContext(ShowMessageInChat) !== null;
  // A number in code or a link is resolved too, though never shown as a link: cheaper than parsing twice.
  const parts = onShowTask === undefined && !linksMessages ? [] : taskTextParts(source);
  const ids = onShowTask === undefined ? [] : taskIdsOf(parts);
  const linked = ids.length > 0 || (linksMessages && parts.some(isMessageRef));
  const markdown = (
    <div className={cn("flex min-w-0 flex-col gap-2 break-words-keep text-muted-foreground", body, className)}>
      <ReactMarkdown
        remarkPlugins={(linked ? taskNumberPlugins : plugins)[variant]}
        components={variant === "document" ? documentComponents : components}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
  if (onShowTask === undefined || ids.length === 0) return markdown;
  return (
    <TaskLinks ids={ids} onShowTask={onShowTask}>
      {markdown}
    </TaskLinks>
  );
});
