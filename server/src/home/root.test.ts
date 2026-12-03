import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  canonicalPath,
  laneSubtrees,
  LAYOUT_MARKER,
  legacyHome,
  resolveToodoHome,
  RUNNER_DIR_SH,
  ToodoHomeRefused,
  toodoDataDir,
  type Variable,
} from "./root.ts";
import { ABSOLUTE_RW_PATHS, HOME_RW_PATHS } from "./sandbox-rw.ts";

let home: string;

beforeEach(() => {
  home = canonicalPath(mkdtempSync(join(tmpdir(), "toodo-home-")));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function env(values: Record<string, string>): Variable {
  return (name) => values[name];
}

function touch(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

function refusal(root: string, values: Record<string, string> = {}): string {
  try {
    resolveToodoHome(home, env({ ...values, TOODO_HOME: root }));
  } catch (error) {
    if (error instanceof ToodoHomeRefused) return error.message;
    throw error;
  }
  throw new Error(`${root} was not refused`);
}

describe("resolveToodoHome", () => {
  test("follows TOODO_HOME, DORI_HOME, the marker, the legacy ~/.dori, then ~/.toodo", () => {
    const explicit = join(home, "elsewhere");
    const old = join(home, "old");
    mkdirSync(join(home, ".dori"));
    touch(join(home, ".toodo", LAYOUT_MARKER));
    expect(resolveToodoHome(home, env({ TOODO_HOME: explicit, DORI_HOME: old }))).toMatchObject({ root: explicit, source: "TOODO_HOME" });
    expect(resolveToodoHome(home, env({ TOODO_HOME: "", DORI_HOME: old }))).toMatchObject({ root: old, source: "DORI_HOME" });
    expect(resolveToodoHome(home, env({}))).toMatchObject({ root: join(home, ".toodo"), source: "marker" });
    rmSync(join(home, ".toodo"), { recursive: true });
    expect(resolveToodoHome(home, env({}))).toMatchObject({ root: join(home, ".dori"), source: "legacy" });
    rmSync(join(home, ".dori"), { recursive: true });
    expect(resolveToodoHome(home, env({}))).toMatchObject({ root: join(home, ".toodo"), source: "default" });
  });

  test("takes a ~/.dori that is not a directory for no install", () => {
    writeFileSync(join(home, ".dori"), "");
    expect(resolveToodoHome(home, env({})).source).toBe("default");
  });

  test("keeps the old names under a root without the marker", () => {
    mkdirSync(join(home, ".dori"));
    const root = join(home, ".dori");
    expect(resolveToodoHome(home, env({}))).toEqual({
      root,
      real: root,
      source: "legacy",
      unified: false,
      config: join(root, "config.json"),
      state: join(root, "state"),
      runner: join(root, "runner"),
      lead: join(root, "lead"),
      worktree: join(root, "worktrees"),
      repos: null,
      data: null,
    });
  });

  test("uses the new names under a root with the marker", () => {
    const root = join(home, ".toodo");
    touch(join(root, LAYOUT_MARKER));
    expect(resolveToodoHome(home, env({}))).toMatchObject({
      unified: true,
      lead: join(root, "dori"),
      worktree: join(root, "worktree"),
      repos: join(root, "repos"),
      data: join(root, "data"),
    });
  });

  test("resolves the real path through a symlinked root", () => {
    const real = join(home, ".toodo");
    touch(join(real, LAYOUT_MARKER));
    symlinkSync(real, join(home, ".dori"));
    expect(resolveToodoHome(home, env({ TOODO_HOME: join(home, ".dori") }))).toMatchObject({ root: join(home, ".dori"), real, unified: true });
  });

  test("refuses a relative root", () => {
    expect(refusal("toodo")).toBe("TOODO_HOME_REFUSED toodo is not an absolute path");
  });

  test("refuses the home directory and what contains it", () => {
    expect(refusal(home)).toBe(`TOODO_HOME_REFUSED ${home} overlaps ${home}`);
    expect(refusal(dirname(home))).toBe(`TOODO_HOME_REFUSED ${dirname(home)} overlaps ${home}`);
    expect(refusal("/")).toBe(`TOODO_HOME_REFUSED / overlaps ${home}`);
  });

  for (const path of HOME_RW_PATHS) {
    test(`refuses a root that is, sits under, or contains ~/${path}`, () => {
      const target = join(home, path);
      expect(refusal(target)).toBe(`TOODO_HOME_REFUSED ${target} overlaps ${target}`);
      expect(refusal(join(target, "toodo"))).toBe(`TOODO_HOME_REFUSED ${join(target, "toodo")} overlaps ${target}`);
      const [first, ...rest] = path.split("/");
      const container = rest.length > 0 ? join(home, first!) : home;
      expect(refusal(container)).toStartWith(`TOODO_HOME_REFUSED ${container} overlaps ${container}`);
    });
  }

  for (const path of ABSOLUTE_RW_PATHS) {
    test(`refuses a root that is, sits under, or contains ${path}`, () => {
      expect(refusal(path)).toStartWith(`TOODO_HOME_REFUSED ${path} overlaps `);
      expect(refusal(join(path, "toodo"))).toBe(`TOODO_HOME_REFUSED ${join(path, "toodo")} overlaps ${path}`);
      expect(refusal(dirname(path))).toStartWith(`TOODO_HOME_REFUSED ${dirname(path)} overlaps `);
    });
  }

  test("refuses a root that is, sits under, or contains $TMPDIR", () => {
    const temp = join(home, "spool", "tmp");
    mkdirSync(temp, { recursive: true });
    expect(refusal(temp, { TMPDIR: temp })).toBe(`TOODO_HOME_REFUSED ${temp} overlaps ${temp}`);
    expect(refusal(join(temp, "toodo"), { TMPDIR: temp })).toBe(`TOODO_HOME_REFUSED ${join(temp, "toodo")} overlaps ${temp}`);
    expect(refusal(join(home, "spool"), { TMPDIR: temp })).toBe(`TOODO_HOME_REFUSED ${join(home, "spool")} overlaps ${temp}`);
    expect(resolveToodoHome(home, env({ TMPDIR: temp })).root).toBe(join(home, ".toodo"));
  });

  test("refuses a root that reaches a read-write path through a symlink", () => {
    mkdirSync(join(home, ".cache"));
    symlinkSync(join(home, ".cache"), join(home, "cache-link"));
    expect(refusal(join(home, "cache-link", "toodo"))).toBe(`TOODO_HOME_REFUSED ${join(home, "cache-link", "toodo")} overlaps ${join(home, ".cache")}`);
  });

  test("allows a root under a home that sits in the temp dir, and nothing else there", () => {
    expect(resolveToodoHome(home, env({ TMPDIR: dirname(home) })).root).toBe(join(home, ".toodo"));
    const sibling = join(dirname(home), "toodo-sibling");
    expect(refusal(sibling, { TMPDIR: dirname(home) })).toStartWith(`TOODO_HOME_REFUSED ${sibling} overlaps `);
  });
});

describe("toodoDataDir", () => {
  test("follows TOODO_DATA_DIR, the marked root's data, XDG_DATA_HOME, then ~/.local/share", () => {
    expect(toodoDataDir(home, env({ TOODO_DATA_DIR: "/srv/toodo" }))).toBe("/srv/toodo");
    expect(toodoDataDir(home, env({ XDG_DATA_HOME: join(home, "xdg") }))).toBe(join(home, "xdg", "toodo-server"));
    expect(toodoDataDir(home, env({}))).toBe(join(home, ".local/share/toodo-server"));
    touch(join(home, ".toodo", LAYOUT_MARKER));
    expect(toodoDataDir(home, env({ XDG_DATA_HOME: join(home, "xdg") }))).toBe(join(home, ".toodo", "data"));
    expect(toodoDataDir(home, env({ TOODO_DATA_DIR: "/srv/toodo" }))).toBe("/srv/toodo");
  });
});

describe("legacyHome", () => {
  test("tells the root, a link into it, a directory of its own, and anything else apart", () => {
    const legacy = join(home, ".dori");
    mkdirSync(legacy);
    expect(legacyHome(home, resolveToodoHome(home, env({})))).toEqual({ path: legacy, kind: "root" });
    touch(join(home, ".toodo", LAYOUT_MARKER));
    const root = resolveToodoHome(home, env({}));
    expect(legacyHome(home, root)).toEqual({ path: legacy, kind: "own" });
    rmSync(legacy, { recursive: true });
    expect(legacyHome(home, root)).toBeNull();
    symlinkSync(join(home, ".toodo"), legacy);
    expect(legacyHome(home, root)).toEqual({ path: legacy, kind: "link" });
    rmSync(legacy);
    symlinkSync(join(home, "gone"), legacy);
    expect(legacyHome(home, root)).toBeNull();
    rmSync(legacy);
    writeFileSync(legacy, "");
    expect(legacyHome(home, root)).toBeNull();
  });
});

describe("laneSubtrees", () => {
  test("lets a lane start only in a worktree or its own runner dir", () => {
    const root = join(home, ".toodo");
    touch(join(root, LAYOUT_MARKER));
    const { cwd } = laneSubtrees(resolveToodoHome(home, env({})));
    expect(cwd(join(root, "worktree", "toodo-k"), "k")).toEqual({ verdict: "allow" });
    expect(cwd(join(root, "worktree", "toodo-k", "src"), "k")).toEqual({ verdict: "allow" });
    expect(cwd(join(root, "runner", "lanes", "k"), "k")).toEqual({ verdict: "allow" });
    for (const path of ["worktree", "runner/lanes/other", "repos/toodo", "dori", "", "secrets"]) {
      expect(cwd(join(root, path), "k")).toEqual({ verdict: "refuse", reason: `cwd-root-subtree ${join(root, path)}` });
    }
    expect(cwd(join(home, "work", "toodo"), "k")).toEqual({ verdict: "outside" });
    expect(cwd(`${root}-other`, "k")).toEqual({ verdict: "outside" });
  });

  test("lets a grant open only a directory under the lead's, but not its private ones", () => {
    const root = join(home, ".toodo");
    touch(join(root, LAYOUT_MARKER));
    const { grant } = laneSubtrees(resolveToodoHome(home, env({})));
    expect(grant(join(root, "dori", "blog-writer"))).toEqual({ verdict: "allow" });
    expect(grant(join(root, "dori", "blog-writer", "runs"))).toEqual({ verdict: "allow" });
    for (const path of ["dori", "dori/private/x", "dori/business", "dori/.omo", "dori/.git", "secrets", "", "worktree/x", "repos/x"]) {
      expect(grant(join(root, path))).toEqual({ verdict: "refuse", reason: `grant-root-subtree ${join(root, path)}` });
    }
    expect(grant(join(home, "blog"))).toEqual({ verdict: "outside" });
  });

  test("judges a legacy root by its old names, and a symlinked path by its real path", () => {
    mkdirSync(join(home, ".dori"));
    const subtrees = laneSubtrees(resolveToodoHome(home, env({})));
    expect(subtrees.cwd(join(home, ".dori", "worktrees", "toodo-k"), "k")).toEqual({ verdict: "allow" });
    expect(subtrees.cwd(join(home, ".dori", "worktree", "toodo-k"), "k").verdict).toBe("refuse");
    expect(subtrees.grant(join(home, ".dori", "lead", "blog-writer"))).toEqual({ verdict: "allow" });
    mkdirSync(join(home, ".dori", "worktrees", "toodo-k"), { recursive: true });
    symlinkSync(join(home, ".dori"), join(home, "alias"));
    expect(subtrees.cwd(canonicalPath(join(home, "alias", "worktrees", "toodo-k")), "k")).toEqual({ verdict: "allow" });
  });
});

describe("RUNNER_DIR_SH", () => {
  async function shellRoot(values: Record<string, string>): Promise<string> {
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, ...values };
    return Bun.$`sh -c ${`${RUNNER_DIR_SH}; printf '%s|%s' "$T" "$R"`}`.env(env).text();
  }

  test("picks the root resolveToodoHome picks at every step", async () => {
    const cases: [Record<string, string>, () => void][] = [
      [{}, () => {}],
      [{}, () => mkdirSync(join(home, ".dori"))],
      [{}, () => touch(join(home, ".toodo", LAYOUT_MARKER))],
      [{ DORI_HOME: join(home, "old") }, () => {}],
      [{ TOODO_HOME: join(home, "elsewhere"), DORI_HOME: join(home, "old") }, () => {}],
      [{ TOODO_HOME: "", DORI_HOME: join(home, "old") }, () => {}],
    ];
    for (const [values, arrange] of cases) {
      arrange();
      const { root, runner } = resolveToodoHome(home, env(values));
      expect(await shellRoot(values)).toBe(`${root}|${runner}`);
    }
  });
});

describe("sandbox-rw.ts", () => {
  const templates = join(import.meta.dir, "../../../dori/skills/dori-mode/scripts/templates");

  test("lists every home path the lane sandbox templates open read-write", () => {
    const opened = new Set<string>();
    const linux = readFileSync(join(templates, "lane-sandbox.sh"), "utf8");
    for (const loop of linux.matchAll(/for p in ((?:"\$H\/[^"]+"[\s\\]*)+); do\s+opts\+=\(--bind-try/g)) {
      for (const [, path] of loop[1]!.matchAll(/"\$H\/([^"]+)"/g)) opened.add(path!);
    }
    const macos = readFileSync(join(templates, "lane-sandbox-macos.sh"), "utf8");
    for (const loop of macos.matchAll(/for p in ((?:"\$H\/[^"]+"|\/\S+|[\s\\])+); do\s+w "\$p"/g)) {
      for (const [, path] of loop[1]!.matchAll(/"\$H\/([^"]+)"/g)) opened.add(path!);
      for (const [, path] of loop[1]!.matchAll(/(?:^|\s)(\/[^\s;]+)/g)) expect(ABSOLUTE_RW_PATHS).toContain(path!);
    }
    for (const [, path] of macos.matchAll(/^\s*w "\$H\/([^"$]+)"$/gm)) opened.add(path!);
    expect(opened.size).toBeGreaterThan(5);
    for (const path of opened) expect(HOME_RW_PATHS).toContain(path);
  });
});
