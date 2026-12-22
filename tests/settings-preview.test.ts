import { describe, expect, test } from "bun:test";
import { DEFAULT_BRANDING, previewBranding, type Branding } from "../src/public/app/lib/branding";
import { fitPreview, PREVIEW_SCREENS } from "../src/public/app/lib/preview-fit";
import {
  DEFAULT_OIDC_LABEL, draftSignInChoices, offersSignIn, savedSignInChoices, signInOptionsFor,
  type SignInChoices, type SignInPlace,
} from "../src/public/app/lib/sign-in-options";
import { DEFAULT_OIDC_LABEL as SERVER_DEFAULT_OIDC_LABEL } from "../src/lib/auth-settings";

/**
 * The settings pages' preview of the sign-in screen: how it is shrunk to fit, which sign-in
 * options it shows for saved or unsaved authentication settings, and the branding it draws
 * from saved values and unsaved changes. (That the options match the server's own sign-in
 * page is checked against the real route in auth-settings.test.ts.)
 */

describe("fitPreview", () => {
  const { desktop, phone } = PREVIEW_SCREENS;

  test("a desktop shrunk to a column's width, keeping its shape", () => {
    expect(fitPreview(desktop, { width: 400, height: Infinity })).toEqual({ scale: 0.3125, width: 400, height: 250 });
    expect(fitPreview(desktop, { width: 640, height: 2000 })).toEqual({ scale: 0.5, width: 640, height: 400 });
  });

  test("a phone, taller than wide, is limited by the height", () => {
    const fit = fitPreview(phone, { width: 400, height: 600 })!;
    expect(fit.scale).toBeCloseTo(600 / 844, 10);
    expect(fit.height).toBe(600);
    expect(fit.width).toBe(277);
  });

  test("never enlarged past the real size", () => {
    expect(fitPreview(phone, { width: 2000, height: 2000 })).toEqual({ scale: 1, width: 390, height: 844 });
    expect(fitPreview(desktop, { width: 1280, height: 800 })).toEqual({ scale: 1, width: 1280, height: 800 });
  });

  test("the frame never spills past the space, and keeps the screen's shape within a pixel", () => {
    for (const screen of [desktop, phone]) {
      for (let width = 50; width <= 1500; width += 37) {
        for (const height of [90, 333, 512, 777, 1001, Infinity]) {
          const fit = fitPreview(screen, { width, height })!;
          expect(fit.width).toBeLessThanOrEqual(width);
          expect(fit.height).toBeLessThanOrEqual(height);
          expect(fit.scale).toBeLessThanOrEqual(1);
          expect(Math.abs(fit.width - screen.width * fit.scale)).toBeLessThan(1);
          expect(Math.abs(fit.height - screen.height * fit.scale)).toBeLessThan(1);
          // And it is as large as fits: one side, or the real size, is reached.
          expect(fit.scale === 1 || fit.width >= width - 1 || fit.height >= height - 1).toBe(true);
        }
      }
    }
  });

  test("nothing to draw in a space not measured yet, or for a size that is not one", () => {
    expect(fitPreview(desktop, { width: 0, height: 0 })).toBeNull();
    expect(fitPreview(desktop, { width: 300, height: 0 })).toBeNull();
    expect(fitPreview(desktop, { width: Number.NaN, height: 300 })).toBeNull();
    expect(fitPreview(desktop, { width: -5, height: 300 })).toBeNull();
    expect(fitPreview({ width: 0, height: 800 }, { width: 300, height: 300 })).toBeNull();
  });
});

describe("signInOptionsFor", () => {
  const choices = (over: Partial<Omit<SignInChoices, "oidc">> = {}, oidc: Partial<SignInChoices["oidc"]> = {}): SignInChoices => ({
    passwordScope: "everywhere",
    passkeys: true,
    ...over,
    oidc: { enabled: false, label: "", verified: false, ...oidc },
  });
  const place = (local: boolean, locks: Partial<SignInPlace["locks"]> = {}): SignInPlace => ({
    local, locks: { password: false, passkeys: false, ...locks },
  });

  test("an install that never saved any: the password and passkeys, from anywhere", () => {
    for (const local of [true, false]) {
      expect(signInOptionsFor(choices(), place(local))).toEqual({ form: true, formLocalOnly: false, passkey: true, oidc: null });
    }
  });

  test("the password only on the local network: the form there, the note elsewhere", () => {
    const local = choices({ passwordScope: "local" });
    expect(signInOptionsFor(local, place(true))).toMatchObject({ form: true, formLocalOnly: false });
    expect(signInOptionsFor(local, place(false))).toMatchObject({ form: false, formLocalOnly: true });
  });

  test("a password locked off in config.toml is no form and no local-only note", () => {
    for (const scope of ["everywhere", "local"] as const) {
      for (const local of [true, false]) {
        expect(signInOptionsFor(choices({ passwordScope: scope }), place(local, { password: true }))).toMatchObject({ form: false, formLocalOnly: false });
      }
    }
  });

  test("passkeys: off when turned off here, and when config.toml locks them, whatever is chosen", () => {
    expect(signInOptionsFor(choices({ passkeys: false }), place(true)).passkey).toBe(false);
    expect(signInOptionsFor(choices({ passkeys: true }), place(true, { passkeys: true })).passkey).toBe(false);
  });

  test("the identity provider: only turned on and tested, with its label or the default", () => {
    expect(signInOptionsFor(choices({}, { enabled: true, verified: true, label: "Sign in with Pocket ID" }), place(true)).oidc)
      .toEqual({ label: "Sign in with Pocket ID" });
    expect(signInOptionsFor(choices({}, { enabled: true, verified: true, label: "   " }), place(true)).oidc)
      .toEqual({ label: DEFAULT_OIDC_LABEL });
    expect(signInOptionsFor(choices({}, { enabled: true, verified: false, label: "x" }), place(true)).oidc).toBeNull();
    expect(signInOptionsFor(choices({}, { enabled: false, verified: true, label: "x" }), place(true)).oidc).toBeNull();
  });

  test("the default label is the server's", () => {
    expect(DEFAULT_OIDC_LABEL).toBe(SERVER_DEFAULT_OIDC_LABEL);
  });

  test("offersSignIn: nothing offered is the page that says why", () => {
    const none = signInOptionsFor(choices({ passwordScope: "local", passkeys: false }), place(false));
    expect(offersSignIn(none)).toBe(false);
    expect(none.formLocalOnly).toBe(true);
    expect(offersSignIn(signInOptionsFor(choices({ passwordScope: "local", passkeys: false }, { enabled: true, verified: true }), place(false)))).toBe(true);
  });
});

describe("saved and unsaved authentication choices", () => {
  const view = {
    settings: { passwordScope: "local" as const, passkeys: false, oidc: { enabled: true, label: "Pocket ID" } },
    oidcStatus: { verified: true },
    locks: { password: false, passkeys: false },
    here: { local: false },
  };

  test("the saved settings, as the server answers them", () => {
    expect(savedSignInChoices(view)).toEqual({ passwordScope: "local", passkeys: false, oidc: { enabled: true, label: "Pocket ID", verified: true } });
    expect(savedSignInChoices({ ...view, oidcStatus: { verified: false } }).oidc.verified).toBe(false);
  });

  test("a form's choices show at once: a new label, passkeys turned off", () => {
    const form = { passwordScope: "everywhere" as const, passkeys: false, enabled: true, label: "Sign in with Authelia" };
    const options = signInOptionsFor(draftSignInChoices(form, true), { local: false, locks: view.locks });
    expect(options).toEqual({ form: true, formLocalOnly: false, passkey: false, oidc: { label: "Sign in with Authelia" } });
  });

  test("a form whose client is edited, and so untested, shows no provider button", () => {
    const form = { passwordScope: "everywhere" as const, passkeys: true, enabled: true, label: "Pocket ID" };
    expect(signInOptionsFor(draftSignInChoices(form, false), { local: true, locks: view.locks }).oidc).toBeNull();
  });
});

describe("previewBranding", () => {
  const saved: Branding = {
    title: "ser8",
    logoUrl: "/api/branding/logo?v=1",
    backgroundUrl: "/api/branding/background?v=2",
    cardOpacity: 80,
    cardBlur: true,
  };

  test("no changes: the saved branding", () => {
    expect(previewBranding(saved, {})).toEqual(saved);
  });

  test("the title as typed, trimmed and cut as the server keeps it, and blank is the default", () => {
    expect(previewBranding(saved, { title: "  nas  " }).title).toBe("nas");
    expect(previewBranding(saved, { title: "" }).title).toBe(DEFAULT_BRANDING.title);
    expect(previewBranding(saved, { title: "   " }).title).toBe(DEFAULT_BRANDING.title);
    expect([...previewBranding(saved, { title: "x".repeat(90) }).title]).toHaveLength(60);
  });

  test("a picture chosen but not uploaded replaces the saved one; none pending leaves it", () => {
    const shown = previewBranding(saved, { logoUrl: "blob:http://x/1", backgroundUrl: "blob:http://x/2" });
    expect(shown.logoUrl).toBe("blob:http://x/1");
    expect(shown.backgroundUrl).toBe("blob:http://x/2");
    expect(previewBranding(saved, { logoUrl: null, backgroundUrl: null })).toEqual(saved);
  });

  test("a picture removed: none, unless another is pending", () => {
    const removed = { ...saved, logoUrl: null, backgroundUrl: null };
    expect(previewBranding(removed, { logoUrl: null, backgroundUrl: null })).toMatchObject({ logoUrl: null, backgroundUrl: null });
    expect(previewBranding(removed, { backgroundUrl: "blob:http://x/3" }).backgroundUrl).toBe("blob:http://x/3");
  });

  test("the card as the slider and switch stand, including fully see-through and unblurred", () => {
    expect(previewBranding(saved, { cardOpacity: 0, cardBlur: false })).toMatchObject({ cardOpacity: 0, cardBlur: false });
    expect(previewBranding(saved, { cardOpacity: 45 }).cardOpacity).toBe(45);
  });

  test("an opacity the server would refuse is not shown", () => {
    for (const bad of [-5, 101, 12.5, Number.NaN]) expect(previewBranding(saved, { cardOpacity: bad }).cardOpacity).toBe(80);
  });
});
