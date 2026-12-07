/**
 * `fn` over `items` with at most `limit` calls in flight, results in input order. After a call throws no further item
 * starts; the calls already running are awaited before the first error is rethrown, so none outlives the returned promise.
 */
export const mapLimit = async <T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failure: { readonly error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length && !failure; i = next++) {
      try { out[i] = await fn(items[i] as T); } catch (error) { failure ??= { error }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
  return out;
};
