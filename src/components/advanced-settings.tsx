import { useState, type ReactNode } from "react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { AgentConnectionDetails } from "@/components/agent-access-panel";
import { DoriConfigPanel, useDoriConfig, useDoriConnected } from "@/components/dori-config-panel";
import { GH_LOGIN, GH_SITE, PageLink, RunnerSettings } from "@/components/machines-panel";
import { SupervisorStatusPanel } from "@/components/supervisor-status-panel";
import { Button } from "@/components/button";
import { fill, useMessages } from "@/lib/i18n";
import { forgetRelayHost, relayHost } from "@/web/server";

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <h4 className="font-medium">{title}</h4>
      {children}
    </div>
  );
}

/**
 * The way back to the first sign-in screen for an app that reaches a server through the relay: after a confirmation it
 * forgets that server and reloads. The server keeps its data. Nothing shows for an app that opens its server directly.
 */
export function DifferentServer() {
  const m = useMessages();
  const t = m.settings.advanced;
  const [confirming, setConfirming] = useState(false);
  if (relayHost === null) return null;
  return (
    <Block title={t.differentServer}>
      <p className="text-muted-foreground">{t.differentServerIntro}</p>
      <Button variant="secondary" className="self-start" label={t.differentServer} onClick={() => setConfirming(true)} />
      {/* Mounted only while shown: a closed dialog stays in the page as a modal, which pauses the single-key shortcuts. */}
      {confirming && (
        <AlertDialog
          isOpen
          onOpenChange={(isOpen) => setConfirming(isOpen)}
          title={t.differentServerTitle}
          description={t.differentServerIntro}
          actionLabel={t.differentServerAction}
          cancelLabel={m.common.cancel}
          onAction={() => {
            forgetRelayHost();
            location.reload();
          }}
        />
      )}
    </Block>
  );
}

/**
 * How to turn Dori on, folded into one line, on a server known to be without it. Nothing shows while
 * that is unknown or once Dori is there.
 */
function TurnOnDori() {
  const m = useMessages();
  const t = m.settings.advanced;
  if (useDoriConnected() !== false) return null;
  return (
    <Block title={m.settings.sections.dori}>
      <details>
        <summary className="cursor-pointer">{t.turnOnDori}</summary>
        <p className="pt-2">{fill(t.how, { init: <code className="whitespace-nowrap">toodo init</code>, setup: <code className="whitespace-nowrap">dori setup</code>, runner: <code className="whitespace-nowrap">dori runner setup</code> })}</p>
        <p className="pt-2">
          {fill(t.setupPrerequisites, { site: <PageLink href={GH_SITE} />, login: <code className="whitespace-nowrap">{GH_LOGIN}</code>, doctor: <code className="whitespace-nowrap">dori doctor</code> })}
        </p>
      </details>
    </Block>
  );
}

/**
 * Settings > Advanced, the last section: what whoever runs the server and Dori looks at when
 * something is wrong. The coding agents' token, how to turn Dori on on a server without it, Dori's
 * status in full, its config file key by key, each machine's runner settings, and why the update
 * check failed. It follows Dori only while `active` (shown).
 */
export function AdvancedSettings({ active, updateError }: { active: boolean; updateError: string | null }) {
  const m = useMessages();
  const t = m.settings.advanced;
  const dori = useDoriConfig().data;
  return (
    <section aria-label={m.settings.sections.advanced} className="break-words-keep flex flex-col gap-6 text-sm">
      <p className="text-muted-foreground">{t.intro}</p>
      <Block title={t.agentConnection}>
        <AgentConnectionDetails />
      </Block>
      <TurnOnDori />
      {dori?.present && (
        <Block title={t.supervisor}>
          <SupervisorStatusPanel active={active} />
        </Block>
      )}
      {dori && (
        <Block title={t.doriConfig}>
          <DoriConfigPanel active={active} />
        </Block>
      )}
      {dori?.present && (
        <Block title={m.settings.machines.config}>
          <RunnerSettings active={active} />
        </Block>
      )}
      <DifferentServer />
      {updateError !== null && (
        <Block title={t.updateCheck}>
          <p className="break-words text-muted-foreground">{m.settings.updateCheckFailed(updateError)}</p>
        </Block>
      )}
    </section>
  );
}
