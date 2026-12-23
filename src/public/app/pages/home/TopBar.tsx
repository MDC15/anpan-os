import { useState, useRef, useEffect } from "react";
import { Menu, X, LayoutGrid, FolderOpen, Activity, Network, RotateCcw, PowerOff, ShoppingBag, HardDrive, Archive, UserRound, LogOut, ChevronDown, SquareTerminal, Settings2, Music } from "lucide-react";
import { DoctorDialog }   from "../../components/DoctorDialog";
import { DiskCleanupDialog } from "../../components/DiskCleanupDialog";
import { VersionDialog }  from "../../components/VersionDialog";
import { ConfirmDialog }  from "../../components/ConfirmDialog";
import { PortsDialog }    from "./PortsDialog";
import { Avatar }         from "../../components/Avatar";
import { AnchoredMenu }   from "../../components/AnchoredMenu";
import { signOut }        from "../../lib/sign-out";
import { TARGET }         from "../account/styles";
import { useSystemStore, type PlatformFeatures } from "../../stores/systemStore";
import { useAuthStore } from "../../stores/authStore";
import { usePowerStore } from "../../stores/powerStore";
import type { PowerAction } from "../../lib/power-flow";
import { UpdatesMenu } from "./UpdatesMenu";
import { JobsMenu } from "./JobsMenu";
import { AnpanLogo } from "../../components/AnpanLogo";
import { ThemeMenu } from "../../components/ThemeMenu";
import { useMusicStore } from "../../stores/musicStore";

interface NavItem {
  icon: React.ReactNode;
  label: string;
  path: string;
  section?: string;
  /** Open in a new tab instead of replacing the current page. */
  newTab?: boolean;
  /** Shown only where the server reports this feature as usable. */
  feature?: keyof PlatformFeatures;
}

const MENU_ITEMS: NavItem[] = [
  { icon: <LayoutGrid   size={14} />, label: "Home",       path: "/",       section: "Navigation" },
  { icon: <FolderOpen   size={14} />, label: "Files",      path: "/files",  section: "Navigation" },
  { icon: <ShoppingBag  size={14} />, label: "App Store",  path: "/store",  section: "Navigation" },
  { icon: <Archive      size={14} />, label: "Backups",    path: "/backups", section: "Navigation" },
  { icon: <Music        size={14} />, label: "Music Player", path: "/music", section: "Navigation" },
  { icon: <SquareTerminal size={14} />, label: "Terminal", path: "/terminal", section: "Tools", newTab: true, feature: "terminal" },
  { icon: <Activity     size={14} />, label: "Doctor",     path: "/doctor", section: "Tools"      },
  { icon: <Network      size={14} />, label: "Port Scan",  path: "/ports",  section: "Tools"      },
  { icon: <HardDrive    size={14} />, label: "Disk Cleanup", path: "/cleanup", section: "Tools"    },
];

/**
 * Renders the application's top navigation bar with branding, a contextual menu, and the user button.
 *
 * The menu lists navigation items grouped by section (items flagged `newTab` render as
 * links that open in a new tab), exposes system power actions when allowed, and controls
 * the tool dialogs (Doctor, Disk Cleanup, Ports, Version). Account actions (Docker Hub,
 * password, passkey, API keys) live on the Account page. The user button at the right end
 * of the bar opens a short menu: Account, Server settings, and Sign out. The theme button
 * sits left of the version.
 *
 * @param version - Application version string shown next to the branding
 * @param onNavigate - Callback invoked with a path when a navigation item, the branding or the user button is activated
 * @param currentPath - Current route path used to determine which menu item is active (defaults to "/")
 * @returns The header element containing the top bar and its managed dialogs
 */
export function TopBar({ version, onNavigate, currentPath = "/", showUpdates = true }: {
  version: string;
  onNavigate: (path: string) => void;
  currentPath?: string;
  /** Docker image update checker. Off on pages that have nothing to do with stacks. */
  showUpdates?: boolean;
}) {
  const { isRoot, features, platform, platformLabel } = useSystemStore();

  // "macOS (Apple Silicon)" is more than the bar has room for; the parenthetical is the
  // part a glance does not need, and the full string stays in the tooltip.
  const shortOs = platformLabel.replace(/\s*\(.*\)\s*$/, "");
  const canPowerCtl = isRoot && features.powerControl;
  const username  = useAuthStore(s => s.username);
  const avatarUrl = useAuthStore(s => s.avatarUrl);
  const onAccountPage = currentPath === "/account" || currentPath.startsWith("/account/");
  const onSettingsPage = currentPath === "/settings" || currentPath.startsWith("/settings/");

  const [open, setOpen]                     = useState(false);
  const [pos,  setPos]                      = useState({ left: 0, top: 0 });
  const [doctorOpen, setDoctorOpen]         = useState(false);
  const [cleanupOpen, setCleanupOpen]       = useState(false);
  const [portsOpen,  setPortsOpen]          = useState(false);
  const [versionOpen, setVersionOpen]       = useState(false);
  const [confirm, setConfirm]       = useState<PowerAction | null>(null);
  const [userMenuOpen, setUserMenuOpen]     = useState(false);
  const btnRef  = useRef<HTMLButtonElement>(null);
  const userBtnRef = useRef<HTMLButtonElement>(null);
  const dropRef = useRef<HTMLDivElement>(null);

  const toggle = () => {
    if (!open && btnRef.current) {
      const r = btnRef.current.getBoundingClientRect();
      setPos({ left: r.left, top: r.bottom + 6 });
    }
    setOpen(v => !v);
  };

  /** The menu item: close the menu and ask, in the standard confirm dialog. */
  const askPower = (action: PowerAction) => {
    // The dialog gives focus back to whatever had it when it opened. That is the menu
    // item, which closing the menu removes; focus would then fall to the page. The Menu
    // button stays, so it takes focus first and gets it back after Cancel or Escape.
    btnRef.current?.focus();
    setOpen(false);
    setConfirm(action);
  };

  /** Confirmed: the PowerDialog at the root of the app takes it from here. */
  const startPower = (action: PowerAction) => {
    setConfirm(null);
    usePowerStore.getState().start(action);
  };

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (
        dropRef.current && !dropRef.current.contains(e.target as Node) &&
        btnRef.current  && !btnRef.current.contains(e.target as Node)
      ) { setOpen(false); }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  const navigate = (path: string) => {
    setOpen(false);
    if (path === "/doctor") {
      setDoctorOpen(true);
    } else if (path === "/cleanup") {
      setCleanupOpen(true);
    } else if (path === "/ports") {
      setPortsOpen(true);
    } else if (path === "/music") {
      // Not a page: the player opens over this one, which stays where it is. The menu item
      // is removed with the menu, so the Menu button, which stays, takes focus first and is
      // where it returns when the player is put away (as askPower does).
      btnRef.current?.focus();
      useMusicStore.getState().openPanel();
    } else {
      onNavigate(path);
    }
  };

  // Hide the item for the current page (boundary-aware: "/files" must not match "/filesarchive")
  const isActive = (itemPath: string) =>
    itemPath === "/"
      ? currentPath === "/"
      : currentPath === itemPath || currentPath.startsWith(itemPath + "/");
  const visibleItems = MENU_ITEMS.filter(item => !isActive(item.path) && (!item.feature || features[item.feature]));

  // Group items by section
  const sections = visibleItems.reduce<Record<string, NavItem[]>>((acc, item) => {
    const key = item.section ?? "Other";
    (acc[key] ??= []).push(item);
    return acc;
  }, {});

  return (
    <>
    <header className="wp-bar h-12 border-b border-gray-800 px-3 sm:px-5 flex items-center gap-0 shrink-0 bg-gray-950">

      {/* Branding */}
      <button
        onClick={() => onNavigate("/")}
        className="flex items-center gap-2.5 shrink-0 rounded-lg px-1 py-0.5 hover:bg-gray-800 transition-colors"
        aria-label="Go to dashboard"
      >
        <AnpanLogo size={24} />
        {/* The logo alone on narrow screens, or the right end of the bar is cut off. */}
        <span className="font-bold text-amber-400 tracking-wide hidden min-[480px]:inline">anpan-os</span>
      </button>

      {/* Separator */}
      <div className="mx-1 min-[400px]:mx-2 sm:mx-3 h-5 w-px bg-gray-800 shrink-0" />

      {/* Menu button */}
      <button
        ref={btnRef}
        onClick={toggle}
        aria-haspopup="true"
        aria-expanded={open}
        aria-label="Menu"
        className={`flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg transition-colors min-h-6 pointer-coarse:min-h-11 ${
          open
            ? "bg-gray-800 text-white"
            : "text-gray-400 hover:text-white hover:bg-gray-800"
        }`}
      >
        {open ? <X size={14} /> : <Menu size={14} />}
        <span className="hidden sm:inline">Menu</span>
      </button>

      {/* Updates menu — Check all / View report */}
      {showUpdates && <UpdatesMenu />}

      {/* Server jobs (install, deploy, update, migrate) — shown on every page that has jobs */}
      <JobsMenu />

      {/* Theme: System, Light or Dark. It starts the group at the right end of the bar. */}
      <ThemeMenu className="ml-auto" onOpen={() => { setOpen(false); setUserMenuOpen(false); }} />

      {/* Version badge — far right, before the user button */}
      <button
        onClick={() => setVersionOpen(true)}
        className="text-xs text-gray-500 font-mono hover:text-gray-300 px-1.5 sm:px-2 py-1 rounded-lg hover:bg-gray-800 transition-colors shrink-0"
        aria-label={`Show version and update info — anpan-os ${version}${shortOs ? ` on ${platformLabel}` : ""}`}
        title={[platformLabel, `v${version}`].filter(Boolean).join(" · ")}
      >
        {/* The host is context, not the subject — dimmer than the version, and the first
            to go when the bar runs out of room on a narrow screen. */}
        {shortOs && <span className="hidden md:inline text-gray-600">{shortOs}</span>}
        {shortOs && <span className="hidden md:inline text-gray-700"> · </span>}
        v{version}
      </button>

      {/* User button — a short menu: Account, Server settings, and Sign out */}
      <button
        ref={userBtnRef}
        type="button"
        onClick={() => { setOpen(false); setConfirm(null); setUserMenuOpen(v => !v); }}
        aria-haspopup="menu"
        aria-expanded={userMenuOpen}
        aria-label={username ? `Account menu: ${username}` : "Account menu"}
        title={username ? `Account: ${username}` : "Account"}
        className={`ml-1 flex items-center justify-center gap-1.5 pl-1 pr-1.5 sm:pr-2 py-1 rounded-full transition-colors shrink-0 ${TARGET} ${
          userMenuOpen || onAccountPage || onSettingsPage ? "bg-gray-800 text-white" : "text-gray-400 hover:text-white hover:bg-gray-800"
        }`}
      >
        <Avatar url={avatarUrl} username={username} size={24} alt="" />
        {/* From md: at sm the labels of Menu and Jobs appear, and there is no room for both. */}
        {username && <span className="hidden md:inline text-xs max-w-32 truncate">{username}</span>}
        <ChevronDown size={12} aria-hidden="true" className={`transition-transform ${userMenuOpen ? "rotate-180" : ""}`} />
      </button>

      {userMenuOpen && (
        <AnchoredMenu anchor={userBtnRef} onClose={() => setUserMenuOpen(false)} label="Account" className="w-56">
          {/* Who is signed in. The button's name already says it, so screen readers skip it. */}
          <div aria-hidden="true" className="flex items-center gap-2.5 px-3 py-2">
            <Avatar url={avatarUrl} username={username} size={28} alt="" />
            <div className="min-w-0">
              <p className="text-sm text-white font-medium truncate">{username || "—"}</p>
              <p className="text-[11px] text-gray-500">Signed in</p>
            </div>
          </div>
          <div role="separator" className="border-t border-gray-700 my-1 mx-1" />
          {/* A link, so it can also open in a new tab; a plain click stays in the app. */}
          <a
            href="/account"
            onClick={e => {
              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              setUserMenuOpen(false);
              if (!onAccountPage) onNavigate("/account");
            }}
            className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-lg hover:bg-gray-700 focus-visible:bg-gray-700 text-gray-200 transition-colors"
          >
            <UserRound size={14} aria-hidden="true" className="text-gray-400 shrink-0" /> Account
          </a>
          <a
            href="/settings"
            onClick={e => {
              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              setUserMenuOpen(false);
              if (!onSettingsPage) onNavigate("/settings/authentication");
            }}
            className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-lg hover:bg-gray-700 focus-visible:bg-gray-700 text-gray-200 transition-colors"
          >
            <Settings2 size={14} aria-hidden="true" className="text-gray-400 shrink-0" /> Server settings
          </a>
          <button
            type="button"
            onClick={() => { setUserMenuOpen(false); void signOut(onNavigate); }}
            className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-lg hover:bg-red-900/40 focus-visible:bg-red-900/40 text-red-400 transition-colors"
          >
            <LogOut size={14} aria-hidden="true" className="shrink-0" /> Sign out
          </button>
        </AnchoredMenu>
      )}

      {/* Dropdown — fixed, anchored via JS measurement */}
      {open && (
        <div
          ref={dropRef}
          role="menu"
          aria-label="Main menu"
          style={{ left: pos.left, top: pos.top }}
          className="fixed z-50 w-52 bg-gray-900 border border-gray-700 rounded-xl shadow-2xl py-2 overflow-hidden"
        >
          {Object.entries(sections).map(([section, items], si) => (
            <div key={section}>
              {si > 0 && <div className="my-1.5 border-t border-gray-800" />}
              <p className="text-[9px] font-semibold text-gray-600 uppercase tracking-widest px-3 py-1">{section}</p>
              {items.map(item => item.newTab ? (
                <a
                  key={item.path}
                  role="menuitem"
                  href={item.path}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => setOpen(false)}
                  className="w-full flex items-center gap-3 px-3 py-2 text-sm text-gray-300 hover:text-white hover:bg-gray-800 transition-colors text-left"
                >
                  <span className="text-gray-500">{item.icon}</span>
                  {item.label}
                </a>
              ) : (
                <button
                  key={item.path}
                  role="menuitem"
                  onClick={() => navigate(item.path)}
                  className="w-full flex items-center gap-3 px-3 py-2 text-sm text-gray-300 hover:text-white hover:bg-gray-800 transition-colors text-left"
                >
                  <span className="text-gray-500">{item.icon}</span>
                  {item.label}
                </button>
              ))}
            </div>
          ))}

          {canPowerCtl && (
            <div className="my-1.5 border-t border-gray-800">
              <p className="text-[9px] font-semibold text-gray-600 uppercase tracking-widest px-3 pt-2 pb-1">System</p>
              <button
                role="menuitem"
                onClick={() => askPower("restart")}
                className="w-full flex items-center gap-3 px-3 py-2 text-sm transition-colors text-left text-gray-300 hover:text-white hover:bg-gray-800"
              >
                <RotateCcw size={14} className="text-gray-500" />
                Restart…
              </button>
              <button
                role="menuitem"
                onClick={() => askPower("shutdown")}
                className="w-full flex items-center gap-3 px-3 py-2 text-sm transition-colors text-left text-gray-300 hover:text-red-400 hover:bg-red-500/10"
              >
                <PowerOff size={14} className="text-gray-500" />
                Shut down…
              </button>
            </div>
          )}
        </div>
      )}

    </header>

    <DoctorDialog    open={doctorOpen}    onClose={() => setDoctorOpen(false)}    />
    <ConfirmDialog
      open={confirm !== null}
      title={confirm === "shutdown" ? "Shut down this machine?" : "Restart this machine?"}
      message={confirm === "shutdown"
        ? "Every app stops, and anpan-os with them. The machine stays off until someone turns it on again."
        : platform === "darwin"
          // Docker on a Mac is an app of its own, and FileVault holds startup at the login screen.
          ? "Every app stops while the Mac restarts. Apps come back only if Docker (Docker Desktop, Colima, …) is set to start by itself. With FileVault on, the Mac may wait for a password before anpan-os can start."
          : "Every app stops while the machine restarts, and anpan-os comes back with it."}
      confirmLabel={confirm === "shutdown" ? "Shut down" : "Restart"}
      danger
      onConfirm={() => { if (confirm) startPower(confirm); }}
      onCancel={() => setConfirm(null)}
    />
    <DiskCleanupDialog open={cleanupOpen} onClose={() => setCleanupOpen(false)} />
    <PortsDialog     open={portsOpen}     onClose={() => setPortsOpen(false)}     />
    <VersionDialog   open={versionOpen}   onClose={() => setVersionOpen(false)}   version={version} />
    </>
  );
}
