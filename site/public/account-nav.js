// The header's account area: Sign in and Sign up for a visitor, Sign out and Open Toodo once it is signed in.
const nav = document.getElementById("account-nav");

function signedIn() {
  const signOut = Object.assign(document.createElement("button"), {
    type: "button", className: "btn btn--ghost btn--sm", textContent: "Sign out",
  });
  signOut.addEventListener("click", async () => {
    signOut.disabled = true;
    const response = await fetch("/api/v1/account/logout", { method: "POST", signal: AbortSignal.timeout(15_000) });
    if (response.ok) location.replace("/");
    else signOut.disabled = false;
  });
  // The site answers with where a sign-in lands: the account's own Toodo while it is online, else the account page.
  const open = Object.assign(document.createElement("a"), {
    href: "/api/v1/account/open", className: "btn btn--primary btn--sm", textContent: "Open Toodo",
  });
  return [signOut, open];
}

async function load() {
  const response = await fetch("/api/v1/account/session", { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`session check answered ${response.status}`);
  const { account } = await response.json();
  if (account) nav.replaceChildren(...signedIn());
}

load().catch(error => console.warn(`Toodo: the header shows Sign in because the session check failed (${error.message}).`));
