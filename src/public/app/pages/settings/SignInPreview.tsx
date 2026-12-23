import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Globe, House, Monitor, Moon, Smartphone, Sun, type LucideIcon } from "lucide-react";
import { AuthCard } from "../../components/AuthCard";
import { SignInMethods } from "../../components/SignInMethods";
import { TARGET } from "../account/styles";
import type { Branding } from "../../lib/branding";
import { fitPreview, PREVIEW_SCREENS, type PreviewScreen, type Size } from "../../lib/preview-fit";
import { signInOptionsFor, type SignInChoices, type SignInPlace } from "../../lib/sign-in-options";
import { useAuthStore } from "../../stores/authStore";
import { useThemeStore, type ResolvedTheme } from "../../stores/themeStore";

/** A row of buttons of which one is on, such as Dark / Light. */
function Toggle<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: readonly { value: T; label: string; icon: LucideIcon }[];
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="inline-flex rounded-lg border border-gray-700 bg-gray-900 p-0.5">
      {options.map(({ value: v, label: text, icon: Icon }) => (
        <button
          key={v}
          type="button"
          aria-pressed={v === value}
          onClick={() => onChange(v)}
          className={`inline-flex items-center justify-center gap-1.5 px-2.5 py-1 rounded-md text-xs transition-colors ${TARGET} ${
            v === value ? "bg-gray-700 text-white" : "text-gray-400 hover:text-white"
          }`}
        >
          <Icon size={12} aria-hidden="true" /> {text}
        </button>
      ))}
    </div>
  );
}

const THEMES = [
  { value: "dark", label: "Dark", icon: Moon },
  { value: "light", label: "Light", icon: Sun },
] as const satisfies readonly { value: ResolvedTheme; label: string; icon: LucideIcon }[];

const SCREENS = [
  { value: "desktop", label: "Desktop", icon: Monitor },
  { value: "phone", label: "Phone", icon: Smartphone },
] as const satisfies readonly { value: PreviewScreen; label: string; icon: LucideIcon }[];

const PLACES = [
  { value: "local", label: "Local network", icon: House },
  { value: "away", label: "Elsewhere", icon: Globe },
] as const;

/**
 * The sign-in screen as a visitor would see it, drawn by the real AuthCard and sign-in
 * controls with the values given (saved or not), shrunk to the space it has.
 *
 * - Shrunk: drawn at a real screen's size (desktop or phone) and scaled down with a
 *   transform, by the factor `fitPreview` works out from the space measured here; the frame
 *   keeps that screen's shape.
 * - Inert: nothing in it can be focused, clicked or read out one control at a time; it is one
 *   image to assistive technology, named by its label.
 * - Themed on its own: `data-theme` on the drawing picks Dark or Light for it alone
 *   (theme.css), so the visitor's view in either theme can be seen without changing one's own.
 *
 * It fills the height it is given: SettingsWithPreview's column, or its dialog.
 *
 * @param branding - What to draw: the saved branding, with any unsaved changes on top
 * @param signIn   - The authentication choices and where the screen is seen from; the
 *                   sign-in options are worked out from them. Null while they are not known:
 *                   then the options this browser's own sign-in page was given are shown.
 * @param note     - A line under the controls, such as what of the page the preview follows
 */
export function SignInPreview({ branding, signIn, note }: {
  branding: Branding;
  signIn: { choices: SignInChoices; place: SignInPlace } | null;
  note?: ReactNode;
}) {
  const [theme, setTheme] = useState<ResolvedTheme>(() => useThemeStore.getState().resolved);
  const [device, setDevice] = useState<PreviewScreen>("desktop");
  // Null until chosen: where the admin is now, once the settings say.
  const [seenFrom, setSeenFrom] = useState<"local" | "away" | null>(null);
  const storedOptions = useAuthStore(s => s.loginMethods);

  const stageRef = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState<Size>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSpace({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  const screen = PREVIEW_SCREENS[device];
  const fit = fitPreview(screen, space);
  const place = seenFrom ?? (signIn?.place.local === false ? "away" : "local");
  const options = signIn
    ? signInOptionsFor(signIn.choices, { ...signIn.place, local: place === "local" })
    : storedOptions;

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Toggle label="Theme of the preview" value={theme} options={THEMES} onChange={setTheme} />
        <Toggle label="Screen size" value={device} options={SCREENS} onChange={setDevice} />
        {signIn && <Toggle label="Seen from" value={place} options={PLACES} onChange={setSeenFrom} />}
      </div>
      {note && <p className="text-[11px] text-gray-500 leading-relaxed">{note}</p>}

      <div ref={stageRef} className="flex-1 min-h-0 overflow-hidden flex items-start justify-center">
        {fit && (
          <div
            role="img"
            aria-label={`Preview of the sign-in screen: ${theme} theme, ${device === "phone" ? "phone" : "desktop"} size`}
            className="relative shrink-0 overflow-hidden rounded-lg ring-1 ring-gray-700 shadow-lg"
            style={{ width: fit.width, height: fit.height }}
          >
            <div
              inert
              data-theme={theme}
              className="absolute left-0 top-0 origin-top-left select-none"
              style={{ width: screen.width, height: screen.height, transform: `scale(${fit.scale})` }}
            >
              <AuthCard title="Sign in" branding={branding} preview>
                <SignInMethods options={options} />
              </AuthCard>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
