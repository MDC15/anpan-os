import { useId } from "react";
import { INPUT, LABEL } from "./styles";

/**
 * The current password, asked for when the server wants it before a change to how you sign
 * in. It does not when the session began moments ago, so this shows only once asked.
 */
export function PasswordPrompt({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className={LABEL}>Your current password</label>
      <p id={`${id}-hint`} className="mb-1.5 text-[11px] text-gray-500">Asked again before changing how you sign in.</p>
      <input
        id={id}
        type="password"
        value={value}
        onChange={e => onChange(e.target.value)}
        autoComplete="current-password"
        aria-describedby={`${id}-hint`}
        required
        autoFocus
        className={INPUT}
      />
    </div>
  );
}
