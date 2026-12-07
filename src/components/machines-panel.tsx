import { type FormEvent, useEffect, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { TextInput } from "@astryxdesign/core/TextInput";
import { ProblemText } from "@/components/add-machine";
import { Button } from "@/components/button";
import { ConfigEntryRow } from "@/components/dori-config-panel";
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
import type { Messages } from "@/locales/en";
import { useMachineJobAction, useMachineJobs, useMachines, useRunnerConfig, useSaveRunnerConfig } from "@/web/machines";

type Texts = Messages["settings"]["machines"];

const JOB_VARIANTS = { running: toneBadges.info, succeeded: toneBadges.success, failed: toneBadges.danger, cancelled: toneBadges.neutral };

/** Where git and gh are downloaded on an OS whose install command the hints do not name, and gh's Linux install steps. */
const GIT_DOWNLOADS = "https://git-scm.com/downloads";
export const GH_SITE = "https://cli.github.com";
const GH_LINUX_INSTALL = "https://github.com/cli/cli/blob/trunk/docs/install_linux.md";
export const GH_LOGIN = "gh auth login";

const machineName = (row: MachineRow, t: Texts) => row.name ?? (row.label === HOST_MACHINE ? t.host : row.label);
/** The machine inside a sentence: "this server" or the runner's label. */
const machineHere = (label: string, t: Texts) => (label === HOST_MACHINE ? t.here : label);

const GIT_TOOLS = ["git", "gh"] as const;

/** A web page inside a sentence, opened in a new tab; it reads as its address unless `label` names it. */
export function PageLink({ href, label = href.replace(/^https:\/\//, "") }: { href: string; label?: string }) {
  return <a href={href} target="_blank" rel="noreferrer" className="font-medium text-primary underline underline-offset-2">{label}</a>;
}

/**
 * What is wrong with git and gh on a machine, which lanes commit, push and open pull requests with: which of them is
 * missing or that gh is not signed in to GitHub, why it matters, and the command (or the page) that installs it or
 * signs gh in on that machine. Nothing when both are installed and gh is signed in.
 */
function GitHubProblems({ git, os, machine, t }: { git: MachineGit; os: string | null; machine: string; t: Texts }) {
  const g = t.github;
  const where = machineHere(machine, t);
  const signedOut = git.gh !== null && git.ghAuth !== true;
  if (git.git !== null && git.gh !== null && !signedOut) return null;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {GIT_TOOLS.filter((tool) => git[tool] === null).map((tool) => (
          <span key={tool} className="text-muted-foreground">{t.notInstalled(t.toolNames[tool])}</span>
        ))}
        {signedOut && <Badge variant="error" label={g.signedOut} />}
      </div>
      <p className="text-muted-foreground">{g.why}</p>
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
      ) : signedOut && <p className="text-muted-foreground">{fill(g.login, { command: <code>{GH_LOGIN}</code>, machine: where })}</p>}
    </div>
  );
}

/** Install or update one tool on a machine, after a confirm step: the job runs a command there. */
function InstallButton({ machine, tool, installed, busy, t }: { machine: string; tool: MachineTool; installed: boolean; busy: boolean; t: Texts }) {
  const [confirming, setConfirming] = useState(false);
  const action = useMachineJobAction();
  const name = t.toolNames[tool];
  const label = installed ? t.update(name) : t.install(name);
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
      <p>{installed ? t.confirmUpdate(name, machineHere(machine, t)) : t.confirmInstall(name, machineHere(machine, t))}</p>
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
            // Labels wrap rather than cut, so the provider and the action both stay readable on a phone.
            className="h-auto min-h-6 py-1 text-left break-words-keep pointer-coarse:min-h-11 [&_*]:whitespace-normal"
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

/**
 * The providers omo signs in on a machine. What needs the owner is in the open: that the sign-ins are unknown, that
 * none is signed in, or a sign-in omo can no longer use, with its Sign in again button. Every other provider, signed
 * in or not, is in one disclosure, open only while none is signed in.
 */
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
  const rejected = accounts.filter((a) => a.configured && (a.needsSignIn?.length ?? 0) > 0);
  const signedIn = accounts.filter((a) => a.configured && !rejected.includes(a));
  const others = accounts.filter((a) => !a.configured);
  const noneSignedIn = signedIn.length === 0 && rejected.length === 0;
  const signInAttention = noneSignedIn || rejected.length > 0;
  return (
    <div className="flex flex-col gap-2">
      {signInAttention && <span className="text-muted-foreground">{t.accounts}</span>}
      {noneSignedIn && <p className="text-muted-foreground">{t.noneSignedIn}</p>}
      {rejected.length > 0 && <ul className="flex flex-col gap-2">{rejected.map(item)}</ul>}
      {accounts.length > 0 && (
        <details open={noneSignedIn}>
          <summary className="cursor-pointer text-muted-foreground pointer-coarse:-my-3 pointer-coarse:py-3">{t.allProviders(accounts.length)}</summary>
          <div className="flex flex-col gap-2 pt-2">
            {signedIn.length > 0 && <ul aria-label={t.accountsOf(machineName(row, t))} className="flex flex-col gap-2">{signedIn.map(item)}</ul>}
            {others.length > 0 && <ul aria-label={t.otherProvidersOf(machineName(row, t))} className="flex flex-col gap-2">{others.map(item)}</ul>}
          </div>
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
              <summary className="cursor-pointer text-muted-foreground pointer-coarse:-my-3 pointer-coarse:py-3">{t.machineOnlyKeys(others.length)}</summary>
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
      <summary className="cursor-pointer font-medium pointer-coarse:-my-3 pointer-coarse:py-3">{name}</summary>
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
 * One machine: its name, state and OS, then only what needs the owner (tools that could not be asked, a missing tool
 * with its Install button, git or gh missing or signed out, tool jobs this runner cannot run) and the AI sign-ins.
 * The runner and tool versions, the GitHub sign-in and the Update buttons are folded into Technical details.
 */
function MachineCard({ row, jobs, t }: { row: MachineRow; jobs: readonly MachineJob[]; t: Texts }) {
  const host = row.label === HOST_MACHINE;
  const busy = (tool: MachineTool) => jobs.some((job) => job.machine === row.label && job.tool === tool && job.state === "running");
  const { tools, git } = row;
  const runsJobs = tools !== null && row.jobsUnavailable === null;
  const missing = MACHINE_TOOLS.filter((tool) => tools?.[tool] === null);
  const installed = MACHINE_TOOLS.filter((tool) => tools?.[tool] != null);
  const ghSignedIn = git?.gh != null && git.ghAuth === true;
  const toolAttention =
    (tools === null && row.toolsError !== null) || missing.length > 0 || git?.git === null || git?.gh === null
    || (git?.gh != null && !ghSignedIn) || (tools !== null && row.jobsUnavailable !== null);
  const versions = [
    ...installed.map((tool) => `${t.toolNames[tool]} ${tools?.[tool]}`),
    ...GIT_TOOLS.flatMap((tool) => (git?.[tool] == null ? [] : [`${t.toolNames[tool]} ${git[tool]}`])),
  ];
  const hasDetails = row.version !== null || versions.length > 0 || ghSignedIn || (runsJobs && installed.length > 0);
  return (
    <li aria-label={t.machine(machineName(row, t))} className="flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <MachineStateIcon state={row.state} label={t.states[row.state]} />
        <span className="min-w-0 font-medium">{machineName(row, t)}</span>
        {(host || row.name !== null) && <span className="font-mono text-xs whitespace-nowrap text-muted-foreground">{row.label}</span>}
      </div>
      {row.os && <p className="text-muted-foreground">{row.os}</p>}
      {toolAttention && (
        <div className="flex flex-col gap-2">
          {tools === null && row.toolsError && <p className="break-words text-muted-foreground">{t.toolsUnknown(row.toolsError)}</p>}
          {missing.map((tool) => (
            <div key={tool} className="flex flex-wrap items-center gap-2">
              <span className="text-muted-foreground">{t.notInstalled(t.toolNames[tool])}</span>
              {runsJobs && <InstallButton machine={row.label} tool={tool} installed={false} busy={busy(tool)} t={t} />}
            </div>
          ))}
          {git !== null && <GitHubProblems git={git} os={row.os} machine={row.label} t={t} />}
          {tools && row.jobsUnavailable !== null && <p className="text-muted-foreground">{t.jobsUnavailable[row.jobsUnavailable]}</p>}
        </div>
      )}
      {tools?.omo != null && runsJobs && <AgentAccounts row={row} busy={busy("omo")} t={t} />}
      {hasDetails && (
        <details>
          <summary className="cursor-pointer text-muted-foreground pointer-coarse:-my-3 pointer-coarse:py-3">{t.details}</summary>
          <div className="flex flex-col gap-2 pt-2">
            {row.version !== null && <p className="text-muted-foreground">{t.runnerVersion(row.version)}</p>}
            {(versions.length > 0 || ghSignedIn) && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {versions.map((version) => <span key={version} className="font-mono text-xs leading-5">{version}</span>)}
                {ghSignedIn && <Badge variant="success" label={t.github.signedIn} />}
              </div>
            )}
            {runsJobs && installed.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {installed.map((tool) => <InstallButton key={tool} machine={row.label} tool={tool} installed busy={busy(tool)} t={t} />)}
              </div>
            )}
          </div>
        </details>
      )}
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
    job.kind === "login" ? t.jobTitle.login(job.provider?.name ?? t.toolNames.omo)
    : job.kind === "runner" ? t.jobTitle.runner(job.machine)
    : t.jobTitle.install(job.tool ? t.toolNames[job.tool] : "");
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
      {job.state === "succeeded" && job.kind === "install" && job.tool && job.version && <p role="status">{t.nowVersion(t.toolNames[job.tool], job.version)}</p>}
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
 * Settings > Dori's work computers: the server host and every runner Dori knows, with their state,
 * what needs the owner there (a missing tool, git or gh to set up, an AI sign-in to make again),
 * the rest folded away under display names rather than hc, omo and gh, and the jobs that install
 * or update hc and omo or sign AI accounts in on the host or a runner, their logs streamed while
 * they run. It asks the server only while shown (`active`).
 */
export function MachinesPanel({ active = false }: { active?: boolean }) {
  const m = useMessages();
  const t = m.settings.machines;
  const machines = useMachines(active);
  const jobs = useMachineJobs(active, machines.data?.jobs ?? []);
  const rows = machines.data?.machines ?? [];
  return (
    <section aria-label={m.settings.sections.machines} className="flex flex-col gap-4 text-sm break-words-keep">
      <p className="text-muted-foreground">{t.intro}</p>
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
          {rows.map((row) => <MachineCard key={row.label} row={row} jobs={jobs} t={t} />)}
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
    </section>
  );
}
