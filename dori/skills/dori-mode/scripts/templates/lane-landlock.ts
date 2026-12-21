import { dlopen, ptr, read } from "bun:ffi";

function fail(operation, errno) {
  console.error(`lane-sandbox: ${operation} failed (errno ${errno})`);
  process.exit(126);
}

try {
  const args = process.argv.slice(2);
  const probe = args.length === 1 && args[0] === "--probe";
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) fail("Landlock platform", 38);
  const { symbols: libc } = dlopen("libc.so.6", {
    syscall: { args: ["i64", "i64", "i64", "i64", "i64"], returns: "i64" },
    prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
    open: { args: ["ptr", "i32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
    execvp: { args: ["ptr", "ptr"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
  const errno = libc.__errno_location();
  function checked(operation, result) {
    if (result < 0) fail(operation, read.i32(errno));
    return result;
  }

  // ABI 2 lets us grant REFER everywhere so cross-directory links are not accidentally disabled.
  const abi = checked("Landlock ABI", libc.syscall(444n, 0n, 0n, 1n, 0n));
  if (abi < 2n) fail("Landlock ABI 2", 95);
  if (probe) process.exit(0);
  const split = args.indexOf("--");
  if (split < 0 || split + 1 === args.length) fail("guard arguments", 22);
  const refer = 1n << 13n;
  const access = refer | (1n << 4n) | (1n << 5n);
  const ruleset = new BigUint64Array([access]);
  const fd = checked("landlock_create_ruleset", libc.syscall(444n, BigInt(ptr(ruleset)), 8n, 0n, 0n));

  // The UAPI packs the directory descriptor immediately after the 64-bit access mask, without trailing padding.
  const rule = Buffer.alloc(12);
  function allow(path, rights) {
    // O_PATH | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW keeps a substituted link from granting its target.
    const parent = libc.open(Buffer.from(path + "\0"), 0x200000 | 0x80000 | 0x10000 | 0x20000);
    if (parent < 0 && path !== "/" && read.i32(errno) === 2) return;
    checked("open Landlock directory", parent);
    rule.writeBigUInt64LE(rights);
    rule.writeInt32LE(parent, 8);
    checked("landlock_add_rule", libc.syscall(445n, fd, 1n, BigInt(ptr(rule)), 0n));
    checked("close Landlock directory", libc.close(parent));
  }
  allow("/", refer);
  for (const path of args.slice(0, split)) allow(path, access);
  checked("PR_SET_NO_NEW_PRIVS", libc.prctl(38, 1n, 0n, 0n, 0n));
  checked("landlock_restrict_self", libc.syscall(446n, fd, 0n, 0n, 0n));

  // Replace this very thread so the command inherits the domain. Keep the argument bytes alive through execvp.
  const strings = Buffer.from(args.slice(split + 1).join("\0") + "\0");
  const argv = new BigUint64Array(args.length - split);
  let index = 0;
  for (let i = 0; i < strings.length; i++) {
    if (i === 0 || strings[i - 1] === 0) argv[index++] = BigInt(ptr(strings, i));
  }
  checked("execvp", libc.execvp(strings, argv));
} catch {
  fail("Landlock helper initialization", 22);
}
