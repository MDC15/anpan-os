import { useEffect, useRef, useState } from "react";
import { LayoutGrid, LockKeyhole, LogIn, Palette, Settings2, type LucideIcon } from "lucide-react";
import { TopBar } from "./home/TopBar";
import { AuthenticationSection } from "./settings/AuthenticationSection";
import { LoginScreenSection } from "./settings/LoginScreenSection";
import { MainAppSection } from "./settings/MainAppSection";
import { TARGET } from "./account/styles";
import { useRouter } from "../router";
import { useStacksStore } from "../stores/stacksStore";

/**
 * The Server settings screen's sections, in sidebar order. Each lives at `/settings/<id>`; one
 * in a group is listed under that group's heading, and its id carries the group's path.
 * A new section is a line here and a pane below.
 */
const SECTIONS = [
  { id: "authentication", label: "Authentication", icon: LockKeyhole },
  { id: "appearance/login-screen", label: "Login screen", icon: LogIn, group: "appearance" },
  { id: "appearance/main-app", label: "Main app", icon: LayoutGrid, group: "appearance" },
] as const satisfies ReadonlyArray<{ id: string; label: string; icon: LucideIcon; group?: GroupId }>;

/** The sidebar's group headings: a label, not a page of their own. */
const GROUPS = {
  appearance: { label: "Appearance", icon: Palette },
} as const satisfies Record<string, { label: string; icon: LucideIcon }>;
type GroupId = keyof typeof GROUPS;

type SectionId = (typeof SECTIONS)[number]["id"];

/**
 * The section a path asks for. Plain `/settings`, and anything unknown, is the first; a group's
 * own path (`/settings/appearance`) is its first section.
 */
function sectionFromPath(path: string): SectionId {
  const rest = path.split("/").slice(2).filter(Boolean).join("/");
  return SECTIONS.find(s => s.id === rest)?.id
    ?? SECTIONS.find(s => "group" in s && s.group === rest)?.id
    ?? SECTIONS[0].id;
}

/**
 * Settings for the whole server, as opposed to the signed-in person's Account: a sidebar of
 * sections beside the current one, laid out like the Account page. On a narrow screen the
 * sidebar becomes a row above the section. Each section has its own URL; one visited stays
 * mounted and is only hidden, so unsaved changes survive a look at another section.
 */
export function ServerSettingsPage({ onNavigate }: { onNavigate: (path: string) => void }) {
  const { path } = useRouter();
  const current = sectionFromPath(path);
  const version = useStacksStore(s => s.version);
  const [visited, setVisited] = useState<ReadonlySet<SectionId>>(() => new Set([current]));

  useEffect(() => { useStacksStore.getState().initialize(); }, []);
  useEffect(() => {
    setVisited(prev => prev.has(current) ? prev : new Set(prev).add(current));
  }, [current]);

  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    navRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [current]);

  const open = (e: React.MouseEvent<HTMLAnchorElement>, id: SectionId) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (id !== current) onNavigate(`/settings/${id}`);
  };

  const shown = (id: SectionId) => visited.has(id) || id === current;

  return (
    <div className="flex flex-col h-app bg-gray-950 text-white overflow-hidden">
      <TopBar version={version} onNavigate={onNavigate} currentPath={path} showUpdates={false} />

      <div className="flex-1 min-h-0 flex flex-col md:flex-row">
        <aside className="shrink-0 md:w-60 flex md:flex-col items-center md:items-stretch gap-2 border-b md:border-b-0 md:border-r border-gray-800 bg-gray-950 px-3 py-2 md:py-4 overflow-x-auto md:overflow-x-visible md:overflow-y-auto">
          <div className="hidden md:flex items-center gap-3 px-2 pb-3 mb-1 border-b border-gray-800/60">
            <span className="w-9 h-9 rounded-full bg-gray-800 flex items-center justify-center shrink-0">
              <Settings2 size={18} aria-hidden="true" className="text-gray-400" />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-medium text-white truncate">Server settings</p>
              <p className="text-[11px] text-gray-500">For everyone on this server</p>
            </div>
          </div>

          <nav ref={navRef} aria-label="Server settings" className="shrink-0">
            <ul className="flex md:flex-col gap-1">
              {SECTIONS.map((section, i) => {
                const { id, label, icon: Icon } = section;
                const group = "group" in section ? section.group : undefined;
                const previous = SECTIONS[i - 1];
                // A group's heading before its first section. On a narrow screen, where the
                // sidebar is a row, the heading is left out and its sections stand in the row.
                const heading = group && (!previous || !("group" in previous) || previous.group !== group) ? GROUPS[group] : null;
                const active = id === current;
                return (
                  <li key={id} className="md:contents">
                    {heading && (
                      <p className="hidden md:flex items-center gap-2.5 px-3 pt-3 pb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                        <heading.icon size={13} aria-hidden="true" /> {heading.label}
                      </p>
                    )}
                    <a
                      href={`/settings/${id}`}
                      onClick={e => open(e, id)}
                      aria-current={active ? "page" : undefined}
                      className={`flex items-center gap-2.5 px-3 ${group ? "md:pl-7" : ""} py-2 rounded-lg text-sm whitespace-nowrap transition-colors ${TARGET} ${
                        active
                          ? "bg-gray-800 text-white font-medium shadow-[inset_0_-2px_0_var(--ink-amber-400)] md:shadow-[inset_3px_0_0_var(--ink-amber-400)]"
                          : "text-gray-400 hover:text-white hover:bg-gray-800/60"
                      }`}
                    >
                      <Icon size={15} aria-hidden="true" className={active ? "text-amber-400" : "text-gray-500"} />
                      {label}
                    </a>
                  </li>
                );
              })}
            </ul>
          </nav>
        </aside>

        <main className="flex-1 min-w-0 overflow-y-auto p-4 sm:p-6">
          {shown("authentication") && <AuthenticationSection hidden={current !== "authentication"} onNavigate={onNavigate} />}
          {shown("appearance/login-screen") && <LoginScreenSection hidden={current !== "appearance/login-screen"} />}
          {shown("appearance/main-app") && <MainAppSection hidden={current !== "appearance/main-app"} />}
        </main>
      </div>
    </div>
  );
}
