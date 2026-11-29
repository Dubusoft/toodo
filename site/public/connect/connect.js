import { api, canonical, deviceCode, element, notice, run, ServiceError, validCode } from "/remote-access.js";

const form = element("approve");

function showHandle(handle) {
  element("choose").hidden = !handle;
  element("reserve").hidden = Boolean(handle);
  element("handle-help").hidden = Boolean(handle);
  form.elements.newHandle.required = !handle;
  form.elements.handle.replaceChildren();
  if (handle) {
    form.elements.handle.append(new Option(handle.hostname, handle.handle));
  }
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

element("approve-button").addEventListener("click", () => {
  if (!form.reportValidity()) return;
  const existing = form.elements.handle.value;
  const name = form.elements.newHandle.value;
  void run(async () => {
    const reserved = existing ? null : await api("/handles", "POST", { handle: name });
    if (reserved) showHandle(reserved);
    const handle = reserved?.handle ?? existing;
    await api("/connect/approve", "POST", { userCode: deviceCode, handle });
    element("review").hidden = true;
    notice("Machine approved. Return to Toodo to turn on remote access.");
  });
});
form.addEventListener("submit", event => event.preventDefault());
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
