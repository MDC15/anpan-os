import React, { useState, useEffect, useId } from "react";
import { AuthCard } from "../components/AuthCard";
import { PasswordRequiredError, useAuthStore } from "../stores/authStore";
import { guessDeviceName } from "../lib/device-name";
import { useShallow } from "zustand/react/shallow";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";

/** Post-login prompt to register a passkey. Auto-skips when WebAuthn is unavailable or passkey is disabled. */
export function PasskeySetupPage() {
  const { registerPasskey, skipPasskeySetup, loginMethods } = useAuthStore(
    useShallow(s => ({
      registerPasskey:  s.registerPasskey,
      skipPasskeySetup: s.skipPasskeySetup,
      loginMethods:     s.loginMethods,
    })),
  );
  const [loading, setLoading] = useState(false);
  const [error, setError]     = useState("");
  const [done, setDone]       = useState(false);
  // Asked for only if the server wants it: some time after signing in, a new passkey needs the
  // password again.
  const [askPassword, setAskPassword] = useState(false);
  const [password, setPassword] = useState("");
  const passwordId = useId();

  // Skip silently if browser/context doesn't support WebAuthn, or passkey is disabled.
  useEffect(() => {
    if (!browserSupportsWebAuthn() || !loginMethods.passkey) {
      skipPasskeySetup();
    }
  }, [skipPasskeySetup, loginMethods.passkey]);

  if (!browserSupportsWebAuthn() || !loginMethods.passkey) {
    return null;
  }

  async function handleRegister(e?: React.FormEvent) {
    e?.preventDefault();
    setError("");
    setLoading(true);
    try {
      await registerPasskey(guessDeviceName(), askPassword ? password : undefined);
      setDone(true);
      // Short delay so the user sees the success state, then go to app.
      setTimeout(() => skipPasskeySetup(), 1200);
    } catch (err) {
      if (err instanceof PasswordRequiredError && !askPassword) setAskPassword(true);
      else if (err instanceof Error && err.name === "NotAllowedError") setError("");
      else setError(err instanceof Error ? err.message : "Passkey registration failed");
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthCard title="Add a passkey" subtitle="Account created">
      {done ? (
        <div className="flex flex-col items-center gap-3 py-4">
          <span className="text-4xl">✅</span>
          <p className="text-green-400 text-sm font-medium">Passkey registered!</p>
          <p className="text-gray-500 text-xs">Taking you to the dashboard…</p>
        </div>
      ) : (
        <>
          <p className="text-sm text-gray-400 mb-5">
            Use your fingerprint, face, or device PIN to sign in instantly — no password needed next time.
          </p>

          {/* A form, so Enter in the password field sets up the passkey. Skip stays outside it. */}
          <form onSubmit={e => void handleRegister(e)}>
          {askPassword && (
            <div className="mb-4">
              <label htmlFor={passwordId} className="block text-sm text-gray-400 mb-1">Your password</label>
              <p id={`${passwordId}-hint`} className="text-xs text-gray-500 mb-1.5">Asked again before adding a way to sign in.</p>
              <input
                id={passwordId}
                type="password"
                value={password}
                onChange={e => setPassword(e.currentTarget.value)}
                autoComplete="current-password"
                aria-describedby={`${passwordId}-hint`}
                required
                autoFocus
                className="w-full bg-gray-800 border border-gray-700 text-white rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 focus:border-transparent"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={loading || (askPassword && !password)}
            className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black text-sm font-semibold transition-colors disabled:opacity-50 mb-3"
          >
            {loading ? (
              <span className="w-4 h-4 border-2 border-black/40 border-t-transparent rounded-full animate-spin" />
            ) : (
              <span className="text-base">🔑</span>
            )}
            {loading ? "Waiting for authenticator…" : "Set up passkey"}
          </button>
          </form>

          <button
            type="button"
            onClick={skipPasskeySetup}
            disabled={loading}
            className="w-full px-4 py-2 text-sm text-gray-500 hover:text-gray-300 transition-colors disabled:opacity-50"
          >
            Skip for now
          </button>

          {error && (
            <p className="mt-3 text-red-400 text-xs bg-red-500/10 border border-red-500/20 rounded-lg p-2">
              {error}
            </p>
          )}
        </>
      )}
    </AuthCard>
  );
}
