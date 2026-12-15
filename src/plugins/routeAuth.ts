import { Elysia, t } from "elysia";
import { jwt } from "@elysiajs/jwt";
import { UserStore } from "../stores/user-store";
import { SettingsStore } from "../stores/settings-store";
import { commands } from "../lib/commands";
import { issueSession, sessionIdOf, verifySession } from "../lib/session-auth";
import type { JwtCtx } from "../lib/session-auth";
import { SessionStore } from "../stores/session-store";
import { KeyedLock } from "../lib/keyed-lock";
import { forgetApiKeyUse } from "../lib/api-key-auth";
import { LoginThrottle } from "../lib/login-throttle";
import { signInLimiter } from "../lib/sign-in-limiter";
import { terminals } from "../lib/terminals";
import { twoFactorSignIns } from "../lib/two-factor-signin";
import { TwoFactorStore } from "../stores/two-factor-store";
import { originGuard } from "./originGuard";
import { bearerCredential } from "../lib/api-key-auth";
import { AuthSettings } from "../lib/auth-settings";
import { requestIsLocal } from "../lib/request-locality";
import {
  AVATAR_MAX_BYTES, AVATAR_TYPES, avatarPath, avatarUrlOf, removeAvatar, sniffAvatarType, writeAvatar,
} from "../lib/avatar";
import {
  usernameField,
  passwordField,
  validateUsername,
  validatePassword,
} from "../constants/auth";

const DOCKER_TIMEOUT_MS = 30_000;

/**
 * Races a spawned process against a timeout.
 * Kills the process and rejects if `ms` elapses before it exits.
 */
async function runWithTimeout(proc: ReturnType<typeof Bun.spawn>, ms: number): Promise<number> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { proc.kill(); reject(new Error("timed out")); }, ms);
  });
  try {
    const code = await Promise.race([proc.exited, timeout]);
    clearTimeout(timer!);
    return code;
  } catch (e) {
    clearTimeout(timer!);
    throw e;
  }
}

/** The user behind a fully verified session, or null. See verifySession. */
async function requireActiveSession(jwtCtx: JwtCtx, token: string | undefined) {
  return (await verifySession(jwtCtx, token))?.user ?? null;
}

/**
 * Wraps a Docker Hub route handler with the active-session guard.
 * Returns 401 immediately when the session is missing or stale;
 * otherwise delegates to the inner handler.
 */
async function withDockerHubAuth<T>(
  jwtCtx: JwtCtx,
  token: string | undefined,
  set: { status?: number | string },
  handler: () => Promise<T>,
): Promise<T | { error: string }> {
  if (!(await requireActiveSession(jwtCtx, token))) {
    set.status = 401;
    return { error: "Not authenticated" };
  }
  return handler();
}

/** Why a request carrying an API key is refused by an account route. */
const BEARER_REFUSED = "API keys cannot use account routes — sign in to the web UI";

/**
 * The account owner for an account route, or null with the status set: 403 when the request
 * carries a Bearer credential at all, 401 when the cookie session does not verify.
 *
 * A key is refused before the cookie is even looked at, so a key and a cookie sent together
 * — an agent running in a signed-in browser — cannot act on the account through the cookie.
 */
async function accountUser(
  jwtCtx: JwtCtx,
  token: string | undefined,
  request: Request,
  set: { status?: number | string },
) {
  if (bearerCredential(request) !== null) { set.status = 403; return null; }
  const user = await requireActiveSession(jwtCtx, token);
  if (!user) set.status = 401;
  return user;
}

/** Cookie schema — session value is a JWT string. */
const cookieSchema = t.Cookie({
  anpan_session: t.Optional(t.String()),
});

/*
 * Password sign-in draws on three budgets (signInLimiter) -- address and username, address
 * alone, and account alone -- so none can be sidestepped through the others. See SignInLimiter.
 *
 * Addresses are the connection's own. X-Forwarded-For is written by whoever sends the
 * request, so trusting it would let a guesser present a fresh address on every attempt.
 * Behind a reverse proxy every client therefore shares the proxy's address: two people
 * signing in through it at once can see the second told to retry in a second, and an
 * attacker's repeated failures delay everyone's sign-in through the proxy, up to 30 s an
 * attempt. A sign-in from the LAN keeps its own address.
 */

/**
 * Wrong current-password guesses on the password-change form, per session -- see the
 * /password route for why the key is the session rather than the user.
 */
const passwordThrottle = new LoginThrottle();

/** Avatar uploads and removals, one at a time per user; see the PUT /avatar route. */
const avatarLock = new KeyedLock();

/** The address of the connection itself, or "unknown" where there is none (in-process). */
function clientAddress(
  server: { requestIP(request: Request): { address: string } | null } | null,
  request: Request,
): string {
  return server?.requestIP(request)?.address ?? "unknown";
}

/** A 429 saying how long to wait, in the body and in Retry-After. */
function tooManyAttempts(
  set: { status?: number | string; headers: Record<string, string | number> },
  waitMs: number,
): { error: string } {
  const seconds = Math.ceil(waitMs / 1000);
  set.status = 429;
  set.headers["retry-after"] = String(seconds);
  return { error: `Too many failed attempts — try again in ${seconds} s` };
}

/**
 * Why password sign-in (or setup) is refused for this request, or null when it is accepted:
 * turned off in config.toml, or limited to the local network and this request is not from it.
 */
function passwordRefusal(
  request: Request,
  server: { requestIP(request: Request): { address: string } | null } | null,
  forSetup = false,
): string | null {
  if (AuthSettings.locks().password) return "Form login is disabled";
  if (!AuthSettings.passwordAllowed(requestIsLocal(request, server))) {
    // Setup has no other way in to point to: after --reset-user there is no account, and the
    // scope is kept on purpose (opened up, setup through the proxy is a race anyone can win).
    return forSetup
      ? SETUP_LOCAL_ONLY
      : "Password sign-in works only on the local network here. Sign in another way, or from the local network.";
  }
  return null;
}

/** Why setup is refused through the reverse proxy, and how to finish it. */
const SETUP_LOCAL_ONLY = "This server accepts the password, and so setup, only on the local network. "
  + "Open anpan-os by its IP address, localhost or a .local name, straight from this network "
  + "(not through a reverse proxy or a domain name), and set up the account there.";

/** Returns a 422 JSON response with an `error` field, or null if valid. */
function checkCredentials(
  username: string,
  password: string,
  strictPassword = false,
): Response | null {
  const uErr = validateUsername(username);
  if (uErr) return Response.json({ error: uErr }, { status: 422 });
  if (strictPassword) {
    const pErr = validatePassword(password);
    if (pErr) return Response.json({ error: pErr }, { status: 422 });
  } else if (!password) {
    return Response.json({ error: "Password is required" }, { status: 422 });
  }
  return null;
}

/**
 * Auth plugin factory — requires the JWT secret resolved at startup.
 *
 * Routes:
 *   GET  /api/auth/status  — { initialized, authenticated }
 *   POST /api/auth/setup   — create admin (only when no users exist)
 *   POST /api/auth/login   — verify credentials, set JWT session cookie, or with two-factor
 *                            sign-in on, answer { twoFactor, ticket } for /login/2fa
 *   POST /api/auth/login/2fa — the code for that ticket, then the session cookie
 *   POST /api/auth/logout  — end this browser's session and clear its cookie
 */
/**
 * What the browser is told when Docker is absent.
 *
 * "not installed or not running" rather than "not available": on macOS Docker is a
 * third-party application that may simply not be there, and on both platforms the daemon
 * can be stopped. Neither is a fault the user can act on without being told which it is.
 */
const DOCKER_MISSING = "Docker is not installed or not running — see System Doctor";

/** Sets a 503 and returns true when Docker cannot be invoked. */
async function dockerMissing(set: { status?: number | string }): Promise<boolean> {
  if (await commands.isAvailable("docker")) return false;
  set.status = 503;
  return true;
}

export function authPlugin(jwtSecret: string) {
  return new Elysia({ prefix: "/api/auth" })
    // Public routes here change state too: a forged sign-in or logout is still forged.
    .use(originGuard())
    .use(jwt({ name: "jwt", secret: jwtSecret, exp: "7d" }))
    .guard({ cookie: cookieSchema })

    // What the sign-in page offers here. `form` depends on where the request comes from:
    // with password sign-in limited to the local network, it is off for everyone else, and
    // `formLocalOnly` lets the page say why rather than show no form at all.
    .get("/methods", ({ request, server }) => {
      const local = requestIsLocal(request, server);
      const settings = AuthSettings.get();
      const form = AuthSettings.passwordAllowed(local);
      return {
        form,
        formLocalOnly: !form && !AuthSettings.locks().password,
        passkey: AuthSettings.passkeysOn(),
        oidc: AuthSettings.oidcUsable() ? { label: settings.oidc.label } : null,
      };
    })

    .get("/status", async ({ jwt: jwtCtx, cookie: { anpan_session } }) => {
      const initialized = (await UserStore.count()) > 0;
      // The full check. Verifying the signature alone reported "signed in" for a token
      // that a password change or a logout had already ended.
      const session = await verifySession(jwtCtx, anpan_session.value);
      // Who is signed in, so a reloaded page can show it without a second request. Only
      // from the full check: a token that verifies but was logged out names nobody.
      return {
        initialized,
        authenticated: !!session,
        username:  session?.user.username ?? null,
        avatarUrl: session ? avatarUrlOf(session.user) : null,
      };
    })

    .post(
      "/setup",
      async ({ body, jwt: jwtCtx, cookie: { anpan_session }, set, request, server }) => {
        const refused = passwordRefusal(request, server, true);
        if (refused) { set.status = 403; return { error: refused }; }

        const invalid = checkCredentials(body.username, body.password, true);
        if (invalid) return invalid;

        if ((await UserStore.count()) > 0) {
          set.status = 403;
          return { error: "Admin user already exists" };
        }

        const user = await UserStore.create(body.username, body.password);
        await issueSession(jwtCtx, anpan_session, user, request);
        return { ok: true, username: user.username, avatarUrl: avatarUrlOf(user) };
      },
      {
        body: t.Object({
          username: usernameField,
          password: passwordField,
        }),
      },
    )

    .post(
      "/login",
      async ({ body, jwt: jwtCtx, cookie: { anpan_session }, set, request, server }) => {
        const refused = passwordRefusal(request, server);
        if (refused) { set.status = 403; return { error: refused }; }

        // Validate before hitting the DB — usernameField/passwordField use minLength:1
        // so TypeBox already rejects missing fields; this catches empty-string values
        // and returns a message that names the specific field.
        const invalid = checkCredentials(body.username, body.password);
        if (invalid) return invalid;

        if ((await UserStore.count()) === 0) {
          set.status = 403;
          return { error: "No admin configured — run setup first" };
        }

        // Reserved before the password is checked, so a guess made while any budget is
        // waiting -- or sent alongside one still being verified -- is not even tried.
        const attempt = signInLimiter.begin(clientAddress(server, request), body.username);
        if ("waitMs" in attempt) return tooManyAttempts(set, attempt.waitMs);
        try {
          const user = await UserStore.findByUsername(body.username);
          if (!user || !(await UserStore.verifyPassword(user, body.password))) {
            signInLimiter.fail(attempt.ticket);
            set.status = 401;
            return { error: "Invalid credentials" };
          }

          signInLimiter.succeed(attempt.ticket);
          // The password was right. With two-factor sign-in on, it buys a ticket for the
          // code, not a session.
          if (await TwoFactorStore.isEnabled(user.id)) {
            return { twoFactor: true as const, ticket: twoFactorSignIns.start(user.id, user.tokenVersion ?? 0) };
          }
          await issueSession(jwtCtx, anpan_session, user, request);
          return { ok: true, username: user.username, avatarUrl: avatarUrlOf(user) };
        } finally {
          signInLimiter.end(attempt.ticket);
        }
      },
      {
        body: t.Object({
          username: usernameField,
          password: passwordField,
        }),
      },
    )

    // The code from the authenticator app, or a recovery code, after a right password.
    .post(
      "/login/2fa",
      async ({ body, jwt: jwtCtx, cookie: { anpan_session }, set, request }) => {
        const held = twoFactorSignIns.use(body.ticket);
        if (held === null) {
          set.status = 401;
          return { error: "This sign-in has expired — enter your password again" };
        }
        const { userId } = held;
        const key = `2fa|${userId}`;
        const wait = twoFactorSignIns.throttle.acquire(key);
        if (wait > 0) return tooManyAttempts(set, wait);
        try {
          const user = await UserStore.findById(userId);
          // The password it was given for has been changed since: start again with the new one.
          if (user && (user.tokenVersion ?? 0) !== held.tokenVersion) {
            twoFactorSignIns.finish(body.ticket);
            set.status = 401;
            return { error: "This sign-in has expired — enter your password again" };
          }
          if (!user) { set.status = 401; return { error: "That code is not right" }; }
          // A ticket whose code was right already, and whose session could not be made, is
          // finished without using up another code.
          if (!held.verified) {
            if (!twoFactorSignIns.spendTry(body.ticket)) {
              set.status = 401;
              return { error: "This sign-in has expired — enter your password again" };
            }
            if (!TwoFactorStore.verify(userId, body.code)) {
              twoFactorSignIns.throttle.recordFailure(key);
              set.status = 401;
              return { error: "That code is not right" };
            }
            twoFactorSignIns.throttle.recordSuccess(key);
            twoFactorSignIns.verified(body.ticket);
          }
          if (!twoFactorSignIns.claim(body.ticket)) {
            set.status = 401;
            return { error: "This sign-in has already been completed" };
          }
          try {
            await issueSession(jwtCtx, anpan_session, user, request);
          } catch (e) {
            twoFactorSignIns.unclaim(body.ticket);
            throw e;
          }
          twoFactorSignIns.finish(body.ticket);
          return { ok: true, username: user.username, avatarUrl: avatarUrlOf(user) };
        } finally {
          twoFactorSignIns.throttle.release(key);
        }
      },
      {
        body: t.Object({
          ticket: t.String({ maxLength: 128 }),
          code:   t.String({ minLength: 1, maxLength: 64 }),
        }),
      },
    )

    .post("/logout", async ({ jwt: jwtCtx, cookie: { anpan_session } }) => {
      // End this browser's session on the server, so a copy of its token stops working
      // too. Deleting the cookie alone left that copy valid for up to a week. Only a
      // verified signature is needed: the id is unguessable, and ending a session must not
      // depend on the session still being valid.
      const sid = await sessionIdOf(jwtCtx, anpan_session.value);
      if (sid) {
        await SessionStore.revoke(sid);
        terminals.closeSession(sid);
      }
      anpan_session.remove();
      return { ok: true };
    })

    // ── Docker Hub auth ───────────────────────────────────────────────────────

    .get("/dockerhub", ({ jwt: jwtCtx, cookie: { anpan_session }, set }) => {
      return withDockerHubAuth(jwtCtx, anpan_session.value, set, async () => {
        if (await dockerMissing(set)) return { error: DOCKER_MISSING };
        const username = await SettingsStore.get("dockerhub_username");
        return { loggedIn: !!username, username: username ?? null };
      });
    })

    .post(
      "/dockerhub",
      ({ body, jwt: jwtCtx, cookie: { anpan_session }, set }) => {
        return withDockerHubAuth(jwtCtx, anpan_session.value, set, async () => {
          const docker = await commands.which("docker");
          if (!docker) { set.status = 503; return { error: DOCKER_MISSING }; }
          const proc = Bun.spawn(
            [docker, "login", "--username", body.username, "--password-stdin"],
            { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
          );
          proc.stdin.write(body.password);
          proc.stdin.end();

          let loginCode: number;
          try {
            loginCode = await runWithTimeout(proc, DOCKER_TIMEOUT_MS);
          } catch {
            set.status = 500;
            return { error: "Docker login timed out" };
          }

          if (loginCode !== 0) {
            const stderr = await new Response(proc.stderr).text();
            set.status = 400;
            return { error: stderr.trim() || "docker login failed" };
          }

          await SettingsStore.set("dockerhub_username", body.username);
          return { ok: true };
        });
      },
      {
        body: t.Object({
          username: t.String({ minLength: 1 }),
          password: t.String({ minLength: 1 }),
        }),
      },
    )

    .delete("/dockerhub", ({ jwt: jwtCtx, cookie: { anpan_session }, set }) => {
      return withDockerHubAuth(jwtCtx, anpan_session.value, set, async () => {
        const docker = await commands.which("docker");
        if (!docker) { set.status = 503; return { error: DOCKER_MISSING }; }
        const proc = Bun.spawn([docker, "logout"], { stdout: "pipe", stderr: "pipe" });
        let logoutCode: number;
        try {
          logoutCode = await runWithTimeout(proc, DOCKER_TIMEOUT_MS);
        } catch {
          set.status = 500;
          return { error: "Docker logout timed out" };
        }
        if (logoutCode !== 0) { set.status = 500; return { error: "Docker logout failed" }; }

        await SettingsStore.set("dockerhub_username", "");
        return { ok: true };
      });
    })

    // ── Avatar ────────────────────────────────────────────────────────────────
    // Cookie session only, like the rest of this plugin, and a Bearer credential is refused
    // outright even beside a valid cookie: an API key acts for its owner on the server, not
    // as the owner's face. See accountUser.

    .get("/avatar", async ({ jwt: jwtCtx, cookie: { anpan_session }, request, set }) => {
      const user = await accountUser(jwtCtx, anpan_session.value, request, set);
      if (!user) return { error: set.status === 403 ? BEARER_REFUSED : "Not authenticated" };
      const file = Bun.file(avatarPath(user.id));
      if (!user.avatarType || !(await file.exists())) {
        set.status = 404;
        return { error: "No avatar" };
      }
      return new Response(file, {
        headers: {
          "content-type": user.avatarType,
          // The type was sniffed on upload; nosniff stops a browser second-guessing it, and
          // the CSP keeps the bytes inert even if one were opened as a document.
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'",
          // The URL carries ?v=<change time>, so a new avatar is a new URL.
          "cache-control": "private, max-age=31536000, immutable",
        },
      });
    })

    .put(
      "/avatar",
      async ({ body, jwt: jwtCtx, cookie: { anpan_session }, request, set }) => {
        const user = await accountUser(jwtCtx, anpan_session.value, request, set);
        if (!user) return { error: set.status === 403 ? BEARER_REFUSED : "Not authenticated" };

        const bytes = new Uint8Array(await body.file.arrayBuffer());
        // The declared type and name are the client's say-so; only the bytes decide.
        const type = sniffAvatarType(bytes);
        if (!type) {
          set.status = 422;
          return { error: "The file is not a PNG, JPEG or WebP image" };
        }

        // File and row change together, one request per user at a time: interleaved with a
        // removal, the row could advertise an avatar whose file was just deleted.
        const at = await avatarLock.run(String(user.id), async () => {
          await writeAvatar(user.id, bytes);
          return UserStore.setAvatar(user.id, type);
        });
        return { avatarUrl: avatarUrlOf({ avatarType: type, avatarUpdatedAt: at })! };
      },
      {
        body: t.Object({
          file: t.File({ type: [...AVATAR_TYPES], maxSize: AVATAR_MAX_BYTES }),
        }),
      },
    )

    .delete("/avatar", async ({ jwt: jwtCtx, cookie: { anpan_session }, request, set }) => {
      const user = await accountUser(jwtCtx, anpan_session.value, request, set);
      if (!user) return { error: set.status === 403 ? BEARER_REFUSED : "Not authenticated" };
      await avatarLock.run(String(user.id), async () => {
        await UserStore.clearAvatar(user.id);
        await removeAvatar(user.id);
      });
      return { ok: true };
    })

    .put(
      "/password",
      async ({ body, jwt: jwtCtx, cookie: { anpan_session }, set, request }) => {
        const session = await verifySession(jwtCtx, anpan_session.value);
        if (!session) { set.status = 401; return { error: "Not authenticated" }; }
        const user = session.user;

        // A stolen session could otherwise test guesses at the current password here, and a
        // right guess would let it set a new one and outlive the owner's next logout. Keyed on
        // the session, not the user: keyed on the user, that session's wrong guesses would
        // also block the owner's password change -- the very step that evicts it.
        const key  = `password|${session.sid}`;
        const wait = passwordThrottle.acquire(key);
        if (wait > 0) return tooManyAttempts(set, wait);
        // Held until the change is complete, not just verified. Released after the check, a
        // second request from this session could verify against the still-current password
        // and race the first through the update, the revocation and the reissue.
        try {
          const pErr = validatePassword(body.newPassword);
          if (pErr)   { set.status = 422; return { error: pErr }; }

          if (!(await UserStore.verifyPassword(user, body.currentPassword))) {
            passwordThrottle.recordFailure(key);
            set.status = 400;
            return { error: "Current password is incorrect" };
          }
          passwordThrottle.recordSuccess(key);

          const hash = await Bun.password.hash(body.newPassword);

          // A new password ends every session (the bumped tokenVersion already refuses their
          // tokens, and their rows go too) and every API key, so one created from a stolen
          // session cannot survive the change that evicts it. All in one transaction; see
          // changePasswordAndRevoke. This browser then gets a fresh session, so the user who
          // just changed it stays signed in.
          for (const id of UserStore.changePasswordAndRevoke(user.id, hash)) forgetApiKeyUse(id);
          terminals.closeUser(user.id);
          const updated = await UserStore.findById(user.id);
          if (updated) await issueSession(jwtCtx, anpan_session, updated, request);

          return { ok: true };
        } finally {
          passwordThrottle.release(key);
        }
      },
      {
        body: t.Object({
          currentPassword: t.String({ minLength: 1 }),
          newPassword:     passwordField,
        }),
      },
    );
}
