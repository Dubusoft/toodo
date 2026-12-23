import { api, canonical, deviceCode, element, notice, run, validCode } from "/remote-access.js";

const connect = new URL("/connect/", location.origin);
if (validCode) connect.searchParams.set("code", deviceCode);
element("connect-link").href = connect.href;
const names = { google: "Google", apple: "Apple" };
const refusals = {
  cancelled: "Sign-in was cancelled.",
  expired: "That sign-in took too long or was already used. Try again.",
  taken: "That account already signs in to another Toodo account, so it was not connected.",
  connected: "This Toodo account already has a sign-in of that kind. Disconnect it first.",
  failed: "Sign-in did not complete. Try again.",
  machine: "That machine is not online for this account. Run the install command on it again.",
};
/**
 * What the page says when the GitHub App's Setup URL (`/api/v1/github/setup`) sends the browser back with `?github=`.
 */
const githubOutcomes = {
  connected: { message: "GitHub connected.", error: false },
  requested: { message: "Your organization must approve the installation. It shows here once an owner approves it.", error: false },
  error: { message: "GitHub could not be connected. Try again.", error: true },
};
/** How often the page checks whether the machine came online while it shows the install command. */
const SETUP_CHECK_MS = 5000;
let link = null;
let setupCheck = null;
const query = new URLSearchParams(location.search);
const refusal = refusals[query.get("error")] ?? "";
const githubOutcome = githubOutcomes[query.get("github")] ?? null;
if (query.has("error") || query.has("github")) {
  history.replaceState(null, "", location.pathname + (validCode ? `?code=${deviceCode}` : ""));
}
/**
 * The notice the page opened with: a sign-in's refusal, or how the GitHub App's setup went. Each redraw says it again,
 * as the "Working…" of the load before it replaced it.
 */
const opening = refusal ? { message: refusal, error: true } : githubOutcome ?? { message: "", error: false };
/**
 * What the page says again once a new install command is ready: the notice it opened with, or a server's disconnect.
 */
let standing = opening;
let account = null;
let providers = [];
/**
 * Set while the browser came to delete its account (`/account/#delete` or `?mode=delete`, the link the privacy page and
 * the app's Settings > Account & devices section gives): the sign-in it may need first lands on `/account/` without either, so
 * the flag carries the intent through it. Only such a visit shows the delete section, and the signed-in page scrolls to
 * it once.
 */
const DELETE_INTENT = "toodo.account.delete";
/** Whether this page shows the delete section: set once a signed-in visit carries the delete intent. */
let deleteRequested = false;
if (location.hash === "#delete" || query.get("mode") === "delete") sessionStorage.setItem(DELETE_INTENT, "1");

function showSignIn() {
  const signup = query.get("mode") === "signup";
  const deleting = !signup && sessionStorage.getItem(DELETE_INTENT) === "1";
  element("title").textContent = signup ? "Create your Toodo account" : deleting ? "Sign in to delete your account" : "Sign in to Toodo";
  element("lede").textContent = signup
    ? "Sign up with your Google or Apple account. Toodo keeps no password."
    : deleting
      ? "Sign in with the account you want to delete. You confirm the deletion after signing in."
      : "Sign in to manage the machines you reach through remote access.";
  element("auth-title").textContent = signup ? "Sign up" : "Sign in";
  element("auth-help").textContent = signup
    ? "Your first sign-in creates the account. Each Google or Apple account makes its own Toodo account."
    : "Use the Google or Apple account you signed up with.";
  element("switch-text").textContent = signup ? "Already have an account?" : "New to Toodo?";
  const other = new URL(location.href);
  other.searchParams.set("mode", signup ? "signin" : "signup");
  element("auth-switch").href = other.pathname + other.search;
  element("auth-switch").textContent = signup ? "Sign in" : "Create an account";
  for (const form of document.querySelectorAll("#authentication form[data-provider]")) {
    form.hidden = !providers.includes(form.dataset.provider);
    form.elements.code.value = validCode ? deviceCode : "";
    // The desktop app's open link (`/api/v1/account/open?...&native=1`), which the sign-in goes back to; the Worker
    // ignores anything else.
    form.elements.next.value = query.get("next") ?? "";
  }
  // With no provider to sign in with, only the unavailable line shows.
  element("auth-help").hidden = providers.length === 0;
  document.querySelector("#authentication .provider-buttons").hidden = providers.length === 0;
  element("no-providers").hidden = providers.length > 0;
}

function methodItem(provider) {
  const item = document.createElement("li");
  const identity = account.identities.find(entry => entry.provider === provider);
  const label = document.createElement("span");
  label.textContent = identity ? `${names[provider]}${identity.email ? ` · ${identity.email}` : ""}` : names[provider];
  item.append(label);
  if (identity) {
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn btn--ghost";
    remove.textContent = "Disconnect";
    remove.disabled = account.identities.length < 2;
    remove.title = remove.disabled ? "Connect another sign-in method before you disconnect this one." : "";
    remove.addEventListener("click", () => void run(async () => {
      await api(`/account/identities/${provider}`, "DELETE");
      await load();
      notice(`${names[provider]} disconnected.`);
    }));
    item.append(remove);
  } else if (providers.includes(provider)) {
    const form = document.createElement("form");
    form.method = "post";
    form.action = `/api/v1/auth/${provider}`;
    const intent = Object.assign(document.createElement("input"), { type: "hidden", name: "intent", value: "link" });
    const button = Object.assign(document.createElement("button"), { className: "btn btn--ghost", textContent: "Connect" });
    form.append(intent, button);
    item.append(form);
  } else {
    return null;
  }
  return item;
}

function machineItem(machine) {
  const item = document.createElement("li");
  const label = document.createElement("span");
  const name = document.createElement("strong");
  name.textContent = machine.name;
  const detail = document.createElement("small");
  detail.className = "machine-detail";
  detail.textContent = [machine.primary ? "Server · opens when you sign in" : "Dori runner", machine.hostId && `host ${machine.hostId}`]
    .filter(Boolean).join(" · ");
  label.append(name, detail);
  item.append(label);
  const actions = document.createElement("span");
  actions.className = "machine-actions";
  const remove = Object.assign(document.createElement("button"), {
    type: "button", className: "btn btn--ghost danger", textContent: machine.primary ? "Disconnect server" : "Remove",
  });
  remove.addEventListener("click", () => {
    if (machine.primary && !confirm(`Disconnect ${machine.name} from this account? Signing in will no longer open it. `
      + "Its tasks and data stay on that machine, and you can connect it again later. "
      + "Then install or connect the server you want to use.")) return;
    void run(async () => {
      await api(`/account/machines/${machine.id}`, "DELETE");
      if (machine.primary) {
        standing = { message: `${machine.name} was disconnected. Its tasks and data stay on that machine. Install or connect your new server above.`, error: false };
      }
      await load();
      notice(machine.primary ? standing.message : `${machine.name} was signed out of this account.`);
    });
  });
  actions.append(remove);
  item.append(actions);
  return item;
}

/** The repositories a GitHub App installation reaches, in one line: the first three by name, then how many more. */
function repositoriesLine({ repositorySelection, repositories, repositoryCount }) {
  if (repositorySelection === "all") return "All repositories";
  // GitHub could not be asked, or did not list them.
  if (repositorySelection === null || repositories === null || repositoryCount === null) return "Repositories unavailable";
  if (repositoryCount === 0) return "No repositories";
  const names = repositories.slice(0, 3).join(", ");
  const more = repositoryCount - Math.min(repositories.length, 3);
  const count = `${repositoryCount} ${repositoryCount === 1 ? "repository" : "repositories"}`;
  return `${count}: ${names}${more > 0 ? ` and ${more} more` : ""}`;
}

// An installation is changed or uninstalled on GitHub; disconnecting it here only stops its events from reaching the
// account's server.
function installationItem(installation) {
  const item = document.createElement("li");
  const label = document.createElement("span");
  const name = document.createElement("strong");
  name.textContent = installation.account;
  const detail = document.createElement("small");
  detail.className = "machine-detail";
  detail.textContent = repositoriesLine(installation);
  label.append(name, detail);
  const actions = document.createElement("span");
  actions.className = "machine-actions";
  const manage = Object.assign(document.createElement("a"), {
    className: "btn btn--ghost", href: installation.manageUrl, target: "_blank", rel: "noopener",
    textContent: "Manage on GitHub",
  });
  const remove = Object.assign(document.createElement("button"), {
    type: "button", className: "btn btn--ghost danger", textContent: "Disconnect",
  });
  remove.addEventListener("click", () => {
    if (!confirm(`Disconnect ${installation.account} from this Toodo account? Its events stop reaching your server. `
      + "The App stays installed on GitHub until you uninstall it there.")) return;
    void run(async () => {
      await api(`/account/github/installations/${installation.installationId}`, "DELETE");
      await loadGitHub();
      notice(`${installation.account} disconnected.`);
    });
  });
  actions.append(manage, remove);
  item.append(label, actions);
  return item;
}

/**
 * Shows the GitHub App installations bound to the account in the GitHub card. It runs beside the rest of the page, not
 * through `run()`, so a slow or failing answer holds up nothing else and leaves the page's notice alone.
 */
async function loadGitHub() {
  const status = element("github-status");
  const install = element("github-connect");
  let installUrl;
  let installations;
  try {
    ({ installUrl, installations } = await api("/account/github"));
  } catch (error) {
    element("github-list").hidden = true;
    install.hidden = true;
    status.hidden = false;
    status.textContent = `GitHub status could not be loaded: ${error.message}`;
    return;
  }
  const connected = installations.length > 0;
  element("github-installations").replaceChildren(...installations.map(installationItem));
  element("github-list").hidden = !connected;
  status.hidden = connected && Boolean(installUrl);
  status.textContent = installUrl ? "Not connected." : "Connecting GitHub is unavailable right now.";
  install.hidden = !installUrl;
  if (!installUrl) return;
  install.href = installUrl;
  install.className = `btn ${connected ? "btn--ghost" : "btn--primary"}`;
  install.textContent = connected ? "Connect another account" : "Connect GitHub";
}

// The app's own sign-in (`choose=1`, which the Worker adds to its open link) while this browser is still signed in, as
// after logging out of the app: instead of going on to `next` at once the page asks whether to continue as this account
// or to sign in with another one, with a button per enabled provider that signs out and starts that provider's sign-in.
function showChooser() {
  for (const id of ["authentication", "account", "github", "setup", "delete"]) element(id).hidden = true;
  element("chooser").hidden = false;
  element("title").textContent = "Continue to Toodo";
  element("lede").textContent = "Choose the account the app signs in with.";
  const first = account.identities[0];
  element("chooser-account").textContent = first
    ? `Signed in with ${names[first.provider]}${first.email ? ` as ${first.email}` : ""}.`
    : "Signed in.";
  element("choose-continue").textContent = `Continue as ${first?.email ?? (first ? `your ${names[first.provider]} account` : "this account")}`;
  const others = ["google", "apple"].filter(provider => providers.includes(provider)).map(provider => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn--ghost";
    button.textContent = `Use a different ${names[provider]} account`;
    button.addEventListener("click", () => void switchAccount(provider));
    return button;
  });
  element("choose-actions").replaceChildren(element("choose-continue"), ...others);
  notice();
}

/**
 * Signs this browser out and goes straight to `provider`'s sign-in with the same `next`, so the provider asks which
 * account to use and the sign-in still ends in the app. The sign-in card stays visible as the fallback if the form's
 * submission is stopped. A failed logout leaves the chooser with `run`'s notice.
 */
async function switchAccount(provider) {
  let signedOut = false;
  await run(async () => {
    await api("/account/logout", "POST");
    account = null;
    signedOut = true;
  });
  if (!signedOut) return;
  query.delete("choose");
  history.replaceState(null, "", `${location.pathname}?${query}`);
  show();
  document.querySelector(`#authentication form[data-provider="${provider}"]`).requestSubmit();
}

function show() {
  element("chooser").hidden = true;
  element("authentication").hidden = Boolean(account);
  element("account").hidden = !account;
  element("github").hidden = !account;
  const arrivedToDelete = Boolean(account) && sessionStorage.getItem(DELETE_INTENT) === "1";
  if (arrivedToDelete) {
    sessionStorage.removeItem(DELETE_INTENT);
    deleteRequested = true;
  }
  element("delete").hidden = !account || !deleteRequested;
  notice(opening.message, opening.error);
  if (!account) {
    clearTimeout(setupCheck);
    showSignIn();
    return;
  }
  element("title").textContent = "Your account";
  element("lede").textContent = "Manage the machines your account reaches through remote access.";
  const remote = account.remote;
  const first = account.identities[0];
  element("signed-in").textContent = first
    ? `Signed in with ${names[first.provider]}${first.email ? ` as ${first.email}` : ""}.`
    : "Signed in.";
  element("remote-details").hidden = !remote;
  if (remote) {
    element("state").textContent = remote.status === "suspended" ? "Suspended" : remote.enabled ? "Remote access on" : "Remote access off";
    element("machine").textContent = remote.machine ?? "No server connected";
    element("machines").replaceChildren(...remote.machines.map(machineItem));
  }
  element("methods").replaceChildren(...["google", "apple"].map(methodItem).filter(Boolean));
  const host = remote?.online ? remote.machines.find(machine => machine.primary)?.hostId : null;
  element("open-link").hidden = !host;
  if (host) element("open-link").href = `/api/v1/account/open?host=${host}`;
  // A server that is linked but not reachable is brought back where it runs: the install command would link another
  // server, which the account refuses while it has one.
  const offline = Boolean(remote?.machine) && !remote.online;
  element("server-offline").hidden = !offline;
  if (offline) {
    element("server-offline").textContent = `${remote.machine} is your server, but it is not reachable through the relay. `
      + "Check that Toodo is running there. To use another server instead, disconnect this one first.";
  }
  showSetup(remote);
  if (arrivedToDelete) element("delete").scrollIntoView();
  else if (location.hash === "#server") element("account").scrollIntoView();
}

// The one command that connects the account's server, shown while the account has none: it installs Toodo where it is
// missing and links the machine to this account with a link code.
function showSetup(remote) {
  const setup = element("setup");
  setup.hidden = !account || Boolean(remote?.machine);
  clearTimeout(setupCheck);
  if (setup.hidden) return;
  element("setup-title").textContent = "Connect your server";
  element("setup-intro").textContent = "No server is connected to this account. One command installs Toodo and connects it as your server. "
    + "A server you disconnected keeps its tasks and data: run the command there to connect it again.";
  if (!link || link.expiresAt <= Date.now() / 1000) void run(newLink);
  setupCheck = setTimeout(() => void checkSetup(), SETUP_CHECK_MS);
  if (location.hash === "#setup") setup.scrollIntoView();
}

async function newLink() {
  link = await api("/account/link-code", "POST");
  element("install-command").textContent = `curl -fsSL ${location.origin}/install.sh | bash -s -- --link ${link.linkCode}`;
  // `irm | iex` passes no parameters, so the Windows command runs install.ps1 as a script block to hand it the code.
  element("install-command-windows").textContent = `& ([scriptblock]::Create((irm ${location.origin}/install.ps1))) -Link ${link.linkCode}`;
  element("install-expiry").textContent = `The command works once, until ${new Date(link.expiresAt * 1000).toLocaleTimeString(document.documentElement.lang, { hour: "numeric", minute: "2-digit" })}.`;
  notice(standing.message, standing.error);
}

// Reads the account again while the command is shown, so the page notices the server being connected.
async function checkSetup() {
  try {
    ({ account, providers } = await api("/account/session"));
  } catch {
    setupCheck = setTimeout(() => void checkSetup(), SETUP_CHECK_MS);
    return;
  }
  if (account?.remote?.machine) {
    show();
    notice(account.remote.online
      ? "Your server is online. Open your Toodo, or sign in to this account on any device."
      : "Your server is connected. It opens here once Toodo has turned on remote access there.");
  } else if (account) {
    showSetup(account.remote);
  } else {
    show();
  }
}

async function load() {
  ({ account, providers } = await api("/account/session"));
  // A device code comes with the hosted setup of a fresh server. A browser that signs in here takes it to the approval
  // page through the sign-in, and one already signed in goes there now instead of to the account.
  if (account && validCode && !refusal) {
    location.replace(connect.href);
    return;
  }
  // The GitHub App's Setup URL a sign-in was to go back to: a browser already signed in goes on to it now, to bind the
  // installation. The app's open link (the Worker checks both again) opens the app instead of this page, unless the app
  // asked to choose the account first.
  const next = query.get("next");
  if (account && !refusal && next?.startsWith("/api/v1/github/setup?")) {
    location.replace(next);
    return;
  }
  if (account && !refusal && next?.startsWith("/api/v1/account/open?")) {
    if (query.get("choose") === "1") showChooser();
    else location.replace(next);
    return;
  }
  show();
  if (account) void loadGitHub();
}

element("logout").addEventListener("click", () => void run(async () => {
  await api("/account/logout", "POST");
  account = null;
  show();
}));
element("choose-continue").addEventListener("click", () => location.replace(query.get("next")));
element("delete-account").addEventListener("click", () => {
  if (!confirm("Delete your Toodo account? Your sign-ins and handle are deleted and every linked machine is signed out. This cannot be undone.")) return;
  void run(async () => {
    await api("/account", "DELETE");
    account = null;
    show();
    notice("Your account was deleted.");
  });
});
// The install command's system tabs; a Windows browser starts on the Windows one.
const systemTabs = [...element("setup").querySelectorAll("[role=tab]")];
function selectSystem(tab) {
  for (const other of systemTabs) {
    const on = other === tab;
    other.setAttribute("aria-selected", String(on));
    other.tabIndex = on ? 0 : -1;
    element(other.getAttribute("aria-controls")).hidden = !on;
  }
}
if (/Windows/.test(navigator.userAgent)) selectSystem(element("tab-windows"));
element("setup").addEventListener("keydown", event => {
  const index = systemTabs.indexOf(document.activeElement);
  if (index < 0 || (event.key !== "ArrowRight" && event.key !== "ArrowLeft")) return;
  const next = systemTabs[(index + (event.key === "ArrowRight" ? 1 : systemTabs.length - 1)) % systemTabs.length];
  selectSystem(next);
  next.focus();
});
element("setup").addEventListener("click", async event => {
  const tab = event.target.closest("[role=tab]");
  if (tab) {
    selectSystem(tab);
    return;
  }
  const button = event.target.closest("[data-copy-target]");
  if (!button) return;
  const source = element(button.dataset.copyTarget);
  const text = [...source.childNodes].filter(node => !node.classList?.contains("p")).map(node => node.textContent).join("").trim();
  try {
    await navigator.clipboard.writeText(text);
    button.dataset.state = "copied";
    setTimeout(() => { delete button.dataset.state; }, 2000);
  } catch {
    getSelection().selectAllChildren(source);
    notice("Could not copy. The command is selected; press Ctrl+C or Command+C to copy it.", true);
  }
});
element("new-link").addEventListener("click", () => void run(newLink));
element("retry").addEventListener("click", () => void run(load, { retry: true }));
if (canonical()) void run(load, { retry: true });
