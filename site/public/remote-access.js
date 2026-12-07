export const element = id => document.getElementById(id);
export const deviceCode = (new URLSearchParams(location.search).get("code") ?? "").trim().toUpperCase();
export const validCode = /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/.test(deviceCode);

export function canonical() {
  if (location.hostname !== "www.toodo.dev") return true;
  const url = new URL(location.href);
  url.hostname = "toodo.dev";
  location.replace(url);
  return false;
}

export class ServiceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function api(route, method = "GET", input) {
  const response = await fetch(`/api/v1${route}`, {
    method,
    signal: AbortSignal.timeout(30_000),
    ...(input === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) }),
  });
  const data = await response.json();
  if (!response.ok) throw new ServiceError(response.status, data.message);
  return data;
}

export function notice(message = "", error = false) {
  const output = element("status");
  output.textContent = message;
  output.toggleAttribute("data-error", error);
}

export async function run(action, { retry = false } = {}) {
  const controls = Array.from(document.querySelectorAll("button:not(:disabled), input:not(:disabled), select:not(:disabled)"));
  controls.forEach(control => { control.disabled = true; });
  element("retry").hidden = true;
  notice("Working…");
  try {
    await action();
  } catch (error) {
    const message = error instanceof ServiceError ? error.message :
      navigator.onLine ? "No response from the service. Try again." : "You’re offline. Reconnect and try again.";
    notice(message, true);
    element("retry").hidden = !retry;
  } finally {
    controls.forEach(control => { control.disabled = false; });
  }
}
