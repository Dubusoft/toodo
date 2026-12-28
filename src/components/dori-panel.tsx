import { useEffect, useState } from "react";
import { Block } from "@/components/advanced-settings";
import { Button } from "@/components/button";
import { ChoiceSetting, DoriConfigPanel, useDoriConfig } from "@/components/dori-config-panel";
import { DoriSecretsPanel } from "@/components/dori-secrets-panel";
import { MachinesPanel, RunnerSettings } from "@/components/machines-panel";
import { SchedulesPanel } from "@/components/schedules-panel";
import { Quota, STALE_AFTER_MS, SupervisorStatusPanel, age, useNow } from "@/components/supervisor-status-panel";
import type { DoriConfigEntry } from "@/lib/dori-config";
import { useMessages } from "@/lib/i18n";
import { supervisorDown, useHostSupervisor, useRecheckHostSupervisor } from "@/web/host-status";
import { reopenSupervisorStatus, useSupervisorStatus, workingLanes } from "@/web/supervisor-status";

/** How long the summary says it is checking before it says Dori has not reported. */
const FIRST_REPORT_WAIT_MS = 30_000;

/** Says Dori does not respond, with a button that checks on it again. */
function Unresponsive({ onRetry }: { onRetry: () => void }) {
  const t = useMessages().settings.doriPanel;
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="font-medium text-destructive">{t.unresponsive}</span>
      <Button size="sm" variant="secondary" label={t.retry} onClick={onRetry} />
    </div>
  );
}

/**
 * Dori at a glance: whether it reports, the work in progress, and its usage of its AI accounts as it
 * last read them. It follows the status only while `active`; `onRetry` asks it to check again.
 */
function StatusSummary({ active, onRetry }: { active: boolean; onRetry: () => void }) {
  const m = useMessages();
  const t = m.settings.doriPanel;
  const units = m.settings.supervisorPanel;
  const { snapshot } = useSupervisorStatus(active);
  const supervisor = useHostSupervisor(active);
  const recheckHost = useRecheckHostSupervisor();
  const retry = () => {
    recheckHost();
    onRetry();
  };
  const now = useNow();
  const [since, setSince] = useState(() => Date.now());
  useEffect(() => {
    if (active) setSince(Date.now());
  }, [active]);

  // The host says Dori is not running: say so plainly; Details below has the state in full.
  if (supervisorDown(supervisor)) {
    if (supervisor.state !== "absent" && supervisor.state !== "off") return <Unresponsive onRetry={retry} />;
    return (
      <p role="status" className="font-medium text-destructive">
        {supervisor.state === "absent" ? t.notRunning : t.off}
      </p>
    );
  }
  if (snapshot === null) {
    if (now - since > FIRST_REPORT_WAIT_MS) return <Unresponsive onRetry={retry} />;
    return (
      <p role="status" className="text-muted-foreground">
        {t.checking}
      </p>
    );
  }
  const stale = now - snapshot.at > STALE_AFTER_MS;
  const lanes = workingLanes(snapshot);
  return (
    <div className="flex flex-col gap-1.5">
      {stale ? (
        <Unresponsive onRetry={retry} />
      ) : (
        <p role="status" className="flex flex-wrap gap-x-2">
          <span className="font-medium">{t.healthy}</span>
          <span className="text-muted-foreground">{t.lastReport(age(now - snapshot.at, units))}</span>
        </p>
      )}
      <p className="text-muted-foreground">{lanes.length === 0 ? t.noLanes : t.lanes(lanes.length)}</p>
      {lanes.length > 0 && (
        <details>
          <summary className="cursor-pointer text-muted-foreground pointer-coarse:-my-3 pointer-coarse:py-3">{t.viewLanes}</summary>
          <ul className="flex flex-col gap-2 pt-2">
            {lanes.map((lane) => (
              <li key={lane.key} aria-label={units.lane(lane.key)} className="flex flex-col">
                <span className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium break-all">{lane.task !== null ? `#${lane.task}` : lane.key}</span>
                  <span className="text-muted-foreground">
                    {lane.machine} · {age(lane.ageMin * 60_000, units)}
                  </span>
                </span>
                {lane.progress !== null && <span className="break-words text-muted-foreground">{lane.progress}</span>}
                {lane.task !== null && <span className="text-xs break-all text-muted-foreground">{lane.key}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="pt-2 text-muted-foreground">{t.usageIntro}</p>
      <Quota quota={snapshot.quota} />
    </div>
  );
}

/**
 * The value an option for a key's default saves: the value itself when the host wrote it out,
 * else unset, so picking the default leaves an unset key unset.
 */
const defaultValue = (entry: DoriConfigEntry, value: string) => (entry.value === value ? value : "");

/** The keys of how Dori works that an owner changes, in plain words and with choices. */
function BehaviorSettings() {
  const m = useMessages();
  const t = m.settings.doriPanel;
  const entries = useDoriConfig().data?.entries ?? [];
  const entry = (key: string) => entries.find((e) => e.key === key);
  const autoReport = entry("autoReport");
  if (!autoReport) return null;
  const text = m.settings.doriConfig.keys.autoReport;
  return (
    <div className="flex flex-col gap-3">
      <h4 className="font-medium">{t.behavior}</h4>
      <ChoiceSetting
        entry={autoReport}
        label={text.label}
        description={text.description}
        options={[
          { value: "off", label: t.autoReportOptions.off },
          { value: "autopilot", label: t.autoReportOptions.autopilot },
          { value: defaultValue(autoReport, "all"), label: t.autoReportOptions.all },
        ]}
      />
    </div>
  );
}

/**
 * Settings > Dori, everything about Dori in one place: its status at a glance with its usage, its
 * scheduled jobs, the computers it works on, and how it works; then, folded away under Details, the
 * secret keys its lanes work with, its status in full, its config file key by key, and each
 * machine's runner settings. It follows Dori only while `active` (shown); `onOpenChat` opens the
 * chat, where the owner asks Dori for a routine.
 */
export function DoriPanel({ active, onOpenChat }: { active: boolean; onOpenChat: () => void }) {
  const m = useMessages();
  const dori = useDoriConfig().data;
  // Retry reopens the status stream, which other views share, and a new key restarts the summary's wait for a report.
  const [attempt, setAttempt] = useState(0);
  return (
    <section aria-label={m.settings.sections.dori} className="break-words-keep flex flex-col gap-6 text-sm">
      <Block title={m.settings.doriPanel.status}>
        <StatusSummary
          key={attempt}
          active={active}
          onRetry={() => {
            reopenSupervisorStatus();
            setAttempt((n) => n + 1);
          }}
        />
      </Block>
      <Block title={m.settings.schedules.title}>
        <SchedulesPanel active={active} onOpenChat={onOpenChat} />
      </Block>
      <Block title={m.settings.sections.machines}>
        <MachinesPanel active={active} />
      </Block>
      <BehaviorSettings />
      <details>
        <summary className="cursor-pointer font-medium pointer-coarse:-my-3 pointer-coarse:py-3">{m.settings.doriPanel.details}</summary>
        <div className="flex flex-col gap-6 pt-4">
          <Block title={m.settings.secrets.title}>
            <DoriSecretsPanel active={active} />
          </Block>
          {dori?.present && (
            <Block title={m.settings.advanced.supervisor}>
              <SupervisorStatusPanel active={active} />
            </Block>
          )}
          {dori && (
            <Block title={m.settings.advanced.doriConfig}>
              <DoriConfigPanel active={active} />
            </Block>
          )}
          {dori?.present && (
            <Block title={m.settings.machines.config}>
              <RunnerSettings active={active} />
            </Block>
          )}
        </div>
      </details>
    </section>
  );
}
