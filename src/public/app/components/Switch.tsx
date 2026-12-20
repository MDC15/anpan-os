import { useId, type ReactNode } from "react";

/**
 * An on/off switch with its label and an optional hint, in the style of the backup page's
 * "Copy while running": a button with role="switch", so it reads as on/off rather than as a
 * checked box. (The native `<input type="checkbox" switch>` is Safari-only so far.)
 */
export function Switch({ checked, onChange, label, hint, disabled = false }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  hint?: ReactNode;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex items-start gap-3">
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-describedby={hint ? `${id}-hint` : undefined}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative inline-flex w-9 h-5 mt-0.5 shrink-0 rounded-full transition-colors disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 ${checked ? "bg-switch-on" : "bg-switch-off"}`}
      >
        <span className={`inline-block w-3.5 h-3.5 rounded-full bg-white shadow transition-transform mt-[3px] ${checked ? "translate-x-[18px]" : "translate-x-[3px]"}`} />
      </button>
      <div className="min-w-0">
        {/* A button is labelable: the label names it, and clicking the words toggles it. */}
        <label htmlFor={id} className={`block text-sm ${disabled ? "text-gray-500" : "text-gray-200 cursor-pointer"}`}>
          {label}
        </label>
        {hint && <p id={`${id}-hint`} className="text-[11px] text-gray-500 mt-0.5 leading-relaxed">{hint}</p>}
      </div>
    </div>
  );
}
