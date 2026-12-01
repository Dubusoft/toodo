import { api, canonical, deviceCode, element, notice, run, ServiceError, validCode } from "/remote-access.js";

/** How often the page checks whether the machine it approved came online. */
const ONLINE_CHECK_MS = 3000;
/** How long after the request would have expired the page keeps checking: the machine uplinks after it takes its token. */
const ONLINE_GRACE_MS = 5 * 60 * 1000;
let expiresAt = 0;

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
    expiresAt = request.expiresAt;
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

// Opens the approved machine, signed in, once it has uplinked to the relay: its host id shows on the account then.
function openWhenOnline(machineId, until) {
  setTimeout(async () => {
    let hostId = null;
    try {
      const account = await api("/account");
      hostId = account.handles[0]?.machines.find(machine => machine.id === machineId)?.hostId ?? null;
    } catch (error) { // no-excuse-ok: catch (a failed check is retried until the deadline)
      console.warn("connect: checking the approved machine failed", error);
    }
    if (hostId) location.assign(`/api/v1/account/open?host=${encodeURIComponent(hostId)}`);
    else if (Date.now() < until) openWhenOnline(machineId, until);
    else notice("Machine approved, but it has not come online yet. Open it from your account once Toodo runs there.");
  }, ONLINE_CHECK_MS);
}

element("approve-button").addEventListener("click", () => void run(async () => {
  const { machineId } = await api("/connect/approve", "POST", { userCode: deviceCode });
  element("review").hidden = true;
  notice("Machine approved. Toodo opens here as soon as that machine is online.");
  openWhenOnline(machineId, expiresAt * 1000 + ONLINE_GRACE_MS);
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
