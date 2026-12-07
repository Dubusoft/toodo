// `toodo password`: sets the server password on this machine, which signs a new browser in to a server reached
// directly (LAN, VPN, a forwarded port, your own domain) as the sign-in command does. It writes the hash to the data
// directory itself rather than asking the server, so only someone who can write there sets it, as only someone who can
// read `web-token` runs the sign-in command; the running server reads the file on every attempt.
import { join } from "node:path";

import { hashPassword, passwordProblem, readPasswordHash, removePassword, WEB_PASSWORD_FILE, writePasswordHash } from "../../server/src/http/password.ts";

export const PASSWORD_USAGE = `Usage: toodo password [set | off | status] [--data-dir DIR]

Sets the server password, which signs a new browser or phone in to this server from another
machine without running the sign-in command here. A right password registers the device as
the command does: it gets its own token, listed and revoked under Settings > Account & devices.

Password sign-in works over HTTPS (a reverse proxy on this machine that sets
X-Forwarded-Proto), from this machine, or over plain HTTP from a private network (a LAN or
VPN address; TOODO_PASSWORD_OVER_HTTP set to off turns that off), never over plain HTTP from a
public address or through the toodo.dev relay. One address may try 5 times in 15 minutes, and all addresses together 20
times an hour; the sign-in command keeps working when they are used up.

  set     ask for a new password twice (at least 12 characters) and keep its hash in
          web-password in the data directory; without a terminal, the first line of stdin
  off     turn password sign-in off; devices signed in with it stay signed in
  status  print whether a password is set; exits 0 when it is, 3 when it is not`;

export type PasswordDeps = {
  readonly log: (line: string) => void;
  /** Reads a secret after showing `prompt`, without echoing it on a terminal. */
  readonly ask: (prompt: string) => Promise<string>;
  /** Whether `ask` reads from a person at a terminal, who confirms the password by typing it again. */
  readonly terminal: boolean;
};

export const passwordCommand = async (d: PasswordDeps, dataDir: string, argv: readonly string[]): Promise<number> => {
  const file = join(dataDir, WEB_PASSWORD_FILE);
  const [op = "set", ...extra] = argv;
  if (extra.length > 0 || !["set", "off", "status"].includes(op)) {
    d.log(PASSWORD_USAGE);
    return op === "--help" || op === "-h" ? 0 : 2;
  }
  if (op === "status") {
    const set = readPasswordHash(file) !== null;
    d.log(set ? `Password sign-in is on (${file}).` : "Password sign-in is off; toodo password sets a password.");
    return set ? 0 : 3;
  }
  if (op === "off") {
    d.log(removePassword(file) ? "Password sign-in is off. Devices signed in with it stay signed in; revoke them under Settings > Account & devices." : "Password sign-in was already off.");
    return 0;
  }
  const password = await d.ask("New server password: ");
  const problem = passwordProblem(password);
  if (problem !== null) {
    d.log(`toodo: ${problem}; nothing changed`);
    return 1;
  }
  if (d.terminal && (await d.ask("Type it again: ")) !== password) {
    d.log("toodo: the passwords differ; nothing changed");
    return 1;
  }
  writePasswordHash(file, await hashPassword(password));
  d.log(`Password sign-in is on: the sign-in screen asks for this password over HTTPS, on this machine, or from a private network (hash in ${file}).`);
  return 0;
};

/** Reads stdin's first line when it is not a terminal; at a terminal, reads a line with echo off. */
export const askSecret = async (prompt: string): Promise<string> => {
  const stdin = process.stdin;
  if (!stdin.isTTY) return (await new Response(Bun.stdin.stream()).text()).split(/\r?\n/)[0] ?? "";
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  try {
    return await new Promise<string>((resolve, reject) => {
      let typed = "";
      const onData = (chunk: Buffer) => {
        for (const char of chunk.toString("utf8")) {
          if (char === "\r" || char === "\n") {
            stdin.off("data", onData);
            resolve(typed);
            return;
          }
          if (char === "\u0003" || char === "\u0004") {
            stdin.off("data", onData);
            reject(new Error("cancelled; nothing changed"));
            return;
          }
          if (char === "\u007f" || char === "\b") typed = [...typed].slice(0, -1).join("");
          else typed += char;
        }
      };
      stdin.on("data", onData);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    process.stdout.write("\n");
  }
};
