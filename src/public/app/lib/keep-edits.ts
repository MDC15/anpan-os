/**
 * A form after its save answered: the values the server now has, except fields edited while
 * the save was under way — where `now` differs from what was `sent` — which keep the edit,
 * still unsaved. Without it the answer would overwrite what was typed meanwhile.
 */
export function keepEdits<T extends object>(saved: T, sent: T, now: T): T {
  const out = { ...saved };
  const keep = <K extends keyof T>(k: K) => { if (now[k] !== sent[k]) out[k] = now[k]; };
  (Object.keys(saved) as (keyof T)[]).forEach(keep);
  return out;
}

/** The provider fields of the authentication form that {@link keepTestedOnly} looks at. */
export interface ProviderFields {
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string;
  clearClientSecret: boolean;
}

/**
 * A form merged by {@link keepEdits}, with sign-in by the provider switched off when what it
 * would sign in with is untested: an issuer, client ID or secret other than the server now
 * holds, or a saved client that was never tested. Edits kept field by field could otherwise
 * pair "on" with a client the save just changed, and the next save would be refused.
 */
export function keepTestedOnly<T extends ProviderFields>(merged: T, saved: T, verified: boolean): T {
  if (!merged.enabled) return merged;
  const untried = merged.issuer !== saved.issuer || merged.clientId !== saved.clientId
    || merged.clientSecret !== "" || merged.clearClientSecret;
  const untested = !saved.enabled && !verified;
  return untried || untested ? { ...merged, enabled: false } : merged;
}
