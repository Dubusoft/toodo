// `toodo`, the binary of a Toodo release (scripts/build-binary.sh): `serve` runs the host with the web app of its bundle,
// and the install commands of host/src/install.ts set it up as a service. A checkout runs host/src/main.ts and
// host/src/cli.ts instead.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import { VERSION } from "../../server/src/surface/version.ts";
import { installCommand } from "./install.ts";
import { runHost } from "./main.ts";

const [command = "--help", ...rest] = process.argv.slice(2);

if (command === "serve") {
  const web = join(dirname(process.execPath), "..", "web");
  if (process.env.TOODO_WEB_DIR === undefined && existsSync(join(web, "index.html"))) process.env.TOODO_WEB_DIR = web;
  await runHost();
} else if (command === "--version" || command === "-V") {
  console.log(`toodo ${VERSION}`);
} else {
  const run = async (argv: readonly string[], env?: Readonly<Record<string, string | undefined>>) => {
    try {
      const child = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe", ...(env ? { env: { ...process.env, ...env } } : {}) });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code, out: `${out}${err}` };
    } catch (e) {
      return { code: 127, out: e instanceof Error ? e.message : String(e) };
    }
  };
  try {
    process.exitCode = await installCommand({
      env: process.env,
      run,
      attach: async (argv, env = {}) => {
        try {
          return await Bun.spawn([...argv], { env: { ...process.env, ...env }, stdio: ["inherit", "inherit", "inherit"] }).exited;
        } catch (e) {
          console.error(`toodo: could not run ${argv[0]}: ${e instanceof Error ? e.message : String(e)}`);
          return 127;
        }
      },
      platform: process.platform,
      exe: process.execPath,
      log: (line) => { console.log(line); },
      fetch: (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(5000) }),
      sleep: (ms) => Bun.sleep(ms),
      uid: process.getuid?.() ?? 0,
      confirm: async (question) => (process.stdin.isTTY ? confirm(question) : undefined),
      color: process.stdout.isTTY === true && !process.env.NO_COLOR,
    }, command, rest);
  } catch (e) {
    console.error(`toodo: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
