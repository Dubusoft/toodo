import { type FormEvent, useEffect, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Plus } from "lucide-react";
import { AddMachineDialog, ProblemText } from "@/components/add-machine";
import { Button } from "@/components/button";
import { ConfigEntryRow } from "@/components/dori-config-panel";
import { MachineFacts, MachineMenu } from "@/components/machine-actions";
import { MachineStateIcon } from "@/components/machine-state";
import { toneBadges } from "@/components/task-common";
import { escapeCloses } from "@/components/workspace-list";
import { fill, useMessages } from "@/lib/i18n";
import {
  HOST_MACHINE,
  MACHINE_TOOLS,
  type MachineAccount,
  type MachineGit,
  type MachineJob,
  type MachineRow,
  type MachineTool,
  type RunnerConfigView,
  type SignInPrompt,
} from "@/lib/machines";
import type { SupervisorStatusSnapshot } from "@/lib/supervisor-status";
import type { Messages } from "@/locales/en";
import { useMachineJobAction, useMachineJobs, useMachines, useRunnerConfig, useSaveRunnerConfig } from "@/web/machines";
import { useSupervisorStatus } from "@/web/supervisor-status";

type Texts = Messages["settings"]["machines"];

const JOB_VARIANTS = { running: toneBadges.info, succeeded: toneBadges.success, failed: toneBadges.danger, cancelled: toneBadges.neutral };

/** Where git and gh are downloaded on an OS whose install command the hints do not name, and gh's Linux install steps. */
const GIT_DOWNLOADS = "https://git-scm.com/downloads";
const GH_SITE = "https://cli.github.com";
const GH_LINUX_INSTALL = "https://github.com/cli/cli/blob/trunk/docs/install_linux.md";
const GH_LOGIN = "gh auth login";

const machineName = (row: MachineRow, t: Texts) => row.name ?? (row.label === HOST_MACHINE ? t.host : row.label);
/** The machine inside a sentence: "this server" or the runner's label. */
const machineHere = (label: string, t: Texts) => (label === HOST_MACHINE ? t.here : label);

function ToolVersions({ row, t }: { row: MachineRow; t: Texts }) {
  if (row.tools === null) return row.toolsError ? <p className="break-words text-muted-foreground">{t.toolsUnknown(row.toolsError)}</p> : null;
  const tools = row.tools;
  return (
    <p className="flex flex-wrap gap-x-3 gap-y-1">
      {MACHINE_TOOLS.map((tool) => (
        <span key={tool} className={tools[tool] === null ? "text-muted-foreground" : "font-mono text-xs leading-5"}>
          {tools[tool] === null ? t.notInstalled(tool) : `${tool} ${tools[tool]}`}
        </span>
      ))}
    </p>
  );
}

/** A web page inside a sentence, opened in a new tab; it reads as its address unless `label` names it. */
function PageLink({ href, label = href.replace(/^https:\/\//, "") }: { href: string; label?: string }) {
  return <a href={href} target="_blank" rel="noreferrer" className="font-medium text-primary underline underline-offset-2">{label}</a>;
}

/**
 * git and gh on a machine, which lanes commit, push and open pull requests with: their versions and whether gh is
 * signed in to GitHub; for what is missing, why it matters and the command (or the page) that installs it or signs gh
 * in on that machine.
 */
function GitHubTools({ git, os, machine, t }: { git: MachineGit; os: string | null; machine: string; t: Texts }) {
  const g = t.github;
  const where = machineHere(machine, t);
  const signedIn = git.ghAuth === true;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {(["git", "gh"] as const).map((tool) => (
          <span key={tool} className={git[tool] === null ? "text-muted-foreground" : "font-mono text-xs leading-5"}>
            {git[tool] === null ? t.notInstalled(tool) : `${tool} ${git[tool]}`}
          </span>
        ))}
        {git.gh !== null && <Badge variant={signedIn ? "success" : "error"} label={signedIn ? g.signedIn : g.signedOut} />}
      </div>
      {(git.git === null || !signedIn) && <p className="text-muted-foreground">{g.why}</p>}
      {git.git === null && (
        <p className="text-muted-foreground">
          {os === "darwin" ? fill(g.installGit.darwin, { machine: where, xcode: <code>xcode-select --install</code>, brew: <code>brew install git</code> })
            : os === "linux" ? fill(g.installGit.linux, { machine: where, command: <code>sudo apt install git</code> })
            : fill(g.installGit.other, { machine: where, link: <PageLink href={GIT_DOWNLOADS} /> })}
        </p>
      )}
      {git.gh === null ? (
        <p className="text-muted-foreground">
          {os === "darwin" ? fill(g.installGh.darwin, { machine: where, command: <code>brew install gh</code> })
            : os === "linux" ? fill(g.installGh.linux, { machine: where, link: <PageLink href={GH_LINUX_INSTALL} label={g.linuxGuide} /> })
            : fill(g.installGh.other, { machine: where, link: <PageLink href={GH_SITE} /> })}
        </p>
      ) : !signedIn && <p className="text-muted-foreground">{fill(g.login, { command: <code>{GH_LOGIN}</code>, machine: where })}</p>}
    </div>
  );
}

/** Install or update one tool on a machine, after a confirm step: the job runs a command there. */
function InstallButton({ machine, tool, installed, busy, t }: { machine: string; tool: MachineTool; installed: boolean; busy: boolean; t: Texts }) {
  const [confirming, setConfirming] = useState(false);
  const action = useMachineJobAction();
  const label = installed ? t.update(tool) : t.install(tool);
  if (!confirming) {
    return <Button size="sm" variant="secondary" label={label} isDisabled={busy} onClick={() => setConfirming(true)} />;
  }
  return (
    <div
      role="alertdialog"
      aria-label={label}
      className="flex basis-full flex-col gap-1 rounded-md border p-2"
      onKeyDown={escapeCloses(() => setConfirming(false), action.isPending)}
    >
      <p>{installed ? t.confirmUpdate(tool, machineHere(machine, t)) : t.confirmInstall(tool, machineHere(machine, t))}</p>
      <div className="flex gap-1">
        <Button
          changesData
          size="sm"
          variant="primary"
          label={t.run}
          isDisabled={action.isPending}
          onClick={() => action.mutate({ op: "install", machine, tool }, { onSuccess: () => setConfirming(false) })}
        />
        <Button size="sm" variant="ghost" label={t.back} autoFocus onClick={() => setConfirming(false)} />
      </div>
      {action.error && <p role="alert" className="break-words text-destructive">{action.error.message}</p>}
    </div>
  );
}

const accountKey = (account: MachineAccount) => `${account.authType}:${account.id}`;

function accountState(account: MachineAccount, t: Texts): string {
  if (!account.configured) return t.signedOut;
  if (account.needsSignIn?.length) return t.signInNeeded;
  return account.source === "environment" ? t.fromEnvironment(account.envName) : t.signedIn(account.accounts);
}

/**
 * One provider omo signs in on a machine: how it signs in, whether it is signed in, and the
 * sign-in (or API key) that signs it in there; a provider omo cannot sign in from here says why.
 */
function AccountRow({ machine, account, replacesOAuth, busy, t }: {
  machine: string; account: MachineAccount; replacesOAuth: boolean; busy: boolean; t: Texts;
}) {
  const action = useMachineJobAction();
  const { name, authType, configured } = account;
  const rejected = account.needsSignIn ?? [];
  const label = authType === "api_key" ? (configured ? t.replaceKey(name) : t.enterKey(name)) : configured ? t.signInAgain(name) : t.signIn(name);
  return (
    <li aria-label={`${name} (${t.authTypes[authType]})`} className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-24">{name}</span>
        <span className="text-xs text-muted-foreground">{t.authTypes[authType]}</span>
        <Badge variant={!configured ? "neutral" : rejected.length > 0 ? "error" : "success"} label={accountState(account, t)} />
        {account.blocked === null && (
          <Button
            changesData
            size="sm"
            variant="secondary"
            label={label}
            isDisabled={busy || action.isPending}
            onClick={() => action.mutate({ op: "login", machine, provider: account.id, authType })}
          />
        )}
      </div>
      {configured && rejected.length > 0 && <p role="alert" className="break-words text-destructive">{t.signInRejected(rejected.join(", "))}</p>}
      {account.blocked !== null && <p className="text-muted-foreground">{t.blocked[account.blocked]}</p>}
      {replacesOAuth && <p className="text-muted-foreground">{t.keyReplacesOAuth}</p>}
      {action.error && <p role="alert" className="break-words text-destructive">{action.error.message}</p>}
    </li>
  );
}

/** The providers omo signs in on a machine, as omo lists them: the signed-in ones, then every other one. */
function AgentAccounts({ row, busy, t }: { row: MachineRow; busy: boolean; t: Texts }) {
  const accounts = row.accounts;
  if (accounts === null) return <p className="text-muted-foreground">{t.loginsUnknown}</p>;
  const oauthSignedIn = new Set(accounts.filter((a) => a.authType === "oauth" && a.configured).map((a) => a.id));
  const item = (account: MachineAccount) => (
    <AccountRow
      key={accountKey(account)}
      machine={row.label}
      account={account}
      replacesOAuth={account.authType === "api_key" && oauthSignedIn.has(account.id)}
      busy={busy}
      t={t}
    />
  );
  const signedIn = accounts.filter((a) => a.configured);
  const others = accounts.filter((a) => !a.configured);
  return (
    <div className="flex flex-col gap-2">
      <span className="text-muted-foreground">{t.accounts}</span>
      {signedIn.length === 0 && <p className="text-muted-foreground">{t.noneSignedIn}</p>}
      <ul aria-label={t.accountsOf(machineName(row, t))} className="flex flex-col gap-2">{signedIn.map(item)}</ul>
      {others.length > 0 && (
        <details>
          <summary className="cursor-pointer text-muted-foreground">{t.otherProviders(others.length)}</summary>
          <ul aria-label={t.otherProvidersOf(machineName(row, t))} className="flex flex-col gap-2 pt-2">{others.map(item)}</ul>
        </details>
      )}
    </div>
  );
}

function RunnerConfig({ machine, t }: { machine: string; t: Texts }) {
  const config = useRunnerConfig(machine, true);
  const save = useSaveRunnerConfig(machine);
  const view: RunnerConfigView | undefined = config.data;
  const editable = view?.entries.filter((e) => e.access === "edit") ?? [];
  const others = view?.entries.filter((e) => e.access !== "edit") ?? [];
  const row = (entry: RunnerConfigView["entries"][number]) => (
    <ConfigEntryRow
      key={entry.key}
      entry={entry}
      readOnlyNote={t.machineOnly}
      save={async (value) => { await save(entry.key, value); return t.savedApplied; }}
    />
  );
  return (
    <div className="flex flex-col gap-3 pt-2">
      {config.isPending && <p className="text-muted-foreground">{t.loading}</p>}
      {config.error && <p role="alert" className="break-words text-destructive">{config.error.message}</p>}
      {view && (
        <>
          <p className="text-muted-foreground">{fill(t.configWhere, { path: <code className="break-all">{view.where}</code> })}</p>
          {!view.present && <p>{t.configAbsent}</p>}
          <ul aria-label={`${t.config} ${machine}`} className="flex flex-col gap-3">{editable.map(row)}</ul>
          {others.length > 0 && (
            <details>
              <summary className="cursor-pointer text-muted-foreground">{t.machineOnlyKeys(others.length)}</summary>
              <ul className="flex flex-col gap-3 pt-3">{others.map(row)}</ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}

/** One machine's runner settings, read only once they are opened. */
function MachineConfig({ row, t }: { row: MachineRow; t: Texts }) {
  const [open, setOpen] = useState(false);
  const name = machineName(row, t);
  if (!row.config) {
    return (
      <div className="flex flex-col gap-1">
        <span className="font-medium">{name}</span>
        <p className="text-muted-foreground">{t.configElsewhere}</p>
      </div>
    );
  }
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{name}</summary>
      {open && <RunnerConfig machine={row.label} t={t} />}
    </details>
  );
}

/** Settings > Advanced > Runner settings: each machine's runner settings. It asks the server only while shown (`active`). */
export function RunnerSettings({ active }: { active: boolean }) {
  const t = useMessages().settings.machines;
  const machines = useMachines(active);
  const rows = machines.data?.machines ?? [];
  return (
    <div className="flex flex-col gap-3">
      {machines.isPending && <p className="text-muted-foreground">{t.loading}</p>}
      {machines.error && <p role="alert" className="break-words text-destructive">{machines.error.message}</p>}
      {machines.data && rows.length === 0 && <p className="text-muted-foreground">{t.empty}</p>}
      {rows.map((row) => <MachineConfig key={row.label} row={row} t={t} />)}
    </div>
  );
}

/**
 * One machine: its state, name and last reading, with its menu to rename it or, for a machine other than the server's
 * host, remove it once no lane runs there; then its tools, sign-ins and the jobs that change them. `snapshot` is the
 * Dori status the reading and the lanes come from, `null` until it arrives.
 */
function MachineCard({ row, jobs, snapshot, t }: { row: MachineRow; jobs: readonly MachineJob[]; snapshot: SupervisorStatusSnapshot | null; t: Texts }) {
  const host = row.label === HOST_MACHINE;
  const name = machineName(row, t);
  const busy = (tool: MachineTool) => jobs.some((job) => job.machine === row.label && job.tool === tool && job.state === "running");
  const meta = [row.os, row.version === null ? null : t.runnerVersion(row.version)].filter(Boolean).join(" \u00b7 ");
  return (
    <li aria-label={t.machine(name)} className="flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex items-center gap-2">
        <MachineStateIcon state={row.state} label={t.states[row.state]} />
        <span className="min-w-0 font-medium">{name}</span>
        {(host || row.name !== null) && <span className="font-mono text-xs text-muted-foreground">{row.label}</span>}
        <span className="ml-auto shrink-0">
          <MachineMenu
            label={row.label}
            name={name}
            custom={row.name ?? ""}
            lanes={snapshot?.lanes.filter((lane) => lane.machine === row.label) ?? []}
            removable={!host}
          />
        </span>
      </div>
      {meta && <p className="text-muted-foreground">{meta}</p>}
      {snapshot !== null && <MachineFacts machine={snapshot.machines?.find((machine) => machine.label === row.label) ?? null} />}
      <ToolVersions row={row} t={t} />
      {row.git !== null && <GitHubTools git={row.git} os={row.os} machine={row.label} t={t} />}
      {row.tools && row.jobsUnavailable === null && (
        <div className="flex flex-wrap gap-2">
          {MACHINE_TOOLS.map((tool) => (
            <InstallButton key={tool} machine={row.label} tool={tool} installed={row.tools?.[tool] != null} busy={busy(tool)} t={t} />
          ))}
        </div>
      )}
      {row.tools?.omo != null && row.jobsUnavailable === null && <AgentAccounts row={row} busy={busy("omo")} t={t} />}
      {row.tools && row.jobsUnavailable !== null && <p className="text-muted-foreground">{t.jobsUnavailable[row.jobsUnavailable]}</p>}
    </li>
  );
}

/**
 * A running sign-in: the provider's sign-in page, opened on any device, and what omo asks the
 * owner: a choice (one button per answer), or a field for what the page gives back or for an API
 * key (hidden as it is typed). The answer goes to omo once and is not kept here.
 */
function SignInBox({ job, signIn, t }: { job: MachineJob; signIn: SignInPrompt; t: Texts }) {
  const [value, setValue] = useState("");
  const answer = useMachineJobAction();
  if (signIn.url === null && signIn.ask === null) return <p role="status" className="text-muted-foreground">{t.signInPreparing}</p>;
  const reply = (text: string) => answer.mutate({ op: "login-answer", job: job.id, value: text }, { onSuccess: () => setValue("") });
  const send = (event: FormEvent) => {
    event.preventDefault();
    reply(value);
  };
  return (
    <div className="flex flex-col gap-2 rounded-md border border-primary/40 p-3">
      {signIn.url !== null && (
        <>
          <p>{signIn.ask === null ? t.signInApprove : t.signInOpen}</p>
          <a href={signIn.url} target="_blank" rel="noreferrer" className="self-start font-medium text-primary underline underline-offset-2 break-all">
            {t.openSignIn}
          </a>
        </>
      )}
      {signIn.ask === null ? (
        <p role="status" className="text-muted-foreground">{t.signInWaiting}</p>
      ) : signIn.options !== null ? (
        <div role="group" aria-label={signIn.ask} className="flex flex-col gap-2">
          <p>{signIn.ask}</p>
          <div className="flex flex-wrap gap-2">
            {signIn.options.map((option) => (
              <Button key={option} changesData size="sm" variant="secondary" label={option} isDisabled={answer.isPending} onClick={() => reply(option)} />
            ))}
          </div>
        </div>
      ) : (
        <form aria-label={t.answerForm} className="flex flex-col gap-2" onSubmit={send}>
          {signIn.secret && <p className="text-muted-foreground">{t.keyNote}</p>}
          <TextInput
            size="sm"
            type={signIn.secret ? "password" : "text"}
            label={signIn.ask}
            hasSpellCheck={false}
            autoComplete="off"
            value={value}
            onChange={setValue}
          />
          <Button
            changesData
            type="submit"
            size="sm"
            variant="primary"
            className="self-start"
            label={t.sendAnswer}
            isDisabled={answer.isPending || value.trim() === ""}
          />
        </form>
      )}
      {answer.error && <p role="alert" className="break-words text-destructive">{answer.error.message}</p>}
    </div>
  );
}

function JobCard({ job, t }: { job: MachineJob; t: Texts }) {
  const title =
    job.kind === "login" ? t.jobTitle.login(job.provider?.name ?? "omo")
    : job.kind === "runner" ? t.jobTitle.runner(job.machine)
    : t.jobTitle.install(job.tool ?? "");
  const cancel = useMachineJobAction();
  const log = useRef<HTMLPreElement>(null);
  // The newest output is at the bottom: follow it while the job runs.
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [job.log]);
  return (
    <li aria-label={title} data-state={job.state} className="flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{title}</span>
        {job.kind !== "runner" && <span className="text-muted-foreground">{t.jobOn(machineHere(job.machine, t))}</span>}
        <Badge variant={JOB_VARIANTS[job.state]} label={t.jobStates[job.state]} />
        {job.exitCode !== null && job.state === "failed" && <span className="text-muted-foreground">{t.exitCode(job.exitCode)}</span>}
        {job.state === "running" && (
          <Button
            changesData
            size="sm"
            variant="ghost"
            className="ml-auto"
            label={t.stop}
            isDisabled={cancel.isPending}
            onClick={() => cancel.mutate({ op: "cancel", job: job.id })}
          />
        )}
      </div>
      {job.state === "running" && job.signIn && <SignInBox job={job} signIn={job.signIn} t={t} />}
      {job.state === "succeeded" && job.kind === "login" && job.provider && <p role="status">{t.signedInNow(job.provider.name)}</p>}
      {job.state === "succeeded" && job.kind === "install" && job.tool && job.version && <p role="status">{t.nowVersion(job.tool, job.version)}</p>}
      {job.state === "succeeded" && job.kind === "runner" && <p role="status">{t.runnerAdded(job.machine)}</p>}
      {job.state === "failed" && job.problem && (
        <div role="alert" className="flex flex-col gap-1 rounded-md border border-destructive/50 p-2">
          <ProblemText problem={{ code: job.problem }} t={t} />
        </div>
      )}
      {job.log && (
        <pre
          ref={log}
          aria-label={t.jobLog(title)}
          className="max-h-64 overflow-auto rounded-md bg-muted px-2 py-1.5 font-mono text-xs whitespace-pre-wrap wrap-anywhere"
        >
          {job.log}
        </pre>
      )}
      {cancel.error && <p role="alert" className="break-words text-destructive">{cancel.error.message}</p>}
    </li>
  );
}

/**
 * Settings > Machines & accounts, where machines are managed: Add machine, and the server host and every runner Dori
 * knows, each with its state and last reading, its menu to rename or remove it, hc's and omo's versions, the provider accounts omo signs in there, and the jobs that
 * install or update hc and omo or sign those accounts in on the host or a runner, their logs
 * streamed while they run. On a server whose Dori setup has not finished it is the Set up Dori
 * entry (`setup`). It asks the server only while shown (`active`).
 */
export function MachinesPanel({ setup = false, active = false }: { setup?: boolean; active?: boolean }) {
  const m = useMessages();
  const t = m.settings.machines;
  const machines = useMachines(active && !setup);
  const jobs = useMachineJobs(active && !setup, machines.data?.jobs ?? []);
  const rows = machines.data?.machines ?? [];
  // Like the navigation, it follows the Dori status without making Dori read lane screens or quota.
  const { snapshot } = useSupervisorStatus(active && !setup, { watch: false });
  const [adding, setAdding] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  return (
    <section aria-label={m.settings.sections[setup ? "dori-setup" : "machines"]} className="flex flex-col gap-4 text-sm break-words-keep">
      <p className="text-muted-foreground">{setup ? t.setupIntro : t.intro}</p>
      {!setup && (
        <>
          <Button
            ref={addButton}
            size="sm"
            variant="secondary"
            className="self-start"
            icon={<Plus />}
            label={m.app.machines.add}
            tooltip={m.app.machines.addTooltip}
            aria-haspopup="dialog"
            onClick={() => setAdding(true)}
          />
          {adding && (
            <AddMachineDialog
              onClose={() => {
                setAdding(false);
                addButton.current?.focus();
              }}
            />
          )}
          {machines.isPending && <p role="status" className="text-muted-foreground">{t.loading}</p>}
          {machines.error && (
            <div role="alert" className="flex flex-col items-start gap-2 text-destructive">
              <p className="break-words text-destructive">{m.app.machines.loadFailed(machines.error.message)}</p>
              <Button size="sm" variant="secondary" label={m.app.retryNow} onClick={() => void machines.refetch()} />
            </div>
          )}
          {machines.data && rows.length === 0 && <p className="text-muted-foreground">{t.empty}</p>}
          {rows.length > 0 && (
            <ul aria-label={t.list} className="flex flex-col gap-3">
              {rows.map((row) => <MachineCard key={row.label} row={row} jobs={jobs} snapshot={snapshot} t={t} />)}
            </ul>
          )}
          {jobs.length > 0 && (
            <div className="flex flex-col gap-2">
              <h4 className="font-medium">{t.jobs}</h4>
              <ul aria-label={t.jobs} className="flex flex-col gap-3">
                {jobs.map((job) => <JobCard key={job.id} job={job} t={t} />)}
              </ul>
            </div>
          )}
        </>
      )}
      {setup && (
        <details open>
          <summary className="cursor-pointer text-muted-foreground">{m.settings.showHow}</summary>
          <p className="pt-2">{fill(t.how, { init: <code className="whitespace-nowrap">toodo init</code>, setup: <code className="whitespace-nowrap">dori setup</code>, runner: <code className="whitespace-nowrap">dori runner setup</code> })}</p>
          <p className="pt-2">
            {fill(t.setupPrerequisites, { site: <PageLink href={GH_SITE} />, login: <code className="whitespace-nowrap">{GH_LOGIN}</code>, doctor: <code className="whitespace-nowrap">dori doctor</code> })}
          </p>
        </details>
      )}
    </section>
  );
}
