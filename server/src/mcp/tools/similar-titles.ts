// How alike two task titles are, so creating a task can point at open tasks that may already
// cover the same work. Titles are compared as lowercase letters and digits of any script, so
// Korean titles compare as well as English ones.

/** The Dice coefficient at and above which two titles are similar. */
const SIMILAR_DICE = 0.6;
/** The fewest characters the shorter of two titles needs for containing it to count. */
const MIN_CONTAINED = 4;

/** `title` in lowercase without whitespace, punctuation, or symbols, as code points. */
export function normalizeTitle(title: string): string[] {
  return Array.from(title.normalize("NFC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, ""));
}

/** The Dice coefficient of the character bigrams of `a` and `b`, normalized titles: 1 when
 * they are equal, 0 when either is too short to have a bigram and they differ. */
export function dice(a: readonly string[], b: readonly string[]): number {
  if (a.join("") === b.join("")) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i + 1 < a.length; i++) {
    const bigram = a[i] + a[i + 1];
    counts.set(bigram, (counts.get(bigram) ?? 0) + 1);
  }
  let shared = 0;
  for (let i = 0; i + 1 < b.length; i++) {
    const bigram = b[i] + b[i + 1];
    const left = counts.get(bigram) ?? 0;
    if (left > 0) {
      shared++;
      counts.set(bigram, left - 1);
    }
  }
  return (2 * shared) / (a.length - 1 + b.length - 1);
}

/** How similar `a` and `b` are, a Dice coefficient, or null when they are not similar: below
 * the threshold and neither containing the other at `MIN_CONTAINED` characters or more. */
export function titleSimilarity(a: string, b: string): number | null {
  const left = normalizeTitle(a);
  const right = normalizeTitle(b);
  const score = dice(left, right);
  if (score >= SIMILAR_DICE) return score;
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  return shorter.length >= MIN_CONTAINED && longer.join("").includes(shorter.join("")) ? score : null;
}

/** The candidates whose title is similar to `title`, most similar first, at most `limit`. */
export function similarTitles<T extends { readonly title: string }>(
  title: string,
  candidates: readonly T[],
  limit: number,
): T[] {
  return candidates
    .flatMap((candidate) => {
      const score = titleSimilarity(title, candidate.title);
      return score === null ? [] : [{ candidate, score }];
    })
    .sort((x, y) => y.score - x.score)
    .slice(0, limit)
    .map(({ candidate }) => candidate);
}
