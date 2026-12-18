// First: the stylesheet declares the cascade-layer order every later stylesheet joins.
import "@/index.css";
import { Theme } from "@astryxdesign/core/theme";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { type ReactNode, useEffect } from "react";
import ReactDOM from "react-dom/client";
import App from "@/App";
import { DemoBanner, exitDemo } from "@/components/demo-banner";
import { ErrorBoundary } from "@/components/error-boundary";
import { UpdateBanner } from "@/components/update-banner";
import { toodoTheme } from "@/lib/astryx-theme";
import { flushChatOutbox } from "@/lib/chat-outbox";
import { useFieldHitAreas } from "@/lib/field-hit-areas";
import { AstryxI18n, I18nProvider } from "@/lib/i18n";
import { queryKeys } from "@/lib/queries";
import { initPanelSizes } from "@/lib/panel-sizes";
import { initTheme, useColorMode } from "@/lib/theme";
import { platform } from "@/platform";
import { watchActivity } from "@/web/activity";
import { checkForNewBuild, watchBuild } from "@/web/build";
import { watchConnection } from "@/web/connection";
import { watchInstallOffer } from "@/web/install";
import { indexedDbStore, pauseQueriesWhileUnreachable, restoreQueries, saveQueries } from "@/web/query-cache";
import { demoMode, followOpenedLinks, needsRelayHost } from "@/web/server";
import { isSignedIn, subscribeToken } from "@/web/session";

initTheme();
initPanelSizes();

// A change waits for no reconnect: while the server is unreachable it fails at once.
const queryClient = new QueryClient({ defaultOptions: { mutations: { networkMode: "always" } } });
const savedQueries = indexedDbStore();

const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);

/** Astryx components follow the same light or dark mode as the `.dark` class. */
function ThemedApp({ children }: { children: ReactNode }) {
  useFieldHitAreas();
  return (
    <Theme theme={toodoTheme} mode={useColorMode()}>
      <AstryxI18n>{children}</AstryxI18n>
    </Theme>
  );
}

let appReadyReported = false;

/**
 * Reports to the native shell, once and only after a first commit, that this bundle rendered: a live-updated bundle
 * that never gets here is rolled back. It sits in `render`, which every start path ends in, so the sign-in screen, the
 * demo, and the offline screen confirm the bundle too.
 */
function AppReady() {
  useEffect(() => {
    if (appReadyReported) return;
    appReadyReported = true;
    platform.appReady().catch((error: unknown) => console.error("Toodo: could not confirm the app bundle", error));
  }, []);
  return null;
}

function render(app: ReactNode) {
  root.render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <I18nProvider>
          <ThemedApp>
            <AppReady />
            {/* Outside the boundary, at the top where the app's page holds no offer of its own: an earlier build that
                fails against a newer server still offers the reload, above its failure notice. */}
            <UpdateBanner />
            {demoMode && <DemoBanner />}
            {/* The whole app failed: its fallback stands alone, clear of the status bar, centred from `md` up. */}
            <ErrorBoundary
              label="Toodo"
              className="mx-4 mt-[calc(1rem+env(safe-area-inset-top))] mb-4 md:mx-auto md:mt-16 md:max-w-xl"
            >
              {app}
            </ErrorBoundary>
          </ThemedApp>
        </I18nProvider>
      </QueryClientProvider>
    </React.StrictMode>,
  );
}

function start() {
  // The app signs in to the server that serves it and follows it.
  // The browser may announce that it can install the app before the app has loaded.
  // A native shell serves the app from its bundle and is not installed from the browser.
  if (platform.kind === "web") watchInstallOffer();
  watchConnection();
  watchActivity();
  pauseQueriesWhileUnreachable();
  watchBuild();
  void Promise.all([
    import("@/components/server-access"),
    import("@/components/offline-screen"),
    import("@/web/event"),
    restoreQueries(queryClient, savedQueries),
  ]).then(
    ([{ ServerAccess }, { ConnectionGate }, { onReconnect }]) => {
      // Events sent while the stream was down are lost, and what failed while the server was
      // unreachable shows its data again; one recovery tells once (see event.ts).
      onReconnect(() => void queryClient.invalidateQueries());
      // A reconnect or recovery often means the server restarted, perhaps into a new build.
      onReconnect(() => void checkForNewBuild());
      // Chat messages sent while the server was unreachable, or before a reload, go out now.
      const sendChatOutbox = () =>
        void flushChatOutbox(() => queryClient.invalidateQueries({ queryKey: queryKeys.chat }));
      onReconnect(sendChatOutbox);
      sendChatOutbox();
      saveQueries(queryClient, savedQueries);
      // The service worker comes with the built app (see vite-pwa.ts), not the dev server,
      // and not a native shell, which serves the files of its bundle.
      if (platform.kind === "web" && import.meta.env.PROD && "serviceWorker" in navigator) {
        navigator.serviceWorker.register("/sw.js").catch((error: unknown) => {
          console.error("Toodo: could not register the service worker", error);
        });
      }
      render(
        <ConnectionGate>
          <ServerAccess>
            <App />
          </ServerAccess>
        </ConnectionGate>,
      );
    },
  );
}

// A native shell is handed the links that name a host by the OS rather than opened with them.
followOpenedLinks(platform.onOpenUrl);

// The demo has no sign-in screen to show: signing out of it leaves it.
if (demoMode) {
  subscribeToken(() => {
    if (!isSignedIn()) exitDemo();
  });
}

// The app built for the relay has no server to follow until a link names its host (or the demo stands in for one).
if (needsRelayHost) {
  void import("@/components/relay-host-form").then(({ RelayHostForm }) => render(<RelayHostForm />));
} else {
  start();
}
