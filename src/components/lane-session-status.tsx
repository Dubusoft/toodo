import type { ReactNode } from "react";
import {
  CircleDollarSign,
  Cpu,
  FolderOpen,
  Gauge,
  Layers,
  Radar,
  Target,
  type LucideIcon,
} from "lucide-react";
import { Popover } from "@astryxdesign/core/Popover";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { useI18n } from "@/lib/i18n";
import type { LaneSessionJobs, LaneSessionStatus } from "@/lib/lane-conversation";
import { toneText } from "@/lib/status-styles";
import { cn } from "@/lib/utils";

/**
 * The last folder of `path` (`~` for the home itself), shown in the wrapping status line for the working folder.
 */
function folderName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || path;
}

const item = "flex min-w-0 items-center gap-1 whitespace-nowrap";
const icon = "size-3.5 shrink-0";

/**
 * One item of the wrapping status line: its icon and text, with the full wording in a tooltip and for screen readers.
 */
function Item({ Icon, label, children, className }: { Icon: LucideIcon; label: string; children: ReactNode; className?: string }) {
  return (
    <Tooltip content={label} touchTrigger="tap" hasHoverIndication={false}>
      <span role="img" aria-label={label} className={cn(item, className)}>
        <Icon aria-hidden className={icon} />
        <span aria-hidden className="min-w-0">
          {children}
        </span>
      </span>
    </Tooltip>
  );
}

/** Jobs of one kind as an icon and their count, a button that lists their names. */
function Jobs({ Icon, jobs, label }: { Icon: LucideIcon; jobs: LaneSessionJobs; label: string }) {
  const t = useI18n().m.details.lane.conversation;
  const unnamed = jobs.count - jobs.names.length;
  return (
    <Popover
      label={label}
      placement="below"
      alignment="start"
      content={
        <div className="flex max-w-72 flex-col gap-1 text-sm break-words-keep">
          <p className="font-medium">{label}</p>
          {jobs.count === 0 ? (
            <p className="text-muted-foreground">{t.statusNoJobs}</p>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {jobs.names.map((name, index) => (
                <li key={`${index}:${name}`}>{name}</li>
              ))}
              {unnamed > 0 && <li className="text-muted-foreground">{t.statusUnnamed(unnamed)}</li>}
            </ul>
          )}
        </div>
      }
    >
      <button
        type="button"
        aria-label={label}
        className={cn(
          item,
          "-mx-1 rounded px-1 tabular-nums hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring",
          "shrink-0",
          jobs.count > 0 && "text-foreground",
        )}
      >
        <Icon aria-hidden className={icon} />
        <span aria-hidden>{jobs.count}</span>
      </button>
    </Popover>
  );
}

/**
 * The status line of a lane's omo session over its conversation, as the lane's runner read it from omo (never from the
 * lane's screen): its working folder, model and thinking level, how much of its context it fills, what it has cost so
 * far, its monitors and other background work, and whether a goal holds it. Each shows as a small icon and short text,
 * with its full wording in a tooltip; the monitors and the background work are buttons that list their names. Items
 * omo did not report are left out, and the goal shows only while one holds the session. The line wraps items onto
 * additional rows when needed, while keeping at least the height the panels' header rows share.
 */
export function LaneSessionStatusLine({ status }: { status: LaneSessionStatus }) {
  const { locale, m } = useI18n();
  const t = m.details.lane.conversation;
  const percent = status.context
    ? new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: status.context.percent < 10 ? 1 : 0 }).format(
        status.context.percent / 100,
      )
    : undefined;
  const tokens = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  const cost =
    status.cost === undefined
      ? undefined
      : new Intl.NumberFormat(locale, {
          style: "currency",
          currency: "USD",
          currencyDisplay: "narrowSymbol",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(status.cost);
  return (
    <div
      role="group"
      aria-label={t.status}
      // Keep the single-line height aligned with the workflow's and terminal's title bars, and wrap when needed.
      className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
    >
      {status.cwd !== undefined && (
        <Item Icon={FolderOpen} label={t.statusCwd(status.cwd)} className="whitespace-normal">
          <span className="[overflow-wrap:anywhere]">{folderName(status.cwd)}</span>
        </Item>
      )}
      {status.model !== undefined && (
        <Item
          Icon={Cpu}
          label={[t.statusModel(status.model), ...(status.thinking === undefined ? [] : [t.statusThinking(status.thinking)])].join(", ")}
          className="whitespace-normal"
        >
          <span className="[overflow-wrap:anywhere]">
            {status.model}
            {status.thinking !== undefined && <span className="opacity-70"> · {status.thinking}</span>}
          </span>
        </Item>
      )}
      {status.context !== undefined && percent !== undefined && (
        <Item
          Icon={Gauge}
          label={t.statusContext(percent, tokens.format(status.context.tokens), tokens.format(status.context.window))}
          className="shrink-0 tabular-nums"
        >
          {percent}
        </Item>
      )}
      {cost !== undefined && (
        <Item Icon={CircleDollarSign} label={t.statusCost(cost)} className="shrink-0 tabular-nums">
          {cost}
        </Item>
      )}
      <Jobs Icon={Radar} jobs={status.monitors} label={t.statusMonitors(status.monitors.count)} />
      <Jobs Icon={Layers} jobs={status.background} label={t.statusBackground(status.background.count)} />
      {status.goal !== undefined && (
        <Item
          Icon={Target}
          label={t.statusGoal[status.goal]}
          className={cn(
            "shrink-0",
            status.goal === "blocked" || status.goal === "paused"
              ? toneText.attention
              : status.goal === "done"
                ? toneText.success
                : toneText.progress,
          )}
        >
          {t.statusGoal[status.goal]}
        </Item>
      )}
    </div>
  );
}
