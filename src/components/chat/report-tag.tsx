import { CheckCircle2, CircleHelp, Flag, Hand, OctagonAlert, Activity, type LucideIcon } from "lucide-react";
import { useMessages } from "@/lib/i18n";

/** The report kinds Dori prefixes to a thread message as `[kind] `, each with its icon. */
const REPORT_KIND_ICONS = {
  milestone: Flag,
  progress: Activity,
  question: CircleHelp,
  request: Hand,
  blocked: OctagonAlert,
  done: CheckCircle2,
} satisfies Record<string, LucideIcon>;

export type ReportKind = keyof typeof REPORT_KIND_ICONS;

const LEADING_TAG = /^\[([a-z]+)\] /;

/** Splits a leading `[kind] ` of a known report kind off a preview; other text is returned whole. */
export function splitReportTag(text: string): { kind: ReportKind | null; rest: string } {
  const match = LEADING_TAG.exec(text);
  const kind = match?.[1];
  if (match === null || kind === undefined || !Object.hasOwn(REPORT_KIND_ICONS, kind)) return { kind: null, rest: text };
  return { kind: kind as ReportKind, rest: text.slice(match[0].length) };
}

/** A thread preview: the report kind as a small icon, then the message without its raw tag. */
export function ReportPreview({ text }: { text: string }) {
  const m = useMessages();
  const { kind, rest } = splitReportTag(text);
  if (kind === null) return <>{rest}</>;
  const Icon = REPORT_KIND_ICONS[kind];
  const label = m.chat.reportKinds[kind];
  return (
    <>
      <Icon className="mr-1 inline size-3 shrink-0 align-[-2px]" aria-label={label} role="img">
        <title>{label}</title>
      </Icon>
      {rest}
    </>
  );
}
