import type { CSSProperties, ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useRouter } from "../router";
import { useAppearanceStore } from "../stores/appearanceStore";
import { useImageLoaded } from "../lib/use-image-loaded";
import { wallpaperShown } from "../lib/appearance";

/** The blur radius behind a see-through panel. */
const PANEL_BLUR = "blur(12px)";

/**
 * The picture behind a page, and a veil over it in the page's own colour (dark in the dark
 * theme, pale in the light one: text sitting straight on the picture keeps its contrast in
 * both). Invisible until the image has loaded, so a slow or missing picture leaves the plain
 * page colour.
 *
 * Covers the window: `fixed`, `h-dvh` so a phone's collapsing address bar does not leave a gap
 * (and no `background-attachment: fixed`, which iOS ignores), `-z-10` so the page paints over
 * it. In a preview it covers only the frame it is in (`contained`; the frame must make its own
 * stacking context, `isolate`).
 *
 * @param veil - Percent of the page colour laid over the picture
 */
export function WallpaperLayer({ url, veil, contained = false }: { url: string; veil: number; contained?: boolean }) {
  const { loaded, bind } = useImageLoaded(url);
  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none -z-10 transition-opacity duration-300 ${contained ? "absolute inset-0" : "fixed inset-x-0 top-0 h-dvh"} ${loaded ? "opacity-100" : "opacity-0"}`}
    >
      <img src={url} alt="" draggable={false} {...bind} className="size-full object-cover" />
      <div className="absolute inset-0" style={{ backgroundColor: `color-mix(in srgb, var(--solid-gray-950) ${veil}%, transparent)` }} />
    </div>
  );
}

/** The two custom properties wallpaper.css reads: how opaque panels are, and whether they blur. */
export function wallpaperVars(panelOpacity: number, panelBlur: boolean): CSSProperties {
  return { "--panel-opacity": `${panelOpacity}%`, "--panel-blur": panelBlur ? PANEL_BLUR : "none" } as CSSProperties;
}

/**
 * Wraps a page of the signed-in app: while the wallpaper is set, switched on for the page at
 * the current address, it draws the picture behind it and puts `data-wallpaper` on a wrapper,
 * which is all wallpaper.css needs to make the page's root transparent and its panels
 * see-through (and keep its overlays solid). Otherwise it is a plain pass-through.
 *
 * The wrapper is `display: contents`: it makes no box, so the page's own layout (`h-app`,
 * flex columns) is exactly what it was. It is always rendered, whether the wallpaper shows
 * or not, so turning it on or off never remounts the page, and it stays mounted while one
 * wrapped page replaces another (Home to Files), so the picture does not reload or blink.
 * The address is read here, not given: which pages show the wallpaper is decided in one place
 * (lib/appearance wallpaperPageOf).
 */
export function WallpaperScope({ children }: { children: ReactNode }) {
  const { path } = useRouter();
  const appearance = useAppearanceStore(useShallow(s => ({
    wallpaperUrl: s.wallpaperUrl, pages: s.pages, veil: s.veil, panelOpacity: s.panelOpacity, panelBlur: s.panelBlur, version: s.version,
  })));
  const shown = wallpaperShown(appearance, path);
  return (
    <div
      className="contents"
      data-wallpaper={shown ? "" : undefined}
      style={shown ? wallpaperVars(appearance.panelOpacity, appearance.panelBlur) : undefined}
    >
      {shown && appearance.wallpaperUrl && <WallpaperLayer url={appearance.wallpaperUrl} veil={appearance.veil} />}
      {children}
    </div>
  );
}
