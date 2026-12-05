import type { ReviewEntry } from "@/lib/bindings";
import { useMessages } from "@/lib/i18n";
import { pullRequestNumber, pullRequestStats } from "@/lib/review";
import { openUrl } from "@/web/opener";

/**
 * A pull request as a link showing its number, e.g. `#12`, with its URL as the title; `stats`,
 * the snapshot of a merged pull request, adds its size and reviews to the title.
 */
export function PullRequestLink({ url, stats }: { url: string; stats: ReviewEntry["pullRequest"] }) {
  const m = useMessages();
  const number = pullRequestNumber(url);
  const open = (event: { preventDefault: () => void }) => {
    event.preventDefault();
    openUrl(url).catch((error: unknown) => console.error(`Failed to open ${url}`, error));
  };
  return (
    <a
      href={url}
      title={stats ? `${url} \u00b7 ${pullRequestStats(stats, m)}` : url}
      aria-label={number ? m.review.numberedPullRequest(number) : m.review.pullRequest}
      onClick={open}
      onAuxClick={open}
      className="shrink-0 text-xs text-primary underline underline-offset-2 hover:no-underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
    >
      {number ? `#${number}` : m.review.pullRequestShort}
    </a>
  );
}
