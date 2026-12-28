import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  commands,
  type ReviewSnapshotId,
  type ReviewSummaryRequest,
  type SaveReviewSnapshotRequest,
} from "@/lib/bindings";
import { unwrap } from "./command";
import { queryKeys } from "./keys";

/**
 * Tasks of every workspace with a milestone or commit in the days `from` to `to`, judged in the
 * review time zone of the server, with the period it judged them by.
 */
export function useReview(from: string, to: string) {
  return useQuery({
    queryKey: queryKeys.review(from, to),
    queryFn: () => unwrap(commands.reviewPeriod(from, to)),
  });
}

/** The summary an agent wrote of the period `request` names, or `null` without one; read only while `enabled`. */
export function useReviewSummary(request: ReviewSummaryRequest, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.reviewSummary(request),
    queryFn: () => unwrap(commands.getReviewSummary(request)),
    enabled,
  });
}

/** The time zone the server judges reviewed periods in. */
export function useReviewTimeZone() {
  return useQuery({
    queryKey: queryKeys.reviewTimeZone,
    queryFn: () => unwrap(commands.getReviewTimeZone()),
  });
}

/** Sets the review time zone (`null` for the server's own); every review is refetched. */
export function useSetReviewTimeZone() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (timeZone: string | null) => unwrap(commands.setReviewTimeZone(timeZone)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["review"] }),
  });
}

/** The saved reviews, the most recently saved first. */
export function useReviewSnapshots() {
  return useQuery({
    queryKey: queryKeys.reviewSnapshots,
    queryFn: () => unwrap(commands.listReviewSnapshots()),
  });
}

/** A saved review as it was saved; nothing is loaded while `id` is null. */
export function useReviewSnapshot(id: ReviewSnapshotId | null) {
  return useQuery({
    queryKey: queryKeys.reviewSnapshot(id ?? 0),
    queryFn: () => unwrap(commands.getReviewSnapshot(id ?? 0)),
    enabled: id !== null,
    staleTime: Infinity,
  });
}

export function useSaveReviewSnapshot() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (request: SaveReviewSnapshotRequest) => unwrap(commands.saveReviewSnapshot(request)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.reviewSnapshots }),
  });
}

export function useDeleteReviewSnapshot() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: ReviewSnapshotId) => unwrap(commands.deleteReviewSnapshot(id)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.reviewSnapshots }),
  });
}
