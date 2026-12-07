import { useState } from "react";
import { fill, useI18n, useMessages } from "@/lib/i18n";
import { Button } from "@/components/button";
import { onServerHost } from "@/components/machine-state";
import type { McpServerInfo } from "@/lib/bindings";
import { useMcpServerInfo } from "@/lib/queries";
import { formatFull, formatWhen } from "@/lib/timeline";
import { cn } from "@/lib/utils";
import type { Messages } from "@/locales/en";
import { serverFetch } from "@/web/connection";

export function mcpConfig(info: McpServerInfo): string {
  const server = {
    type: "http",
    url: info.url,
    headers: { Authorization: `Bearer ${info.token ?? ""}` },
  };
  return JSON.stringify({ mcpServers: { toodo: server } }, null, 2);
}

/** The command that adds Toodo to Claude Code for every project, as `toodo init` prints it. */
export function claudeCommand(info: McpServerInfo): string {
  return `claude mcp add --scope user --transport http toodo ${info.url} --header "Authorization: Bearer ${info.token ?? ""}"`;
}

/** The commands that add Toodo to Codex, which reads the token from `TOODO_MCP_TOKEN`. */
export function codexCommand(info: McpServerInfo): string {
  return `codex mcp add toodo --url ${info.url} --bearer-token-env-var TOODO_MCP_TOKEN\nexport TOODO_MCP_TOKEN=${info.token ?? ""}`;
}

export type ConnectionTest = { ok: boolean; message: string };

/** How long Test connection waits for the server's answer. */
const TEST_TIMEOUT_MS = 10_000;

/**
 * Sends the MCP `initialize` an agent sends, with the token shown, to this server's `/mcp`, and tells whether the server
 * accepted it and is the instance shown; a 401 gives the server's reason.
 */
export async function testMcpConnection(info: McpServerInfo, t: Messages["settings"]["agentAccess"]): Promise<ConnectionTest> {
  const headers = {
    Authorization: `Bearer ${info.token ?? ""}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const initialize = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "toodo-web", version: "1" } },
  };
  // A stalled server must not leave the test running forever: past the deadline it fails as unreachable.
  const response = await serverFetch("/mcp", { method: "POST", headers, body: JSON.stringify(initialize), signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
  const text = await response.text();
  if (!response.ok) {
    return { ok: false, message: text.trim() || t.badResponse(response.status, response.statusText) };
  }
  const session = response.headers.get("mcp-session-id");
  if (session) {
    // The test needs no session; end it rather than leave it open on the server.
    void serverFetch("/mcp", { method: "DELETE", headers: { ...headers, "mcp-session-id": session } }).catch(() => {});
  }
  let title: unknown;
  try {
    title = JSON.parse(text)?.result?.serverInfo?.title;
  } catch {
    title = undefined;
  }
  if (typeof title !== "string" || !title.includes(info.instance)) {
    return { ok: false, message: t.wrongInstance(String(title ?? t.noTitle), info.instance) };
  }
  return { ok: true, message: t.connected(info.instance) };
}

/** `url` with a line break opportunity after each "." and each "/" that does not start "//", never at a "-". */
export function breakableUrl(url: string) {
  return url.split(/(?<=[/.])(?!\/)/).map((part, index) => (
    <span key={index} className="whitespace-nowrap">
      {index > 0 && <wbr />}
      {part}
    </span>
  ));
}

/**
 * Coding agents in External AI connections: copy the command an agent needs, and test it. The
 * address, the connection settings and the token itself wait behind Show details; the token's background is in
 * Advanced (`AgentConnectionDetails`).
 */
export function CodingAgentsCard() {
  const { locale, m } = useI18n();
  const t = m.settings.agentAccess;
  const info = useMcpServerInfo();
  const [notice, setNotice] = useState<string | null>(null);
  const [test, setTest] = useState<ConnectionTest | "testing" | null>(null);

  async function copy(text: string, copied: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(copied);
    } catch (error) {
      setNotice(t.copyFailed(String(error)));
    }
  }

  async function testConnection(data: McpServerInfo) {
    setTest("testing");
    try {
      setTest(await testMcpConnection(data, t));
    } catch (error) {
      setTest({ ok: false, message: t.unreachable(String(error)) });
    }
  }

  // The agent address is a loopback one, useful only on the server's own computer.
  const onServer = onServerHost(location.hostname);
  const data = info.data;
  const rejection = data?.lastRejection;

  return (
    <section aria-label={m.settings.connections.codingAgents} className="flex flex-col gap-2">
      <h4 className="font-medium">{m.settings.connections.codingAgents}</h4>
      <p className="text-muted-foreground">{m.settings.connections.codingAgentsIntro}</p>
      <ol className="list-decimal pl-5 text-muted-foreground">
        {m.settings.connections.codingAgentsSteps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      {info.isPending && <p role="status">{m.settings.connecting}</p>}
      {info.error && (
        <div className="flex flex-wrap items-center gap-1.5">
          <p role="alert" className="break-words text-destructive">
            {t.readFailed(info.error.message)}
          </p>
          <Button size="sm" variant="secondary" label={m.app.retryNow} onClick={() => void info.refetch()} />
        </div>
      )}
      {data && (
        <>
          {data.error ? (
            <p role="alert" className="text-destructive">
              {t.notRunning(data.error)}
            </p>
          ) : (
            data.token && (
              <div className="flex flex-wrap gap-1.5">
                <Button
                  size="sm"
                  variant="primary"
                  label={t.copyClaude}
                  onClick={() => void copy(claudeCommand(data), t.copiedClaude)}
                />
                <Button
                  size="sm"
                  variant="secondary"
                  label={t.copyCodex}
                  onClick={() => void copy(codexCommand(data), t.copiedCodex)}
                />
                <Button
                  size="sm"
                  variant="secondary"
                  label={t.testButton}
                  isLoading={test === "testing"}
                  isDisabled={test === "testing"}
                  onClick={() => void testConnection(data)}
                />
              </div>
            )
          )}
          {notice && <p role="status">{notice}</p>}
          {test && test !== "testing" && (
            <p role="status" aria-label={t.testStatus} className={cn("break-words", !test.ok && "text-destructive")}>
              {test.message}
            </p>
          )}
          <details>
            <summary className="cursor-pointer text-muted-foreground">{m.settings.connections.details}</summary>
            <div className="flex flex-col gap-2 pt-2">
              {onServer ? (
                <code
                  className="overflow-x-auto break-normal rounded bg-muted px-1.5 py-1 [overflow-wrap:normal]"
                  aria-label={t.url}
                >
                  {breakableUrl(data.url)}
                </code>
              ) : (
                <p className="text-muted-foreground">{m.settings.connections.serverOnly}</p>
              )}
              {onServer && data.token && !data.error && (
                <>
                  <p className="text-muted-foreground">{m.settings.connections.configNote}</p>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="self-start"
                    label={t.copyConfig}
                    onClick={() => void copy(mcpConfig(data), t.copiedConfig)}
                  />
                </>
              )}
              {data.token && !data.error && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="self-start"
                  label={t.copyToken}
                  onClick={() => void copy(data.token ?? "", t.copiedToken)}
                />
              )}
            </div>
          </details>
          {rejection && (
            <p aria-label={t.rejectionLabel} className="break-words text-destructive">
              {fill(t.rejected, {
                at: <time dateTime={new Date(rejection.at * 1000).toISOString()} title={formatFull(rejection.at, locale)}>
                  {formatWhen(rejection.at, undefined, locale, m)}
                </time>,
                reason: t.reasons[rejection.reason],
                count: rejection.count > 1 ? t.count(rejection.count) : "",
              })}
            </p>
          )}
        </>
      )}
    </section>
  );
}

/** For Advanced: which token agents use, and the server instance a refused agent sees. */
export function AgentConnectionDetails() {
  const m = useMessages();
  const t = m.settings.agentAccess;
  const data = useMcpServerInfo().data;
  if (!data) return null;
  return (
    <p className="text-muted-foreground">
      {fill(t.tokenHelp, {
        token: <code>web-token</code>,
        instance: <code aria-label={t.instance}>{data.instance}</code>,
        unauthorized: <code>401</code>,
        serverInfo: <code>serverInfo</code>,
      })}
    </p>
  );
}
