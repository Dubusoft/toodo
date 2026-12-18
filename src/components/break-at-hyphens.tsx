import { Fragment, type ReactNode } from "react";

/**
 * Returns the text with a `<wbr />` after every "-", "/" and "\". The app's `.break-words-keep` style (`word-break:
 * keep-all`) makes WebKit drop the break opportunity after those characters, so a long name would otherwise break in
 * the middle of a word. A `<wbr>` adds no character, so copied text stays unchanged.
 */
export function breakAtHyphens(text: string): ReactNode {
  return text.split(/(?<=[-/\\])/).map((part, index) => (
    <Fragment key={index}>
      {index > 0 && <wbr />}
      {part}
    </Fragment>
  ));
}
