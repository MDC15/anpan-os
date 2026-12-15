import { create } from "zustand";
import {
  startRegistration,
  startAuthentication,
} from "@simplewebauthn/browser";
import { api } from "../lib/api";
import type { View, AuthStatus } from "../types";

/** What the sign-in page offers, as the server says for where this browser is. */
export interface LoginMethods {
  form:    boolean;
  /** The password works, but only on the local network, and this is not it. */
  formLocalOnly: boolean;
  passkey: boolean;
  /** Sign-in with the identity provider, and its button's text; null when not offered. */
  oidc:    { label: string } | null;
}

const DEFAULT_METHODS: LoginMethods = { form: true, formLocalOnly: false, passkey: true, oidc: null };

interface AuthState {
  view:         View;
  username:     string;
  /** Versioned avatar URL, usable directly as an `<img src>`; null when none is set. */
  avatarUrl:    string | null;
  hasPasskey:   boolean | null;   // null = unknown
  loginMethods: LoginMethods;

  checkAuth:        () => Promise<void>;
  /** Called after password login — checks for passkeys, offers setup if none. */
  login:            (username: string) => Promise<void>;
  /** Called after first-time setup — shows passkey offer screen. */
  afterSetup:       (username: string) => void;
  logout:           () => void;
  /** Record a new avatar URL (after an upload) or null (after removal). */
  setAvatarUrl:     (url: string | null) => void;
  /** Skip the passkey setup prompt and go to app. */
  skipPasskeySetup: () => void;

  /**
   * Register a new passkey for the signed-in user. Throws {@link PasswordRequiredError} when
   * the server wants the password first: the session is not new enough on its own.
   */
  registerPasskey:  (deviceName?: string, password?: string) => Promise<void>;
  /** Attempt sign-in with a passkey; returns username on success. */
  loginWithPasskey: () => Promise<string>;
}

/** The server wants the current password before going on; `message` says why. */
export class PasswordRequiredError extends Error {}

/** The server's error for a failed request, as an Error to throw. */
function failure(error: { value: unknown }, fallback: string): Error {
  const value = error.value as { error?: string; passwordRequired?: boolean } | null;
  const message = value?.error ?? fallback;
  return value?.passwordRequired ? new PasswordRequiredError(message) : new Error(message);
}

/** Returns true if the current user has at least one registered passkey credential. */
async function checkPasskeys(): Promise<boolean> {
  try {
    const { data } = await api.api.auth.passkey.credentials.get();
    return Array.isArray(data) && data.length > 0;
  } catch {
    return true; // assume has passkey on error to avoid repeated prompts
  }
}

/** Fetches the server's active login method flags. Falls back to both enabled on error. */
async function fetchLoginMethods(): Promise<LoginMethods> {
  try {
    const { data } = await api.api.auth.methods.get();
    if (data && typeof data.form === "boolean" && typeof data.passkey === "boolean") {
      return { ...DEFAULT_METHODS, ...data };
    }
  } catch {
    // ignore — fall through to default
  }
  return DEFAULT_METHODS;
}

/**
 * Re-read the signed-in user's profile fields from /api/auth/status.
 * Used after a sign-in, whose response carries only the username.
 */
async function fetchProfile(): Promise<Pick<AuthStatus, "username" | "avatarUrl">> {
  try {
    const { data } = await api.api.auth.status.get();
    const status = data as AuthStatus | null;
    return { username: status?.username, avatarUrl: status?.avatarUrl };
  } catch {
    return {};
  }
}

/**
 * Bumped whenever the signed-in user or their avatar changes, so a profile read started
 * before that cannot land afterwards: an upload's new URL, or a logout's cleared state,
 * would otherwise be overwritten by the older answer.
 */
let profileGeneration = 0;

/** Fetch the profile and apply its avatar, unless something newer has happened meanwhile. */
function refreshAvatar(set: (patch: Partial<AuthState>) => void): void {
  const generation = ++profileGeneration;
  void fetchProfile().then(p => {
    if (generation === profileGeneration) set({ avatarUrl: p.avatarUrl ?? null });
  });
}

/** Global auth store — manages view routing, login state, passkey presence, and login method flags. */
export const useAuthStore = create<AuthState>((set, get) => ({
  view:         "loading",
  username:     "",
  avatarUrl:    null,
  hasPasskey:   null,
  loginMethods: DEFAULT_METHODS,

  checkAuth: async () => {
    try {
      const [statusRes, methods] = await Promise.all([
        api.api.auth.status.get(),
        fetchLoginMethods(),
      ]);
      const { initialized, authenticated, username, avatarUrl } = statusRes.data as AuthStatus;
      set({ loginMethods: methods });
      if (authenticated) {
        const has = await checkPasskeys();
        set({
          view: "app",
          hasPasskey: has,
          avatarUrl: avatarUrl ?? null,
          ...(username ? { username } : {}),
        });
      } else if (initialized) {
        set({ view: "login" });
      } else {
        set({ view: "setup" });
      }
    } catch {
      set({ view: "login" });
    }
  },

  login: async (username) => {
    set({ username });
    refreshAvatar(set);
    const { loginMethods } = get();
    if (!loginMethods.passkey) {
      // Passkey disabled — skip passkey setup entirely
      set({ hasPasskey: true, view: "app" });
      return;
    }
    const has = await checkPasskeys();
    set({ hasPasskey: has, view: has ? "app" : "passkeySetup" });
  },
  afterSetup:       (username) => set({ view: "passkeySetup", username, avatarUrl: null, hasPasskey: false }),
  logout:           ()         => { ++profileGeneration; set({ view: "login", username: "", avatarUrl: null, hasPasskey: null }); },
  setAvatarUrl:     (avatarUrl) => { ++profileGeneration; set({ avatarUrl }); },
  skipPasskeySetup: ()         => set({ view: "app" }),

  registerPasskey: async (deviceName, password) => {
    // 1. Get challenge from server
    const optRes = await api.api.auth.passkey["register-options"].post(password ? { password } : {});
    if (optRes.error) throw failure(optRes.error, "Failed to get options");
    const { nonce, options } = optRes.data as { nonce: string; options: object };

    // 2. Prompt browser authenticator
    const response = await startRegistration({ optionsJSON: options as Parameters<typeof startRegistration>[0]["optionsJSON"] });

    // 3. Verify with server
    const verRes = await api.api.auth.passkey["register-verify"].post({ nonce, response, deviceName });
    if (verRes.error) throw new Error((verRes.error.value as { error?: string })?.error ?? "Registration failed");
    set({ hasPasskey: true });
  },

  loginWithPasskey: async () => {
    // 1. Get challenge
    const optRes = await api.api.auth.passkey["login-options"].post({});
    if (optRes.error) throw new Error((optRes.error.value as { error?: string })?.error ?? "Failed to get options");
    const { nonce, options } = optRes.data as { nonce: string; options: object };

    // 2. Prompt browser authenticator
    const response = await startAuthentication({ optionsJSON: options as Parameters<typeof startAuthentication>[0]["optionsJSON"] });

    // 3. Verify with server — sets session cookie
    const verRes = await api.api.auth.passkey["login-verify"].post({ nonce, response });
    if (verRes.error) throw new Error((verRes.error.value as { error?: string })?.error ?? "Authentication failed");
    const { username } = verRes.data as { username: string };

    set({ view: "app", username, hasPasskey: true });
    refreshAvatar(set);
    return username;
  },
}));
