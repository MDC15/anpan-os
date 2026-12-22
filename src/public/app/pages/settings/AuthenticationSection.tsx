import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useOnPageRestore } from "../../lib/restored-page";
import { CheckCircle2, Copy, FlaskConical, Loader2, Lock, Save } from "lucide-react";
import { Pane } from "../account/Pane";
import { Section } from "../account/Section";
import { PasswordPrompt } from "../account/PasswordPrompt";
import { INPUT, LABEL, PRIMARY_BUTTON, QUIET_BUTTON } from "../account/styles";
import { Switch } from "../../components/Switch";
import { api } from "../../lib/api";
import { keepEdits, keepTestedOnly } from "../../lib/keep-edits";
import { draftSignInChoices } from "../../lib/sign-in-options";
import { useAuthStore } from "../../stores/authStore";
import { useBrandingStore } from "../../stores/brandingStore";
import { useToastStore } from "../../stores/toastStore";
import { useShallow } from "zustand/react/shallow";
import { SettingsWithPreview } from "./SettingsWithPreview";
import { SignInPreview } from "./SignInPreview";

/** GET /api/settings/auth, as the server answers it. */
type View = Extract<NonNullable<Awaited<ReturnType<typeof api.api.settings.auth.get>>["data"]>, { settings: object }>;
type PasswordScope = View["settings"]["passwordScope"];

/** What the form holds: the saved settings, and a secret only when a new one is typed. */
interface Form {
  passwordScope: PasswordScope;
  passkeys: boolean;
  requireTwoFactor: boolean;
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string;
  clearClientSecret: boolean;
  label: string;
}

function formFrom(view: View): Form {
  const { settings } = view;
  return {
    passwordScope: settings.passwordScope,
    passkeys: settings.passkeys,
    requireTwoFactor: settings.requireTwoFactor,
    enabled: settings.oidc.enabled,
    issuer: settings.oidc.issuer,
    clientId: settings.oidc.clientId,
    clientSecret: "",
    clearClientSecret: false,
    label: settings.oidc.label,
  };
}

const sameForm = (a: Form, b: Form) => (Object.keys(a) as (keyof Form)[]).every(k => a[k] === b[k]);

const day = (ms: number) => new Date(ms).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

const WAY_NAMES: Record<string, string> = { password: "password", passkey: "a passkey", oidc: "the identity provider" };

/** "Set in config.toml": a method the file turns off, which nothing here can turn back on. */
function LockedNote({ what }: { what: string }) {
  return (
    <p className="flex items-start gap-1.5 text-[11px] text-amber-200/90 bg-amber-500/10 border border-amber-500/25 rounded-lg px-2.5 py-1.5 mb-3">
      <Lock size={12} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span>{what} is turned off in config.toml (<code className="font-mono">auth.disable_login_method</code>). Change it there and restart anpan-os to use it.</span>
    </p>
  );
}

/** A labelled text field of the provider form. */
function TextField({ label, hint, value, onChange, type = "text", placeholder, autoComplete = "off", maxLength, mono = false }: {
  label: string; hint?: ReactNode; value: string; onChange: (v: string) => void;
  type?: "text" | "url" | "password"; placeholder?: string; autoComplete?: string; maxLength?: number; mono?: boolean;
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className={LABEL}>{label}</label>
      {hint && <p id={`${id}-hint`} className="mb-1.5 text-[11px] text-gray-500 leading-relaxed">{hint}</p>}
      <input
        id={id} type={type} value={value} onChange={e => onChange(e.target.value)}
        placeholder={placeholder} autoComplete={autoComplete} spellCheck={false} autoCapitalize="off"
        maxLength={maxLength} aria-describedby={hint ? `${id}-hint` : undefined}
        className={`${INPUT} ${mono ? "font-mono" : ""}`}
      />
    </div>
  );
}

/** A value to paste into the provider, with a Copy button. */
function CopyValue({ label, value }: { label: string; value: string }) {
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); useToastStore.getState().push(`${label} copied`, "success"); }
    catch { useToastStore.getState().push("Copy failed: select the text and copy it", "error"); }
  };
  return (
    <div>
      <p className={LABEL}>{label}</p>
      <div className="flex items-center gap-2">
        <code className="flex-1 min-w-0 font-mono text-xs text-white bg-gray-950 border border-gray-800 rounded-lg px-3 py-2 break-all select-all">{value}</code>
        <button type="button" onClick={() => void copy()} aria-label={`Copy ${label.toLowerCase()}`} className={QUIET_BUTTON}>
          <Copy size={12} aria-hidden="true" /> Copy
        </button>
      </div>
    </div>
  );
}

/**
 * Server settings → Authentication: where the password works, passkeys, requiring two-factor
 * sign-in, and sign-in with an OpenID Connect provider (such as Pocket ID). One form, saved at once;
 * the server refuses a combination that would leave no way in from where you are, and says why.
 *
 * Beside it (or behind a button) a preview of the sign-in screen shows the choices on the page
 * as they stand, before they are saved, in the login screen's saved branding.
 */
export function AuthenticationSection({ hidden, onNavigate }: { hidden: boolean; onNavigate: (path: string) => void }) {
  const [view, setView] = useState<View | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  // Back from the provider without finishing the test: the restored page must not stay busy.
  useOnPageRestore(() => setTesting(false));
  const [error, setError] = useState("");
  const [askPassword, setAskPassword] = useState(false);
  const [password, setPassword] = useState("");
  const scopeName = useId();
  const branding = useBrandingStore(
    useShallow(s => ({ title: s.title, logoUrl: s.logoUrl, backgroundUrl: s.backgroundUrl, cardOpacity: s.cardOpacity, cardBlur: s.cardBlur })),
  );

  const load = useCallback(async () => {
    setLoadError("");
    try {
      const { data, error: failed } = await api.api.settings.auth.get();
      if (data && "settings" in data) { setView(data); setForm(formFrom(data)); }
      else setLoadError((failed?.value as { error?: string } | null)?.error ?? "Could not read the settings");
    } catch {
      setLoadError("Could not reach the server");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // Back from a test at the provider: the callback sends ?oidc=tested on success.
  const announced = useRef(false);
  useEffect(() => {
    if (announced.current) return;
    const params = new URLSearchParams(location.search);
    if (params.get("oidc") !== "tested") return;
    announced.current = true;
    useToastStore.getState().push("The test worked: sign-in with the provider can now be turned on", "success");
    history.replaceState(history.state, "", location.pathname);
  }, []);

  if (!view || !form) {
    return (
      <Pane title="Authentication" description="How people sign in to this server." hidden={hidden}>
        {loadError ? (
          <div role="alert" className="flex flex-wrap items-center gap-3">
            <p className="flex-1 min-w-40 text-xs text-red-400">{loadError}</p>
            <button type="button" onClick={() => void load()} className={QUIET_BUTTON}>Try again</button>
          </div>
        ) : <Loader2 size={14} aria-label="Loading" className="animate-spin text-gray-500" />}
      </Pane>
    );
  }

  const saved = formFrom(view);
  const dirty = !sameForm(form, saved);
  const { locks, oidcStatus, here } = view;
  // A test proves the saved issuer and client; edits to them need saving before a test.
  const clientEdited = form.issuer !== saved.issuer || form.clientId !== saved.clientId;
  const secretEdited = form.clientSecret !== "" || form.clearClientSecret;
  const canTest = oidcStatus.configured && !clientEdited && !secretEdited;
  const canEnable = form.enabled || (oidcStatus.verified && !clientEdited && !secretEdited);
  const callbackUrl = `${location.origin}/api/auth/oidc/callback`;

  const update = (patch: Partial<Form>) => {
    setError("");
    setForm(f => {
      if (!f) return f;
      const next = { ...f, ...patch };
      // A different issuer, client or secret is untested: sign-in with it goes off until tested.
      const changed = next.issuer !== saved.issuer || next.clientId !== saved.clientId || next.clientSecret !== "" || next.clearClientSecret;
      if (changed && next.enabled) next.enabled = false;
      return next;
    });
  };

  /**
   * The sign-in page's methods follow the settings; keep the store's copy current. Apart from
   * the save: it is done by then, so a failure here must not make it look uncertain.
   */
  const refreshLoginMethods = async () => {
    try {
      const methods = await api.api.auth.methods.get();
      if (methods.data) {
        useAuthStore.setState(s => ({ loginMethods: { ...s.loginMethods, ...methods.data } }));
        return;
      }
    } catch { /* told below */ }
    useToastStore.getState().push("Saved. The sign-in page's options could not be refreshed: reload to see them.", "info");
  };

  const save = async () => {
    const sent = form;
    setSaving(true);
    setError("");
    try {
      const { data, error: failed } = await api.api.settings.auth.put({
        ...(askPassword ? { password } : {}),
        passwordScope: form.passwordScope,
        passkeys: form.passkeys,
        requireTwoFactor: form.requireTwoFactor,
        oidc: {
          enabled: form.enabled,
          issuer: form.issuer,
          clientId: form.clientId,
          ...(form.clientSecret ? { clientSecret: form.clientSecret } : {}),
          ...(form.clearClientSecret ? { clearClientSecret: true } : {}),
          label: form.label,
        },
      });
      if (failed) {
        const value = failed.value as { error?: string; passwordRequired?: boolean } | null;
        if (value?.passwordRequired && !askPassword) { setAskPassword(true); return; }
        setError(value?.error ?? "Could not save");
        return;
      }
      if (data && "settings" in data) {
        setView(data);
        const fresh = formFrom(data);
        setForm(now => (now ? keepTestedOnly(keepEdits(fresh, sent, now), fresh, data.oidcStatus.verified) : fresh));
        setAskPassword(false);
        setPassword("");
        useToastStore.getState().push("Authentication settings saved", "success");
        await refreshLoginMethods();
      }
    } catch {
      setError("The request failed part-way, so it may or may not have been saved. Reload to see the settings as they are now.");
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    setError("");
    try {
      const { data, error: failed } = await api.api.auth.oidc.test.post();
      if (data && "url" in data) { location.assign(data.url); return; }   // left loading: the page is going
      setError((failed?.value as { error?: string } | null)?.error ?? "Could not start the test");
    } catch {
      setError("Could not reach the server");
    }
    setTesting(false);
  };

  const ways = here.waysIn.map(w => WAY_NAMES[w] ?? w);
  // The provider's button shows only for the tested client: an edited one goes off until tested.
  const signIn = {
    choices: draftSignInChoices(form, oidcStatus.verified && !clientEdited && !secretEdited),
    place: { local: here.local, locks },
  };

  return (
    <SettingsWithPreview
      title="Authentication"
      description="How people sign in to this server. These apply to everyone, and take effect as soon as they are saved."
      hidden={hidden}
      previewTitle="Preview"
      preview={<SignInPreview branding={branding} signIn={signIn} note="Shows the choices on this page before they are saved." />}
    >
      <form className="flex flex-col gap-4 max-w-3xl" onSubmit={e => { e.preventDefault(); void save(); }}>
        <p className="text-xs text-gray-400 bg-gray-900 border border-gray-800 rounded-lg px-3 py-2 leading-relaxed">
          {here.local
            ? "You are on the local network now."
            : "You are reaching anpan-os from outside the local network now (by name, or through a reverse proxy)."}
          {" "}From here you can sign in with {ways.length ? new Intl.ListFormat("en", { type: "disjunction" }).format(ways) : "nothing that is saved"}.
        </p>

        <Section title="Password sign-in" description="Where your username and password are accepted. It cannot be turned off here: when the identity provider or the reverse proxy is down, the password on the local network is the way back in.">
          {locks.password ? <LockedNote what="Password sign-in" /> : (
            <fieldset className="space-y-2">
              <legend className="sr-only">Accept the password</legend>
              {([
                ["everywhere", "Everywhere", "From the local network and from the internet."],
                ["local", "Only on the local network", "Only when anpan-os is opened by its IP address, localhost or a .local name, straight from this network — never through a reverse proxy or a domain name. Elsewhere, sign in with a passkey or the identity provider."],
              ] as const).map(([value, label, hint]) => (
                <label key={value} className="flex items-start gap-3 p-2.5 rounded-lg border border-gray-800 has-[:checked]:border-amber-500/50 has-[:checked]:bg-amber-500/5 cursor-pointer">
                  <input
                    type="radio" name={scopeName} value={value}
                    checked={form.passwordScope === value}
                    onChange={() => update({ passwordScope: value })}
                    className="mt-1 accent-amber-500 pointer-coarse:w-5 pointer-coarse:h-5"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm text-gray-200">{label}</span>
                    <span className="block text-[11px] text-gray-500 leading-relaxed">{hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          <div className="mt-4 pt-4 border-t border-gray-800">
            <Switch
              checked={form.requireTwoFactor}
              onChange={v => update({ requireTwoFactor: v })}
              disabled={!here.hasTotp && !form.requireTwoFactor}
              label="Require two-factor sign-in with the password"
              hint={here.hasTotp || form.requireTwoFactor
                ? "While this is on, two-factor sign-in cannot be turned off in Account → Security. Passkeys and the identity provider do not ask for the code."
                : <>Turn on two-factor sign-in for your account first, in <a href="/account/security" onClick={e => { e.preventDefault(); onNavigate("/account/security"); }} className="text-sky-400 hover:underline">Account → Security</a>.</>}
            />
          </div>
        </Section>

        <Section title="Passkeys" description="Fingerprint, face or security-key sign-in. A passkey works only at the address it was made at, and not at an IP address.">
          {locks.passkeys ? <LockedNote what="Passkey sign-in" /> : (
            <Switch
              checked={form.passkeys}
              onChange={v => update({ passkeys: v })}
              label="Allow signing in with a passkey"
              hint={here.passkey ? "You have a passkey for this address." : "You have no passkey for this address."}
            />
          )}
        </Section>

        <Section
          title="OpenID Connect (OIDC)"
          description="Sign in through any OpenID Connect provider, such as Pocket ID, Authelia, Authentik or Keycloak. Only identities linked in Account → Security can sign in; an email address alone is never enough."
        >
          <div className="space-y-4">
            <p role="status" className="text-xs">
              {oidcStatus.usable ? (
                <span className="inline-flex items-center gap-1.5 text-green-400"><CheckCircle2 size={13} aria-hidden="true" /> On · tested {day(oidcStatus.verifiedAt!)} · {oidcStatus.linked} linked</span>
              ) : oidcStatus.verified ? (
                <span className="text-sky-300">Tested {day(oidcStatus.verifiedAt!)}, not turned on · {oidcStatus.linked} linked</span>
              ) : oidcStatus.configured ? (
                <span className="text-amber-300">Not tested yet: save, then Test.</span>
              ) : (
                <span className="text-gray-400">Not set up.</span>
              )}
            </p>

            <ol className="list-decimal pl-5 space-y-1 text-xs text-gray-300 leading-relaxed">
              <li>In your provider, add an OIDC client for anpan-os with the callback URL below. Add one for each address you open anpan-os at (the domain and the LAN IP).</li>
              <li>Copy its issuer URL, client ID and client secret here, and save.</li>
              <li>Test. Then turn sign-in with it on, save, and link your identity in Account → Security.</li>
            </ol>

            <CopyValue label="Callback URL" value={callbackUrl} />
            <div>
              <p className={LABEL}>Scopes</p>
              <code className="font-mono text-xs text-white">openid profile email</code>
            </div>

            <TextField label="Issuer URL" value={form.issuer} onChange={v => update({ issuer: v })} type="url" mono maxLength={512}
              placeholder="https://id.example.com"
              hint="Exactly as the provider names itself, usually its address with no slash at the end." />
            <TextField label="Client ID" value={form.clientId} onChange={v => update({ clientId: v })} mono maxLength={256} />
            <div className="space-y-2">
              <TextField label="Client secret" value={form.clientSecret} onChange={v => update({ clientSecret: v, clearClientSecret: false })}
                type="password" autoComplete="new-password" mono maxLength={1024}
                placeholder={view.settings.oidc.hasClientSecret && !form.clearClientSecret ? "Saved: leave blank to keep it" : "None"}
                hint="Stored on the server and never shown again." />
              {view.settings.oidc.hasClientSecret && (
                <label className="flex items-center gap-2 text-[11px] text-gray-400 cursor-pointer">
                  <input type="checkbox" checked={form.clearClientSecret} onChange={e => update({ clearClientSecret: e.target.checked, clientSecret: "" })} className="accent-amber-500" />
                  Remove the saved secret (for a public client)
                </label>
              )}
            </div>
            <TextField label="Button label" value={form.label} onChange={v => update({ label: v })} maxLength={64}
              placeholder="Sign in with OpenID Connect" hint="The sign-in button's text." />

            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={() => void test()} disabled={!canTest || testing || saving} className={QUIET_BUTTON}>
                {testing ? <Loader2 size={12} aria-hidden="true" className="animate-spin" /> : <FlaskConical size={12} aria-hidden="true" />} Test
              </button>
              <span className="text-[11px] text-gray-500">
                {!oidcStatus.configured || clientEdited || secretEdited
                  ? "Save the issuer, client ID and secret first."
                  : "Signs you in at the provider and back, without changing who is signed in here."}
              </span>
            </div>

            <Switch
              checked={form.enabled}
              onChange={v => update({ enabled: v })}
              disabled={!canEnable}
              label={`Show “${form.label.trim() || "Sign in with OpenID Connect"}” on the sign-in page`}
              hint={canEnable ? undefined : "Can be turned on after a successful test of these settings."}
            />
          </div>
        </Section>

        {/* The save bar sticks to the bottom while there is something to save. */}
        <div className={`${dirty || askPassword || error ? "sticky bottom-3 shadow-2xl shadow-black/60" : ""} bg-gray-900/95 backdrop-blur border border-gray-800 rounded-xl px-4 py-3 space-y-3`}>
          {askPassword && <PasswordPrompt value={password} onChange={setPassword} />}
          {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" disabled={!dirty || saving || (askPassword && !password)} className={PRIMARY_BUTTON}>
              {saving ? <Loader2 size={12} aria-hidden="true" className="animate-spin" /> : <Save size={12} aria-hidden="true" />} Save
            </button>
            <button type="button" disabled={!dirty || saving} onClick={() => { setForm(saved); setError(""); setAskPassword(false); setPassword(""); }} className={QUIET_BUTTON}>
              Discard changes
            </button>
            {!dirty && <span className="text-[11px] text-gray-500">No unsaved changes.</span>}
          </div>
        </div>
      </form>
    </SettingsWithPreview>
  );
}
