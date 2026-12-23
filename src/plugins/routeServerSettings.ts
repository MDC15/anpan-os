import { Elysia, t, status } from "elysia";
import { jwt } from "@elysiajs/jwt";
import { originGuard } from "./originGuard";
import { imageUploadParse } from "./uploadGuard";
import { bearerCredential } from "../lib/api-key-auth";
import {
  AuthSettings, OIDC_CLIENT_ID_MAX, OIDC_ISSUER_MAX, OIDC_LABEL_MAX, OIDC_SECRET_MAX,
  applyInput, oidcConfigured, oidcUsable, oidcVerified, settingsProblem, waysIn,
} from "../lib/auth-settings";
import type { GuardContext, StoredAuthSettings } from "../lib/auth-settings";
import { withAuthStateLock } from "../lib/auth-state-lock";
import { oidcClient } from "../lib/oidc";
import { reauthenticate } from "../lib/reauth";
import { verifySession } from "../lib/session-auth";
import { guardContextFor } from "../lib/sign-in-reach";
import { SessionStore } from "../stores/session-store";
import {
  BRANDING_IMAGE_MAX_BYTES, BRANDING_TITLE_MAX, DEFAULT_BRANDING_TITLE, type BrandingImageKind, CARD_OPACITY_MAX, CARD_OPACITY_MIN, isCardOpacity,
} from "../constants/branding";
import { Branding, checkImage, checkTitle } from "../lib/branding";
import {
  PANEL_OPACITY_MAX, PANEL_OPACITY_MIN, VEIL_MAX, VEIL_MIN, WALLPAPER_MAX_BYTES, isPanelOpacity, isVeil,
} from "../constants/appearance";
import { Appearance, checkWallpaper } from "../lib/appearance";

const cookieSchema = t.Cookie({ anpan_session: t.Optional(t.String()) });

/**
 * The settings as the page sees them: never the client secret, only whether there is one;
 * what config.toml locks; whether the provider is proven; and what holds where the person is.
 */
function view(settings: StoredAuthSettings, ctx: GuardContext) {
  const { oidc } = settings;
  return {
    settings: {
      passwordScope: settings.passwordScope,
      passkeys: settings.passkeys,
      requireTwoFactor: settings.requireTwoFactor,
      oidc: {
        enabled: oidc.enabled,
        issuer: oidc.issuer,
        clientId: oidc.clientId,
        hasClientSecret: oidc.clientSecret !== "",
        label: oidc.label,
      },
    },
    locks: ctx.locks,
    oidcStatus: {
      configured: oidcConfigured(oidc),
      verified: oidcVerified(oidc),
      verifiedAt: oidcVerified(oidc) ? oidc.verified!.at : null,
      usable: oidcUsable(oidc),
      linked: oidc.issuer ? ctx.oidcLinksAt(oidc.issuer) : 0,
    },
    here: {
      local: ctx.local,
      hasTotp: ctx.hasTotp,
      passkey: ctx.hostname !== null && ctx.passkeyHosts.includes(ctx.hostname),
      waysIn: waysIn(settings, ctx),
    },
  };
}

/**
 * The login screen's branding as the settings page sees it: what the public sees, the title as
 * typed (blank while the default applies), and this machine's name as a suggestion only.
 */
async function brandingView() {
  // One record for every field: reading it again after the awaits could pair an older public
  // view with a newer version, and a page that keeps the higher version would keep the older view.
  const record = Branding.get();
  return {
    branding: await Branding.publicView(record),
    customTitle: record.title,
    defaultTitle: DEFAULT_BRANDING_TITLE,
    machineName: Branding.machineName(),
    titleMax: BRANDING_TITLE_MAX,
    // Rises with every change (see Branding.nextVersion): a page that gets two answers out of
    // order keeps the one with the higher number. Only the admin sees it.
    version: record.version,
  };
}

/**
 * The signed-in app's appearance as the settings page sees it: the same view a signed-in
 * browser reads at GET /api/appearance (one record for every field, version included).
 */
function appearanceView() {
  return Appearance.view(Appearance.get());
}

/** What each kind is called in the log. */
const KIND_NAME: Record<BrandingImageKind, string> = { logo: "logo", background: "background image" };

/**
 * Server settings — Authentication and the Login screen. Further sections go under the same
 * prefix, which API keys can never reach (lib/api-key-scope): they change who can get in, or
 * what everyone sees before they do.
 *
 * Routes — under /api/settings, browser session only:
 *   GET /auth  → the authentication settings; see {@link view}
 *   PUT /auth  → save them; the password unless signed in moments ago. Refused when invalid,
 *                or when it would leave no way to sign in from where the request comes from.
 *   GET /branding             → the login screen's branding, and this machine's name to offer
 *   PUT /branding             → set the title; blank returns to the default
 *   PUT /branding/card        → the sign-in card over a background picture: opacity (percent), blur
 *   PUT /branding/logo        → upload the logo (multipart `file`; PNG, JPEG or WebP, ≤ 1 MB)
 *   DELETE /branding/logo     → remove it
 *   PUT /branding/background  → upload the background (same types, ≤ 5 MB)
 *   DELETE /branding/background
 * What these set is read, without signing in, at GET /api/branding (plugins/routeBranding).
 *   GET /appearance           → the signed-in app's wallpaper settings; see lib/appearance
 *   PUT /appearance           → the page switches, the veil, the panels' opacity and blur
 *   PUT /appearance/wallpaper → upload the wallpaper (multipart `file`; PNG, JPEG or WebP, ≤ 5 MB)
 *   DELETE /appearance/wallpaper
 * That is read, by signed-in browsers only, at GET /api/appearance (plugins/routeAppearance).
 *
 * The three image uploads (logo, background, wallpaper) are judged from their headers before
 * the body is parsed: origin, API key, session, a stated Content-Length and the size limit
 * (plugins/uploadGuard). The size check in each handler stays, to the byte.
 */
export function serverSettingsPlugin(jwtSecret: string) {
  /** One image's upload handler: refuse by size and by its own bytes, then store it. */
  const uploadImage = (kind: BrandingImageKind) =>
    async ({ session, body }: { session: { user: { username: string } }; body: { file: File } }) => {
      // The upload guard has already refused a body far above the limit unread; this is the exact check.
      if (body.file.size > BRANDING_IMAGE_MAX_BYTES[kind]) {
        return status(413, { error: `The ${KIND_NAME[kind]} is larger than ${BRANDING_IMAGE_MAX_BYTES[kind] / (1024 * 1024)} MB` });
      }
      const bytes = new Uint8Array(await body.file.arrayBuffer());
      // The declared type and file name are the client's say-so; only the bytes decide.
      const checked = checkImage(kind, bytes);
      if (!checked.ok) return status(checked.refusal.status, { error: checked.refusal.error });
      await Branding.setImage(kind, bytes);
      console.log(`[branding] ${session.user.username} set the login screen's ${KIND_NAME[kind]}`);
      return await brandingView();
    };
  const removeImage = (kind: BrandingImageKind) =>
    async ({ session }: { session: { user: { username: string } } }) => {
      await Branding.removeImage(kind);
      console.log(`[branding] ${session.user.username} removed the login screen's ${KIND_NAME[kind]}`);
      return await brandingView();
    };
  /**
   * The body and the early refusal of an image upload of at most `max` bytes: the size and the
   * session are judged from the headers, before the body is read (see plugins/uploadGuard).
   */
  const imageRoute = (max: number, noun: string) => ({
    body: t.Object({ file: t.File() }),
    parse: imageUploadParse(max, noun),
  });

  return new Elysia({ prefix: "/api/settings" })
    .use(originGuard())
    .use(jwt({ name: "jwt", secret: jwtSecret, exp: "7d" }))
    .guard({ cookie: cookieSchema })
    .resolve(async ({ jwt: jwtCtx, cookie: { anpan_session }, request }) => {
      if (bearerCredential(request) !== null) {
        return status(403, { error: "API keys cannot change server settings — sign in to the web UI" });
      }
      const session = await verifySession(jwtCtx, anpan_session.value);
      if (!session) return status(401, { error: "Not authenticated" });
      return { session };
    })

    // A same-origin GET carries no Origin: the view may read the page's address from Host.
    .get("/auth", async ({ session, request, server }) =>
      view(AuthSettings.get(), await guardContextFor(session.user.id, request, server, { forDisplay: true })))

    .put("/auth", async ({ session, body, request, server, set }) => {
      // Who gets in is changed here: a stolen session alone must not be enough to open it up.
      const who = await reauthenticate(session.user, session.sid, body.password);
      if (!who.ok) {
        if (who.retryAfterS) set.headers["retry-after"] = String(who.retryAfterS);
        return status(who.status, { error: who.error, passwordRequired: true });
      }
      // Checked and saved under the lock that removing a way in also takes: what the guard
      // counts on (a passkey, a link, two-factor sign-in) cannot go while this is decided.
      return withAuthStateLock(async () => {
        const ctx = await guardContextFor(session.user.id, request, server);
        const current = AuthSettings.get();
        const next = applyInput(current, body, ctx.locks);
        const problem = settingsProblem(current, next, ctx);
        if (problem) return status(422, { error: problem });

        // The session again, right before the save with no await between: a password change
        // while the password above was checked, or the guard's reads, ends this session and must
        // win over a policy change made from it. As two-factor disable does (TwoFactorStore).
        if (!SessionStore.holds(session.user.id, { sid: session.sid, tokenVersion: session.user.tokenVersion ?? 0 })) {
          return status(401, { error: "You were signed out meanwhile — sign in again" });
        }
        AuthSettings.save(next);
        // A new issuer is read afresh, not from what was discovered for the old one.
        if (next.oidc.issuer !== current.oidc.issuer) oidcClient.forget();
        console.log(`[auth] ${session.user.username} changed the authentication settings: `
          + `password ${next.passwordScope}, passkeys ${next.passkeys ? "on" : "off"}, `
          + `two-factor ${next.requireTwoFactor ? "required" : "optional"}, `
          + `identity provider ${next.oidc.enabled ? "on" : "off"}`);
        return view(AuthSettings.get(), ctx);
      });
    }, {
      body: t.Object({
        password: t.Optional(t.String({ maxLength: 1024 })),
        passwordScope: t.Union([t.Literal("everywhere"), t.Literal("local")]),
        passkeys: t.Boolean(),
        requireTwoFactor: t.Boolean(),
        oidc: t.Object({
          enabled: t.Boolean(),
          issuer: t.String({ maxLength: OIDC_ISSUER_MAX }),
          clientId: t.String({ maxLength: OIDC_CLIENT_ID_MAX }),
          clientSecret: t.Optional(t.String({ maxLength: OIDC_SECRET_MAX })),
          clearClientSecret: t.Optional(t.Boolean()),
          label: t.String({ maxLength: OIDC_LABEL_MAX }),
        }),
      }),
    })

    // ── Login screen ───────────────────────────────────────────────────────────
    .get("/branding", () => brandingView())

    .put("/branding", async ({ session, body }) => {
      const title = checkTitle(body.title);
      if (!title.ok) return status(422, { error: title.error });
      await Branding.setTitle(title.title);
      console.log(`[branding] ${session.user.username} set the login screen's title`
        + (title.title ? "" : " back to the default"));
      return await brandingView();
    }, {
      // Far above the real limit: the message for a title that is too long comes from
      // checkTitle, which counts characters and says so.
      body: t.Object({ title: t.String({ maxLength: 1000 }) }),
    })

    .put("/branding/card", async ({ session, body }) => {
      if (!isCardOpacity(body.opacity)) {
        return status(422, { error: `The card's opacity is a whole percentage from ${CARD_OPACITY_MIN} to ${CARD_OPACITY_MAX}` });
      }
      await Branding.setCard(body.opacity, body.blur ?? false);
      console.log(`[branding] ${session.user.username} set the login screen's card to ${body.opacity}%${body.blur ? ", blurred" : ""}`);
      return await brandingView();
    }, {
      body: t.Object({ opacity: t.Number(), blur: t.Optional(t.Boolean()) }),
    })

    .put("/branding/logo", uploadImage("logo"), imageRoute(BRANDING_IMAGE_MAX_BYTES.logo, KIND_NAME.logo))
    .delete("/branding/logo", removeImage("logo"))
    .put("/branding/background", uploadImage("background"), imageRoute(BRANDING_IMAGE_MAX_BYTES.background, KIND_NAME.background))
    .delete("/branding/background", removeImage("background"))

    // ── Main app: the wallpaper behind Home, Files and the App Store ───────────
    .get("/appearance", () => appearanceView())

    .put("/appearance", async ({ session, body }) => {
      if (!isVeil(body.veil)) {
        return status(422, { error: `The veil is a whole percentage from ${VEIL_MIN} to ${VEIL_MAX}` });
      }
      if (!isPanelOpacity(body.panelOpacity)) {
        return status(422, { error: `The panels' opacity is a whole percentage from ${PANEL_OPACITY_MIN} to ${PANEL_OPACITY_MAX}` });
      }
      await Appearance.setLook({ pages: body.pages, veil: body.veil, panelOpacity: body.panelOpacity, panelBlur: body.panelBlur });
      console.log(`[appearance] ${session.user.username} set the app's wallpaper look: veil ${body.veil}%, panels ${body.panelOpacity}%${body.panelBlur ? ", blurred" : ""}`);
      return await appearanceView();
    }, {
      body: t.Object({
        pages: t.Object({ home: t.Boolean(), files: t.Boolean(), store: t.Boolean() }),
        veil: t.Number(),
        panelOpacity: t.Number(),
        panelBlur: t.Boolean(),
      }),
    })

    .put("/appearance/wallpaper", async ({ session, body }) => {
      // The upload guard has already refused a body far above the limit unread; this is the exact check.
      if (body.file.size > WALLPAPER_MAX_BYTES) {
        return status(413, { error: `The wallpaper is larger than ${WALLPAPER_MAX_BYTES / (1024 * 1024)} MB` });
      }
      const bytes = new Uint8Array(await body.file.arrayBuffer());
      // The declared type and file name are the client's say-so; only the bytes decide.
      const checked = checkWallpaper(bytes);
      if (!checked.ok) return status(checked.refusal.status, { error: checked.refusal.error });
      await Appearance.setWallpaper(bytes);
      console.log(`[appearance] ${session.user.username} set the app's wallpaper`);
      return await appearanceView();
    }, imageRoute(WALLPAPER_MAX_BYTES, "wallpaper"))
    .delete("/appearance/wallpaper", async ({ session }) => {
      await Appearance.removeWallpaper();
      console.log(`[appearance] ${session.user.username} removed the app's wallpaper`);
      return await appearanceView();
    });
}
