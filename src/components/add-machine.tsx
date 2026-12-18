import { type FormEvent, useEffect, useRef, useState } from "react";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { TextInput } from "@astryxdesign/core/TextInput";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { useCloseOnBack } from "@/lib/close-on-back";
import { fill, useMessages } from "@/lib/i18n";
import { useNarrow } from "@/lib/narrow";
import { ENROLL_SHELLS, type EnrollShell, type EnrollSource, enrollCommands, type RunnerProblem } from "@/lib/machines";
import type { Messages } from "@/locales/en";
import { useEnrollCode, useMachines, useServerAddresses } from "@/web/machines";
import { useRemoteAccess } from "@/web/remote-access";
import { relayHost } from "@/web/server";

type Texts = Messages["settings"]["machines"];

const HC_INSTALL_COMMAND = "curl -fsSL https://releases.herdr.dev/core/install.sh | sh";

/** One problem in plain words, with what the host saw folded under it. */
export function ProblemText({ problem, t }: { problem: Pick<RunnerProblem, "code"> & { detail?: string }; t: Texts }) {
  const text = t.add.problems[problem.code];
  return (
    <>
      <p>{problem.code === "no-hc" ? fill(text, { command: <code className="wrap-anywhere">{HC_INSTALL_COMMAND}</code> }) : text}</p>
      {problem.detail && <p className="break-words text-xs text-muted-foreground">{breakAtHyphens(t.add.detail(problem.detail))}</p>}
    </>
  );
}

/** Whether `origin` is this computer's own loopback, which no other computer can download from. */
const loopback = (origin: string): boolean => /^https?:\/\/(localhost|127(\.\d+){3}|\[::1\])(:\d+)?$/.test(origin);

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
      <Button size="sm" variant="primary" className="self-start pointer-coarse:min-h-11" label={copied === command ? t.add.copied : t.add.copy} isDisabled={isDisabled} onClick={() => void copy()} />
    </div>
  );
}

/** How long a changed name stays put before the commands are made again for it, in milliseconds. */
const NAME_SETTLE_MS = 600;

/**
 * The one-line commands for macOS or Linux and for PowerShell, made as soon as the section opens for a free name, and
 * their countdown until the computer connects, when `onConnected` is called. They follow the name by themselves: a
 * changed name, once it stays put for a moment, and an expired code get new ones, each asked for once. None is asked
 * for while `finding` where the new computer reaches this server, or when it has nowhere to (`source` null).
 */
function PasteForm({ source, finding, onConnected, t }: { source: EnrollSource | null; finding: boolean; onConnected: () => void; t: Texts }) {
  const m = useMessages();
  const narrow = useNarrow();
  const issue = useEnrollCode();
  const enrollment = issue.data;
  const now = useNow(enrollment?.expiresAt);
  const machines = useMachines(true, enrollment !== undefined);
  const rows = machines.data?.machines;
  const [label, setLabel] = useState<string | null>(null);
  // The machines already connected when the last command was asked for: one of them connected is no sign that the
  // computer the command is for has joined.
  const [connectedBefore, setConnectedBefore] = useState<readonly string[]>([]);
  const name = (label ?? (rows === undefined ? "" : freeLabel(rows.map((row) => row.label)))).trim();
  const connected = enrollment !== undefined && !connectedBefore.includes(enrollment.label) &&
    (rows ?? []).some((row) => row.label === enrollment.label && row.state === "connected");
  const remaining = enrollment === undefined ? 0 : enrollment.expiresAt - now;
  const current = enrollment !== undefined && enrollment.label === name && remaining > 0;
  const downloadable = source !== null;
  const commands = enrollment === undefined || source === null ? null : enrollCommands(source, enrollment);
  // The first command waits for the machines, so its name is free. What was asked for last, a name and the expiry of the
  // code it replaces, is not asked for again, so a refused request is not repeated until the name changes.
  const wanted = rows !== undefined && downloadable && name !== "" && !connected && !current && !issue.isPending
    ? `${name}\n${enrollment?.expiresAt ?? 0}`
    : null;
  const asked = useRef<string | null>(null);
  const make = () => {
    if (wanted === null) return;
    asked.current = wanted;
    // The name stays put once a command carries it, even after that computer joins the list.
    setLabel(name);
    setConnectedBefore((rows ?? []).filter((row) => row.state === "connected").map((row) => row.label));
    issue.mutate({ op: "enroll-code", label: name });
  };
  useEffect(() => {
    if (wanted === null || asked.current === wanted) return;
    const timer = setTimeout(make, asked.current === null || enrollment?.label === name ? 0 : NAME_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [wanted]);
  useEffect(() => {
    if (connected) onConnected();
  }, [connected]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    make();
  };
  const remoteOnly = !downloadable && !finding && enrollment === undefined && !issue.isPending;
  return (
    <form aria-label={t.add.methods.paste} className="flex flex-col gap-3" onSubmit={submit}>
      {!remoteOnly && <p className="text-muted-foreground">{t.add.pasteIntro}</p>}
      {!remoteOnly && <TextInput size={narrow ? "lg" : "sm"} controlClassName="pointer-coarse:min-h-11" label={t.add.label} description={t.add.pasteLabelHelp} hasSpellCheck={false} value={label ?? name} onChange={setLabel} />}
      {(issue.isPending || finding || (wanted !== null && issue.error === null)) && <p role="status" className="text-muted-foreground">{t.add.making}</p>}
      {/* The first name and command wait for the machines list, so a failed list would leave the form empty. */}
      {machines.error && rows === undefined && (
        <div role="alert" className="flex flex-col items-start gap-2">
          <p className="break-words text-destructive">{breakAtHyphens(m.app.machines.loadFailed(machines.error.message))}</p>
          <Button size="sm" variant="secondary" className="pointer-coarse:min-h-11" label={m.app.retryNow} onClick={() => void machines.refetch()} />
        </div>
      )}
      {issue.error && <p role="alert" className="break-words text-destructive">{breakAtHyphens(t.add.makeFailed(issue.error.message))}</p>}
      {!downloadable && !finding && <p role="status" className="text-muted-foreground">{t.add.remoteNeeded}</p>}
      {enrollment && commands && current && (
        <div className="flex flex-col gap-3 rounded-md border border-primary/40 p-3">
          {ENROLL_SHELLS.map((shell) => <CommandBlock key={shell} shell={shell} command={commands[shell]} isDisabled={remaining <= 0} t={t} />)}
          <p role="status" className="text-muted-foreground">{t.add.expiresIn(minutesSeconds(remaining))}</p>
          <p className="text-muted-foreground">{breakAtHyphens(t.add.waiting(enrollment.label))}</p>
          {enrollment.relayError !== null && <p className="break-words text-muted-foreground">{breakAtHyphens(t.add.relayUnavailable(enrollment.relayError))}</p>}
        </div>
      )}
    </form>
  );
}

/**
 * Add a computer: the name and the commands to paste on the new one, and nothing else. While this server keeps a relay
 * uplink (while it is signed in to toodo.dev), the commands download toodo.dev's bootstrap, which reaches this server through the relay
 * at its host id from any network. Without one they download from this server's own address: the page's, or, on its
 * loopback, the first private address the server found for itself (`useServerAddresses`); with neither there is no
 * command, only a note to link this server to a toodo.dev account.
 */
function AddMachine({ onConnected }: { onConnected: () => void }) {
  const t = useMessages().settings.machines;
  const remote = useRemoteAccess(relayHost === null);
  const host = relayHost ?? remote.data?.relayHost ?? null;
  const relayKnown = host !== null || !remote.isPending;
  const origin = window.location.origin;
  const found = useServerAddresses(relayKnown && host === null && loopback(origin));
  const server = loopback(origin) ? found.data?.[0] : origin;
  const source: EnrollSource | null = host !== null ? { relayHost: host } : server === undefined ? null : { server };
  const finding = !relayKnown || (host === null && loopback(origin) && found.isPending);
  return (
    <div className="flex flex-col gap-3 pt-2">
      <PasteForm source={source} finding={finding} onConnected={onConnected} t={t} />
    </div>
  );
}

/**
 * The navigation's Add machine: Add a computer in a dialog of its own, opened on its one-line commands, which closes by
 * itself once the new computer connects.
 */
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
        <AddMachine onConnected={onClose} />
      </div>
    </Dialog>
  );
}
