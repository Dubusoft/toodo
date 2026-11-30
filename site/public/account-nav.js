// The header's account area: Sign in and Sign up for a visitor, the account's menu once it is signed in.
const nav = document.getElementById("account-nav");

function link(href, text) {
  return Object.assign(document.createElement("a"), { href, textContent: text, role: "menuitem" });
}

function menu(account) {
  const handle = account.handles[0];
  const identity = account.identities[0];
  const label = handle?.handle ?? identity?.name ?? identity?.email ?? "Account";
  const details = Object.assign(document.createElement("details"), { className: "account-menu" });
  const summary = Object.assign(document.createElement("summary"), { className: "btn btn--ghost btn--sm" });
  summary.setAttribute("aria-label", `Account menu for ${label}`);
  const initial = Object.assign(document.createElement("span"), { className: "account-initial", textContent: label[0].toUpperCase() });
  initial.setAttribute("aria-hidden", "true");
  summary.append(initial, Object.assign(document.createElement("span"), { className: "account-label", textContent: label }));
  const list = Object.assign(document.createElement("div"), { className: "account-menu-list" });
  list.setAttribute("role", "menu");
  // A machine that does not answer would open a dead link, so the menu offers the steps that bring it online instead.
  const host = handle?.online ? handle.machines.find(machine => machine.primary)?.hostId : null;
  if (host) list.append(link(`https://app.toodo.dev/#host=${host}`, "Open your Toodo"));
  else list.append(link("/account/#setup", "Set up remote access"));
  list.append(link("/account/", "Account"));
  const signOut = Object.assign(document.createElement("button"), { type: "button", textContent: "Sign out", role: "menuitem" });
  signOut.addEventListener("click", async () => {
    signOut.disabled = true;
    const response = await fetch("/api/v1/account/logout", { method: "POST", signal: AbortSignal.timeout(15_000) });
    if (response.ok) location.replace("/?home");
    else signOut.disabled = false;
  });
  list.append(signOut);
  details.append(summary, list);
  document.addEventListener("click", event => {
    if (!details.contains(event.target)) details.open = false;
  });
  details.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    details.open = false;
    summary.focus();
  });
  return details;
}

async function load() {
  const response = await fetch("/api/v1/account/session", { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`session check answered ${response.status}`);
  const { account } = await response.json();
  if (account) nav.replaceChildren(menu(account));
}

load().catch(error => console.warn(`Toodo: the header shows Sign in because the session check failed (${error.message}).`));
