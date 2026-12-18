import { useState } from "react";
import { fill, useI18n } from "@/lib/i18n";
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
 * accepted it and is the instance shown; a 401 gives the server's reason in the app's language.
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
    const reason = response.status === 401 ? rejectionReason(text) : null;
    if (reason) return { ok: false, message: t.testRejected(t.reasons[reason]) };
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

/**
 * The reason behind a 401 from `/mcp`. The server sends it only as one of four fixed sentences (`server/src/surface/auth.ts`),
 * with no header or code beside it, so the sentence is matched; null for a body that is none of them.
 */
function rejectionReason(body: string): keyof Messages["settings"]["agentAccess"]["reasons"] | null {
  if (body.includes("has no Authorization header")) return "no_header";
  if (body.includes("is not `Bearer <token>`")) return "not_bearer";
  if (body.includes("does not accept the token")) return "wrong_token";
  if (body.includes("web sign-in token")) return "web_token";
  return null;
}

/** A part longer than this may break after a "-", so a long host label cannot run past a narrow box. */
const LONG_URL_PART = 24;

/**
 * `url` with a line break opportunity after each "." and each "/" that does not start "//"; a "-" breaks only inside a
 * part longer than `LONG_URL_PART`.
 */
export function breakableUrl(url: string) {
  return url.split(/(?<=[/.])(?!\/)/).map((part, index) => {
    const long = part.length > LONG_URL_PART;
    return (
      <span key={index} className={long ? undefined : "whitespace-nowrap"}>
        {index > 0 && <wbr />}
        {long
          ? part.split(/(?<=-)/).map((piece, at) => (
              <span key={at}>
                {at > 0 && <wbr />}
                {piece}
              </span>
            ))
          : part}
      </span>
    );
  });
}

/**
 * Coding agents in External AI connections: copy the command an agent needs, and test it. The
 * address, the connection settings and the token itself wait behind Show details.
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
      {info.isPending && <p role="status" className="text-muted-foreground">{m.settings.connecting}</p>}
      {info.error && (
        <div className="flex flex-wrap items-center gap-1.5">
          <p role="alert" className="break-words text-destructive">
            {t.readFailed(info.error.message)}
          </p>
          <Button size="sm" variant="secondary" className="max-md:min-h-11" label={m.app.retryNow} onClick={() => void info.refetch()} />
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
                  className="max-md:min-h-11"
                  label={t.copyClaude}
                  onClick={() => void copy(claudeCommand(data), t.copiedClaude)}
                />
                <Button
                  size="sm"
                  variant="secondary"
                  className="max-md:min-h-11"
                  label={t.copyCodex}
                  onClick={() => void copy(codexCommand(data), t.copiedCodex)}
                />
                <Button
                  size="sm"
                  variant="secondary"
                  className="max-md:min-h-11"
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
            <summary className="cursor-pointer text-muted-foreground pointer-coarse:-my-3 pointer-coarse:py-3">{m.settings.connections.details}</summary>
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
                    className="self-start max-md:min-h-11"
                    label={t.copyConfig}
                    onClick={() => void copy(mcpConfig(data), t.copiedConfig)}
                  />
                </>
              )}
              {data.token && !data.error && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="self-start max-md:min-h-11"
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
