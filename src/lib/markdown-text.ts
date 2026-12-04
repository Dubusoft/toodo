// Markdown as plain text, for one-line previews. It imports nothing, so the server imports it too.

/** Markdown source as plain text for a preview: block and inline markers dropped, link labels kept. */
export function plainMarkdown(source: string): string {
  return source
    .split("\n")
    .filter((line) => !/^\s*(```|~~~)/.test(line) && !/^\s*\|?\s*:?-{3,}/.test(line))
    .map((line) =>
      line
        .replace(/^\s*(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, "")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
        .replace(/`([^`]*)`/g, "$1"),
    )
    .join("\n");
}
