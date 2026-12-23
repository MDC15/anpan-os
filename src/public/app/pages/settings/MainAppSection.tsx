import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Loader2, Save } from "lucide-react";
import { Pane } from "../account/Pane";
import { Section } from "../account/Section";
import { LABEL, PRIMARY_BUTTON, QUIET_BUTTON } from "../account/styles";
import { Switch } from "../../components/Switch";
import { api } from "../../lib/api";
import { isNotOlder } from "../../lib/branding";
import { DEFAULT_APPEARANCE, parseAppearance, previewAppearance } from "../../lib/appearance";
import { panelOpacityFloors } from "../../lib/readability";
import {
  APPEARANCE_PAGES, APPEARANCE_PAGE_LABEL, PANEL_OPACITY_MAX, PANEL_OPACITY_MIN, VEIL_MAX, VEIL_MIN,
  type AppearancePages,
} from "../../../../constants/appearance";
import { useAppearanceStore } from "../../stores/appearanceStore";
import { WallpaperSlot, type AppearanceAdminView } from "./BrandingImageSlot";
import { AppPreview } from "./AppPreview";
import { SettingsWithPreview } from "./SettingsWithPreview";

/** GET /api/settings/appearance, as the server answers it. */
type View = AppearanceAdminView;

/** What each page is, in the switch's hint. */
const PAGE_HINT: Record<(typeof APPEARANCE_PAGES)[number], string> = {
  home: "The dashboard of stacks, bookmarks and widgets.",
  files: "The file manager.",
  store: "The App Store.",
};

/**
 * Server settings → Appearance → Main app: a wallpaper behind the signed-in app's Home, Files
 * and App Store pages, how strongly it is veiled, and how see-through the panels on it are.
 *
 * One picture for all three pages, each with its own on/off switch. Settings, Account, the
 * Terminal and Backups never show it. It is private to signed-in people: unlike the login
 * screen's background it is never served without a session.
 *
 * Beside it (or behind a button) a preview of the app shows what is set here before it is
 * saved: a picture chosen but not uploaded, and the sliders as they stand.
 */
export function MainAppSection({ hidden }: { hidden: boolean }) {
  const [view, setView] = useState<View | null>(null);
  const [loadError, setLoadError] = useState("");
  // What is chosen here but not saved.
  const [pages, setPages] = useState<AppearancePages>(DEFAULT_APPEARANCE.pages);
  const [veil, setVeil] = useState(DEFAULT_APPEARANCE.veil);
  const [panelOpacity, setPanelOpacity] = useState(DEFAULT_APPEARANCE.panelOpacity);
  const [panelBlur, setPanelBlur] = useState(DEFAULT_APPEARANCE.panelBlur);
  const [pendingPicture, setPendingPicture] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const veilId = useId();
  const veilNoteId = useId();
  const opacityId = useId();
  const opacityNoteId = useId();
  const blurId = useId();

  /** The version of the newest answer taken. */
  const shownVersion = useRef(0);
  /** Whether this section is on screen: an answer that arrives after it left is not its to take. */
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  /** Put the controls where the server has the settings. */
  const fill = useCallback((next: View) => {
    setPages({ ...next.pages });
    setVeil(next.veil);
    setPanelOpacity(next.panelOpacity);
    setPanelBlur(next.panelBlur);
  }, []);

  /** Take a server answer: this page's copy, and the appearance the pages use. */
  const adopt = useCallback((next: View) => {
    // Answers to requests made close together (an upload, then a save) can arrive in either
    // order: one older than what is shown is dropped, not allowed to put the old values back.
    if (!alive.current) {
      // This section has been left, so its page state is not its to set, but the change was
      // confirmed by the server: the pages and the browser's saved copy are brought up to
      // date from the server instead of left as they were until a reload.
      void useAppearanceStore.getState().load();
      return;
    }
    if (!isNotOlder(next.version, shownVersion.current)) return;
    shownVersion.current = next.version;
    setView(next);
    const appearance = parseAppearance(next);
    if (appearance) useAppearanceStore.getState().apply(appearance);
  }, []);

  const load = useCallback(async () => {
    setLoadError("");
    try {
      const { data, error: failed } = await api.api.settings.appearance.get();
      if (data) { adopt(data); fill(data); }
      else setLoadError((failed?.value as { error?: string } | null)?.error ?? "Could not read the settings");
    } catch {
      setLoadError("Could not reach the server");
    }
  }, [adopt, fill]);
  useEffect(() => { void load(); }, [load]);

  /** Read the view again, leaving the controls alone. */
  const refresh = useCallback(async () => {
    try {
      const { data } = await api.api.settings.appearance.get();
      if (data) adopt(data);
    } catch {
      // The change itself was confirmed by the picture's own message; the next load catches up.
    }
  }, [adopt]);

  /**
   * After the picture changed: adopt the view the server answered with, which is complete, so
   * the confirmed change shows even if a second request would fail. Controls being changed
   * are left alone.
   */
  const changed = useCallback((answer: View | undefined) => {
    if (answer) adopt(answer);
    else void refresh();
  }, [adopt, refresh]);

  if (!view) {
    return (
      <Pane title="Main app" description="How the app itself looks once you are signed in." hidden={hidden}>
        {loadError ? (
          <div role="alert" className="flex flex-wrap items-center gap-3">
            <p className="flex-1 min-w-40 text-xs text-red-400">{loadError}</p>
            <button type="button" onClick={() => void load()} className={QUIET_BUTTON}>Try again</button>
          </div>
        ) : <Loader2 size={14} aria-label="Loading" className="animate-spin text-gray-500" />}
      </Pane>
    );
  }

  const saved = parseAppearance(view) ?? DEFAULT_APPEARANCE;
  const shown = previewAppearance(saved, { wallpaperUrl: pendingPicture, pages, veil, panelOpacity, panelBlur });
  const hasPicture = shown.wallpaperUrl !== null;
  const dirty = veil !== view.veil || panelOpacity !== view.panelOpacity || panelBlur !== view.panelBlur
    || APPEARANCE_PAGES.some(page => pages[page] !== view.pages[page]);
  const floors = panelOpacityFloors(veil);
  // Each visitor has their own theme, so the warning names both floors.
  const hardToRead = panelOpacity < floors.dark || panelOpacity < floors.light;
  const touched = () => { setError(""); setDone(""); };

  const save = async () => {
    setSaving(true);
    setError("");
    setDone("");
    try {
      const { data, error: failed } = await api.api.settings.appearance.put({ pages, veil, panelOpacity, panelBlur });
      if (failed || !data) {
        setError((failed?.value as { error?: string } | null)?.error ?? "Could not save the settings");
        return;
      }
      adopt(data);
      fill(data);
      setDone("Saved.");
    } catch {
      setError("The request failed part-way, so the settings may or may not have been saved. Reload to see them as they are now.");
    } finally {
      setSaving(false);
    }
  };

  const shownOn = APPEARANCE_PAGES.filter(page => pages[page]).map(page => APPEARANCE_PAGE_LABEL[page]);

  return (
    <SettingsWithPreview
      title="Main app"
      description="How the app itself looks once you are signed in: a wallpaper behind Home, Files and the App Store. It is private to signed-in people, and never shown on the login screen."
      hidden={hidden}
      previewTitle="Preview"
      preview={
        <AppPreview
          appearance={shown}
          note={<>
            A sketch of the app, not the real pages, with the changes on this page before they are saved.
            {hasPicture ? ` The wallpaper shows on: ${shownOn.join(", ") || "no page"}.` : " Choose a wallpaper to see it here."}
          </>}
        />
      }
    >
      <div className="flex flex-col gap-4 max-w-3xl">
        <Section title="Wallpaper">
          <WallpaperSlot current={view.wallpaperUrl} onChanged={changed} onPending={setPendingPicture} />
        </Section>

        <form onSubmit={e => { e.preventDefault(); void save(); }} className="flex flex-col gap-4">
          <Section title="Pages" description="Where the wallpaper shows. Settings, Account, the Terminal and Backups stay plain.">
            <div className="space-y-3">
              {APPEARANCE_PAGES.map(page => (
                <Switch
                  key={page}
                  checked={pages[page]}
                  onChange={on => { setPages(prev => ({ ...prev, [page]: on })); touched(); }}
                  label={APPEARANCE_PAGE_LABEL[page]}
                  hint={PAGE_HINT[page]}
                  disabled={saving}
                />
              ))}
            </div>
          </Section>

          <Section
            title="Veil and panels"
            description="A veil keeps text that sits straight on the picture readable; the panels (cards, tiles, bars) can let the picture show through. Menus, dialogs and the music player always stay solid."
          >
            <div className="space-y-5">
              <div>
                <label htmlFor={veilId} className={LABEL}>Veil</label>
                <div className="flex items-center gap-3">
                  <input
                    id={veilId}
                    type="range"
                    min={VEIL_MIN}
                    max={VEIL_MAX}
                    step={5}
                    value={veil}
                    disabled={saving}
                    onChange={e => { setVeil(Number(e.target.value)); touched(); }}
                    aria-describedby={veilNoteId}
                    aria-valuetext={`${veil}%`}
                    className="flex-1 min-w-0 accent-amber-500 h-1 cursor-pointer pointer-coarse:h-2"
                  />
                  <span className="w-12 text-right text-xs text-gray-300 tabular-nums" aria-hidden="true">{veil}%</span>
                </div>
                <p id={veilNoteId} className="mt-1.5 text-[11px] leading-relaxed text-gray-500">
                  A layer in the page's own colour over the picture: dark in the dark theme, pale in the light one. 0% shows the picture as it is.
                </p>
              </div>

              <div>
                <label htmlFor={opacityId} className={LABEL}>Panel opacity</label>
                <div className="flex items-center gap-3">
                  <input
                    id={opacityId}
                    type="range"
                    min={PANEL_OPACITY_MIN}
                    max={PANEL_OPACITY_MAX}
                    step={5}
                    value={panelOpacity}
                    disabled={saving}
                    onChange={e => { setPanelOpacity(Number(e.target.value)); touched(); }}
                    aria-describedby={opacityNoteId}
                    aria-valuetext={`${panelOpacity}%`}
                    className="flex-1 min-w-0 accent-amber-500 h-1 cursor-pointer pointer-coarse:h-2"
                  />
                  <span className="w-12 text-right text-xs text-gray-300 tabular-nums" aria-hidden="true">{panelOpacity}%</span>
                </div>
                <p id={opacityNoteId} className={`mt-1.5 text-[11px] leading-relaxed ${hardToRead ? "text-amber-400" : "text-gray-500"}`}>
                  {!hasPicture && "Only takes effect once a wallpaper is set. "}
                  {hardToRead
                    ? `Below ${floors.dark}% (dark theme) or ${floors.light}% (light theme) with this veil, small text on a panel can be hard to read over very bright or very dark parts of the picture.`
                    : "100% is the solid panel the app has without a wallpaper."}
                </p>
              </div>

              <label htmlFor={blurId} className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer w-fit pointer-coarse:min-h-11">
                <input
                  id={blurId}
                  type="checkbox"
                  checked={panelBlur}
                  disabled={saving}
                  onChange={e => { setPanelBlur(e.target.checked); touched(); }}
                  className="size-4 accent-amber-500 cursor-pointer"
                />
                Blur the picture behind the panels
              </label>
            </div>
          </Section>

          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" disabled={saving || !dirty} className={PRIMARY_BUTTON}>
              {saving ? <Loader2 size={12} aria-hidden="true" className="animate-spin" /> : <Save size={12} aria-hidden="true" />}
              {saving ? "Saving…" : "Save"}
            </button>
            {dirty && !saving && <span className="text-[11px] text-gray-500">Unsaved changes.</span>}
          </div>
          {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
          <p role="status" className="text-xs text-green-400 empty:hidden">{done}</p>
        </form>
      </div>
    </SettingsWithPreview>
  );
}
