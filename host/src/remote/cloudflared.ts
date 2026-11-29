// The connector of remote access on Cloudflare: one pinned `cloudflared` release, downloaded into
// the data directory on first use and checked against the SHA-256 GitHub publishes for it, then
// run as `cloudflared tunnel run` with the tunnel token in its environment and restarted with a
// backoff when it exits. The host runs it; the core never does.

import { chmod, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const CLOUDFLARED_VERSION = "2026.11.2";

/** The release asset for each platform the host runs on, with the SHA-256 of the asset itself. */
export const CLOUDFLARED_ASSETS: Readonly<Record<string, { readonly name: string; readonly sha256: string }>> = {
  "linux-x64": { name: "cloudflared-linux-amd64", sha256: "56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf" },
  "linux-arm64": { name: "cloudflared-linux-arm64", sha256: "04a7b7f08bce85d56b26ffe1fdbfbb21a074495a363d16f0783c40e25b5c5281" },
  "darwin-x64": { name: "cloudflared-darwin-amd64.tgz", sha256: "6153d9ec629174882a3adbff2f7dc5a24b4f3bdd7ccc38eaa84fba26eb890311" },
  "darwin-arm64": { name: "cloudflared-darwin-arm64.tgz", sha256: "f6d58eeec91ad1ec5fd1f7e4a587303772929b2625be5d24068033851c36ff55" },
};

export const assetUrl = (name: string, version = CLOUDFLARED_VERSION) =>
  `https://github.com/cloudflare/cloudflared/releases/download/${version}/${name}`;

export const sha256Hex = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** Runs a command to its end; the tarball of the macOS release is unpacked with `tar`. */
export type Run = (argv: readonly string[]) => Promise<{ readonly code: number; readonly stderr: string }>;

const runProcess: Run = async (argv) => {
  const child = Bun.spawn([...argv], { stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return { code, stderr };
};

const exists = async (path: string) => stat(path).then(() => true, () => false);

/**
 * The path of the pinned `cloudflared` in `dir`, downloaded and checked first when it is not
 * there yet. A download whose SHA-256 differs from the pinned one is thrown away and refused.
 */
export async function ensureCloudflared(dir: string, options: {
  readonly platform?: string;
  readonly assets?: typeof CLOUDFLARED_ASSETS;
  readonly fetch?: typeof fetch;
  readonly run?: Run;
} = {}): Promise<string> {
  const platform = options.platform ?? `${process.platform}-${process.arch}`;
  const assets = options.assets ?? CLOUDFLARED_ASSETS;
  const asset = assets[platform];
  if (asset === undefined) {
    throw new Error(`remote access has no cloudflared build for ${platform}; it runs on ${Object.keys(assets).join(", ")}`);
  }
  const binary = join(dir, `cloudflared-${CLOUDFLARED_VERSION}`);
  if (await exists(binary)) return binary;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const response = await (options.fetch ?? fetch)(assetUrl(asset.name));
  if (!response.ok) throw new Error(`downloading ${asset.name} ${CLOUDFLARED_VERSION} failed: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = sha256Hex(bytes);
  if (digest !== asset.sha256) {
    throw new Error(`the downloaded ${asset.name} has SHA-256 ${digest}, not the pinned ${asset.sha256}; refusing to run it`);
  }
  const work = await mkdtemp(join(dir, ".download-"));
  try {
    const unpacked = join(work, "cloudflared");
    if (asset.name.endsWith(".tgz")) {
      const archive = join(work, asset.name);
      await writeFile(archive, bytes);
      const tar = await (options.run ?? runProcess)(["tar", "-xzf", archive, "-C", work]);
      if (tar.code !== 0) throw new Error(`unpacking ${asset.name} failed: ${tar.stderr.trim()}`);
      if (!(await readdir(work)).includes("cloudflared")) throw new Error(`${asset.name} holds no cloudflared`);
    } else {
      await writeFile(unpacked, bytes);
    }
    await chmod(unpacked, 0o755);
    await rename(unpacked, binary);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return binary;
}

export type ConnectorChild = {
  readonly exited: Promise<number>;
  readonly lines: AsyncIterable<string>;
  readonly kill: () => void;
};

export type SpawnConnector = (binary: string, token: string) => ConnectorChild;

async function* textLines(stream: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    rest += decoder.decode(chunk, { stream: true });
    const parts = rest.split("\n");
    rest = parts.pop() ?? "";
    yield* parts;
  }
  if (rest !== "") yield rest;
}

export const spawnCloudflared: SpawnConnector = (binary, token) => {
  const child = Bun.spawn([binary, "tunnel", "--no-autoupdate", "run"], {
    // The token stays out of the command line, which every user of the machine can list.
    env: { ...process.env, TUNNEL_TOKEN: token },
    stdout: "ignore",
    stderr: "pipe",
  });
  return { exited: child.exited, lines: textLines(child.stderr), kill: () => { child.kill("SIGTERM"); } };
};

/** cloudflared logs this once an edge connection carries the tunnel. */
const REGISTERED = /Registered tunnel connection/;

export type ConnectorEvent =
  | { readonly kind: "online" }
  | { readonly kind: "exited"; readonly code: number; readonly retryInMs: number; readonly lastLine: string };

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** A connector that stayed up this long before it exited starts the backoff over. */
const STABLE_AFTER_MS = 5 * 60_000;

/** Keeps one connector running until stopped, restarting it after a backoff when it exits. */
export class ConnectorSupervisor {
  #child: ConnectorChild | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #stopped = false;
  #failures = 0;

  constructor(
    private readonly binary: string,
    private readonly token: string,
    private readonly onEvent: (event: ConnectorEvent) => void,
    private readonly spawn: SpawnConnector = spawnCloudflared,
  ) {}

  start(): void {
    if (this.#stopped) return;
    const child = this.spawn(this.binary, this.token);
    this.#child = child;
    const startedAt = Date.now();
    let lastLine = "";
    const reading = (async () => {
      for await (const line of child.lines) {
        lastLine = line;
        if (REGISTERED.test(line)) {
          this.#failures = 0;
          this.onEvent({ kind: "online" });
        }
      }
    })();
    // The exit is reported with the last line the connector logged, so its log is read to the end first.
    void Promise.all([child.exited, reading]).then(([code]) => {
      if (this.#child !== child) return;
      this.#child = null;
      if (this.#stopped) return;
      if (Date.now() - startedAt >= STABLE_AFTER_MS) this.#failures = 0;
      const retryInMs = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** this.#failures);
      this.#failures += 1;
      this.onEvent({ kind: "exited", code, retryInMs, lastLine });
      this.#timer = setTimeout(() => { this.#timer = null; this.start(); }, retryInMs);
    });
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    const child = this.#child;
    this.#child = null;
    if (child === null) return;
    child.kill();
    await child.exited;
  }
}
