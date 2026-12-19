import { useCallback, useEffect, useId, useRef, useState } from "react";
import { KeyRound, Loader2, Pencil, Trash2 } from "lucide-react";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { Section } from "./Section";
import { InlineConfirm } from "./InlineConfirm";
import { PasswordPrompt } from "./PasswordPrompt";
import { INPUT, LABEL, PRIMARY_BUTTON, QUIET_BUTTON } from "./styles";
import { api } from "../../lib/api";
import { guessDeviceName } from "../../lib/device-name";
import { PasswordRequiredError, useAuthStore } from "../../stores/authStore";
import { useToastStore } from "../../stores/toastStore";

interface Credential {
  id: number;
  deviceName: string | null;
  rpId: string;
  createdAt: string | Date;
  lastUsedAt: string | Date | null;
}

const day = (d: string | Date) => new Date(d).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** One passkey: its name, where it works and when it was used, with Rename and Remove. */
function PasskeyRow({ passkey, onChanged }: { passkey: Credential; onChanged: () => void }) {
  const inputId = useId();
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(passkey.deviceName ?? "");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const label = passkey.deviceName || "Passkey";
  // A passkey works only on the address it was made at; this marks the one in use now.
  const here = passkey.rpId === location.hostname;

  /**
   * One change, however it ends. A request that fails part-way may still have been carried out,
   * so the list is read again after a failure too.
   */
  const attempt = async (request: () => Promise<{ error: { value: unknown } | null }>, failed: string, done: () => void) => {
    setBusy(true);
    try {
      const { error } = await request();
      if (error) throw new Error((error.value as { error?: string } | null)?.error ?? failed);
      done();
    } catch (e) {
      useToastStore.getState().push(e instanceof Error && e.message ? e.message : failed, "error");
    } finally {
      setBusy(false);
      onChanged();
    }
  };

  const rename = () => attempt(
    () => api.api.auth.passkey.credentials({ id: String(passkey.id) }).patch({ deviceName: name }),
    "Could not rename it",
    () => setRenaming(false),
  );

  const remove = () => attempt(
    () => api.api.auth.passkey.credentials({ id: String(passkey.id) }).delete(),
    "Could not remove it",
    () => { setConfirming(false); useToastStore.getState().push(`Removed ${label}`, "success"); },
  );

  return (
    <li className="py-3 flex flex-wrap items-center gap-x-3 gap-y-2">
      <KeyRound size={16} aria-hidden="true" className="text-amber-400 shrink-0" />
      {renaming ? (
        <form className="flex-1 min-w-48 flex flex-wrap gap-2" onSubmit={e => { e.preventDefault(); void rename(); }}>
          <label htmlFor={inputId} className="sr-only">Name for this passkey</label>
          <input id={inputId} value={name} onChange={e => setName(e.target.value)} maxLength={64} required autoFocus className={`${INPUT} flex-1 min-w-40`} />
          <button type="submit" disabled={busy || !name.trim()} className={PRIMARY_BUTTON}>Save</button>
          <button type="button" disabled={busy} onClick={() => { setRenaming(false); setName(passkey.deviceName ?? ""); }} className={QUIET_BUTTON}>Cancel</button>
        </form>
      ) : (
        <div className="flex-1 min-w-48">
          <p className="text-sm text-white wrap-anywhere">{label}</p>
          <p className="text-[11px] text-gray-500">
            Works at <span className={here ? "text-gray-300" : ""}>{passkey.rpId}</span>{here ? " (this address)" : ""}
            {" · "}added {day(passkey.createdAt)}
            {" · "}{passkey.lastUsedAt ? `last used ${day(passkey.lastUsedAt)}` : "never used"}
          </p>
        </div>
      )}
      {!renaming && (
        <div className="flex items-center gap-1.5 ml-auto">
          <button type="button" disabled={busy} onClick={() => { setConfirming(false); setName(passkey.deviceName ?? ""); setRenaming(true); }} aria-label={`Rename ${label}`} className={QUIET_BUTTON}>
            <Pencil size={12} aria-hidden="true" /> Rename
          </button>
          <InlineConfirm
            label="Remove" icon={<Trash2 size={12} aria-hidden="true" />} confirmLabel="Remove" busyLabel="Removing…"
            subject={`passkey ${label}`} confirming={confirming} busy={busy}
            onAsk={() => setConfirming(true)} onCancel={() => setConfirming(false)} onConfirm={() => void remove()}
          />
        </div>
      )}
    </li>
  );
}

/**
 * Every passkey of the signed-in user, and adding another: one per device, or a security key
 * as a spare. Each works only at the address it was made at, which the list shows.
 */
export function PasskeysSection() {
  const passkeyEnabled  = useAuthStore(s => s.loginMethods.passkey);
  const registerPasskey = useAuthStore(s => s.registerPasskey);
  const nameId = useId();
  const supported = browserSupportsWebAuthn();
  const [list, setList] = useState<Credential[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState(guessDeviceName);
  const [password, setPassword] = useState("");
  const [askPassword, setAskPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // A failed read is not an empty list: what was shown stays, and it says so.
  // Only the newest read's answer is shown: one that answers late cannot bring back a
  // passkey removed since.
  const generation = useRef(0);
  // Left and come back to: an answer for the section that was there before must not land.
  const mounted = useRef(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a counter, not a DOM node: bumping its current value is the point
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; }; }, []);
  const load = useCallback(async () => {
    if (!mounted.current) return;
    const mine = ++generation.current;
    setLoadError("");
    try {
      const { data, error: failed } = await api.api.auth.passkey.credentials.get();
      if (mine !== generation.current || !mounted.current) return;
      if (!Array.isArray(data)) {
        setLoadError((failed?.value as { error?: string } | null)?.error ?? "Could not read your passkeys");
        return;
      }
      const credentials = data as Credential[];
      setList(credentials);
      useAuthStore.setState({ hasPasskey: credentials.length > 0 });
    } catch {
      if (mine === generation.current) setLoadError("Could not reach the server");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const add = async () => {
    setBusy(true);
    setError("");
    try {
      await registerPasskey(name.trim() || guessDeviceName(), askPassword ? password : undefined);
      useToastStore.getState().push("Passkey added", "success");
      setAdding(false);
      setPassword("");
      setAskPassword(false);
      setName(guessDeviceName());
      await load();
    } catch (e) {
      if (e instanceof PasswordRequiredError) {
        setAskPassword(true);
        if (askPassword) setError(e.message);
      } else {
        // Cancelling the browser's own prompt is not worth an alarm.
        if (e instanceof Error && e.name === "InvalidStateError") setError("This device already has a passkey for anpan-os. Pick another device or security key, or remove the old one first.");
        else setError(e instanceof Error && e.name !== "NotAllowedError" ? e.message : "");
        // Anything but the browser's prompt being cancelled may have saved it before failing.
        if (!(e instanceof Error && (e.name === "NotAllowedError" || e.name === "InvalidStateError"))) void load();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title="Passkeys"
      description="Sign in with your fingerprint, face or a security key instead of a password. Add one for each device you use, and a spare."
      actions={passkeyEnabled && supported && !adding && (
        <button type="button" onClick={() => setAdding(true)} className={QUIET_BUTTON}>
          <KeyRound size={12} aria-hidden="true" /> Add passkey
        </button>
      )}
    >
      {!passkeyEnabled && <p className="text-xs text-gray-400 mb-3">Passkey sign-in is turned off on this server.</p>}
      {passkeyEnabled && !supported && <p className="text-xs text-gray-400 mb-3">This browser cannot make passkeys.</p>}

      {adding && (
        <form className="space-y-3 mb-4 p-3 rounded-lg border border-gray-800 bg-gray-950/40" onSubmit={e => { e.preventDefault(); void add(); }}>
          <div>
            <label htmlFor={nameId} className={LABEL}>Name</label>
            <input id={nameId} value={name} onChange={e => setName(e.target.value)} maxLength={64} required className={INPUT} />
          </div>
          {askPassword && <PasswordPrompt value={password} onChange={setPassword} />}
          {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy || (askPassword && !password)} className={PRIMARY_BUTTON}>
              {busy && <Loader2 size={12} aria-hidden="true" className="animate-spin" />}
              {busy ? "Waiting for your device…" : "Continue"}
            </button>
            <button type="button" onClick={() => { setAdding(false); setError(""); setAskPassword(false); setPassword(""); }} disabled={busy} className={QUIET_BUTTON}>Cancel</button>
          </div>
        </form>
      )}

      {loadError && (
        <div role="alert" className="flex flex-wrap items-center gap-3 mb-3">
          <p className="flex-1 min-w-40 text-xs text-red-400">{loadError}</p>
          <button type="button" onClick={() => void load()} className={QUIET_BUTTON}>Try again</button>
        </div>
      )}
      {list === null ? (
        !loadError && 
        <Loader2 size={14} aria-label="Loading" className="animate-spin text-gray-500" />
      ) : list.length === 0 ? (
        <p className="text-xs text-gray-400">No passkeys yet.</p>
      ) : (
        <ul className="divide-y divide-gray-800 -my-3">
          {list.map(pk => <PasskeyRow key={pk.id} passkey={pk} onChanged={() => void load()} />)}
        </ul>
      )}
    </Section>
  );
}
