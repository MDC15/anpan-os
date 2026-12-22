/**
 * What the sign-in page offers, worked out in the browser from the authentication settings, so
 * a settings page can preview it before anything is saved. Pure, so tests can run it.
 *
 * The server decides the real page at GET /api/auth/methods (plugins/routeAuth.ts) from the
 * saved settings; {@link signInOptionsFor} follows the same rules, and tests hold the two to it.
 */

/** What the sign-in page offers, as the server says for where a browser is. */
export interface SignInOptions {
  form: boolean;
  /** The password works, but only on the local network, and this is not it. */
  formLocalOnly: boolean;
  passkey: boolean;
  /** Sign-in with the identity provider, and its button's text; null when not offered. */
  oidc: { label: string } | null;
}

/** The OIDC button's text when none is set. The server's own default (lib/auth-settings) is the same; a test checks. */
export const DEFAULT_OIDC_LABEL = "Sign in with OpenID Connect";

/** The authentication settings that shape the sign-in page: saved, or as a form holds them. */
export interface SignInChoices {
  passwordScope: "everywhere" | "local";
  passkeys: boolean;
  oidc: {
    enabled: boolean;
    label: string;
    /**
     * A successful test proves the configuration in use. For a form, false as soon as the
     * issuer, client ID or secret differs from the tested one: the provider is not offered
     * until the new client is tested.
     */
    verified: boolean;
  };
}

/** Where the sign-in page is looked at, and what config.toml turns off for good. */
export interface SignInPlace {
  /** Opened from the local network. */
  local: boolean;
  locks: { password: boolean; passkeys: boolean };
}

/** The sign-in page's options under `choices`, as seen from `place`. */
export function signInOptionsFor(choices: SignInChoices, place: SignInPlace): SignInOptions {
  const form = !place.locks.password && (choices.passwordScope === "everywhere" || place.local);
  return {
    form,
    formLocalOnly: !form && !place.locks.password,
    passkey: !place.locks.passkeys && choices.passkeys,
    oidc: choices.oidc.enabled && choices.oidc.verified
      ? { label: choices.oidc.label.trim() || DEFAULT_OIDC_LABEL }
      : null,
  };
}

/** What of GET /api/settings/auth the sign-in page depends on. */
export interface AuthSettingsView {
  settings: {
    passwordScope: SignInChoices["passwordScope"];
    passkeys: boolean;
    oidc: { enabled: boolean; label: string };
  };
  oidcStatus: { verified: boolean };
  locks: SignInPlace["locks"];
  here: { local: boolean };
}

/** The saved choices, from the settings as the server answers them. */
export function savedSignInChoices(view: AuthSettingsView): SignInChoices {
  const { settings } = view;
  return {
    passwordScope: settings.passwordScope,
    passkeys: settings.passkeys,
    oidc: { enabled: settings.oidc.enabled, label: settings.oidc.label, verified: view.oidcStatus.verified },
  };
}

/**
 * The choices a settings form holds, not yet saved.
 *
 * @param proven - The saved provider is tested and the form has not changed its issuer, client
 *                 ID or secret: only then can the form's "on" show the button.
 */
export function draftSignInChoices(
  form: { passwordScope: SignInChoices["passwordScope"]; passkeys: boolean; enabled: boolean; label: string },
  proven: boolean,
): SignInChoices {
  return {
    passwordScope: form.passwordScope,
    passkeys: form.passkeys,
    oidc: { enabled: form.enabled, label: form.label, verified: proven },
  };
}

/** Whether the page offers any way at all to sign in; without one it says why instead. */
export function offersSignIn(options: SignInOptions): boolean {
  return options.form || options.passkey || options.oidc !== null;
}
