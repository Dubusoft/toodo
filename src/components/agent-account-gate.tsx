import { useId, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { AgentAccounts, MachineJobCard } from "@/components/machines-panel";
import { useMessages } from "@/lib/i18n";
import { HOST_MACHINE, type MachineRow } from "@/lib/machines";
import { cn } from "@/lib/utils";
import { useMachineJobs, useMachines } from "@/web/machines";

/**
 * Whether omo on `row` has no AI account Dori's lead and lanes can use: none is signed in, or every one signed in must
 * sign in again. Not when that is unknown (omo is missing, its sign-ins were not reported, or its tools cannot be
 * installed from here): Settings > Dori's computers explains those.
 */
function noUsableAccount(row: MachineRow): boolean {
  if (row.tools?.omo == null || row.jobsUnavailable !== null || row.accounts === null) return false;
  return !row.accounts.some((account) => account.configured && !account.needsSignIn?.length);
}

/**
 * The alert over a conversation while the server's own computer has no AI account omo can use, so Dori's lead and
 * lanes cannot start: why, the providers to sign one in right there, and the sign-in that runs, its code or key pasted
 * in place. Nothing otherwise, and nothing while the computers are asked for or could not be.
 *
 * Asking for the computers runs omo, git and gh on each of them, so they are asked for once each time the chat opens
 * (`active`), then again only while the alert shows, more often while a sign-in runs: it hides by itself once an
 * account is signed in.
 */
export function AgentAccountGate({ active }: { active: boolean }) {
  const m = useMessages();
  const t = m.settings.machines;
  const titleId = useId();
  const [asking, setAsking] = useState({ again: true, often: false });
  const machines = useMachines(active && asking.again, asking.often);
  const host = machines.data?.machines.find((row) => row.label === HOST_MACHINE);
  const shown = host !== undefined && noUsableAccount(host);
  const jobs = useMachineJobs(active && shown, machines.data?.jobs ?? []);
  const signIns = jobs.filter((job) => job.kind === "login" && job.machine === HOST_MACHINE);
  const signingIn = signIns.some((job) => job.state === "running");
  const again = !machines.isFetchedAfterMount || shown;
  const often = shown && signingIn;
  if (again !== asking.again || often !== asking.often) setAsking({ again, often });
  if (host === undefined || !shown) return null;
  // The running sign-ins, and the latest one when it failed or was stopped, so its log says why before the next try.
  const signInJobs = signIns.filter((job, index) => job.state === "running" || (index === 0 && job.state !== "succeeded"));
  const busy = jobs.some((job) => job.machine === HOST_MACHINE && job.tool === "omo" && job.state === "running");
  return (
    <section
      aria-labelledby={titleId}
      // It leaves the conversation and its composer in view; a running sign-in takes more room, so its field shows too.
      className={cn("shrink-0 overflow-y-auto border-b p-3 text-sm break-words-keep", signingIn ? "max-h-2/3" : "max-h-1/2")}
    >
      <Banner
        status="warning"
        title={<span id={titleId}>{m.chat.accountGate.title}</span>}
        description={m.chat.accountGate.body}
        collapsible={false}
      >
        <div className="flex flex-col gap-3">
          {signInJobs.length > 0 && (
            <ul aria-label={t.jobs} className="flex flex-col gap-3">
              {signInJobs.map((job) => <MachineJobCard key={job.id} job={job} t={t} />)}
            </ul>
          )}
          <AgentAccounts row={host} jobs={jobs} busy={busy} t={t} />
        </div>
      </Banner>
    </section>
  );
}
