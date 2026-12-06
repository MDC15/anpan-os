import { useCallback, useEffect, useId, useRef, useState } from "react";
import { CheckCircle2, Copy, Download, Loader2, ShieldCheck } from "lucide-react";
import { Section } from "./Section";
import { PasswordPrompt } from "./PasswordPrompt";
import { INPUT, LABEL, PRIMARY_BUTTON, QUIET_BUTTON, DANGER_BUTTON } from "./styles";
import { api } from "../../lib/api";
import { useAuthStore } from "../../stores/authStore";
import { useToastStore } from "../../stores/toastStore";

type Status = { enabled: boolean; recoveryCodesLeft: number };
type Setup = { setupId: string; secret: string; uri: string; qr: string };
/** What the card is doing: showing the state, or one of its steps. */
type Step =
  | { kind: "idle" }
  | { kind: "password"; then: "setup" }
  | { kind: "setup"; setup: Setup }
  | { kind: "codes"; codes: string[] }
  | { kind: "change"; action: "disable" | "recovery-codes" };

/** The server's error and whether it wants the password. */
function readError(error: { value: unknown }, fallback: string) {
  const value = error.value as { error?: string; passwordRequired?: boolean } | null;
  return { message: value?.error ?? fallback, passwordRequired: !!value?.passwordRequired };
}

/** The code field: 6 digits from the app, or a recovery code when `recovery` is set. */
function CodeField({ value, onChange, recovery = false }: { value: string; onChange: (v: string) => void; recovery?: boolean }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className={LABEL}>{recovery ? "Code from the app, or a recovery code" : "Code from the app"}</label>
      <p id={`${id}-hint`} className="mb-1.5 text-[11px] text-gray-500">
        {recovery ? "6 digits, or a recovery code like abcde-fghjk." : "The 6 digits it shows for anpan-os."}
      </p>
      <input
        id={id}
        type="text"
        value={value}
        onChange={e => onChange(e.target.value)}
        inputMode={recovery ? "text" : "numeric"}
        autoComplete="one-time-code"
        spellCheck={false}
        autoCapitalize="off"
        pattern={recovery ? undefined : "\\s*\\d{3}\\s*\\d{3}\\s*"}
        maxLength={recovery ? 32 : 8}
        aria-describedby={`${id}-hint`}
        required
        className={`${INPUT} font-mono text-base tracking-[0.3em] pointer-coarse:min-h-12`}
      />
    </div>
  );
}

/** The recovery codes, shown once, with Copy and Download. */
function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const username = useAuthStore(s => s.username);
  const text = `anpan-os recovery codes for ${username}\nEach works once, in place of a code from the authenticator app.\n\n${codes.join("\n")}\n`;
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); useToastStore.getState().push("Recovery codes copied", "success"); }
    catch { useToastStore.getState().push("Copy failed: select the codes and copy them", "error"); }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: "anpan-os-recovery-codes.txt" });
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="space-y-3">
      <p role="status" className="text-sm text-amber-200 bg-amber-500/10 border border-amber-500/25 rounded-lg px-3 py-2">
        Keep these somewhere safe. Each works once, in place of a code, if you lose your phone. <strong>They are not shown again.</strong>
      </p>
      <ol className="grid grid-cols-2 gap-x-6 gap-y-1 font-mono text-sm text-white bg-gray-950 border border-gray-800 rounded-lg p-3 select-all">
        {codes.map(c => <li key={c}>{c}</li>)}
      </ol>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => void copy()} className={QUIET_BUTTON}><Copy size={12} aria-hidden="true" /> Copy</button>
        <button type="button" onClick={download} className={QUIET_BUTTON}><Download size={12} aria-hidden="true" /> Download</button>
        <button type="button" onClick={onDone} className={`${PRIMARY_BUTTON} ml-auto`}>I have saved them</button>
      </div>
    </div>
  );
}

/**
 * Two-factor sign-in with an authenticator app: after the password, a 6-digit code from the
 * app on your phone. A passkey sign-in does not ask for it; a passkey is two factors already.
 */
export function TwoFactorSection() {
  const [status, setStatus] = useState<Status | null>(null);
  const [loadError, setLoadError] = useState("");
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [password, setPassword] = useState("");
  const [askPassword, setAskPassword] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // A failed read keeps whatever was shown, and says so with a way to try again.
  // Each read has a number; only the newest one's answer is shown, so an older read that
  // answers late cannot put back "On" after Turn off.
  const generation = useRef(0);
  const load = useCallback(async () => {
    const mine = ++generation.current;
    setLoadError("");
    try {
      const { data, error: failed } = await api.api.auth["2fa"].get();
      if (mine !== generation.current) return;
      if (data && "enabled" in data) setStatus(data);
      else setLoadError(failed ? readError(failed, "Could not read the setting").message : "Could not read the setting");
    } catch {
      if (mine === generation.current) setLoadError("Could not reach the server");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // Counts forms opened and closed. A request answers the form that sent it: if the user has
  // cancelled or opened another since, its answer only refreshes the setting shown.
  const attempt = useRef(0);
  // A form opened or closed starts with nothing running for it.
  const reset = () => { attempt.current++; setBusy(false); setStep({ kind: "idle" }); setPassword(""); setAskPassword(false); setCode(""); setError(""); };
  const openChange = (action: "disable" | "recovery-codes") => { attempt.current++; setBusy(false); setError(""); setStep({ kind: "change", action }); };

  // Whether the last request failed for want of the password, as opposed to anything else.
  const neededPassword = useRef(false);
  // The HTTP status of the last refusal: 409 means the form's own setup is gone.
  const refusedWith = useRef(0);

  /**
   * Runs a request; a 403 asking for the password shows the password field and returns null.
   * Returns undefined when the form that sent it is gone: the caller then leaves the page alone.
   */
  const run = async <T,>(request: () => Promise<{ data: T | null; error: { value: unknown } | null }>, fallback: string): Promise<T | null | undefined> => {
    const mine = attempt.current;
    const stale = () => { if (mine === attempt.current) return false; void load(); return true; };
    setBusy(true);
    setError("");
    try {
      const { data, error: failed } = await request();
      if (stale()) return undefined;
      if (failed) {
        const { message, passwordRequired } = readError(failed, fallback);
        refusedWith.current = (failed as { status?: number }).status ?? 0;
        neededPassword.current = passwordRequired;
        if (passwordRequired && !askPassword) setAskPassword(true);
        else setError(message);
        return null;
      }
      return data;
    } catch {
      if (stale()) return undefined;
      // The request may have been carried out before it failed: show what the server has now.
      setError("The request failed part-way, so it may or may not have gone through. Here is the setting as it is now.");
      neededPassword.current = false;
      // The form closes: what was typed for it goes too.
      setStep({ kind: "idle" }); setPassword(""); setAskPassword(false); setCode("");
      void load();
      return null;
    } finally {
      // A newer request may be running; it frees the buttons when it is done.
      if (mine === attempt.current) setBusy(false);
    }
  };

  const startSetup = async () => {
    const setup = await run(() => api.api.auth["2fa"].setup.post({ password: askPassword ? password : undefined }), "Could not start");
    if (setup === undefined) return;
    if (setup && "secret" in setup) { setPassword(""); setAskPassword(false); setStep({ kind: "setup", setup }); }
    else if (neededPassword.current) setStep({ kind: "password", then: "setup" });
    // Anything else, such as it having been turned on in another tab: say so, and show the
    // setting as it is now.
    else { setStep({ kind: "idle" }); void load(); }
  };

  const enable = async () => {
    if (step.kind !== "setup") return;
    const { setupId } = step.setup;
    const answer = await run(() => api.api.auth["2fa"].enable.post({ setupId, code }), "Could not turn it on");
    if (answer === undefined) return;
    if (answer && "recoveryCodes" in answer) { setCode(""); setStep({ kind: "codes", codes: answer.recoveryCodes }); void load(); }
    else {
      // Its setup expired, or it was turned on in another tab: this QR code can never work,
      // so the form closes and says why. A wrong code (400) leaves it open to try again.
      if (refusedWith.current === 409) { setStep({ kind: "idle" }); setCode(""); }
      void load();
    }
  };

  const change = async (action: "disable" | "recovery-codes") => {
    const body = { code, password: askPassword ? password : undefined };
    if (action === "disable") {
      const answer = await run(() => api.api.auth["2fa"].disable.post(body), "Could not turn it off");
      if (answer === undefined) return;
      if (answer) { useToastStore.getState().push("Two-factor sign-in is off", "success"); reset(); void load(); }
    } else {
      const answer = await run(() => api.api.auth["2fa"]["recovery-codes"].post(body), "Could not make new codes");
      if (answer === undefined) return;
      if (answer && "recoveryCodes" in answer) { setCode(""); setPassword(""); setAskPassword(false); setStep({ kind: "codes", codes: answer.recoveryCodes }); void load(); }
    }
  };

  const description = "After your password, a 6-digit code from an authenticator app on your phone, such as Google Authenticator, 1Password or Aegis. Signing in with a passkey does not ask for it.";

  return (
    <Section title="Two-factor sign-in" description={description}>
      {loadError ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 mb-3">
          <p className="flex-1 min-w-40 text-xs text-red-400">{loadError}</p>
          <button type="button" onClick={() => void load()} className={QUIET_BUTTON}>Try again</button>
        </div>
      ) : status === null && <Loader2 size={14} aria-label="Loading" className="animate-spin text-gray-500" />}

      {status && step.kind === "idle" && error && <p role="alert" className="text-xs text-red-400 mb-3">{error}</p>}
      {status && step.kind === "idle" && (
        <div className="flex flex-wrap items-center gap-3">
          {status.enabled ? (
            <p className="flex-1 min-w-48 text-xs text-green-400 inline-flex items-center gap-1.5">
              <CheckCircle2 size={13} aria-hidden="true" /> On · {status.recoveryCodesLeft} recovery code{status.recoveryCodesLeft === 1 ? "" : "s"} left
            </p>
          ) : (
            <p className="flex-1 min-w-48 text-xs text-gray-400">Off.</p>
          )}
          {status.enabled ? (
            <>
              <button type="button" onClick={() => openChange("recovery-codes")} className={QUIET_BUTTON}>New recovery codes</button>
              <button type="button" onClick={() => openChange("disable")} className={QUIET_BUTTON}>Turn off</button>
            </>
          ) : (
            <button type="button" onClick={() => void startSetup()} disabled={busy} className={PRIMARY_BUTTON}>
              {busy ? <Loader2 size={12} aria-hidden="true" className="animate-spin" /> : <ShieldCheck size={12} aria-hidden="true" />} Turn on
            </button>
          )}
        </div>
      )}

      {step.kind === "password" && (
        <form className="space-y-3" onSubmit={e => { e.preventDefault(); void startSetup(); }}>
          <PasswordPrompt value={password} onChange={setPassword} />
          {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
          <div className="flex gap-2">
            <button type="submit" disabled={busy || !password} className={PRIMARY_BUTTON}>Continue</button>
            <button type="button" onClick={reset} disabled={busy} className={QUIET_BUTTON}>Cancel</button>
          </div>
        </form>
      )}

      {step.kind === "setup" && (
        <form className="space-y-4" onSubmit={e => { e.preventDefault(); void enable(); }}>
          <ol className="list-decimal pl-5 space-y-1 text-xs text-gray-300">
            <li>In your authenticator app, add an account and scan this code.</li>
            <li>Enter the 6 digits it then shows.</li>
          </ol>
          <div className="flex flex-wrap items-start gap-4">
            {/* An <img> of the server's SVG, not its markup put in the page. */}
            <img
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(step.setup.qr)}`}
              alt="QR code for your authenticator app"
              width={176} height={176}
              className="rounded-lg bg-white p-2 shrink-0"
            />
            <div className="flex-1 min-w-48 space-y-1">
              <p className={LABEL}>Can't scan it? Enter this key</p>
              <p className="font-mono text-sm text-white break-all select-all">{step.setup.secret.match(/.{1,4}/g)?.join(" ")}</p>
              <p className="text-[11px] text-gray-500">Time-based, 6 digits, every 30 seconds.</p>
              <a href={step.setup.uri} className="text-[11px] text-sky-400 hover:underline">Open in an authenticator app on this device</a>
            </div>
          </div>
          <CodeField value={code} onChange={setCode} />
          {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
          <div className="flex gap-2">
            <button type="submit" disabled={busy || !code.trim()} className={PRIMARY_BUTTON}>
              {busy && <Loader2 size={12} aria-hidden="true" className="animate-spin" />} Turn on
            </button>
            <button type="button" onClick={reset} disabled={busy} className={QUIET_BUTTON}>Cancel</button>
          </div>
        </form>
      )}

      {step.kind === "codes" && <RecoveryCodes codes={step.codes} onDone={reset} />}

      {step.kind === "change" && (
        <form className="space-y-3" onSubmit={e => { e.preventDefault(); void change(step.action); }}>
          <p className="text-xs text-gray-300">
            {step.action === "disable"
              ? "Turning it off means your password alone signs you in again."
              : "New codes replace all the old ones, used or not."}
          </p>
          {askPassword && <PasswordPrompt value={password} onChange={setPassword} />}
          <CodeField value={code} onChange={setCode} recovery />
          {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
          <div className="flex gap-2">
            <button type="submit" disabled={busy || !code.trim() || (askPassword && !password)} className={step.action === "disable" ? DANGER_BUTTON : PRIMARY_BUTTON}>
              {busy && <Loader2 size={12} aria-hidden="true" className="animate-spin" />}
              {step.action === "disable" ? "Turn off" : "Make new codes"}
            </button>
            <button type="button" onClick={reset} disabled={busy} className={QUIET_BUTTON}>Cancel</button>
          </div>
        </form>
      )}
    </Section>
  );
}
