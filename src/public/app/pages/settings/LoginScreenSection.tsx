import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Loader2, Monitor, Save } from "lucide-react";
import { Pane } from "../account/Pane";
import { Section } from "../account/Section";
import { INPUT, LABEL, PRIMARY_BUTTON, QUIET_BUTTON } from "../account/styles";
import { api } from "../../lib/api";
import { DEFAULT_BRANDING, isNotOlder, parseBranding, previewBranding } from "../../lib/branding";
import { savedSignInChoices, type SignInChoices, type SignInPlace } from "../../lib/sign-in-options";
import { CARD_OPACITY_MAX, CARD_OPACITY_MIN, CARD_OPACITY_READABLE } from "../../../../constants/branding";
import { useBrandingStore } from "../../stores/brandingStore";
import { BrandingImageSlot, type BrandingView } from "./BrandingImageSlot";
import { SettingsWithPreview } from "./SettingsWithPreview";
import { SignInPreview } from "./SignInPreview";

/** GET /api/settings/branding, as the server answers it. */
type View = NonNullable<Awaited<ReturnType<typeof api.api.settings.branding.get>>["data"]>;

/**
 * Server settings → Login screen: the title, logo and background of the screens shown before
 * sign-in (sign-in, first-time setup, the passkey offer), and of every browser tab's title.
 *
 * What is set here is public: anyone who can reach this server sees it, with no sign-in, and
 * that can include the internet through a tunnel. Hence the machine's name is only ever offered
 * as a button, never filled in by the server.
 *
 * Beside it (or behind a button) a preview of the sign-in screen shows what is set here before
 * it is saved: the title being typed, a picture chosen but not uploaded, the card as the
 * slider and switch stand. Its sign-in options are the saved ones from Authentication.
 */
export function LoginScreenSection({ hidden }: { hidden: boolean }) {
  const [view, setView] = useState<View | null>(null);
  const [loadError, setLoadError] = useState("");
  const [title, setTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [filled, setFilled] = useState(false);
  const titleId = useId();
  const hintId = useId();
  // What is chosen here but not saved, for the preview.
  const [pendingLogo, setPendingLogo] = useState<string | null>(null);
  const [pendingBackground, setPendingBackground] = useState<string | null>(null);
  const [card, setCard] = useState<{ cardOpacity: number; cardBlur: boolean } | null>(null);
  const signIn = useSavedSignIn(hidden);

  /** The version of the newest answer taken. */
  const shownVersion = useRef(0);
  /** Whether this section is on screen: an answer that arrives after it left is not its to take. */
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  /** Take a server answer: this page's copy, and the branding the tab and screens use. */
  const adopt = useCallback((next: View) => {
    // Answers to requests made close together (an upload, then a title) can arrive in either
    // order: one older than what is shown is dropped, not allowed to put the old values back.
    if (!alive.current) {
      // This section has been left, so its page state is not its to set, but the change was
      // confirmed by the server: the shared branding (the tab title, the browser's saved copy)
      // is brought up to date from the server instead of left as it was until a reload.
      void useBrandingStore.getState().load();
      return;
    }
    if (!isNotOlder(next.version, shownVersion.current)) return;
    shownVersion.current = next.version;
    setView(next);
    const branding = parseBranding(next.branding);
    if (branding) useBrandingStore.getState().apply(branding);
  }, []);

  const load = useCallback(async () => {
    setLoadError("");
    try {
      const { data, error: failed } = await api.api.settings.branding.get();
      if (data) { adopt(data); setTitle(data.customTitle); }
      else setLoadError((failed?.value as { error?: string } | null)?.error ?? "Could not read the settings");
    } catch {
      setLoadError("Could not reach the server");
    }
  }, [adopt]);
  useEffect(() => { void load(); }, [load]);

  /** Read the view again, leaving a title being typed alone. */
  const refresh = useCallback(async () => {
    try {
      const { data } = await api.api.settings.branding.get();
      if (data) adopt(data);
    } catch {
      // The change itself was confirmed by the image's own message; the next load catches up.
    }
  }, [adopt]);

  /**
   * After an image changed: adopt the view the server answered with, which is complete, so the
   * confirmed change shows even if a second request would fail. Only an answer without one
   * (it always has it) falls back to reading it again. A title being typed is left alone.
   */
  const changed = useCallback((answer: BrandingView | undefined) => {
    if (answer) adopt(answer);
    else void refresh();
  }, [adopt, refresh]);

  if (!view) {
    return (
      <Pane title="Login screen" description="How the screens before sign-in look." hidden={hidden}>
        {loadError ? (
          <div role="alert" className="flex flex-wrap items-center gap-3">
            <p className="flex-1 min-w-40 text-xs text-red-400">{loadError}</p>
            <button type="button" onClick={() => void load()} className={QUIET_BUTTON}>Try again</button>
          </div>
        ) : <Loader2 size={14} aria-label="Loading" className="animate-spin text-gray-500" />}
      </Pane>
    );
  }

  const savedBranding = parseBranding(view.branding) ?? DEFAULT_BRANDING;
  const shown = previewBranding(savedBranding, {
    title,
    logoUrl: pendingLogo,
    backgroundUrl: pendingBackground,
    ...card,
  });

  const trimmed = title.trim();
  const length = [...trimmed].length;
  const tooLong = length > view.titleMax;
  const dirty = trimmed !== view.customTitle;

  const save = async () => {
    const sent = title;
    setSaving(true);
    setError("");
    setSaved("");
    try {
      const { data, error: failed } = await api.api.settings.branding.put({ title: sent });
      if (failed || !data) {
        setError((failed?.value as { error?: string } | null)?.error ?? "Could not save the title");
        return;
      }
      adopt(data);
      // What was typed since the save started stays; otherwise show what the server kept.
      setTitle(now => (now === sent ? data.customTitle : now));
      setFilled(false);
      setSaved(data.customTitle ? "Saved. The title is shown on the sign-in screens and in the tab." : `Saved. The default title, “${data.defaultTitle}”, is shown.`);
    } catch {
      setError("The request failed part-way, so the title may or may not have been saved. Reload to see it as it is now.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsWithPreview
      title="Login screen"
      description="What everyone sees before signing in: the sign-in, first-time setup and passkey screens, and the title of this server's browser tabs. These are public: anyone who can reach this server sees them, with no sign-in."
      hidden={hidden}
      previewTitle="Preview"
      preview={<SignInPreview branding={shown} signIn={signIn} note="Shows the changes on this page before they are saved. The sign-in options are those saved in Authentication." />}
    >
      <div className="flex flex-col gap-4 max-w-3xl">
        <Section title="Title" description={<>Shown instead of “{view.defaultTitle}” as the heading and in the tab, so two servers can be told apart. Leave it blank to use “{view.defaultTitle}”.</>}>
          <form onSubmit={e => { e.preventDefault(); void save(); }} className="space-y-3">
            <div>
              <label htmlFor={titleId} className={LABEL}>Title</label>
              <input
                id={titleId}
                type="text"
                value={title}
                onChange={e => { setTitle(e.target.value); setError(""); setSaved(""); setFilled(false); }}
                placeholder={view.defaultTitle}
                autoComplete="off"
                spellCheck={false}
                aria-describedby={hintId}
                aria-invalid={tooLong || undefined}
                className={INPUT}
              />
              <p id={hintId} className={`mt-1.5 text-[11px] leading-relaxed ${tooLong ? "text-red-400" : "text-gray-500"}`}>
                {length}/{view.titleMax} characters.
                {" "}anpan-os never puts this machine's name on the sign-in page by itself, because the page can be reached from the internet through a tunnel. Use the button to fill it in, then save, if you want it there.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => { setTitle(view.machineName); setError(""); setSaved(""); setFilled(true); }}
                disabled={saving || !view.machineName}
                className={QUIET_BUTTON}
              >
                <Monitor size={12} aria-hidden="true" /> Use this machine's name
              </button>
              <button type="submit" disabled={!dirty || saving || tooLong} className={PRIMARY_BUTTON}>
                {saving ? <Loader2 size={12} aria-hidden="true" className="animate-spin" /> : <Save size={12} aria-hidden="true" />}
                {saving ? "Saving…" : "Save title"}
              </button>
              {dirty && !saving && <span className="text-[11px] text-gray-500">Unsaved changes.</span>}
            </div>

            {filled && !saved && (
              <p role="status" className="text-[11px] text-gray-400">
                Filled in with this machine's name, “{view.machineName}”. Save to use it.
              </p>
            )}
            {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
            <p role="status" className="text-xs text-green-400 empty:hidden">{saved}</p>
          </form>
        </Section>

        <Section title="Logo">
          <BrandingImageSlot kind="logo" current={view.branding.logoUrl} onChanged={changed} onPending={setPendingLogo} />
        </Section>

        <Section title="Background image">
          <BrandingImageSlot kind="background" current={view.branding.backgroundUrl} onChanged={changed} onPending={setPendingBackground} />
        </Section>

        <Section
          title="Sign-in card"
          description="How see-through the sign-in card is over the background image, and whether the picture behind it is blurred. Without a background image the card is always solid."
        >
          <CardOpacity saved={view.branding.cardOpacity} savedBlur={view.branding.cardBlur} hasBackground={view.branding.backgroundUrl !== null} onSaved={adopt} onDraft={setCard} />
        </Section>
      </div>
    </SettingsWithPreview>
  );
}

/**
 * The saved authentication settings, read only, for the preview's sign-in options: fetched each
 * time the page is shown, as they may have been saved in Authentication meanwhile. Null until
 * known, or when they cannot be read (the preview then shows this browser's own options).
 */
function useSavedSignIn(hidden: boolean): { choices: SignInChoices; place: SignInPlace } | null {
  const [signIn, setSignIn] = useState<{ choices: SignInChoices; place: SignInPlace } | null>(null);
  useEffect(() => {
    if (hidden) return;
    let current = true;
    void (async () => {
      try {
        const { data } = await api.api.settings.auth.get();
        if (current && data && "settings" in data) {
          setSignIn({ choices: savedSignInChoices(data), place: { local: data.here.local, locks: data.locks } });
        }
      } catch {
        // Kept as it was; the page's own settings do not depend on it.
      }
    })();
    return () => { current = false; };
  }, [hidden]);
  return signIn;
}

/**
 * The sign-in card's opacity over the background picture: a slider and its own Save, apart
 * from the title's, so one can be changed without the other.
 */
function CardOpacity({ saved, savedBlur, hasBackground, onSaved, onDraft }: {
  saved: number;
  savedBlur: boolean;
  hasBackground: boolean;
  onSaved: (next: View) => void;
  /** Told the slider and switch as they stand, saved or not, for the page's preview. */
  onDraft: (draft: { cardOpacity: number; cardBlur: boolean }) => void;
}) {
  const [value, setValue] = useState(saved);
  const [blur, setBlur] = useState(savedBlur);
  const onDraftRef = useRef(onDraft);
  useEffect(() => { onDraftRef.current = onDraft; }, [onDraft]);
  useEffect(() => { onDraftRef.current({ cardOpacity: value, cardBlur: blur }); }, [value, blur]);
  const blurId = useId();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const sliderId = useId();
  const noteId = useId();
  // Each visitor has their own theme, so the warning names both floors.
  const hardToRead = value < CARD_OPACITY_READABLE.dark || value < CARD_OPACITY_READABLE.light;

  const save = async () => {
    setSaving(true);
    setError("");
    setDone("");
    try {
      const { data, error: failed } = await api.api.settings.branding.card.put({ opacity: value, blur });
      if (failed || !data) {
        setError((failed?.value as { error?: string } | null)?.error ?? "Could not save the card's opacity");
        return;
      }
      onSaved(data);
      setDone(`Saved: ${data.branding.cardOpacity}%${data.branding.cardBlur ? ", blurred" : ""}.`);
    } catch {
      setError("The request failed part-way, so the change may or may not have been saved. Reload to see it as it is now.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={e => { e.preventDefault(); void save(); }} className="space-y-3">
      <div>
        <label htmlFor={sliderId} className={LABEL}>Opacity</label>
        <div className="flex items-center gap-3">
          <input
            id={sliderId}
            type="range"
            min={CARD_OPACITY_MIN}
            max={CARD_OPACITY_MAX}
            step={5}
            value={value}
            onChange={e => { setValue(Number(e.target.value)); setError(""); setDone(""); }}
            aria-describedby={noteId}
            aria-valuetext={`${value}%`}
            className="flex-1 min-w-0 accent-amber-500 h-1 cursor-pointer pointer-coarse:h-2"
          />
          <span className="w-12 text-right text-xs text-gray-300 tabular-nums" aria-hidden="true">{value}%</span>
        </div>
        <p id={noteId} className={`mt-1.5 text-[11px] leading-relaxed ${hardToRead ? "text-amber-400" : "text-gray-500"}`}>
          {!hasBackground && "Only takes effect once a background image is set. "}
          {hardToRead
            ? `Below ${CARD_OPACITY_READABLE.dark}% (dark theme) or ${CARD_OPACITY_READABLE.light}% (light theme), small text on the card can be hard to read over very bright or very dark parts of the picture.`
            : "100% is a solid card."}
        </p>
      </div>
      <label htmlFor={blurId} className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer w-fit pointer-coarse:min-h-11">
        <input
          id={blurId}
          type="checkbox"
          checked={blur}
          onChange={e => { setBlur(e.target.checked); setError(""); setDone(""); }}
          className="size-4 accent-amber-500 cursor-pointer"
        />
        Blur the picture behind the card
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={saving || (value === saved && blur === savedBlur)} className={PRIMARY_BUTTON}>
          {saving ? <Loader2 size={12} aria-hidden="true" className="animate-spin" /> : <Save size={12} aria-hidden="true" />}
          {saving ? "Saving…" : "Save card"}
        </button>
        {(value !== saved || blur !== savedBlur) && !saving && <span className="text-[11px] text-gray-500">Unsaved changes.</span>}
      </div>
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
      <p role="status" className="text-xs text-green-400 empty:hidden">{done}</p>
    </form>
  );
}
