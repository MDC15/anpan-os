import React, { useId, useState } from "react";
import { AuthCard }    from "../components/AuthCard";
import { SubmitButton } from "../components/SubmitButton";
import { ErrorMsg }    from "../components/ErrorMsg";
import { api }         from "../lib/api";
import { useAuthStore } from "../stores/authStore";
import { useShallow } from "zustand/react/shallow";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { SignInMethods } from "../components/SignInMethods";
import { offersSignIn } from "../lib/sign-in-options";
import { useOnPageRestore } from "../lib/restored-page";

const webAuthnSupported = browserSupportsWebAuthn();

/** Login screen supporting password form and/or passkey sign-in based on server-configured methods. */
export function LoginPage({ onSuccess }: { onSuccess: (username: string) => Promise<void> }) {
  const { loginWithPasskey, loginMethods } = useAuthStore(
    useShallow(s => ({ loginWithPasskey: s.loginWithPasskey, loginMethods: s.loginMethods })),
  );

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError]       = useState("");
  const [loading, setLoading]   = useState(false);
  const [pkLoading, setPkLoading] = useState(false);
  const [oidcLoading, setOidcLoading] = useState(false);
  // Set after a right password, when the account also wants a code.
  const [ticket, setTicket]     = useState<string | null>(null);
  const [code, setCode]         = useState("");
  const [recovery, setRecovery] = useState(false);
  const codeId = useId();
  // One way of signing in at a time: a password accepted while the identity provider's start
  // is pending would sign in, and then that start would still navigate away to the provider.
  const busy = loading || pkLoading || oidcLoading;
  // Back from the provider without signing in: the restored page must not stay disabled.
  useOnPageRestore(() => setOidcLoading(false));

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError("");
    setLoading(true);
    try {
      const { data, error: err } = await api.api.auth.login.post({ username, password });
      if (err) setError((err.value as { error?: string })?.error ?? "Login failed");
      else if (data && "twoFactor" in data && data.ticket) { setTicket(data.ticket); setPassword(""); }
      else if (data) await onSuccess(username);
    } catch {
      setError("Network error — is the server running?");
    } finally {
      setLoading(false);
    }
  }

  async function handleCode(e: React.FormEvent) {
    e.preventDefault();
    if (!ticket) return;
    setError("");
    setLoading(true);
    try {
      const { data, error: err } = await api.api.auth.login["2fa"].post({ ticket, code });
      if (err) {
        setError((err.value as { error?: string })?.error ?? "Sign-in failed");
        // The ticket is gone: start again from the password.
        if ((err.status as number) === 401 && /expired/.test(String((err.value as { error?: string })?.error))) { setTicket(null); setCode(""); }
      } else if (data) await onSuccess("username" in data && typeof data.username === "string" ? data.username : username);
    } catch {
      setError("Network error — is the server running?");
    } finally {
      setLoading(false);
    }
  }

  /** Off to the identity provider; it sends the browser back to the callback, which signs in. */
  async function handleOidc() {
    if (busy) return;
    setError("");
    setOidcLoading(true);
    try {
      const { data, error: err } = await api.api.auth.oidc.login.post();
      if (err || !data || !("url" in data)) {
        setError((err?.value as { error?: string } | null)?.error ?? "Could not start sign-in");
        setOidcLoading(false);
        return;
      }
      // Left loading: the page is going away.
      location.assign(data.url);
    } catch {
      setError("Network error — is the server running?");
      setOidcLoading(false);
    }
  }

  async function handlePasskey() {
    if (busy) return;
    setError("");
    setPkLoading(true);
    try {
      await loginWithPasskey();
      // loginWithPasskey sets view to "app" in the store; onSuccess not needed.
    } catch (err) {
      setError(err instanceof Error ? err.message : "Passkey sign-in failed");
    } finally {
      setPkLoading(false);
    }
  }

  // What this browser can use: a passkey needs WebAuthn.
  const options = { ...loginMethods, passkey: loginMethods.passkey && webAuthnSupported };

  // A ticket comes from the password form, so only while there is a way in at all.
  if (ticket && offersSignIn(options)) {
    return (
      <AuthCard title="Two-factor sign-in" subtitle={username}>
        <form onSubmit={handleCode}>
          <label htmlFor={codeId} className="block text-sm text-gray-400 mb-1">
            {recovery ? "Recovery code" : "Code from your authenticator app"}
          </label>
          <p id={`${codeId}-hint`} className="text-xs text-gray-500 mb-2">
            {recovery ? "One of the codes you saved when you turned this on. Each works once." : "The 6 digits it shows for anpan-os."}
          </p>
          <input
            key={recovery ? "recovery" : "totp"}
            id={codeId}
            type="text"
            value={code}
            onChange={e => setCode(e.currentTarget.value)}
            inputMode={recovery ? "text" : "numeric"}
            autoComplete="one-time-code"
            autoCapitalize="off"
            spellCheck={false}
            pattern={recovery ? undefined : "\\s*\\d{3}\\s*\\d{3}\\s*"}
            maxLength={recovery ? 32 : 8}
            enterKeyHint="done"
            aria-describedby={`${codeId}-hint`}
            required
            autoFocus
            className="w-full mb-4 bg-gray-800 border border-gray-700 text-white rounded-lg px-3 py-2 text-base font-mono tracking-[0.3em] min-h-12
                       focus:outline-none focus:ring-2 focus:ring-amber-500 focus:border-transparent"
          />
          <SubmitButton label="Sign in" loading={loading} />
          {error && <ErrorMsg message={error} />}
        </form>
        <div className="mt-4 flex flex-wrap justify-between gap-2 text-xs">
          <button type="button" onClick={() => { setRecovery(r => !r); setCode(""); setError(""); }} className="text-sky-400 hover:underline min-h-6">
            {recovery ? "Use the authenticator app" : "Use a recovery code"}
          </button>
          <button type="button" onClick={() => { setTicket(null); setCode(""); setError(""); setRecovery(false); }} className="text-gray-400 hover:underline min-h-6">
            Back
          </button>
        </div>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Sign in">
      <SignInMethods
        options={options}
        actions={{
          username, password, onUsername: setUsername, onPassword: setPassword, onSubmit: e => void handleSubmit(e),
          onOidc: () => void handleOidc(), onPasskey: () => void handlePasskey(),
          loading, pkLoading, oidcLoading, busy, error,
        }}
      />
    </AuthCard>
  );
}
