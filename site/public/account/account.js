import { api, canonical, deviceCode, element, notice, run, ServiceError, validCode } from "/remote-access.js";

const auth = element("auth-form");
const reserve = element("reserve");
const dialog = element("release-dialog");
const connect = new URL("/connect/", location.origin);
if (validCode) connect.searchParams.set("code", deviceCode);
element("connect-link").href = connect.href;
let signup = false;
let handle = null;

function show(data) {
  element("authentication").hidden = Boolean(data);
  element("account").hidden = !data;
  notice();
  if (!data) return;
  handle = data.handles[0] ?? null;
  element("email").textContent = data.email;
  reserve.hidden = Boolean(handle);
  element("handle-details").hidden = !handle;
  if (handle) {
    element("hostname").textContent = handle.hostname;
    element("state").textContent = handle.status === "suspended" ? "Suspended" : handle.enabled ? "Remote access on" : "Remote access off";
    element("machine").textContent = handle.machine ?? "No machine connected";
  }
}

async function load() {
  try {
    show(await api("/account"));
  } catch (error) {
    if (!(error instanceof ServiceError) || error.status !== 401) throw error;
    show(null);
  }
}

element("auth-switch").addEventListener("click", () => {
  signup = !signup;
  element("auth-title").textContent = signup ? "Create an account" : "Sign in with email";
  element("auth-submit").textContent = signup ? "Create account" : "Sign in";
  element("auth-switch").textContent = signup ? "Sign in instead" : "Create account instead";
  auth.elements.password.autocomplete = signup ? "new-password" : "current-password";
  auth.elements.password.minLength = signup ? 10 : 1;
  element("password-help").hidden = !signup;
  notice();
});

auth.addEventListener("submit", event => {
  event.preventDefault();
  const credentials = Object.fromEntries(new FormData(auth));
  void run(async () => {
    await api(signup ? "/account/signup" : "/account/login", "POST", credentials);
    auth.reset();
    if (validCode) location.assign(connect);
    else show(await api("/account"));
  });
});

reserve.addEventListener("submit", event => {
  event.preventDefault();
  const input = Object.fromEntries(new FormData(reserve));
  void run(async () => {
    const saved = await api("/handles", "POST", input);
    show({ email: element("email").textContent, handles: [{ ...saved, machine: null }] });
    reserve.reset();
  });
});

element("release").addEventListener("click", () => {
  dialog.returnValue = "";
  dialog.showModal();
});
dialog.addEventListener("close", () => {
  if (dialog.returnValue !== "release" || !handle) return;
  void run(async () => {
    await api(`/handles/${encodeURIComponent(handle.handle)}`, "DELETE");
    show({ email: element("email").textContent, handles: [] });
    notice("Handle released. The address is quarantined for 30 days.");
  });
});
element("logout").addEventListener("click", () => void run(async () => {
  await api("/account/logout", "POST");
  show(null);
}));
element("retry").addEventListener("click", () => void run(load, { retry: true }));
if (canonical()) void run(load, { retry: true });
