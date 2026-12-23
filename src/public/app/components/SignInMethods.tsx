import React from "react";
import { LogIn } from "lucide-react";
import { Field } from "./Field";
import { SubmitButton } from "./SubmitButton";
import { ErrorMsg } from "./ErrorMsg";
import { offersSignIn, type SignInOptions } from "../lib/sign-in-options";

/** What the live sign-in page wires into the controls; a preview leaves it out. */
export interface SignInActions {
  username: string;
  password: string;
  onUsername: (value: string) => void;
  onPassword: (value: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  onOidc: () => void;
  onPasskey: () => void;
  /** The password form is being sent. */
  loading: boolean;
  pkLoading: boolean;
  oidcLoading: boolean;
  /** One way of signing in is under way: the others wait. */
  busy: boolean;
  error: string;
}

const noop = () => {};

/** One "or" between the password form and the other ways. */
function OrDivider() {
  return (
    <div className="flex items-center gap-3 my-5">
      <div className="flex-1 h-px bg-gray-800" />
      <span className="text-xs text-gray-500">or</span>
      <div className="flex-1 h-px bg-gray-800" />
    </div>
  );
}

/**
 * The body of the sign-in card: the password form, the identity provider's button and the
 * passkey button, as `options` offers them, or why there is no way in from here.
 *
 * Drawn by the sign-in page with its `actions`, and by the settings pages' preview without:
 * the same controls then do nothing (the preview is inert, so they cannot be reached anyway).
 * `options.passkey` is what this browser can use: the page leaves it out where WebAuthn is not
 * supported.
 */
export function SignInMethods({ options, actions }: { options: SignInOptions; actions?: SignInActions }) {
  const { form: showForm, passkey: showPasskey, oidc } = options;
  const error = actions?.error ?? "";
  const busy = actions?.busy ?? false;

  if (!offersSignIn(options)) {
    return (
      <p className="text-sm text-gray-400 text-center py-4">
        {options.formLocalOnly
          ? "Sign-in here is by password only on the local network. Open anpan-os from the local network, by its IP address."
          : "Login is currently disabled by the administrator."}
      </p>
    );
  }

  return (
    <>
      {showForm && (
        <form onSubmit={actions?.onSubmit ?? (e => e.preventDefault())}>
          <Field label="Username" value={actions?.username ?? ""} onChange={actions?.onUsername ?? noop} />
          <Field label="Password" type="password" value={actions?.password ?? ""} onChange={actions?.onPassword ?? noop} />
          <SubmitButton label="Sign in" loading={actions?.loading ?? false} disabled={busy} />
          {error && <ErrorMsg message={error} />}
        </form>
      )}

      {oidc && (
        <>
          {showForm && <OrDivider />}
          <button
            type="button"
            onClick={actions?.onOidc}
            disabled={busy}
            className="w-full flex items-center justify-center gap-2 px-4 py-2.5 min-h-11 rounded-lg border border-gray-700 bg-gray-800 hover:bg-gray-700 text-sm text-gray-200 font-medium transition-colors disabled:opacity-50"
          >
            {actions?.oidcLoading
              ? <span className="w-4 h-4 border-2 border-gray-400 border-t-transparent rounded-full animate-spin" />
              : <LogIn size={16} aria-hidden="true" className="text-gray-400" />}
            {oidc.label}
          </button>
          {!showForm && !showPasskey && error && <ErrorMsg message={error} />}
        </>
      )}

      {showPasskey && (
        <>
          {/* One "or" between the form and the other ways; those stack under it. */}
          {oidc ? <div className="h-2" /> : showForm && <OrDivider />}

          <button
            type="button"
            onClick={actions?.onPasskey}
            disabled={busy}
            className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg border border-gray-700 bg-gray-800 hover:bg-gray-700 text-sm text-gray-200 font-medium transition-colors disabled:opacity-50"
          >
            {actions?.pkLoading ? (
              <span className="w-4 h-4 border-2 border-gray-400 border-t-transparent rounded-full animate-spin" />
            ) : (
              <span className="text-base">🔑</span>
            )}
            {actions?.pkLoading ? "Waiting for authenticator…" : "Sign in with passkey"}
          </button>

          {!showForm && error && <ErrorMsg message={error} />}
        </>
      )}

      {/* Said wherever the form is missing for that reason, so no one hunts for it. */}
      {options.formLocalOnly && (
        <p className="text-xs text-gray-500 text-center mt-4">
          Password sign-in works only on the local network.
        </p>
      )}
    </>
  );
}
