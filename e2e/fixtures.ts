import { expect, test as base, type Page } from "@playwright/test";
import { startServer, type ScratchServer, type ServerOptions } from "./server";

type Fixtures = {
  /** How the scratch server starts; set with `test.use({ serverOptions })`. */
  serverOptions: ServerOptions;
  server: ScratchServer;
  /** A page signed in to the scratch server by command: its code approved with the web token. */
  app: Page;
};

export const test = base.extend<Fixtures>({
  serverOptions: [{}, { option: true }],
  server: async ({ serverOptions }, use) => {
    const server = await startServer(serverOptions);
    try {
      await use(server);
    } finally {
      await server.stop();
    }
  },
  app: async ({ page, server }, use) => {
    await page.goto(server.url);
    // A fresh server opens on the first-run setup wizard; sign in by command instead.
    await page.getByText("Other ways").click();
    await page.getByRole("button", { name: "Sign in another way" }).click();
    const command = await page.getByRole("tabpanel", { name: "Sign-in command" }).locator("code").textContent();
    const code = /\/api\/sign-in\/approve\/([0-9A-Z-]+)/.exec(command ?? "")?.[1];
    if (code === undefined) throw new Error(`the sign-in screen shows no command: ${command}`);
    // What the command does on the server's machine: approve the code with the web token.
    const approved = await fetch(`${server.url}/api/sign-in/approve/${code}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${server.webToken}` },
    });
    expect(approved.status).toBe(200);
    await expect(page.getByRole("button", { name: "Open menu" }).or(page.getByText("Workspaces").first())).toBeVisible();
    await use(page);
  },
});

export { expect };
