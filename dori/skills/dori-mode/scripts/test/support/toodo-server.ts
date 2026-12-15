import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A task as toodo-server's `get_task` answers it, with only the fields the task readers check. */
export type ServedTask = {
  readonly id: number; readonly workspaceId: number; readonly title: string; readonly description: string;
  readonly status: "planned" | "in_progress" | "in_review" | "done"; readonly resolution?: string | null;
  readonly dependsOn?: readonly number[]; readonly refs?: readonly string[];
  readonly criteria?: readonly { readonly text: string; readonly kind: string }[];
};

/**
 * A toodo-server `/api/rpc` stand-in over HTTP for the CLI, which reads Toodo in its own process: `get_task`,
 * `list_tasks` (by ids), `list_guidelines` (none) and `get_workspace` answer from `tasks` and `workspaces`; any other
 * command answers 400. Every command is recorded (an MCP call as `mcp:<tool>`), so a test sees whether a write was attempted.
 */
export const serveToodo = (tasks: readonly ServedTask[], workspaces: Readonly<Record<number, { readonly repository: string | null }>>) => {
  const commands: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const args = await req.json().catch(() => ({})) as Record<string, unknown>;
      // An MCP request (a write, or a chat post) is recorded as mcp:<tool>.
      const command = path.startsWith("/api/rpc/") ? path.slice("/api/rpc/".length) : `mcp:${String((args.params as { name?: unknown } | undefined)?.name)}`;
      commands.push(command);
      if (command === "get_task") {
        const task = tasks.find((t) => t.id === args.id);
        return task ? Response.json(task) : Response.json({ error: "taskNotFound" }, { status: 404 });
      }
      if (command === "list_tasks") {
        const ids = (args.filter as { ids?: number[] } | undefined)?.ids;
        return Response.json(tasks.filter((t) => ids === undefined || ids.includes(t.id)));
      }
      if (command === "list_guidelines") return Response.json([]);
      if (command === "get_workspace") {
        const workspace = workspaces[args.id as number];
        return workspace ? Response.json({ id: args.id, machine: null, ...workspace }) : Response.json({ error: "workspaceNotFound" }, { status: 404 });
      }
      return Response.json({ error: "not served" }, { status: 400 });
    },
  });
  return { commands, port: Number(server.port), stop: () => server.stop(true) };
};

/**
 * Points dori run with HOME `home` and XDG_CONFIG_HOME `<home>/.config` at the server on `port`: toodo's install.json
 * (tunables.ts builtInTunables) and the token files in its data directory. Returns the env those runs need.
 */
export const recordToodoInstall = (home: string, port: number): Record<string, string> => {
  const config = join(home, ".config");
  const dataDir = join(home, "toodo-data");
  mkdirSync(join(config, "toodo"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(config, "toodo", "install.json"), JSON.stringify({ listen: `127.0.0.1:${port}`, dataDir }));
  for (const name of ["web-token", "mcp-token"]) writeFileSync(join(dataDir, name), "tok\n");
  return { HOME: home, XDG_CONFIG_HOME: config };
};

/** `tunables` with both Toodo clients (reads and MCP writes) pointed at the server on `port`, so a test sees every call. */
export const toodoTunables = <T extends { readonly toodoEvents: object; readonly toodoWriter: object }>(tunables: T, port: number, tokenFile: string): T => {
  writeFileSync(tokenFile, "tok\n");
  const url = `http://127.0.0.1:${port}`;
  return { ...tunables, toodoEvents: { ...tunables.toodoEvents, url, tokenFile }, toodoWriter: { ...tunables.toodoWriter, url, tokenFile } };
};
