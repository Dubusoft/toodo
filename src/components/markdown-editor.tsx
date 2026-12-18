import { lazy, Suspense, useId, useState } from "react";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { TextArea } from "@astryxdesign/core/TextArea";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";

const Markdown = lazy(() => import("@/components/markdown"));

/** A Markdown description field with Write and Preview modes. */
export function MarkdownEditor({
  label,
  value,
  onChange,
  placeholder,
  className,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
}) {
  const { app: { markdownEditor: copy } } = useMessages();
  const [previewing, setPreviewing] = useState(false);
  const hint = useId();

  return (
    <div className={cn("flex min-w-0 flex-col gap-1 max-md:gap-2", className)}>
      <SegmentedControl
        label={copy.mode(label)}
        size="sm"
        className="max-md:[&_[role=radio]]:min-h-11"
        value={previewing ? "preview" : "write"}
        onChange={(mode) => setPreviewing(mode === "preview")}
      >
        <SegmentedControlItem value="write" label={copy.write} />
        <SegmentedControlItem value="preview" label={copy.preview} />
      </SegmentedControl>
      {previewing ? (
        <div
          role="region"
          aria-label={copy.previewOf(label)}
          // As tall as the three-row write box at least, so switching modes does not move what is below.
          className="min-h-17.5 rounded-lg border border-input px-2.5 py-1.5"
        >
          {value.trim() ? (
            <Suspense fallback={<p className="whitespace-pre-line break-words-keep text-sm text-foreground">{breakAtHyphens(value)}</p>}>
              <Markdown source={value} className="text-foreground" />
            </Suspense>
          ) : (
            <p className="text-sm text-muted-foreground">{copy.empty}</p>
          )}
        </div>
      ) : (
        <TextArea
          rows={3}
          placeholder={placeholder}
          label={label}
          isLabelHidden
          aria-describedby={hint}
          value={value}
          onChange={onChange}
        />
      )}
      <p id={hint} className="text-xs text-muted-foreground">
        {copy.hint}
      </p>
    </div>
  );
}
