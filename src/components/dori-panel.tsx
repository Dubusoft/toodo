import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/button";
import { DoriConfigPanel, useDoriConnected } from "@/components/dori-config-panel";
import { DoriSecretsPanel } from "@/components/dori-secrets-panel";
import { MachinesPanel } from "@/components/machines-panel";
import { SchedulesPanel } from "@/components/schedules-panel";
import { STALE_AFTER_MS, useNow } from "@/components/supervisor-status-panel";
import { fill, useMessages } from "@/lib/i18n";
import { supervisorDown, useHostSupervisor, useRecheckHostSupervisor } from "@/web/host-status";
import { reopenSupervisorStatus, useSupervisorStatus, workingLanes } from "@/web/supervisor-status";

/** How long the summary says it is checking before it says Dori has not reported. */
const FIRST_REPORT_WAIT_MS = 30_000;

/** A titled block of the section. */
function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <h4 className="font-medium">{title}</h4>
      {children}
    </div>
  );
}

/** Says Dori does not respond, with a button that checks on it again. */
function Unresponsive({ onRetry }: { onRetry: () => void }) {
  const t = useMessages().settings.doriPanel;
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="font-medium text-destructive">{t.unresponsive}</span>
      <Button size="sm" variant="secondary" className="max-md:min-h-11" label={t.retry} onClick={onRetry} />
    </div>
  );
}

/** Says Dori does not run on this server (`message`), and how to turn it on, folded into one line. */
function NotRunning({ message }: { message: string }) {
  const t = useMessages().settings.doriPanel;
  const code = (command: string) => <code className="whitespace-nowrap">{command}</code>;
  return (
    <>
      <p role="status" className="font-medium text-destructive">{message}</p>
      <details>
        <summary className="cursor-pointer pointer-coarse:-my-3 pointer-coarse:py-3">{t.turnOn}</summary>
        <p className="pt-2">{fill(t.how, { init: code("toodo init"), setup: code("dori setup"), runner: code("dori runner setup"), off: code("TOODO_SUPERVISOR=off") })}</p>
        <p className="pt-2">{fill(t.setupPrerequisites, { doctor: code("dori doctor") })}</p>
      </details>
    </>
  );
}

/**
 * Dori at a glance: whether it works, and how many tasks are in progress with the way to the Agents page, which lists
 * them (`onOpenAgents`). It follows the status only while `active`; `onRetry` asks it to check again.
 */
function StatusSummary({ active, onRetry, onOpenAgents }: { active: boolean; onRetry: () => void; onOpenAgents: () => void }) {
  const t = useMessages().settings.doriPanel;
  const { snapshot } = useSupervisorStatus(active, { watch: false });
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

  // The host says Dori is not running: say so plainly.
  if (supervisorDown(supervisor)) {
    if (supervisor.state !== "absent" && supervisor.state !== "off") return <Unresponsive onRetry={retry} />;
    return <NotRunning message={supervisor.state === "absent" ? t.notRunning : t.off} />;
  }
  if (snapshot === null) {
    if (now - since > FIRST_REPORT_WAIT_MS) return <Unresponsive onRetry={retry} />;
    return (
      <p role="status" className="text-muted-foreground">
        {t.checking}
      </p>
    );
  }
  if (now - snapshot.at > STALE_AFTER_MS) return <Unresponsive onRetry={retry} />;
  const lanes = workingLanes(snapshot).length;
  return (
    <>
      <p role="status" className="flex flex-wrap gap-x-2">
        <span className="font-medium">{t.healthy}</span>
        <span className="text-muted-foreground">{lanes === 0 ? t.noLanes : t.lanes(lanes)}</span>
      </p>
      <Button size="sm" variant="secondary" className="self-start max-md:min-h-11" label={t.openAgents} onClick={onOpenAgents} />
    </>
  );
}

/**
 * Settings > Agent, everything about Dori in one place: its status at a glance, the computers it works on, and its
 * routines; then, folded away under Details, the secret keys its lanes work with and its config file key by key. On a
 * server known to be without Dori it only says how to turn it on. It follows Dori only while `active` (shown);
 * `onOpenChat` opens the chat, where the owner asks for a routine, and `onOpenAgents` the Agents page.
 */
export function DoriPanel({ active, onOpenChat, onOpenAgents }: { active: boolean; onOpenChat: () => void; onOpenAgents: () => void }) {
  const m = useMessages();
  const t = m.settings.doriPanel;
  const connected = useDoriConnected();
  // Retry reopens the status stream, which other views share, and a new key restarts the summary's wait for a report.
  const [attempt, setAttempt] = useState(0);
  return (
    <section aria-label={m.settings.sections.dori} className="break-words-keep flex flex-col gap-6 text-sm">
      <Block title={t.status}>
        {connected === false ? (
          <NotRunning message={t.notRunning} />
        ) : (
          <StatusSummary
            key={attempt}
            active={active}
            onRetry={() => {
              reopenSupervisorStatus();
              setAttempt((n) => n + 1);
            }}
            onOpenAgents={onOpenAgents}
          />
        )}
      </Block>
      {connected !== false && (
        <>
          <Block title={m.settings.sections.machines}>
            <MachinesPanel active={active} />
          </Block>
          <Block title={m.settings.schedules.title}>
            <SchedulesPanel active={active} onOpenChat={onOpenChat} />
          </Block>
          <details>
            <summary className="cursor-pointer font-medium pointer-coarse:-my-3 pointer-coarse:py-3">{t.details}</summary>
            <div className="flex flex-col gap-6 pt-4">
              <Block title={m.settings.secrets.title}>
                <DoriSecretsPanel active={active} />
              </Block>
              {connected && (
                <Block title={m.settings.doriConfig.title}>
                  <DoriConfigPanel active={active} />
                </Block>
              )}
            </div>
          </details>
        </>
      )}
    </section>
  );
}
