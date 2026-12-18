import { type FormEvent, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Badge } from "@astryxdesign/core/Badge";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { DropdownMenu, DropdownMenuGroup, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { ProblemText } from "@/components/add-machine";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { type ChoiceOption, ConfigEntryRow } from "@/components/dori-config-panel";
import { JobCard, JobConfirm } from "@/components/job-controls";
import { MachineStateIcon } from "@/components/machine-state";
import { useCloseOnBack } from "@/lib/close-on-back";
import { DORI_THINKING_LEVELS } from "@/lib/dori-config";
import { fill, useI18n, useMessages } from "@/lib/i18n";
import {
  HOST_MACHINE,
  MACHINE_TOOLS,
  type MachineAccount,
  type MachineGit,
  type MachineJob,
  type MachineRow,
  type MachineTool,
  type OmoCategoryModel,
  type OmoModelsView,
  type RunnerConfigView,
  type SignInPrompt,
} from "@/lib/machines";
import { useNarrow } from "@/lib/narrow";
import type { Messages } from "@/locales/en";
import { supervisorDown, useHostSupervisor } from "@/web/host-status";
import {
  useMachineJobAction,
  useMachineJobs,
  useMachines,
  useOmoModels,
  useRunnerConfig,
  useSaveOmoModel,
  useSaveRunnerConfig,
} from "@/web/machines";

type Texts = Messages["settings"]["machines"];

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
  const here = machineHere(machine, t);
  // A runner's label breaks after its hyphens rather than inside a word; "this server" keeps the section's rules.
  const where = here === machine ? <span className="[word-break:normal]">{here}</span> : here;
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
    <JobConfirm
      label={label}
      pending={action.isPending}
      error={action.error}
      onRun={() => action.mutate({ op: "install", machine, tool }, { onSuccess: () => setConfirming(false) })}
      onBack={() => setConfirming(false)}
      t={t}
    >
      {breakAtHyphens(
        installed ? t.confirmUpdate(name, machineHere(machine, t)) : t.confirmInstall(name, machineHere(machine, t)),
      )}
    </JobConfirm>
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
 * The button names its action alone, the row the provider; a sign-in it starts, or one already
 * running for it (`running`), shows in the sign-in dialog (`onShow`).
 */
function AccountRow({ machine, account, replacesOAuth, busy, running, onShow, t }: {
  machine: string; account: MachineAccount; replacesOAuth: boolean; busy: boolean; running: MachineJob | undefined;
  onShow: (job: MachineJob) => void; t: Texts;
}) {
  const action = useMachineJobAction();
  const { name, authType, configured } = account;
  const rejected = account.needsSignIn ?? [];
  const kind = authType === "api_key" ? (configured ? "replaceKey" : "enterKey") : configured ? "signInAgain" : "signIn";
  const label = running ? t.continueSignIn(name) : t[kind](name);
  return (
    <li aria-label={`${name} (${t.authTypes[authType]})`} className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-24">{breakAtHyphens(name)}</span>
        <span className="text-xs text-muted-foreground">{t.authTypes[authType]}</span>
        <Badge variant={!configured ? "neutral" : rejected.length > 0 ? "error" : "success"} label={accountState(account, t)} />
        {account.blocked === null && (
          <Button
            changesData
            size="sm"
            variant="secondary"
            label={label}
            className="pointer-coarse:min-h-11"
            isDisabled={running ? false : busy || action.isPending}
            onClick={() => running
              ? onShow(running)
              : action.mutate({ op: "login", machine, provider: account.id, authType }, { onSuccess: onShow })}
          >
            {running ? t.actions.continueSignIn : t.actions[kind]}
          </Button>
        )}
      </div>
      {configured && rejected.length > 0 && <p role="alert" className="break-words text-destructive">{breakAtHyphens(t.signInRejected(rejected.join(", ")))}</p>}
      {account.blocked !== null && <p className="text-muted-foreground">{t.blocked[account.blocked]}</p>}
      {replacesOAuth && <p className="text-muted-foreground">{t.keyReplacesOAuth}</p>}
      {action.error && <p role="alert" className="break-words text-destructive">{breakAtHyphens(action.error.message)}</p>}
    </li>
  );
}

/**
 * The sign-in a provider's button started, over the page it was started from, so what it asks shows where it was
 * asked for: the provider's page to open, the code, address or key to send back, the sign-in's progress and log, and
 * that it is signed in once it is. Closing it leaves a running sign-in running; its row's Continue opens it again.
 */
function SignInDialog({ job, onClose, t }: { job: MachineJob; onClose: () => void; t: Texts }) {
  const narrow = useNarrow();
  useCloseOnBack(true, onClose);
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && onClose()}
      purpose="form"
      variant={narrow ? "fullscreen" : "standard"}
      width={560}
      maxHeight="min(40rem, calc(100dvh - 4rem))"
    >
      {/* The job's card under it names the provider. */}
      <DialogHeader title={t.accounts} onOpenChange={(open) => !open && onClose()} />
      <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-3 text-sm break-words-keep">
        <MachineJobCard job={job} t={t} />
      </ul>
    </Dialog>
  );
}

/**
 * The Sign in button under a machine's AI sign-ins, named after the machine (`name`), and its menu of the providers
 * `offered` there: the sign-ins (the subscriptions) first, then the API keys. A provider omo cannot sign in from here
 * is offered disabled, saying why, and a key that would replace a provider's sign-in says so. The sign-in a choice
 * starts shows in the sign-in dialog (`onShow`). It is the section's primary action while nothing is signed in. The
 * reasons of disabled providers sit in the menu's footer, outside the rows' dimming, so they stay readable.
 */
function SignInMenu({ machine, name, offered, replacesOAuth, primary, busy, onShow, t }: {
  machine: string; name: string; offered: readonly MachineAccount[]; replacesOAuth: (account: MachineAccount) => boolean;
  primary: boolean; busy: boolean; onShow: (job: MachineJob) => void; t: Texts;
}) {
  const action = useMachineJobAction();
  const item = (account: MachineAccount) => {
    const note = account.blocked !== null ? t.signInMenu.blocked[account.blocked]
      : replacesOAuth(account) ? t.signInMenu.keyReplacesOAuth
      : undefined;
    return (
      <DropdownMenuItem
        key={accountKey(account)}
        // A provider can be in both groups, so a row is named after what it starts, as the rows' buttons are; the name
        // replaces the row's text for screen readers, so the note is its description.
        aria-label={account.authType === "api_key" ? t.enterKey(account.name) : t.signIn(account.name)}
        aria-description={note}
        label={account.name}
        // Item cuts a string description to one line; as an element the note wraps, so a phone's menu shows all of it.
        // A disabled row is drawn faint, so its reason is shown in the footer instead.
        description={account.blocked === null && note && <span>{note}</span>}
        isDisabled={account.blocked !== null}
        onClick={() => action.mutate({ op: "login", machine, provider: account.id, authType: account.authType }, { onSuccess: onShow })}
      />
    );
  };
  const signIns = offered.filter((account) => account.authType === "oauth");
  const keys = offered.filter((account) => account.authType === "api_key");
  const blocked = offered.flatMap((account) => (account.blocked === null ? [] : [{ account, reason: account.blocked }]));
  return (
    <>
      <DropdownMenu
        // The menu renders outside the section, so it keeps Korean words whole itself.
        className="break-words-keep"
        menuWidth={320}
        menuMaxHeight={560}
        footer={blocked.length > 0 && (
          <ul className="flex max-w-80 flex-col gap-1 px-3 py-2 text-xs text-muted-foreground break-words-keep">
            {blocked.map(({ account, reason }) => (
              <li key={accountKey(account)}>{t.signInMenu.blockedNote(account.name, t.signInMenu.blocked[reason])}</li>
            ))}
          </ul>
        )}
        renderTrigger={(trigger) => (
          <Button
            {...trigger}
            changesData
            size="sm"
            variant={primary ? "primary" : "secondary"}
            label={t.signInMenu.label(name)}
            className="self-start pointer-coarse:min-h-11"
            isDisabled={busy || action.isPending}
            // The chevron of the design system's own menu button: this one opens a menu too.
            endContent={<Icon icon="chevronDown" size="sm" color="inherit" />}
          >
            {t.signInMenu.button}
          </Button>
        )}
      >
        {signIns.length > 0 && <DropdownMenuGroup title={t.signInMenu.signIns}>{signIns.map(item)}</DropdownMenuGroup>}
        {keys.length > 0 && <DropdownMenuGroup title={t.signInMenu.apiKeys}>{keys.map(item)}</DropdownMenuGroup>}
      </DropdownMenu>
      {action.error && <p role="alert" className="break-words text-destructive">{breakAtHyphens(action.error.message)}</p>}
    </>
  );
}

/**
 * The AI accounts omo signs in on a machine. Its list holds only the providers signed in there, those omo can no
 * longer use first with their Sign in again button, and any other provider whose sign-in still runs, so its row can
 * open that sign-in again. Every other provider is in the menu of the Sign in button under the list, which is hidden
 * once none is left. Until a provider is signed in or being signed in, a hint asks for one and the Sign in button is
 * the primary action; the section is titled while none is signed in or one must sign in again. A sign-in started
 * here, or continued from its row, shows in a dialog over the list, followed in `jobs`.
 */
export function AgentAccounts({ row, jobs, busy, t }: { row: MachineRow; jobs: readonly MachineJob[]; busy: boolean; t: Texts }) {
  const [shown, setShown] = useState<MachineJob | null>(null);
  const accounts = row.accounts;
  if (accounts === null) return <p className="text-muted-foreground">{t.loginsUnknown}</p>;
  const oauthSignedIn = new Set(accounts.filter((a) => a.authType === "oauth" && a.configured).map((a) => a.id));
  const replacesOAuth = (account: MachineAccount) => account.authType === "api_key" && oauthSignedIn.has(account.id);
  const running = (account: MachineAccount) => jobs.find((job) =>
    job.kind === "login" && job.state === "running" && job.machine === row.label
    && job.provider?.id === account.id && job.provider.authType === account.authType);
  const rejected = accounts.filter((a) => a.configured && (a.needsSignIn?.length ?? 0) > 0);
  const signedIn = accounts.filter((a) => a.configured && !rejected.includes(a));
  const signingIn = accounts.filter((a) => !a.configured && running(a) !== undefined);
  const offered = accounts.filter((a) => !a.configured && running(a) === undefined);
  const listed = [...rejected, ...signedIn, ...signingIn];
  const noneSignedIn = signedIn.length === 0 && rejected.length === 0;
  const name = machineName(row, t);
  return (
    <div className="flex flex-col gap-2">
      {(noneSignedIn || rejected.length > 0) && <span className="text-muted-foreground">{t.accounts}</span>}
      {listed.length === 0 && <p className="text-muted-foreground">{t.noneSignedIn}</p>}
      {listed.length > 0 && (
        <ul aria-label={t.accountsOf(name)} className="flex flex-col gap-2">
          {listed.map((account) => (
            <AccountRow
              key={accountKey(account)}
              machine={row.label}
              account={account}
              replacesOAuth={replacesOAuth(account)}
              busy={busy}
              running={running(account)}
              onShow={setShown}
              t={t}
            />
          ))}
        </ul>
      )}
      {offered.length > 0 && (
        <SignInMenu
          machine={row.label}
          name={name}
          offered={offered}
          replacesOAuth={replacesOAuth}
          primary={listed.length === 0}
          busy={busy}
          onShow={setShown}
          t={t}
        />
      )}
      {shown && <SignInDialog job={jobs.find((job) => job.id === shown.id) ?? shown} onClose={() => setShown(null)} t={t} />}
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
      {config.error && <p role="alert" className="break-words text-destructive">{breakAtHyphens(config.error.message)}</p>}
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
        <span className="font-medium">{breakAtHyphens(name)}</span>
        <p className="text-muted-foreground">{t.configElsewhere}</p>
      </div>
    );
  }
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium pointer-coarse:-my-3 pointer-coarse:py-3">{breakAtHyphens(name)}</summary>
      {open && <RunnerConfig machine={row.label} t={t} />}
    </details>
  );
}

/** Settings > Advanced > Runner settings: each machine's runner settings. It asks the server only while shown (`active`). */
export function RunnerSettings({ active }: { active: boolean }) {
  const t = useMessages().settings.machines;
  const machines = useMachines(active);
  // With no supervisor the server answers 503; the host's state tells that apart from a real load failure.
  const doriOff = supervisorDown(useHostSupervisor(active));
  const rows = machines.data?.machines ?? [];
  return (
    <div className="flex flex-col gap-3">
      {machines.isPending && <p className="text-muted-foreground">{t.loading}</p>}
      {machines.error && doriOff && <p className="text-muted-foreground">{t.doriOff}</p>}
      {machines.error && !doriOff && (
        <p role="alert" className="break-words text-destructive">{breakAtHyphens(machines.error.message)}</p>
      )}
      {machines.data && rows.length === 0 && <p className="text-muted-foreground">{t.empty}</p>}
      {rows.map((row) => <MachineConfig key={row.label} row={row} t={t} />)}
    </div>
  );
}
/** A category's model or reasoning level that the file leaves unset: the AI agent tool's own default applies. */
const UNSET = "";

type ThinkingLevel = (typeof DORI_THINKING_LEVELS)[number];

const isThinkingLevel = (value: string): value is ThinkingLevel => (DORI_THINKING_LEVELS as readonly string[]).includes(value);

/** The reasoning levels a category is offered beside leaving it unset: the thinking levels but `off`. */
const OMO_REASONING_LEVELS = DORI_THINKING_LEVELS.filter((level) => level !== "off");

/** `options`, with `value` added last when none of them is it: a value set in the file by hand stays shown and kept. */
const withSaved = (options: readonly ChoiceOption[], value: string, label = value): ChoiceOption[] =>
  options.some((option) => option.value === value) ? [...options] : [...options, { value, label }];

type OmoChoice = { readonly model: string; readonly reasoning: string };

/**
 * One category of a machine's omo.jsonc: its model, picked from those the AI agent tool there can run (a saved one the
 * list lacks stays offered), and its reasoning level, saved together. Leaving the model unset unsets the level with it,
 * since a level needs a model; saving that unsets the category's models.
 */
function OmoCategoryRow({ entry, models, editable, save, t }: {
  entry: OmoCategoryModel;
  models: readonly string[];
  editable: boolean;
  save: (category: string, model: string, reasoning: string) => Promise<OmoModelsView>;
  t: Texts;
}) {
  const m = useMessages();
  const narrow = useNarrow();
  const { notSet, thinkingLevels } = m.settings.doriConfig;
  const saved: OmoChoice = { model: entry.model ?? UNSET, reasoning: entry.reasoning ?? UNSET };
  const [draft, setDraft] = useState(saved);
  const [base, setBase] = useState(saved);
  // A saved or refetched value replaces the draft.
  if (saved.model !== base.model || saved.reasoning !== base.reasoning) {
    setBase(saved);
    setDraft(saved);
  }
  const store = useMutation({ mutationFn: (choice: OmoChoice) => save(entry.category, choice.model, choice.reasoning) });
  const changed = draft.model !== saved.model || draft.reasoning !== saved.reasoning;
  const edit = (choice: OmoChoice) => {
    setDraft(choice);
    store.reset();
  };
  const locked = !editable || store.isPending;
  const noModel = draft.model === UNSET;
  const modelOptions = withSaved([{ value: UNSET, label: notSet }, ...models.map((model) => ({ value: model, label: model }))], saved.model);
  const reasoningOptions = withSaved(
    [{ value: UNSET, label: t.omoModels.defaultLevel }, ...OMO_REASONING_LEVELS.map((level) => ({ value: level, label: thinkingLevels[level] }))],
    saved.reasoning,
    isThinkingLevel(saved.reasoning) ? thinkingLevels[saved.reasoning] : saved.reasoning,
  );
  return (
    <li aria-label={entry.category} className="flex flex-col gap-2 border-b pb-3 last:border-b-0">
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,10rem)]">
        <Selector
          size={narrow ? "lg" : "sm"}
          controlClassName="pointer-coarse:min-h-11"
          label={entry.category}
          options={modelOptions}
          hasSearch
          value={draft.model}
          placeholder={notSet}
          isDisabled={locked}
          onChange={(value) => {
            const model = value ?? UNSET;
            edit({ model, reasoning: model === UNSET ? UNSET : draft.reasoning });
          }}
        />
        <Selector
          size={narrow ? "lg" : "sm"}
          controlClassName="pointer-coarse:min-h-11"
          label={t.omoModels.reasoning}
          options={reasoningOptions}
          value={draft.reasoning}
          placeholder={t.omoModels.defaultLevel}
          isDisabled={locked || noModel}
          disabledMessage={noModel ? t.omoModels.reasoningNeedsModel : undefined}
          onChange={(value) => edit({ ...draft, reasoning: value ?? UNSET })}
        />
      </div>
      {/* A phone's selector cuts a long model id, and the suffix that tells similar models apart is at its end. */}
      {narrow && draft.model !== UNSET && <p className="font-mono text-xs break-all text-muted-foreground">{draft.model}</p>}
      {entry.extraModels > 0 && <p className="text-muted-foreground">{t.omoModels.fallbacks(entry.extraModels)}</p>}
      {changed && (
        <div className="flex gap-1">
          <Button
            changesData
            size="sm"
            variant="primary"
            label={m.settings.saveKey(entry.category)}
            isDisabled={locked}
            onClick={() => store.mutate(draft)}
          >
            {m.common.save}
          </Button>
          <Button size="sm" variant="ghost" label={m.settings.revertKey(entry.category)} isDisabled={store.isPending} onClick={() => edit(saved)}>
            {m.settings.revert}
          </Button>
        </div>
      )}
      {store.isSuccess && !changed && <p role="status" className="text-muted-foreground">{t.omoModels.saved}</p>}
      {store.error && <p role="alert" className="break-words text-destructive">{breakAtHyphens(store.error.message)}</p>}
    </li>
  );
}

/**
 * The models a machine's AI agent tool gives each category of work it delegates, from its ~/.omo/omo.jsonc: the
 * built-in categories, then those the file adds, each with its model and reasoning level.
 */
function OmoModels({ machine, name, t }: { machine: string; name: string; t: Texts }) {
  const { m } = useI18n();
  const omo = useOmoModels(machine, true);
  const save = useSaveOmoModel(machine);
  const view = omo.data;
  const list = (shown: OmoModelsView, label: string, builtIn: boolean) => (
    <ul aria-label={label} className="flex flex-col gap-3">
      {shown.categories.filter((entry) => entry.builtIn === builtIn).map((entry) => (
        <OmoCategoryRow key={entry.category} entry={entry} models={shown.models} editable={shown.error === null} save={save} t={t} />
      ))}
    </ul>
  );
  return (
    <div className="flex flex-col gap-3 pt-2">
      {omo.isPending && <p role="status" className="text-muted-foreground">{t.omoModels.loading}</p>}
      {omo.error && <p role="alert" className="break-words text-destructive">{breakAtHyphens(omo.error.message)}</p>}
      {view && (
        <>
          <p className="text-muted-foreground">{t.omoModels.intro}</p>
          <p className="text-muted-foreground">{fill(t.omoModels.where, { path: <code className="break-all">{view.where}</code> })}</p>
          {view.error !== null && <p role="alert" className="break-words text-destructive">{breakAtHyphens(view.error)}</p>}
          {!view.present && <p>{t.omoModels.absent}</p>}
          {view.modelsError !== null && (
            <p role="status" className="break-words text-warning">{breakAtHyphens(m.settings.doriConfig.modelsIncomplete(view.modelsError))}</p>
          )}
          {list(view, t.omoModels.listOf(name), true)}
          {view.categories.some((entry) => !entry.builtIn) && (
            <div className="flex flex-col gap-2">
              <h5 className="text-xs font-medium text-muted-foreground">{t.omoModels.added}</h5>
              {list(view, t.omoModels.added, false)}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** A machine's AI models by category, asked for only once opened: listing the models it can run takes a while. */
function OmoModelsDetails({ row, t }: { row: MachineRow; t: Texts }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-muted-foreground pointer-coarse:-my-3 pointer-coarse:py-3">{t.omoModels.title}</summary>
      {open && <OmoModels machine={row.label} name={machineName(row, t)} t={t} />}
    </details>
  );
}

/**
 * One machine: its name, state and OS, then only what needs the owner (tools that could not be asked, a missing tool
 * with its Install button, git or gh missing or signed out, tool jobs this runner cannot run), the AI sign-ins, and,
 * where its omo.jsonc can be reached (the host, a connected runner, or one over ssh), its AI models by category. The runner and tool versions, the GitHub sign-in
 * and the Update buttons are folded into Technical details.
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
        <span className="min-w-0 font-medium">{breakAtHyphens(machineName(row, t))}</span>
        {(host || row.name !== null) && <span className="min-w-0 font-mono text-xs [word-break:normal] text-muted-foreground">{row.label}</span>}
      </div>
      {row.os && <p className="text-muted-foreground">{t.osNames[row.os] ?? row.os}</p>}
      {toolAttention && (
        <div className="flex flex-col gap-2">
          {tools === null && row.toolsError && <p className="break-words text-muted-foreground">{breakAtHyphens(t.toolsUnknown(row.toolsError))}</p>}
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
      {tools?.omo != null && runsJobs && <AgentAccounts row={row} jobs={jobs} busy={busy("omo")} t={t} />}
      {row.omo && <OmoModelsDetails row={row} t={t} />}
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
  const narrow = useNarrow();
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
          <a href={signIn.url} target="_blank" rel="noreferrer" className="self-start font-medium text-primary underline underline-offset-2 pointer-coarse:-mt-3 pointer-coarse:-mb-2 pointer-coarse:py-3">
            {t.openSignIn}
          </a>
        </>
      )}
      {signIn.ask === null ? (
        <p role="status" className="text-muted-foreground">{t.signInWaiting}</p>
      ) : signIn.options !== null ? (
        <div role="group" aria-label={signIn.ask} className="flex flex-col gap-2">
          <p>{breakAtHyphens(signIn.ask)}</p>
          <div className="flex flex-wrap gap-2">
            {signIn.options.map((option) => (
              <Button
                key={option}
                changesData
                size="sm"
                variant="secondary"
                className="pointer-coarse:min-h-11"
                label={option}
                isDisabled={answer.isPending}
                onClick={() => reply(option)}
              />
            ))}
          </div>
        </div>
      ) : (
        <form aria-label={t.answerForm} className="flex flex-col gap-2" onSubmit={send}>
          {signIn.secret && <p className="text-muted-foreground">{t.keyNote}</p>}
          <TextInput
            size={narrow ? "lg" : "sm"}
            controlClassName="pointer-coarse:min-h-11"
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
            className="self-start pointer-coarse:min-h-11"
            label={t.sendAnswer}
            isDisabled={answer.isPending || value.trim() === ""}
          />
        </form>
      )}
      {answer.error && <p role="alert" className="break-words text-destructive">{breakAtHyphens(answer.error.message)}</p>}
    </div>
  );
}

/** One job as a list item: what it does and where, its state, its log, and, while it runs, its Stop button and what a sign-in asks. */
export function MachineJobCard({ job, t }: { job: MachineJob; t: Texts }) {
  const title =
    job.kind === "login" ? t.jobTitle.login(job.provider?.name ?? t.toolNames.omo)
    : job.kind === "runner" ? t.jobTitle.runner(job.machine)
    : t.jobTitle.install(job.tool ? t.toolNames[job.tool] : "");
  const cancel = useMachineJobAction();
  return (
    <JobCard
      title={title}
      state={job.state}
      exitCode={job.exitCode}
      log={job.log}
      t={t}
      meta={job.kind !== "runner" && <span className="text-muted-foreground">{breakAtHyphens(t.jobOn(machineHere(job.machine, t)))}</span>}
      action={job.state === "running" && (
        <Button
          changesData
          size="sm"
          variant="ghost"
          className="ml-auto pointer-coarse:min-h-11"
          label={t.stop}
          isDisabled={cancel.isPending}
          onClick={() => cancel.mutate({ op: "cancel", job: job.id })}
        />
      )}
      footer={cancel.error && <p role="alert" className="break-words text-destructive">{breakAtHyphens(cancel.error.message)}</p>}
    >
      {job.state === "running" && job.signIn && <SignInBox job={job} signIn={job.signIn} t={t} />}
      {job.state === "succeeded" && job.kind === "login" && job.provider && <p role="status">{breakAtHyphens(t.signedInNow(job.provider.name))}</p>}
      {job.state === "succeeded" && job.kind === "install" && job.tool && job.version && <p role="status">{t.nowVersion(t.toolNames[job.tool], job.version)}</p>}
      {job.state === "succeeded" && job.kind === "runner" && <p role="status">{breakAtHyphens(t.runnerAdded(job.machine))}</p>}
      {job.state === "failed" && job.problem && (
        <div role="alert" className="flex flex-col gap-1 rounded-md border border-destructive/50 p-2">
          <ProblemText problem={{ code: job.problem }} t={t} />
        </div>
      )}
    </JobCard>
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
  const doriOff = supervisorDown(useHostSupervisor(active));
  const jobs = useMachineJobs(active, machines.data?.jobs ?? []);
  const rows = machines.data?.machines ?? [];
  return (
    <section aria-label={m.settings.sections.machines} className="flex flex-col gap-4 text-sm break-words-keep">
      <p className="text-muted-foreground">{t.intro}</p>
      {machines.isPending && <p role="status" className="text-muted-foreground">{t.loading}</p>}
      {machines.error && doriOff && <p className="text-muted-foreground">{t.doriOff}</p>}
      {machines.error && !doriOff && (
        <div role="alert" className="flex flex-col items-start gap-2 text-destructive">
          <p className="break-words text-destructive">{breakAtHyphens(m.app.machines.loadFailed(machines.error.message))}</p>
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
            {jobs.map((job) => <MachineJobCard key={job.id} job={job} t={t} />)}
          </ul>
        </div>
      )}
    </section>
  );
}
