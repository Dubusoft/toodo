import { useI18n } from "@/lib/i18n";
import { Badge } from "@astryxdesign/core/Badge";
import type { TaskType } from "@/lib/bindings";
import { typeChip } from "@/lib/status-styles";
import { cn } from "@/lib/utils";

/**
 * The type of a task: a neutral category tag, unlike the coloured status pills. Monospace only
 * for Latin labels: Hangul has no monospace glyphs, and the monospace space splits "연구 개발".
 */
export function TaskTypeBadge({ type, className }: { type: TaskType; className?: string }) {
  const { m, locale } = useI18n();
  return (
    <Badge
      data-task-type={type}
      label={m.tasks.types[type]}
      // Outlined, so a type never looks like a neutral status pill beside it.
      className={cn("shrink-0 border bg-transparent", typeChip, locale !== "ko" && "font-mono", className)}
    />
  );
}
