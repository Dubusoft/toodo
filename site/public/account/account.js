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
/** How often the page checks whether the machine came online while it shows the install command. */
const SETUP_CHECK_MS = 5000;
let link = null;
let setupCheck = null;
const query = new URLSearchParams(location.search);
const refusal = refusals[query.get("error")] ?? "";
if (query.has("error")) history.replaceState(null, "", location.pathname + (validCode ? `?code=${deviceCode}` : ""));
let account = null;
let providers = [];
/**
 * Set while the browser came to delete its account (`/account/#delete` or `?mode=delete`, the link the privacy page and
 * the app's Settings > Account section gives): the sign-in it may need first lands on `/account/` without either, so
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
  detail.textContent = [machine.primary && "Opens when you sign in", machine.hostId && `host ${machine.hostId}`]
    .filter(Boolean).join(" · ");
  label.append(name, detail);
  item.append(label);
  const actions = document.createElement("span");
  actions.className = "machine-actions";
  if (!machine.primary) {
    const primary = Object.assign(document.createElement("button"), { type: "button", className: "btn btn--ghost", textContent: "Open when I sign in" });
    primary.addEventListener("click", () => void run(async () => {
      await api(`/account/machines/${machine.id}/primary`, "POST");
      await load();
      notice(`Signing in here opens ${machine.name} once remote access is turned on there again.`);
    }));
    actions.append(primary);
  }
  const remove = Object.assign(document.createElement("button"), { type: "button", className: "btn btn--ghost danger", textContent: "Remove" });
  remove.addEventListener("click", () => void run(async () => {
    await api(`/account/machines/${machine.id}`, "DELETE");
    await load();
    notice(`${machine.name} was signed out of this account.`);
  }));
  actions.append(remove);
  item.append(actions);
  return item;
}

function show() {
  element("authentication").hidden = Boolean(account);
  element("account").hidden = !account;
  const arrivedToDelete = Boolean(account) && sessionStorage.getItem(DELETE_INTENT) === "1";
  if (arrivedToDelete) {
    sessionStorage.removeItem(DELETE_INTENT);
    deleteRequested = true;
  }
  element("delete").hidden = !account || !deleteRequested;
  notice(refusal, Boolean(refusal));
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
    element("machine").textContent = remote.machine ?? "No machine connected";
    element("machines").replaceChildren(...remote.machines.map(machineItem));
  }
  element("methods").replaceChildren(...["google", "apple"].map(methodItem).filter(Boolean));
  const host = remote?.online ? remote.machines.find(machine => machine.primary)?.hostId : null;
  element("open-link").hidden = !host;
  if (host) element("open-link").href = `/api/v1/account/open?host=${host}`;
  showSetup(remote);
  if (arrivedToDelete) element("delete").scrollIntoView();
}

// The one command that brings the account's machine online, shown until it answers: it installs Toodo where it is
// missing and links the machine to this account with a link code.
function showSetup(remote) {
  const setup = element("setup");
  setup.hidden = !account || Boolean(remote?.online);
  clearTimeout(setupCheck);
  if (setup.hidden) return;
  element("setup-title").textContent = remote?.machine ? "Bring your machine online" : "Connect your machine";
  element("setup-intro").textContent = remote?.machine
    ? `${remote.machine} is linked, but it is not reachable through the relay. Check that Toodo is running there, then run this command on it again.`
    : "No machine is linked to this account yet. One command installs Toodo and links it.";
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
  notice(refusal, Boolean(refusal));
}

// Reads the account again while the command is shown, so the page notices the machine coming online.
async function checkSetup() {
  try {
    ({ account, providers } = await api("/account/session"));
  } catch {
    setupCheck = setTimeout(() => void checkSetup(), SETUP_CHECK_MS);
    return;
  }
  if (account?.remote?.online) {
    show();
    notice("Your machine is online. Open your Toodo, or sign in to this account on any device.");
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
  // The app's open link a sign-in was to go back to (the Worker checks it again): a browser already signed in goes on
  // to it now, so the app is opened instead of this page.
  const next = query.get("next");
  if (account && !refusal && next?.startsWith("/api/v1/account/open?")) {
    location.replace(next);
    return;
  }
  show();
}

element("logout").addEventListener("click", () => void run(async () => {
  await api("/account/logout", "POST");
  account = null;
  show();
}));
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
