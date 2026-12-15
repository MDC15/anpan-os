import { useCallback, useEffect, useRef, useState } from "react";
import { Link2, Loader2, Unlink } from "lucide-react";
import { Section } from "./Section";
import { InlineConfirm } from "./InlineConfirm";
import { PasswordPrompt } from "./PasswordPrompt";
import { PRIMARY_BUTTON, QUIET_BUTTON } from "./styles";
import { api } from "../../lib/api";
import { useToastStore } from "../../stores/toastStore";
import { useOnPageRestore } from "../../lib/restored-page";

/** GET /api/auth/oidc/links, as the server answers it. */
type Links = Extract<NonNullable<Awaited<ReturnType<typeof api.api.auth.oidc.links.get>>["data"]>, { links: object }>;
type Link = Links["links"][number];

const day = (d: string | Date) => new Date(d).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** One linked identity: who it is, when it was linked and used, and Unlink. */
function LinkRow({ link, onChanged }: { link: Link; onChanged: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const name = link.label ?? "Linked identity";

  const unlink = async () => {
    setBusy(true);
    try {
      const { error } = await api.api.auth.oidc.links({ id: String(link.id) }).delete();
      if (error) throw new Error((error.value as { error?: string } | null)?.error ?? "Could not unlink it");
      setConfirming(false);
      useToastStore.getState().push(`Unlinked ${name}`, "success");
    } catch (e) {
      useToastStore.getState().push(e instanceof Error && e.message ? e.message : "Could not unlink it", "error");
    } finally {
      setBusy(false);
      onChanged();
    }
  };

  return (
    <li className="py-3 flex flex-wrap items-center gap-x-3 gap-y-2">
      <Link2 size={16} aria-hidden="true" className="text-sky-400 shrink-0" />
      <div className="flex-1 min-w-48">
        <p className="text-sm text-white wrap-anywhere">{name}</p>
        <p className="text-[11px] text-gray-500 wrap-anywhere">
          {link.current ? "" : <span className="text-amber-300">At {link.issuer}, which is not the provider set up now · </span>}
          linked {day(link.createdAt)}
          {" · "}{link.lastUsedAt ? `last used ${day(link.lastUsedAt)}` : "never used"}
        </p>
      </div>
      <div className="ml-auto">
        <InlineConfirm
          label="Unlink" icon={<Unlink size={12} aria-hidden="true" />} confirmLabel="Unlink" busyLabel="Unlinking…"
          subject={name} confirming={confirming} busy={busy}
          onAsk={() => setConfirming(true)} onCancel={() => setConfirming(false)} onConfirm={() => void unlink()}
        />
      </div>
    </li>
  );
}

/**
 * Identities at the identity provider (such as Pocket ID) linked to this account. Linking is the only
 * way one comes to sign in: the provider's account is never matched by email or name.
 */
export function OidcLinksSection() {
  const [data, setData] = useState<Links | null>(null);
  const [loadError, setLoadError] = useState("");
  const [askPassword, setAskPassword] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Back from the provider without linking: the restored page must not stay busy.
  useOnPageRestore(() => setBusy(false));

  const generation = useRef(0);
  const load = useCallback(async () => {
    const mine = ++generation.current;
    setLoadError("");
    try {
      const { data: answer, error: failed } = await api.api.auth.oidc.links.get();
      if (mine !== generation.current) return;
      if (answer && "links" in answer) setData(answer);
      else setLoadError((failed?.value as { error?: string } | null)?.error ?? "Could not read your linked identities");
    } catch {
      if (mine === generation.current) setLoadError("Could not reach the server");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // Back from linking at the provider: the callback sends ?oidc=linked on success.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("oidc") !== "linked") return;
    useToastStore.getState().push("Linked: it can now sign you in", "success");
    history.replaceState(history.state, "", location.pathname);
  }, []);

  const link = async () => {
    setBusy(true);
    setError("");
    try {
      const { data: answer, error: failed } = await api.api.auth.oidc.link.post(askPassword ? { password } : {});
      if (answer && "url" in answer) { location.assign(answer.url); return; }   // left busy: the page is going
      const value = failed?.value as { error?: string; passwordRequired?: boolean } | null;
      if (value?.passwordRequired && !askPassword) setAskPassword(true);
      else setError(value?.error ?? "Could not start linking");
    } catch {
      setError("Could not reach the server");
    }
    setBusy(false);
  };

  // Not set up on the server, and nothing linked: nothing to show.
  if (data && !data.configured && data.links.length === 0) return null;

  const label = data?.label ?? "OpenID Connect";
  const provider = label.replace(/^sign in with\s+/i, "") || "the identity provider";

  return (
    <Section
      title={`Linked ${provider} sign-in`}
      description={`Sign in with ${provider} once it is linked here. ${data && !data.usable ? "Sign-in with it is not turned on yet (Server settings → Authentication); linking now gets it ready." : ""}`}
      actions={data?.configured && !askPassword && (
        <button type="button" onClick={() => void link()} disabled={busy} className={QUIET_BUTTON}>
          {busy ? <Loader2 size={12} aria-hidden="true" className="animate-spin" /> : <Link2 size={12} aria-hidden="true" />} Link {provider}
        </button>
      )}
    >
      {askPassword && (
        <form className="space-y-3 mb-4 p-3 rounded-lg border border-gray-800 bg-gray-950/40" onSubmit={e => { e.preventDefault(); void link(); }}>
          <PasswordPrompt value={password} onChange={setPassword} />
          {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy || !password} className={PRIMARY_BUTTON}>
              {busy && <Loader2 size={12} aria-hidden="true" className="animate-spin" />} Continue to {provider}
            </button>
            <button type="button" onClick={() => { setAskPassword(false); setPassword(""); setError(""); }} disabled={busy} className={QUIET_BUTTON}>Cancel</button>
          </div>
        </form>
      )}
      {!askPassword && error && <p role="alert" className="text-xs text-red-400 mb-3">{error}</p>}

      {loadError && (
        <div role="alert" className="flex flex-wrap items-center gap-3 mb-3">
          <p className="flex-1 min-w-40 text-xs text-red-400">{loadError}</p>
          <button type="button" onClick={() => void load()} className={QUIET_BUTTON}>Try again</button>
        </div>
      )}
      {data === null ? (
        !loadError && <Loader2 size={14} aria-label="Loading" className="animate-spin text-gray-500" />
      ) : data.links.length === 0 ? (
        <p className="text-xs text-gray-400">Nothing linked yet.</p>
      ) : (
        <ul className="divide-y divide-gray-800 -my-3">
          {data.links.map(l => <LinkRow key={l.id} link={l} onChanged={() => void load()} />)}
        </ul>
      )}
    </Section>
  );
}
