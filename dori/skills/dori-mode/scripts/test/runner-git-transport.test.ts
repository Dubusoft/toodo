import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { run, type Runner } from "../src/run.ts";
import { gitAuth } from "../src/runner/git-transport.ts";

test("gitAuth asks plain git in the home directory with no token or prompt, and never returns git's output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-auth-"));
  try {
    const global = join(dir, "global");
    const secret = "fixture-password";
    writeFileSync(global, `[credential]\n\thelper = "!echo username=owner; echo password=${secret}; :"\n`);
    const probe: Runner = async (argv, opts) => {
      expect(argv).toEqual(["git", "credential", "fill"]);
      expect(opts?.cwd).toBe(homedir());
      expect(opts?.env).toEqual({ GH_TOKEN: "", GITHUB_TOKEN: "", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: "ssh -oBatchMode=yes" });
      return run(argv, { ...opts, cwd: dir, env: { ...opts?.env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0" } });
    };
    expect(await gitAuth(probe)).toEqual({ ok: true, username: "owner" });
    const failed = await gitAuth(async () => ({ code: 1, out: secret, err: secret }));
    expect(JSON.stringify(failed)).not.toContain(secret);
    expect(failed).toMatchObject({ ok: false, fix: expect.stringMatching(/gh auth login --hostname github\.com and gh auth setup-git.*SSH key/) });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
