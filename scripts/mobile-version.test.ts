// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkNativeVersion, nativeFingerprint, writeRecord } from "./mobile-version.mjs";

let root: string;

function put(path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function manifests(version: string, updater = "8.54.6") {
  put("mobile/package.json", JSON.stringify({ name: "toodo-mobile", version, dependencies: { updater } }, null, 2));
  put(
    "mobile/package-lock.json",
    JSON.stringify(
      { name: "toodo-mobile", version, packages: { "": { version, dependencies: { updater } } } },
      null,
      2,
    ),
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mobile-version-"));
  manifests("1.0.1");
  put("mobile/capacitor.config.json", '{ "appId": "com.example" }\n');
  put("mobile/android/app/build.gradle", "android {}\n");
  put("mobile/ios/App/App/AppDelegate.swift", "import UIKit\n");
  put("src/main.tsx", "web app\n");
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("nativeFingerprint", () => {
  it("ignores a version-only change of the manifests and changes outside mobile/", () => {
    const before = nativeFingerprint(root);
    manifests("1.0.2");
    put("src/main.tsx", "changed web app\n");
    expect(nativeFingerprint(root)).toBe(before);
  });

  it("changes when a native file, a dependency, or a tracked file's presence changes", () => {
    const before = nativeFingerprint(root);
    put("mobile/android/app/build.gradle", "android { compileSdk 36 }\n");
    const android = nativeFingerprint(root);
    expect(android).not.toBe(before);
    put("mobile/ios/App/App/AppDelegate.swift", "import UIKit\nimport Capacitor\n");
    const ios = nativeFingerprint(root);
    expect(ios).not.toBe(android);
    manifests("1.0.1", "8.55.0");
    const dependency = nativeFingerprint(root);
    expect(dependency).not.toBe(ios);
    rmSync(join(root, "mobile/ios/App/App/AppDelegate.swift"));
    expect(nativeFingerprint(root)).not.toBe(dependency);
  });
});

describe("checkNativeVersion", () => {
  it("passes after recording and names a fingerprint mismatch after a native edit", () => {
    writeRecord(root);
    expect(checkNativeVersion(root)).toBeNull();
    put("mobile/android/app/build.gradle", "android {}\n// edited\n");
    const problem = checkNativeVersion(root);
    expect(problem).toContain("fingerprint mismatch");
    expect(problem).not.toContain("version mismatch");
  });

  it("names a version mismatch when only the version changed without a record", () => {
    writeRecord(root);
    manifests("1.0.2");
    const problem = checkNativeVersion(root);
    expect(problem).toContain("version mismatch");
    expect(problem).not.toContain("fingerprint mismatch");
  });
});
