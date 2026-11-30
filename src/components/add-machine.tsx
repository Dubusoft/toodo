import { type FormEvent, useEffect, useRef, useState } from "react";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button } from "@/components/button";
import { useCloseOnBack } from "@/lib/close-on-back";
import { fill, useMessages } from "@/lib/i18n";
import { useNarrow } from "@/lib/narrow";
import { ENROLL_SHELLS, type EnrollShell, enrollCommands, type RunnerProblem } from "@/lib/machines";
import { isRelayApp } from "@/lib/remote-access";
import type { Messages } from "@/locales/en";
import { useEnrollCode, useMachineJobAction, useMachines, usePrecheck, useServerAddresses } from "@/web/machines";

type Texts = Messages["settings"]["machines"];

const HC_INSTALL_COMMAND = "curl -fsSL https://releases.herdr.dev/core/install.sh | sh";

/** One problem in plain words, with what the host saw folded under it. */
export function ProblemText({ problem, t }: { problem: Pick<RunnerProblem, "code"> & { detail?: string }; t: Texts }) {
  const text = t.add.problems[problem.code];
  return (
    <>
      <p>{problem.code === "no-hc" ? fill(text, { command: <code className="break-all">{HC_INSTALL_COMMAND}</code> }) : text}</p>
      {problem.detail && <p className="break-words text-xs text-muted-foreground">{t.add.detail(problem.detail)}</p>}
    </>
  );
}

/** ssh target and name, the host's checks, then the install job once they pass. */
function SshForm({ t }: { t: Texts }) {
  const [target, setTarget] = useState("");
  const [label, setLabel] = useState("");
  const precheck = usePrecheck();
  const add = useMachineJobAction();
  const checked = precheck.data;
  // A result stands only for the inputs it checked.
  const current = checked !== undefined && checked.target === target.trim() && (label.trim() === "" || checked.label === label.trim());
  const check = (event: FormEvent) => {
    event.preventDefault();
    add.reset();
    precheck.mutate({ op: "precheck", target: target.trim(), label: label.trim() });
  };
  return (
    <form aria-label={t.add.methods.ssh} className="flex flex-col gap-3" onSubmit={check}>
      <p className="text-muted-foreground">{t.add.sshIntro}</p>
      <div className="grid gap-3 md:grid-cols-2">
        <TextInput size="sm" label={t.add.target} description={t.add.targetHelp} placeholder="user@192.168.1.20" hasSpellCheck={false} value={target} onChange={setTarget} />
        <TextInput size="sm" label={t.add.label} description={t.add.labelHelp} placeholder="studio" hasSpellCheck={false} value={label} onChange={setLabel} />
      </div>
      <Button type="submit" size="sm" variant="secondary" className="self-start" label={precheck.isPending ? t.add.checking : t.add.check} isDisabled={precheck.isPending || target.trim() === ""} />
      {precheck.error && <p role="alert" className="break-words text-destructive">{precheck.error.message}</p>}
      {current && checked.problems.length > 0 && (
        <div role="alert" className="flex flex-col gap-2 rounded-md border border-destructive/50 p-3">
          <p className="font-medium">{t.add.fix}</p>
          <ul className="flex list-disc flex-col gap-2 pl-5">
            {checked.problems.map((problem) => (
              <li key={problem.code}><ProblemText problem={problem} t={t} /></li>
            ))}
          </ul>
        </div>
      )}
      {current && checked.problems.length === 0 && (
        <div className="flex flex-col gap-2 rounded-md border border-primary/40 p-3">
          <p role="status">{t.add.ready(checked.label, checked.os ?? "")}</p>
          <Button
            changesData
            size="sm"
            variant="primary"
            className="self-start"
            label={t.add.install(checked.label)}
            isDisabled={add.isPending || add.isSuccess}
            onClick={() => add.mutate({ op: "add-ssh", target: checked.target, label: checked.label })}
          />
          {add.isSuccess && <p role="status" className="text-muted-foreground">{t.add.started}</p>}
          {add.error && <p role="alert" className="break-words text-destructive">{add.error.message}</p>}
        </div>
      )}
    </form>
  );
}

/**
 * Whether `server` is an address a new computer can download the runner from: http or https, and not the app served
 * through toodo.dev, which answers every path with its web page.
 */
const serverAddress = (server: string): boolean => {
  if (!/^https?:\/\/\S+$/.test(server.trim())) return false;
  try {
    return !isRelayApp(new URL(server.trim()).origin);
  } catch {
    return false;
  }
};

const minutesSeconds = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/** The current time, read again whenever `until` changes and each second while there is one. */
function useNow(until: number | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [until]);
  return now;
}

/** The first name of the form computer-2, computer-3, ... that no machine has; the server host is the first computer. */
const freeLabel = (taken: readonly string[]): string => {
  for (let n = 2; ; n++) if (!taken.includes(`computer-${n}`)) return `computer-${n}`;
};

/** One shell's command with its copy button. */
function CommandBlock({ shell, command, isDisabled, t }: { shell: EnrollShell; command: string; isDisabled: boolean; t: Texts }) {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async () => {
    await navigator.clipboard.writeText(command);
    setCopied(command);
  };
  return (
    <div className="flex flex-col gap-1.5">
      <p className="font-medium">{t.add.shells[shell]}</p>
      <pre aria-label={t.add.shells[shell]} className="overflow-x-auto rounded-md bg-muted px-2 py-1.5 font-mono text-xs whitespace-pre-wrap break-all">{command}</pre>
      <Button size="sm" variant="primary" className="self-start" label={copied === command ? t.add.copied : t.add.copy} isDisabled={isDisabled} onClick={() => void copy()} />
    </div>
  );
}

/**
 * The one-line commands for macOS or Linux and for PowerShell, made as soon as the section opens for a free name, and
 * their countdown until the computer connects. The new computer finds its own private address. No command is made for a
 * server address the new computer cannot download from (`serverAddress`); none is asked for while the server's own
 * addresses are still `finding`.
 */
function PasteForm({ server, finding, t }: { server: string; finding: boolean; t: Texts }) {
  const issue = useEnrollCode();
  const enrollment = issue.data;
  const now = useNow(enrollment?.expiresAt);
  const machines = useMachines(true, enrollment !== undefined);
  const rows = machines.data?.machines;
  const [label, setLabel] = useState<string | null>(null);
  const name = (label ?? (rows === undefined ? "" : freeLabel(rows.map((row) => row.label)))).trim();
  const connected = enrollment !== undefined && (rows ?? []).some((row) => row.label === enrollment.label && row.state === "connected");
  const remaining = enrollment === undefined ? 0 : enrollment.expiresAt - now;
  const current = enrollment !== undefined && enrollment.label === name && remaining > 0;
  const downloadable = serverAddress(server);
  const commands = enrollment === undefined || !downloadable ? null : enrollCommands(server.trim(), enrollment);
  const make = () => {
    // The name stays put once a command carries it, even after that computer joins the list.
    setLabel(name);
    issue.mutate({ op: "enroll-code", label: name });
  };
  // The first command is made by itself once the machines are known, so its name is free; later ones on request.
  const ready = rows !== undefined && downloadable;
  const started = useRef(false);
  useEffect(() => {
    if (!ready || started.current) return;
    started.current = true;
    make();
  }, [ready]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    make();
  };
  return (
    <form aria-label={t.add.methods.paste} className="flex flex-col gap-3" onSubmit={submit}>
      <p className="text-muted-foreground">{t.add.pasteIntro}</p>
      <div className="flex flex-wrap items-end gap-2">
        <TextInput size="sm" label={t.add.label} description={t.add.pasteLabelHelp} hasSpellCheck={false} value={label ?? name} onChange={setLabel} />
        {!current && !connected && (
          <Button type="submit" changesData size="sm" variant="secondary" label={t.add.makeCommand} isDisabled={issue.isPending || name === "" || !downloadable} />
        )}
      </div>
      {issue.isPending && <p role="status" className="text-muted-foreground">{t.add.making}</p>}
      {issue.error && <p role="alert" className="break-words text-destructive">{issue.error.message}</p>}
      {!downloadable && !finding && <p role="status" className="text-muted-foreground">{t.add.serverNeeded}</p>}
      {enrollment && commands && (
        <div className="flex flex-col gap-3 rounded-md border border-primary/40 p-3">
          {ENROLL_SHELLS.map((shell) => <CommandBlock key={shell} shell={shell} command={commands[shell]} isDisabled={remaining <= 0} t={t} />)}
          <p role="status" className={remaining > 0 || connected ? "text-muted-foreground" : "text-destructive"}>
            {connected ? t.add.connected(enrollment.label) : remaining > 0 ? t.add.expiresIn(minutesSeconds(remaining)) : t.add.expired}
          </p>
          {!connected && remaining > 0 && <p className="text-muted-foreground">{t.add.waiting(enrollment.label)}</p>}
          {enrollment.relay && <p className="text-muted-foreground">{t.add.relayFallback}</p>}
          {enrollment.relayError !== null && <p className="break-words text-muted-foreground">{t.add.relayUnavailable(enrollment.relayError)}</p>}
        </div>
      )}
    </form>
  );
}

/**
 * Add a computer: the commands to paste on the new one, and under Advanced the address it downloads from and the
 * install over ssh from this server. Opened through toodo.dev, which the new computer cannot download the runner
 * from, the command uses the first of the server's own private addresses (`useServerAddresses`), with the others to
 * choose from and the address still editable; the page asks for one only when the server found none.
 */
function AddMachine() {
  const t = useMessages().settings.machines;
  const throughRelay = isRelayApp(window.location.origin);
  const found = useServerAddresses();
  const addresses = found.data ?? [];
  const [entered, setServer] = useState<string | null>(null);
  const server = entered ?? (throughRelay ? (addresses[0] ?? "") : window.location.origin);
  const finding = throughRelay && found.isPending;
  const choices = addresses.includes(server) || server.trim() === "" ? addresses : [...addresses, server];
  const serverInput = (
    <>
      {throughRelay && addresses.length > 1 && (
        <Selector size="sm" label={t.add.serverFound} options={choices.map((value) => ({ value, label: value }))} value={server} onChange={setServer} />
      )}
      <TextInput size="sm" label={t.add.server} description={t.add.serverHelp} hasSpellCheck={false} value={server} onChange={setServer} />
    </>
  );
  return (
    <div className="flex flex-col gap-3 pt-2">
      {throughRelay && !finding && (
        <p role="note" className="rounded-md border border-primary/40 px-3 py-2">{addresses.length > 0 ? t.add.relayAddress : t.add.relayOrigin}</p>
      )}
      {throughRelay && serverInput}
      <PasteForm server={server} finding={finding} t={t} />
      <p className="rounded-md bg-muted px-3 py-2">{t.add.privateNetwork}</p>
      <details>
        <summary className="cursor-pointer text-muted-foreground">{t.add.advanced}</summary>
        <div className="flex flex-col gap-4 pt-2">
          {!throughRelay && serverInput}
          <SshForm t={t} />
        </div>
      </details>
    </div>
  );
}

/** The navigation's Add machine: Add a computer in a dialog of its own, opened on its one-line commands. */
export function AddMachineDialog({ onClose }: { onClose: () => void }) {
  const t = useMessages().settings.machines;
  const narrow = useNarrow();
  useCloseOnBack(true, onClose);
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && onClose()}
      variant={narrow ? "fullscreen" : "standard"}
      width={640}
      maxHeight="min(44rem, calc(100dvh - 4rem))"
    >
      <DialogHeader title={t.addMachine} onOpenChange={(open) => !open && onClose()} />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-4 text-sm break-words-keep">
        <AddMachine />
      </div>
    </Dialog>
  );
}
