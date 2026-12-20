import { useRef, useState } from "react";
import { Check, Monitor, Moon, Sun } from "lucide-react";
import { AnchoredMenu } from "./AnchoredMenu";
import { useThemeStore, type ThemeChoice } from "../stores/themeStore";
import { TARGET } from "../pages/account/styles";

const CHOICES: { value: ThemeChoice; label: string; Icon: typeof Sun }[] = [
  { value: "system", label: "System", Icon: Monitor },
  { value: "light",  label: "Light",  Icon: Sun     },
  { value: "dark",   label: "Dark",   Icon: Moon    },
];

/**
 * The top bar's theme button and its menu: System, Light or Dark. The button shows the
 * icon of the current choice, and the menu marks it.
 */
export function ThemeMenu({ className = "", onOpen }: {
  className?: string;
  /** Called as the menu opens, for the bar to close its other menus. */
  onOpen?: () => void;
}) {
  const choice    = useThemeStore(s => s.choice);
  const resolved  = useThemeStore(s => s.resolved);
  const setChoice = useThemeStore(s => s.setChoice);
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const current = CHOICES.find(c => c.value === choice) ?? CHOICES[0]!;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => { if (!open) onOpen?.(); setOpen(!open); }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Theme: ${current.label}`}
        title={`Theme: ${current.label}`}
        className={`inline-flex items-center justify-center p-1.5 rounded-lg transition-colors shrink-0 ${TARGET} ${
          open ? "bg-gray-800 text-white" : "text-gray-400 hover:text-white hover:bg-gray-800"
        } ${className}`}
      >
        <current.Icon size={15} aria-hidden="true" />
      </button>

      {open && (
        <AnchoredMenu anchor={buttonRef} onClose={() => setOpen(false)} label="Theme" className="w-48">
          {CHOICES.map(({ value, label, Icon }) => (
            <button
              key={value}
              type="button"
              role="menuitemradio"
              aria-checked={choice === value}
              onClick={() => { setChoice(value); setOpen(false); }}
              className="w-full flex items-center gap-2.5 px-3 py-1.5 pointer-coarse:min-h-11 rounded-lg hover:bg-gray-700 focus-visible:bg-gray-700 text-gray-200 text-left transition-colors"
            >
              <Icon size={14} aria-hidden="true" className="text-gray-400 shrink-0" />
              <span className="flex-1">
                {label}
                {/* What "System" currently amounts to. */}
                {value === "system" && choice === "system" && <span className="text-gray-500 text-xs"> ({resolved})</span>}
              </span>
              {choice === value && <Check size={14} aria-hidden="true" className="text-amber-400 shrink-0" />}
            </button>
          ))}
        </AnchoredMenu>
      )}
    </>
  );
}
