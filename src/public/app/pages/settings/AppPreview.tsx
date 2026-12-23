import { useState, type ReactNode } from "react";
import { AnpanLogo } from "../../components/AnpanLogo";
import { WallpaperLayer, wallpaperVars } from "../../components/Wallpaper";
import { previewShowsWallpaper, type Appearance } from "../../lib/appearance";
import { fitPreview, PREVIEW_SCREENS, type PreviewScreen } from "../../lib/preview-fit";
import { useThemeStore, type ResolvedTheme } from "../../stores/themeStore";
import { SCREENS, THEMES, Toggle } from "./SignInPreview";
import { usePreviewSpace } from "./usePreviewSpace";

/** What the schematic's tiles are called: stacks, as Home shows them. */
const TILES = [
  { icon: "🎬", name: "jellyfin", state: "running" },
  { icon: "📷", name: "immich", state: "running" },
  { icon: "🔐", name: "vaultwarden", state: "running" },
  { icon: "📚", name: "calibre", state: "stopped" },
  { icon: "🗂️", name: "paperless", state: "running" },
  { icon: "🌐", name: "caddy", state: "running" },
  { icon: "🎵", name: "navidrome", state: "running" },
  { icon: "🏠", name: "homeassistant", state: "running" },
] as const;

/** A bar of a gauge, drawn in the widget cards. */
function Gauge({ label, percent }: { label: string; percent: number }) {
  return (
    <div>
      <div className="flex justify-between text-xs text-gray-400 mb-1"><span>{label}</span><span>{percent}%</span></div>
      <div className="h-1.5 rounded-full bg-gray-800"><div className="h-full rounded-full bg-amber-500" style={{ width: `${percent}%` }} /></div>
    </div>
  );
}

/**
 * The app drawn as a schematic: a top bar, a column of widget cards and a grid of tiles, with
 * the app's own panel classes, so the wallpaper layer, the veil and the see-through panels
 * come from exactly the rules the real pages use (wallpaper.css), not from a copy of them.
 * Not the real Home page: that would start its polling and load its data.
 */
function Schematic({ device, menu }: { device: PreviewScreen; menu: ReactNode }) {
  return (
    // The page's root, painted like the real ones; the wallpaper scope makes it transparent.
    <div className="relative h-full flex flex-col bg-gray-950 text-white overflow-hidden">
      <header className="wp-bar h-12 border-b border-gray-800 px-5 flex items-center gap-3 shrink-0 bg-gray-950">
        <AnpanLogo size={24} />
        <span className="text-sm font-semibold text-white">anpan-os</span>
        <span className="ml-auto text-xs text-gray-400">Home</span>
        <span className="size-7 rounded-full bg-gray-800 border border-gray-700" aria-hidden="true" />
      </header>

      <div className="flex-1 flex min-h-0">
        {device === "desktop" && (
          <aside className="w-72 shrink-0 border-r border-gray-800 p-4 flex flex-col gap-3">
            <div className="bg-gray-900 border border-gray-800 rounded-xl p-4">
              <p className="text-3xl font-semibold text-white tabular-nums">21:07</p>
              <p className="text-xs text-gray-500 mt-1">Tuesday, 22 December</p>
            </div>
            <div className="bg-gray-900 border border-gray-800 rounded-xl p-4 space-y-3">
              <Gauge label="CPU" percent={18} />
              <Gauge label="Memory" percent={42} />
            </div>
            <div className="bg-gray-900 border border-gray-800 rounded-xl p-4 space-y-3">
              <Gauge label="Disk /" percent={63} />
              <Gauge label="Disk /data" percent={87} />
            </div>
          </aside>
        )}

        <main className="flex-1 min-w-0 p-6 overflow-hidden">
          <div className="flex items-center gap-3 mb-5 text-xs">
            <span className="text-[10px] text-gray-600 font-semibold uppercase tracking-widest">Sort</span>
            <span className="px-3 py-1 rounded-full bg-amber-500 text-black font-medium">Custom</span>
            <span className="px-3 py-1 text-gray-500">A → Z</span>
          </div>
          <p className="text-[10px] text-gray-600 font-semibold uppercase tracking-widest mb-3">Docker Stacks</p>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-4">
            {(device === "desktop" ? TILES : TILES.slice(0, 6)).map(tile => (
              <div key={tile.name} className="bg-gray-900 border border-gray-800 rounded-2xl p-5 flex flex-col items-center gap-3">
                <div className="w-16 h-16 rounded-2xl bg-gray-800 border border-gray-700 flex items-center justify-center text-4xl" aria-hidden="true">{tile.icon}</div>
                <p className="text-sm font-medium text-white">{tile.name}</p>
                <p className="text-xs text-gray-500">{tile.state}</p>
              </div>
            ))}
          </div>
        </main>
      </div>
      {menu}
    </div>
  );
}

/**
 * The signed-in app as the settings page would have it, drawn by the app's own panel classes
 * with the values given (saved or not), shrunk to the space it has. Built like SignInPreview:
 * drawn at a real screen's size and scaled with a transform, inert, and themed on its own
 * (`data-theme`), so the admin can see Dark and Light without changing their own.
 *
 * A menu is drawn open, solid, to show that overlays do not become see-through.
 *
 * @param appearance - What to draw: the saved appearance, with any unsaved changes on top
 * @param note       - A line under the controls
 */
export function AppPreview({ appearance, note }: { appearance: Appearance; note?: ReactNode }) {
  const [theme, setTheme] = useState<ResolvedTheme>(() => useThemeStore.getState().resolved);
  const [device, setDevice] = useState<PreviewScreen>("desktop");
  const { stageRef, space } = usePreviewSpace();
  const screen = PREVIEW_SCREENS[device];
  const fit = fitPreview(screen, space);
  const withPicture = previewShowsWallpaper(appearance);

  const menu = (
    <div className="solid-surface absolute right-5 top-14 w-52 bg-gray-900 border border-gray-700 rounded-xl shadow-2xl py-2 text-sm">
      <p className="text-[9px] font-semibold text-gray-600 uppercase tracking-widest px-3 py-1">Menu</p>
      <p className="px-3 py-1.5 text-gray-300">Account</p>
      <p className="px-3 py-1.5 text-gray-300">Server settings</p>
      <p className="px-3 py-1.5 text-gray-300">Sign out</p>
    </div>
  );

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Toggle label="Theme of the preview" value={theme} options={THEMES} onChange={setTheme} />
        <Toggle label="Screen size" value={device} options={SCREENS} onChange={setDevice} />
      </div>
      {note && <p className="text-[11px] text-gray-500 leading-relaxed">{note}</p>}

      <div ref={stageRef} className="flex-1 min-h-0 overflow-hidden flex items-start justify-center">
        {fit && (
          <div
            role="img"
            aria-label={`Preview of the app with the wallpaper: ${theme} theme, ${device === "phone" ? "phone" : "desktop"} size${withPicture ? "" : appearance.wallpaperUrl === null ? ", no wallpaper set" : ", the wallpaper is switched off for Home"}`}
            className="relative shrink-0 overflow-hidden rounded-lg ring-1 ring-gray-700 shadow-lg"
            style={{ width: fit.width, height: fit.height }}
          >
            <div
              inert
              data-theme={theme}
              className="absolute left-0 top-0 origin-top-left select-none"
              style={{ width: screen.width, height: screen.height, transform: `scale(${fit.scale})` }}
            >
              {/* The scope the real pages get from WallpaperScope, in a box of its own: `isolate`
                  keeps the picture's negative z-index inside the frame. */}
              <div
                data-wallpaper={withPicture ? "" : undefined}
                style={withPicture ? wallpaperVars(appearance.panelOpacity, appearance.panelBlur) : undefined}
                className="relative isolate h-full overflow-hidden"
              >
                {withPicture && appearance.wallpaperUrl && <WallpaperLayer url={appearance.wallpaperUrl} veil={appearance.veil} contained />}
                <Schematic device={device} menu={menu} />
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
