// The header's account area: Sign in and Sign up for a visitor, Sign out and Open Toodo once it is signed in.
// Open Toodo opens the installed Toodo app and falls back to the web app: phones follow the https link, which Android App
// Links and iOS universal links hand to the app when it is installed, and a desktop browser tries the app's toodo:// link first.
const nav = document.getElementById("account-nav");

function isMobile() {
  return /Android|iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

// The browser hands the toodo:// link to the app or asks whether to open it: the page loses focus or visibility. A page
// that keeps focus has no app, so it opens the web app instead.
function openToodo(event) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  let handedOff = false;
  const onHandoff = () => { handedOff = true; };
  window.addEventListener("blur", onHandoff, { once: true });
  document.addEventListener("visibilitychange", onHandoff, { once: true });
  setTimeout(() => {
    window.removeEventListener("blur", onHandoff);
    document.removeEventListener("visibilitychange", onHandoff);
    if (!handedOff && document.hasFocus()) location.assign("/api/v1/account/open");
  }, 1500);
  location.assign("/api/v1/account/open?native=1");
}

function signedIn() {
  const signOut = Object.assign(document.createElement("button"), {
    type: "button", className: "btn btn--ghost btn--sm", textContent: "Sign out",
  });
  signOut.addEventListener("click", async () => {
    signOut.disabled = true;
    try {
      const response = await fetch("/api/v1/account/logout", { method: "POST", signal: AbortSignal.timeout(15_000) });
      if (response.ok) {
        location.replace("/");
        return;
      }
      console.warn(`Toodo: signing out failed (HTTP ${response.status}).`);
    } catch (error) {
      console.warn(`Toodo: signing out failed (${error.message}).`);
    }
    signOut.disabled = false;
  });
  // The plain link answers with where a sign-in lands: the account's own Toodo while it is online, else the account page.
  // It stays the href so a new tab, a modified click, and a browser without JS use it; a desktop click goes through openToodo.
  const open = Object.assign(document.createElement("a"), {
    href: "/api/v1/account/open", className: "btn btn--primary btn--sm", textContent: "Open Toodo",
  });
  if (!isMobile()) open.addEventListener("click", openToodo);
  return [signOut, open];
}

async function load() {
  const response = await fetch("/api/v1/account/session", { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`session check answered ${response.status}`);
  const { account } = await response.json();
  if (account) nav.replaceChildren(...signedIn());
}

load().catch(error => console.warn(`Toodo: the header shows Sign in because the session check failed (${error.message}).`));
