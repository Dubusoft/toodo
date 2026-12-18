import { useId, useState } from "react";
import { Card } from "@astryxdesign/core/Card";
import { fill, useI18n, useMessages } from "@/lib/i18n";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { breakableUrl } from "@/components/agent-access-panel";
import { formatFull, formatWhen } from "@/lib/timeline";
import { escapeCloses } from "@/components/workspace-list";
import { commands, type ConnectedApp } from "@/lib/bindings";
import { unwrap } from "@/lib/queries";

const connectedAppsKey = ["connected-apps"];

/**
 * The MCP URL chat apps connect to in public mode, or that the server must be public first; the
 * technical steps wait behind Show how.
 */
function PublicMcpUrl({ url }: { url: string | null }) {
  const m = useMessages();
  const t = m.settings.connectedApps;
  const [notice, setNotice] = useState<string | null>(null);

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(t.copied);
    } catch (error) {
      setNotice(t.copyFailed(String(error)));
    }
  }

  if (url === null) {
    return (
      <>
        <p className="text-muted-foreground">{t.publicSetup}</p>
        <details>
          <summary className="cursor-pointer text-muted-foreground pointer-coarse:-my-3 pointer-coarse:py-3">{m.settings.showHow}</summary>
          <p className="pt-2 text-muted-foreground">
            {fill(t.publicSetupHow, { env: <code>TOODO_PUBLIC_URL</code>, scheme: <code>https://</code>, docs: <code>docs/server.md</code> })}
          </p>
        </details>
      </>
    );
  }
  return (
    <>
      <ol className="list-decimal pl-5 text-muted-foreground">
        {m.settings.connections.chatAppsSteps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <Button size="sm" variant="primary" className="self-start max-md:min-h-11" label={t.copy} onClick={() => void copy(url)} />
      {notice && <p role="status">{notice}</p>}
      <details>
        <summary className="cursor-pointer text-muted-foreground pointer-coarse:-my-3 pointer-coarse:py-3">{m.settings.connections.details}</summary>
        <div className="flex flex-col gap-2 pt-2">
          <code
            className="overflow-x-auto break-normal rounded bg-muted px-1.5 py-1 [overflow-wrap:normal]"
            aria-label={t.url}
          >
            {breakableUrl(url)}
          </code>
          <p className="text-muted-foreground">{fill(t.connectorHow, { token: <code>web-token</code> })}</p>
        </div>
      </details>
    </>
  );
}

function AppRow({ app }: { app: ConnectedApp }) {
  const { locale, m } = useI18n();
  const t = m.settings.connectedApps;
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const revoke = useMutation({
    mutationFn: () => unwrap(commands.revokeConnectedApp(app.grantId)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: connectedAppsKey }),
  });
  // An app that registered without a name goes by its client ID.
  const name = app.clientName ?? app.clientId;

  return (
    <li aria-label={t.app(name)} className="flex flex-col gap-0.5">
      <span className="break-words font-medium">{breakAtHyphens(name)}</span>
      <span className="text-muted-foreground">{app.scopes.split(" ").includes("toodo.write") ? t.readWrite : t.read}</span>
      <span className="text-muted-foreground">
        <time dateTime={new Date(app.createdAt * 1000).toISOString()} title={formatFull(app.createdAt, locale)}>{t.connected(formatWhen(app.createdAt, undefined, locale, m))}</time>
        {" · "}
        {app.lastUsedAt === null ? t.notUsed : <time dateTime={new Date(app.lastUsedAt * 1000).toISOString()} title={formatFull(app.lastUsedAt, locale)}>{t.used(formatWhen(app.lastUsedAt, undefined, locale, m))}</time>}
      </span>
      {confirming ? (
        <div
          role="alertdialog"
          aria-label={t.confirm(name)}
          className="flex flex-col gap-1 rounded-md border border-destructive/40 p-2"
          onKeyDown={escapeCloses(() => setConfirming(false), revoke.isPending)}
        >
          <p>{t.revokeExplanation}</p>
          <div className="flex gap-1 max-md:gap-2">
            <Button
              changesData
              size="sm"
              variant="destructive"
              className="max-md:min-h-11"
              label={t.revoke}
              isDisabled={revoke.isPending}
              onClick={() => revoke.mutate()}
            />
            <Button
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              label={t.keep}
              autoFocus
              onClick={() => setConfirming(false)}
            />
          </div>
          {revoke.error && (
            <p role="alert" className="break-words text-destructive">
              {breakAtHyphens(revoke.error.message)}
            </p>
          )}
        </div>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          className="self-start max-md:min-h-11"
          label={t.revokeNamed(name)}
          onClick={() => setConfirming(true)}
        >
          {t.revoke}
        </Button>
      )}
    </li>
  );
}

/**
 * Chat apps in External AI connections: ChatGPT, Claude, and others the owner approved over OAuth, and
 * where they connect. They connect only in public mode, so a server without it shows no card,
 * unless grants from an earlier public setup are still there to revoke.
 */
export function ChatAppsCard() {
  const m = useMessages();
  const t = m.settings.connectedApps;
  const listId = useId();
  const connected = useQuery({ queryKey: connectedAppsKey, queryFn: () => unwrap(commands.listConnectedApps()) });
  const unusable = connected.data?.publicMcpUrl === null && connected.data.apps.length === 0;
  if (connected.isPending || unusable) return null;

  return (
    <Card>
      <section aria-label={m.settings.connections.chatApps} className="flex flex-col gap-2">
        <h4 className="font-medium">{m.settings.connections.chatApps}</h4>
        <p className="text-muted-foreground">{m.settings.connections.chatAppsIntro}</p>
        {connected.error && (
          <p role="alert" className="break-words text-destructive">
            {breakAtHyphens(connected.error.message)}
          </p>
        )}
        {connected.data && (
          <>
            <PublicMcpUrl url={connected.data.publicMcpUrl} />
            {connected.data.apps.length === 0 ? (
              <p className="text-muted-foreground">{t.empty}</p>
            ) : (
              <>
                <h5 id={listId} className="pt-2 text-xs font-medium text-muted-foreground">{t.list}</h5>
                <ul aria-labelledby={listId} className="flex flex-col gap-2">
                  {connected.data.apps.map((app) => (
                    <AppRow key={app.grantId} app={app} />
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </section>
    </Card>
  );
}
