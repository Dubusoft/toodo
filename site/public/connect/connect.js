import { api, canonical, deviceCode, element, notice, run, ServiceError, validCode } from "/remote-access.js";

function showHandle(handle) {
  element("address").textContent = handle
    ? `Once approved, this machine signs in as ${handle.handle} and answers through the relay.`
    : "Approving gives your account its handle, and this machine then answers through the relay.";
  element("replacement").hidden = !handle?.machine;
}

async function load() {
  let account;
  try {
    account = await api("/account");
  } catch (error) {
    if (!(error instanceof ServiceError) || error.status !== 401) throw error;
    const link = new URL("/account/", location.origin);
    link.searchParams.set("code", deviceCode);
    element("signin-link").href = link.href;
    element("signin").hidden = false;
    notice();
    return;
  }
  try {
    const request = await api(`/connect/${deviceCode}`);
    element("code").textContent = deviceCode;
    element("machine").textContent = request.machine;
    const expiry = new Date(request.expiresAt * 1000);
    element("expiry").dateTime = expiry.toISOString();
    element("expiry").textContent = expiry.toLocaleTimeString(document.documentElement.lang, { timeStyle: "short" });
    showHandle(account.handles[0]);
    element("review").hidden = false;
    notice();
  } catch (error) {
    if (!(error instanceof ServiceError) || error.status !== 404) throw error;
    element("lookup").hidden = false;
    notice("This request was used or expired. Enter a new code from your machine.", true);
  }
}

element("approve-button").addEventListener("click", () => void run(async () => {
  await api("/connect/approve", "POST", { userCode: deviceCode });
  element("review").hidden = true;
  notice("Machine approved. Toodo on that machine picks this up by itself and shows its link once it is online.");
}));
element("approve").addEventListener("submit", event => event.preventDefault());
element("deny").addEventListener("click", () => void run(async () => {
  await api("/connect/deny", "POST", { userCode: deviceCode });
  element("review").hidden = true;
  notice("Request denied. This machine was not connected.");
}));
element("retry").addEventListener("click", () => void run(load, { retry: true }));
if (canonical()) {
  if (validCode) void run(load, { retry: true });
  else {
    element("lookup").hidden = false;
    if (deviceCode) notice("Enter the code shown on your machine in XXXX-XXXX format.", true);
  }
}
