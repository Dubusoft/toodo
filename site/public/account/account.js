import { api, canonical, deviceCode, element, notice, run, validCode } from "/remote-access.js";

const dialog = element("release-dialog");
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
};
const query = new URLSearchParams(location.search);
const refusal = refusals[query.get("error")] ?? "";
if (query.has("error")) history.replaceState(null, "", location.pathname + (validCode ? `?code=${deviceCode}` : ""));
let account = null;
let providers = [];

function showSignIn() {
  const signup = query.get("mode") === "signup";
  element("title").textContent = signup ? "Create your Toodo account" : "Sign in to Toodo";
  element("lede").textContent = signup
    ? "Sign up with your Google or Apple account. Toodo keeps no password."
    : "Sign in to manage the public address your machine uses for remote access.";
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
  }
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

function machineItem(handle, machine) {
  const item = document.createElement("li");
  const label = document.createElement("span");
  const name = document.createElement("strong");
  name.textContent = machine.name;
  const detail = document.createElement("small");
  detail.className = "machine-detail";
  detail.textContent = [machine.primary ? `Serves ${handle.hostname}` : "Relay only", machine.hostId && `host ${machine.hostId}`]
    .filter(Boolean).join(" · ");
  label.append(name, detail);
  item.append(label);
  const actions = document.createElement("span");
  actions.className = "machine-actions";
  if (!machine.primary) {
    const primary = Object.assign(document.createElement("button"), { type: "button", className: "btn btn--ghost", textContent: "Serve address here" });
    primary.addEventListener("click", () => void run(async () => {
      await api(`/account/machines/${machine.id}/primary`, "POST");
      await load();
      notice(`${machine.name} serves ${handle.hostname} once remote access is turned on there again.`);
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
  notice(refusal, Boolean(refusal));
  if (!account) {
    showSignIn();
    return;
  }
  element("title").textContent = "Your account";
  element("lede").textContent = "Manage the public address your machine uses for remote access.";
  const handle = account.handles[0] ?? null;
  const first = account.identities[0];
  element("signed-in").textContent = first
    ? `Signed in with ${names[first.provider]}${first.email ? ` as ${first.email}` : ""}.`
    : "Signed in.";
  element("no-handle").hidden = Boolean(handle);
  element("handle-details").hidden = !handle;
  if (handle) {
    element("hostname").textContent = handle.hostname;
    element("state").textContent = handle.status === "suspended" ? "Suspended" : handle.enabled ? "Remote access on" : "Remote access off";
    element("machine").textContent = handle.machine ?? "No machine connected";
    element("machines").replaceChildren(...handle.machines.map(machine => machineItem(handle, machine)));
  }
  element("methods").replaceChildren(...["google", "apple"].map(methodItem).filter(Boolean));
  showSetup(handle);
}

// The steps that bring the handle online, shown until it answers: install, turn remote access on, approve.
function showSetup(handle) {
  const setup = element("setup");
  setup.hidden = !account || Boolean(handle?.online);
  if (setup.hidden) return;
  element("setup-title").textContent = handle?.machine ? "Bring your machine online" : "Connect your machine";
  element("setup-intro").textContent = !handle
    ? "No machine is connected yet. These steps connect one; approving it gives your account its address."
    : handle.machine
      ? `${handle.machine} is connected, but ${handle.hostname} is not answering. Check that Toodo is running there and that remote access is on (step 2).`
      : `No machine is connected yet, so ${handle.hostname} does not answer. These steps bring it online.`;
  element("setup-address").textContent = handle?.hostname ?? "your handle's address";
  if (location.hash === "#setup") setup.scrollIntoView();
}

async function load() {
  ({ account, providers } = await api("/account/session"));
  show();
}

element("release").addEventListener("click", () => {
  dialog.returnValue = "";
  dialog.showModal();
});
dialog.addEventListener("close", () => {
  const handle = account?.handles[0];
  if (dialog.returnValue !== "release" || !handle) return;
  void run(async () => {
    await api(`/handles/${encodeURIComponent(handle.handle)}`, "DELETE");
    account = { ...account, handles: [] };
    show();
    notice("Handle released. The address is quarantined for 30 days. Approving a machine assigns a new one.");
  });
});
element("logout").addEventListener("click", () => void run(async () => {
  await api("/account/logout", "POST");
  account = null;
  show();
}));
element("setup").addEventListener("click", async event => {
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
element("retry").addEventListener("click", () => void run(load, { retry: true }));
if (canonical()) void run(load, { retry: true });
