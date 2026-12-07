import { type FormEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@astryxdesign/core/Badge";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button } from "@/components/button";
import { When } from "@/components/when";
import { escapeCloses } from "@/components/workspace-list";
import { DORI_SECRET_NAME, type DoriSecretEntry, type DoriSecretsPage, type DoriSecretsView } from "@/lib/dori-secrets";
import { doriSecretsKey, fill, useMessages } from "@/lib/i18n";
import type { Messages } from "@/locales/en";
import { addDoriSecret, deleteDoriSecret, fetchDoriSecrets, replaceDoriSecret } from "@/web/dori-secrets";

type Texts = Messages["settings"]["secrets"];

type Reauth = DoriSecretsPage["reauth"];

/** A change the server took, kept rather than its text so that the notice follows a change of the language. */
type Done = { readonly change: "added" | "replaced" | "deleted"; readonly name: string };

type Change = { readonly name: string; readonly value: string; readonly password?: string };

/** A secret's value field: typed hidden, never filled in, and offered no autofill but a new password's. */
const VALUE_FIELD = {
  size: "sm",
  type: "password",
  autoComplete: "new-password",
  autoCapitalize: "off",
  hasAutoCorrect: false,
  hasSpellCheck: false,
} as const;

/**
 * The fields of a change that hold what must not stay on the page, the value and the server
 * password: empty at first, and emptied as the change is sent (`take`), so neither outlives the
 * change, whatever the server answers.
 */
function useSecretFields() {
  const [value, setValue] = useState("");
  const [password, setPassword] = useState("");
  const take = () => {
    setValue("");
    setPassword("");
    return { value, password };
  };
  return { value, setValue, password, setPassword, take };
}

function useSecretChange<C extends Pick<Change, "name">>(send: (change: C) => Promise<DoriSecretsView>, done: (name: string) => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: send,
    onSuccess: (view, { name }) => {
      queryClient.setQueryData<DoriSecretsPage>(doriSecretsKey, (page) => page && { ...page, ...view });
      done(name);
    },
  });
}

function PasswordField({ value, onChange, autoFocus = false }: { value: string; onChange: (value: string) => void; autoFocus?: boolean }) {
  const t = useMessages().settings.secrets;
  return (
    <TextInput
      size="sm"
      type="password"
      label={t.password}
      description={t.passwordHint}
      autoComplete="current-password"
      hasAutoFocus={autoFocus}
      value={value}
      onChange={onChange}
    />
  );
}

function usedBy({ repos, lanes }: DoriSecretEntry, t: Texts): string {
  const uses: string[] = [];
  if (repos.length > 0) uses.push(t.repos(repos.join(", ")));
  if (lanes.length > 0) uses.push(t.lanes(lanes.join(", ")));
  return uses.length > 0 ? t.usedBy(uses.join("; ")) : t.notUsed;
}

function ReplaceSecret({ name, reauth, onDone, onClose }: { name: string; reauth: Reauth; onDone: (done: Done) => void; onClose: () => void }) {
  const m = useMessages();
  const t = m.settings.secrets;
  const fields = useSecretFields();
  const replace = useSecretChange(
    ({ name, value, password }: Change) => replaceDoriSecret({ name, value }, password),
    (name) => onDone({ change: "replaced", name }),
  );
  const needsPassword = reauth === "password";
  const ready = !replace.isPending && fields.value !== "" && (!needsPassword || fields.password !== "");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    const { value, password } = fields.take();
    replace.mutate({ name, value, password: needsPassword ? password : undefined });
  };
  return (
    <form
      aria-label={t.replaceNamed(name)}
      className="flex flex-col gap-2 rounded-md border p-2"
      onSubmit={submit}
      onKeyDown={escapeCloses(onClose, replace.isPending)}
    >
      <TextInput {...VALUE_FIELD} label={t.newValue(name)} hasAutoFocus value={fields.value} onChange={fields.setValue} />
      {needsPassword && <PasswordField value={fields.password} onChange={fields.setPassword} />}
      <div className="flex gap-1">
        <Button changesData type="submit" size="sm" variant="primary" label={t.replace} isDisabled={!ready} />
        <Button size="sm" variant="ghost" label={m.common.cancel} isDisabled={replace.isPending} onClick={onClose} />
      </div>
      {replace.error && <p role="alert" className="break-words text-destructive">{replace.error.message}</p>}
    </form>
  );
}

function DeleteSecret({ name, reauth, onDone, onClose }: { name: string; reauth: Reauth; onDone: (done: Done) => void; onClose: () => void }) {
  const m = useMessages();
  const t = m.settings.secrets;
  const fields = useSecretFields();
  const remove = useSecretChange(
    ({ name, password }: Omit<Change, "value">) => deleteDoriSecret(name, password),
    (name) => onDone({ change: "deleted", name }),
  );
  const needsPassword = reauth === "password";
  const ready = !remove.isPending && (!needsPassword || fields.password !== "");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    const { password } = fields.take();
    remove.mutate({ name, password: needsPassword ? password : undefined });
  };
  return (
    <div
      role="alertdialog"
      aria-label={t.confirmDelete(name)}
      className="flex flex-col gap-2 rounded-md border border-destructive/40 p-2"
      onKeyDown={escapeCloses(onClose, remove.isPending)}
    >
      <p>{t.deleteWarning(name)}</p>
      <form className="flex flex-col gap-2" onSubmit={submit}>
        {needsPassword && <PasswordField value={fields.password} onChange={fields.setPassword} autoFocus />}
        <div className="flex gap-1">
          <Button changesData type="submit" size="sm" variant="destructive" label={m.common.delete} isDisabled={!ready} />
          <Button size="sm" variant="ghost" label={t.keep} autoFocus={!needsPassword} isDisabled={remove.isPending} onClick={onClose} />
        </div>
      </form>
      {remove.error && <p role="alert" className="break-words text-destructive">{remove.error.message}</p>}
    </div>
  );
}

function SecretRow({ entry, reauth, onDone }: { entry: DoriSecretEntry; reauth: Reauth; onDone: (done: Done) => void }) {
  const m = useMessages();
  const t = m.settings.secrets;
  const [open, setOpen] = useState<"replace" | "delete" | null>(null);
  const close = () => setOpen(null);
  const finish = (done: Done) => {
    setOpen(null);
    onDone(done);
  };
  return (
    <li aria-label={entry.name} className="flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-mono font-medium break-all">{entry.name}</span>
        {entry.masked === "" ? (
          <Badge variant="warning" label={t.unreadable} />
        ) : (
          <span className="font-mono text-xs text-muted-foreground">{entry.masked}</span>
        )}
        {open === null && (
          <div className="ml-auto flex gap-1">
            <Button size="sm" variant="secondary" label={t.replaceNamed(entry.name)} isDisabled={reauth === "refused"} onClick={() => setOpen("replace")}>
              {t.replace}
            </Button>
            <Button size="sm" variant="ghost" label={t.deleteNamed(entry.name)} isDisabled={reauth === "refused"} onClick={() => setOpen("delete")}>
              {m.common.delete}
            </Button>
          </div>
        )}
      </div>
      <p className="text-muted-foreground">
        {entry.updatedAt !== null && (
          <>
            {fill(t.updated, { at: <When at={entry.updatedAt / 1000} /> })}
            {" \u00b7 "}
          </>
        )}
        {usedBy(entry, t)}
      </p>
      {open === "replace" && <ReplaceSecret name={entry.name} reauth={reauth} onDone={finish} onClose={close} />}
      {open === "delete" && <DeleteSecret name={entry.name} reauth={reauth} onDone={finish} onClose={close} />}
    </li>
  );
}

function AddSecret({ page, onDone }: { page: DoriSecretsPage; onDone: (done: Done) => void }) {
  const t = useMessages().settings.secrets;
  const [name, setName] = useState("");
  const fields = useSecretFields();
  const add = useSecretChange(
    ({ name, value, password }: Change) => addDoriSecret({ name, value }, password),
    (name) => {
      setName("");
      onDone({ change: "added", name });
    },
  );
  const refused = page.reauth === "refused";
  const needsPassword = page.reauth === "password";
  const problem =
    name === "" ? null
    : !DORI_SECRET_NAME.test(name) ? t.nameInvalid
    : page.entries.some((entry) => entry.name === name) ? t.nameTaken
    : null;
  const ready =
    !refused && !add.isPending && name !== "" && problem === null && fields.value !== "" && (!needsPassword || fields.password !== "");
  const locked = { isDisabled: refused || add.isPending, disabledMessage: refused ? (page.reauthReason ?? undefined) : undefined };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    const { value, password } = fields.take();
    add.mutate({ name, value, password: needsPassword ? password : undefined });
  };
  return (
    <form aria-label={t.add} className="flex flex-col gap-3 rounded-lg border p-3" onSubmit={submit}>
      <h4 className="font-medium">{t.add}</h4>
      <TextInput
        size="sm"
        label={t.name}
        description={t.nameHint}
        autoComplete="off"
        autoCapitalize="characters"
        hasAutoCorrect={false}
        hasSpellCheck={false}
        status={problem === null ? undefined : { type: "error", message: problem }}
        value={name}
        onChange={setName}
        {...locked}
      />
      <TextInput {...VALUE_FIELD} label={t.value} description={t.valueHint} value={fields.value} onChange={fields.setValue} {...locked} />
      {needsPassword && <PasswordField value={fields.password} onChange={fields.setPassword} />}
      <Button changesData type="submit" size="sm" variant="primary" className="self-start" label={t.addSubmit} isDisabled={!ready} />
      {add.error && <p role="alert" className="break-words text-destructive">{add.error.message}</p>}
    </form>
  );
}

/**
 * Settings > Dori's secrets: the secrets Dori keeps on the server's host, each by its name and masked
 * form, when it last changed, and the secret commands that list it, with the forms that add,
 * replace, and delete one. Values are write-only: typed hidden, sent once, and never shown. A
 * change from away from the server's machine sends the server password (`reauth` is `password`);
 * where no change is possible (`refused`) the controls are off and the reason shows. It asks the
 * server only while shown (`active`).
 */
export function DoriSecretsPanel({ active }: { active: boolean }) {
  const m = useMessages();
  const t = m.settings.secrets;
  const secrets = useQuery({ queryKey: doriSecretsKey, queryFn: fetchDoriSecrets, enabled: active });
  const [done, setDone] = useState<Done | null>(null);
  const page = secrets.data;
  return (
    <section aria-label={m.settings.sections.secrets} className="flex flex-col gap-4 text-sm break-words-keep">
      <p className="text-muted-foreground">
        {t.intro}
        {page && <> {fill(t.where, { dir: <code className="break-all">{page.dir}</code> })}</>}
      </p>
      <p className="rounded-md bg-muted px-3 py-2">{fill(t.everyLane, { command: <code className="whitespace-nowrap">{"dori secret exec -- <command>"}</code> })}</p>
      {secrets.isPending && <p className="text-muted-foreground">{t.loading}</p>}
      {secrets.error && <p role="alert" className="break-words text-destructive">{secrets.error.message}</p>}
      {page && (
        <>
          {page.reauth === "refused" && <p role="status" className="rounded-md border p-2">{t.refused(page.reauthReason)}</p>}
          {page.error && <p role="alert" className="break-words text-destructive">{t.storeError(page.error)}</p>}
          {done && <p role="status" className="text-muted-foreground">{t[done.change](done.name)}</p>}
          {page.entries.length > 0 ? (
            <ul aria-label={t.list} className="flex flex-col gap-2">
              {page.entries.map((entry) => (
                <SecretRow key={entry.name} entry={entry} reauth={page.reauth} onDone={setDone} />
              ))}
            </ul>
          ) : (
            !page.error && <p className="text-muted-foreground">{t.empty}</p>
          )}
          <AddSecret page={page} onDone={setDone} />
        </>
      )}
    </section>
  );
}
