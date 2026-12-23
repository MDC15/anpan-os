import React, { useState, useEffect, useRef } from "react";
import { useRouter }        from "./router";
import { SetupPage }        from "./pages/SetupPage";
import { LoginPage }        from "./pages/LoginPage";
import { PasskeySetupPage } from "./pages/PasskeySetupPage";
import { HomePage }         from "./pages/HomePage";
import { FilesPage }        from "./pages/FilesPage";
import { useAuthStore }     from "./stores/authStore";
import { useSystemStore }   from "./stores/systemStore";
import { useJobsStore }     from "./stores/jobsStore";
import { ToastContainer }   from "./components/Toast";
import { PowerDialog }      from "./components/PowerDialog";
import { AppStorePage }     from "./pages/store/AppStorePage";
import { AccountPage }      from "./pages/AccountPage";
import { BackupsPage }      from "./pages/BackupsPage";
import { TerminalPage }     from "./pages/TerminalPage";
import { ServerSettingsPage } from "./pages/ServerSettingsPage";
import { MusicShell }       from "./pages/music/MusicShell";
import { useMusicStore }    from "./stores/musicStore";
import { useBrandingStore } from "./stores/brandingStore";
import { useAppearanceStore } from "./stores/appearanceStore";
import { WallpaperScope }  from "./components/Wallpaper";

/**
 * The app: the current page, and over any of them a restart or shutdown in progress. The
 * Music Player's audio and bar sit beside the page, so playback outlives navigation.
 */
export function App() {
  return <><CurrentPage /><MusicShell /><PowerDialog /></>;
}

function CurrentPage() {
  const { view, checkAuth, login, afterSetup } = useAuthStore();
  const { path, navigate } = useRouter();
  const prevViewRef = useRef<string>("");

  // Intentional: useState initializer runs exactly once per mount, synchronously,
  // with no cleanup phase. useEffect([]) fires twice in React StrictMode (mount →
  // unmount → remount), which would send duplicate auth/load requests on startup.
  // This pattern is a deliberate trade-off to avoid that double-fire.
  useState(() => {
    void checkAuth();
    void useSystemStore.getState().load();
    // Public, so it runs before anyone has signed in: the tab title and the sign-in screens.
    void useBrandingStore.getState().load();
  });

  // Reload system info whenever the user transitions into the app (after login
  // or passkey auth). The initial load() runs before any session cookie exists
  // and may cache empty/default values with loaded=true.
  useEffect(() => {
    if (view === "app" && prevViewRef.current !== "app") {
      void useSystemStore.getState().reload();
      // Behind the sign-in, so it can only be asked for now. The cached copy has been showing
      // the wallpaper since the first paint; this brings it up to date.
      void useAppearanceStore.getState().load();
    }
    prevViewRef.current = view;
  }, [view]);

  // Follow server-side jobs while signed in, on every page: an install started on the home
  // page is still worth seeing from the file manager, and its end refreshes the stack list.
  useEffect(() => {
    if (view !== "app") return;
    useJobsStore.getState().connect();
    return () => { useJobsStore.getState().disconnect(); };
  }, [view]);

  if (view === "loading") {
    return (
      <div className="flex items-center justify-center min-h-screen bg-gray-950">
        <span className="text-gray-600 text-sm">Loading…</span>
      </div>
    );
  }

  if (view === "setup")        return <SetupPage onSuccess={(u) => afterSetup(u)} />;
  if (view === "passkeySetup") return <PasskeySetupPage />;
  if (view === "login")        return <LoginPage onSuccess={(u) => login(u)} />; // login is async, returns Promise

  // Home, Files and the App Store can show the wallpaper; WallpaperScope decides from the
  // address whether this one does. One element type at one place in the tree, so it stays
  // mounted (and its picture loaded) as one of these replaces another.
  if (path.startsWith("/files"))  return <><WallpaperScope><FilesPage onNavigate={navigate} /></WallpaperScope><ToastContainer /></>;
  if (path.startsWith("/store"))  return <><WallpaperScope><AppStorePage onNavigate={navigate} /></WallpaperScope><ToastContainer /></>;
  if (path.startsWith("/account")) return <><AccountPage onNavigate={navigate} /><ToastContainer /></>;
  if (path === "/settings" || path.startsWith("/settings/")) return <><ServerSettingsPage onNavigate={navigate} /><ToastContainer /></>;
  if (path.startsWith("/terminal")) return <><TerminalPage onNavigate={navigate} /><ToastContainer /></>;
  if (path.startsWith("/backups")) return <><BackupsPage onNavigate={navigate} /><ToastContainer /></>;
  if (path === "/music" || path.startsWith("/music/")) return <MusicRedirect />;

  return <><WallpaperScope><HomePage onNavigate={navigate} /></WallpaperScope><ToastContainer /></>;
}

/**
 * The Music Player was a page at /music, and is now a panel over any page: an address saved
 * from then opens it over Home instead.
 */
function MusicRedirect() {
  useEffect(() => {
    history.replaceState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
    useMusicStore.getState().openPanel();
  }, []);
  return null;
}
