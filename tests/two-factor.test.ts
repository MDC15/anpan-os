import { test, expect, describe, beforeAll, afterAll, beforeEach, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { db } from "../src/db/index";
import { passkeys, sessions, users } from "../src/db/schema";
import {
  base32Decode, base32Encode, hotp, isRecoveryCode, matchTotp, newRecoveryCodes, newTotpSecret,
  normaliseRecoveryCode, otpauthUri, stepAt,
} from "../src/lib/totp";
import { TwoFactorSignIns } from "../src/lib/two-factor-signin";
import { SessionStore } from "../src/stores/session-store";
import { TwoFactorStore } from "../src/stores/two-factor-store";
import { UserStore } from "../src/stores/user-store";
import { TEST_JWT, extractCookie } from "./helpers";

/**
 * Two-factor sign-in with an authenticator app, and the passkey changes that came with it:
 * several passkeys per user, and asking again before adding one.
 */

// RFC 6238, appendix B: the SHA-1 secret, and the codes for these moments (last 6 digits).
const RFC_SECRET = base32Encode(new TextEncoder().encode("12345678901234567890"));
const code = (secret: string, ms: number = Date.now()) => hotp(base32Decode(secret), stepAt(ms));
/** Six digits that are none of the codes `secret` gives around now: "000000" could be one. */
const wrongFor = (secret: string) => {
  const near = new Set([-30_000, 0, 30_000].map(d => code(secret, Date.now() + d)));
  for (let n = 0; ; n++) { const guess = String(n).padStart(6, "0"); if (!near.has(guess)) return guess; }
};

describe("TOTP", () => {
  test("matches the RFC 6238 test vectors", () => {
    for (const [seconds, expected] of [[59, "287082"], [1111111109, "081804"], [1234567890, "005924"], [2000000000, "279037"]] as const) {
      expect(code(RFC_SECRET, seconds * 1000)).toBe(expected);
    }
  });

  test("base32 goes both ways, and a new secret is 20 bytes", () => {
    const secret = newTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(secret)).toHaveLength(20);
    expect(base32Decode(secret.toLowerCase().replace(/(.{4})/g, "$1 "))).toEqual(base32Decode(secret));
  });

  test("a code is good for its step and the ones either side, and not again", () => {
    const now = 1_800_000_000_000;
    const step = stepAt(now);
    expect(matchTotp(RFC_SECRET, code(RFC_SECRET, now), now, null)).toBe(step);
    expect(matchTotp(RFC_SECRET, code(RFC_SECRET, now - 30_000), now, null)).toBe(step - 1);
    expect(matchTotp(RFC_SECRET, code(RFC_SECRET, now + 30_000), now, null)).toBe(step + 1);
    expect(matchTotp(RFC_SECRET, code(RFC_SECRET, now - 60_000), now, null)).toBeNull();
    expect(matchTotp(RFC_SECRET, code(RFC_SECRET, now), now, step)).toBeNull();          // used
    expect(matchTotp(RFC_SECRET, code(RFC_SECRET, now - 30_000), now, step)).toBeNull(); // older than used
    expect(matchTotp(RFC_SECRET, ` ${code(RFC_SECRET, now).replace(/(\d{3})/, "$1 ")} `, now, null)).toBe(step);
    expect(matchTotp(RFC_SECRET, "12345", now, null)).toBeNull();
  });

  test("the same digits are not taken twice, even when the next step happens to show them too", () => {
    // A secret whose two neighbouring steps give the same code: one in a million, found once.
    const secret = "ONQW2ZJNMRUWO2LUOMWTKNBUGUYXQ6DY";
    const now = 1_800_000_000_000;
    const step = stepAt(now);
    expect(hotp(base32Decode(secret), step)).toBe(hotp(base32Decode(secret), step + 1));
    const digits = hotp(base32Decode(secret), step);
    expect(matchTotp(secret, digits, now, null)).toBe(step);
    expect(matchTotp(secret, digits, now, step)).toBeNull();
  });

  test("the QR code's address names the issuer and the account", () => {
    const uri = new URL(otpauthUri("anpan-os", "ana b", "ABC"));
    expect(uri.protocol).toBe("otpauth:");
    expect(uri.host).toBe("totp");
    expect(decodeURIComponent(uri.pathname)).toBe("/anpan-os:ana b");
    expect(Object.fromEntries(uri.searchParams)).toMatchObject({ secret: "ABC", issuer: "anpan-os", digits: "6", period: "30" });
  });

  test("recovery codes are distinct, easy to read, and typed loosely", () => {
    const codes = newRecoveryCodes();
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/);
    expect(normaliseRecoveryCode(" ABCDE fghjk ")).toBe("abcdefghjk");
    expect(isRecoveryCode("abcde-fghjk")).toBe(true);
    expect(isRecoveryCode("123456")).toBe(false);
  });
});

describe("TwoFactorSignIns", () => {
  test("a ticket takes five codes at most, and runs out", () => {
    let now = 0;
    const signIns = new TwoFactorSignIns(() => now);
    const ticket = signIns.start(7, 3);
    for (let i = 0; i < 5; i++) {
      expect(signIns.use(ticket)).toEqual({ userId: 7, tokenVersion: 3, verified: false });
      expect(signIns.spendTry(ticket)).toBe(true);
    }
    expect(signIns.spendTry(ticket)).toBe(false);
    expect(signIns.use(ticket)).toBeNull();
    const late = signIns.start(7, 3);
    now += 5 * 60_000 + 1;
    expect(signIns.use(late)).toBeNull();
    expect(signIns.use("made-up")).toBeNull();
  });

  test("a ticket whose code was right stays good after its last try", () => {
    const signIns = new TwoFactorSignIns(() => 0);
    const ticket = signIns.start(7, 3);
    for (let i = 0; i < 5; i++) signIns.spendTry(ticket);
    signIns.verified(ticket);
    expect(signIns.use(ticket)).toEqual({ userId: 7, tokenVersion: 3, verified: true });
  });
});

// ─── Through the app ─────────────────────────────────────────────────────────

const app = createApp(TEST_JWT);
const username = `twofa-${crypto.randomUUID().slice(0, 8)}`;
const password = "first-password-1";
let userId: number;

const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

/** Sign in with the password; a cookie, or the ticket for the code. */
async function signIn(): Promise<{ cookie?: string; ticket?: string; status: number }> {
  const res = await call("POST", "/api/auth/login", { username, password });
  const body = await json(res);
  // A ticket comes without a session: a cookie alongside it would be a session for the password alone.
  if (typeof body.ticket === "string") return { ticket: body.ticket, status: res.status, cookie: /anpan_session=[^;]/.test(res.headers.get("set-cookie") ?? "") ? "leaked" : undefined };
  return { cookie: res.status === 200 ? extractCookie(res).cookie : undefined, status: res.status };
}

/** Make every session of the user an hour old: past the moments after signing in. */
const ageSessions = () => db.update(sessions).set({ createdAt: new Date(Date.now() - 60 * 60_000) }).where(eq(sessions.userId, userId));

beforeAll(async () => { userId = (await UserStore.create(username, password)).id; });
afterAll(async () => {
  TwoFactorStore.disable(userId);
  await db.delete(passkeys).where(eq(passkeys.userId, userId));
  await db.delete(users).where(eq(users.id, userId));
});

describe("signing in with two-factor sign-in on", () => {
  let secret: string;
  let recovery: string[];
  beforeEach(() => {
    secret = newTotpSecret();
    recovery = newRecoveryCodes();
    TwoFactorStore.disable(userId);
    TwoFactorStore.enable(userId, secret, stepAt(Date.now()) - 2, recovery);
  });

  test("a right password gives a ticket, not a session; the code gives the session", async () => {
    const first = await signIn();
    expect(first.ticket).toBeString();
    expect(first.cookie).toBeUndefined();
    const res = await call("POST", "/api/auth/login/2fa", { ticket: first.ticket, code: code(secret) });
    expect(res.status).toBe(200);
    const cookie = extractCookie(res).cookie;
    expect((await call("GET", "/api/system/info", undefined, { cookie })).status).toBe(200);
  });

  test("a wrong code, a used one, or another ticket's is refused", async () => {
    const { ticket } = await signIn();
    expect((await call("POST", "/api/auth/login/2fa", { ticket, code: wrongFor(secret) })).status).toBe(401);
    const right = code(secret);
    expect((await call("POST", "/api/auth/login/2fa", { ticket, code: right })).status).toBe(200);
    const again = await signIn();
    expect((await call("POST", "/api/auth/login/2fa", { ticket: again.ticket, code: right })).status).toBe(401);
    expect((await call("POST", "/api/auth/login/2fa", { ticket: "made-up", code: right })).status).toBe(401);
  });

  test("one ticket makes one session, even with two right codes at once", async () => {
    const { ticket } = await signIn();
    const results = await Promise.all([recovery[0], recovery[1]].map(c => call("POST", "/api/auth/login/2fa", { ticket, code: c })));
    expect(results.filter(r => r.status === 200)).toHaveLength(1);
  });

  test("a sign-in whose session could not be made can be finished without another code", async () => {
    const sessionAuth = await import("../src/lib/session-auth");
    const { ticket } = await signIn();
    const broken = spyOn(sessionAuth, "issueSession").mockRejectedValueOnce(new Error("database is locked"));
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await call("POST", "/api/auth/login/2fa", { ticket, code: recovery[5] })).status).toBe(500);
    } finally { broken.mockRestore(); quiet.mockRestore(); }
    // The same ticket, any text for the code: it was right already, and is not asked for again.
    const retry = await call("POST", "/api/auth/login/2fa", { ticket, code: "-" });
    expect(retry.status).toBe(200);
    expect(await TwoFactorStore.status(userId)).toEqual({ enabled: true, recoveryCodesLeft: 9 });
    expect((await call("POST", "/api/auth/login/2fa", { ticket, code: "-" })).status).toBe(401);   // and only once
  });

  test("a recovery code works once, in any case and spacing", async () => {
    const { ticket } = await signIn();
    expect((await call("POST", "/api/auth/login/2fa", { ticket, code: recovery[3]!.toUpperCase().replace("-", " ") })).status).toBe(200);
    const again = await signIn();
    expect((await call("POST", "/api/auth/login/2fa", { ticket: again.ticket, code: recovery[3] })).status).toBe(401);
    expect(await TwoFactorStore.status(userId)).toEqual({ enabled: true, recoveryCodesLeft: 9 });
  });

  test("a sign-in begun before a password change cannot be finished after it", async () => {
    const { ticket } = await signIn();
    UserStore.changePasswordAndRevoke(userId, await Bun.password.hash(password));
    const res = await call("POST", "/api/auth/login/2fa", { ticket, code: code(secret) });
    expect(res.status).toBe(401);
    expect(String((await json(res)).error)).toContain("expired");
    const again = await signIn();
    expect((await call("POST", "/api/auth/login/2fa", { ticket: again.ticket, code: code(secret) })).status).toBe(200);
  });

  test("one code is accepted once, even by two requests at the same moment", async () => {
    const [a, b] = [await signIn(), await signIn()];
    const right = code(secret);
    const statuses = (await Promise.all([a, b].map(s => call("POST", "/api/auth/login/2fa", { ticket: s.ticket, code: right })))).map(r => r.status).sort();
    // The other is refused: as a used code (401), or held off while the first is checked (429).
    expect(statuses[0]).toBe(200);
    expect([401, 429]).toContain(statuses[1]!);
  });

  test("wrong codes slow down for the account, whatever the ticket", async () => {
    let last = 0;
    for (let i = 0; i < 7; i++) {
      const { ticket } = await signIn();
      last = (await call("POST", "/api/auth/login/2fa", { ticket, code: wrongFor(secret) })).status;
    }
    expect(last).toBe(429);
    // Cleared for the next test: a right code would.
    const { twoFactorSignIns } = await import("../src/lib/two-factor-signin");
    twoFactorSignIns.throttle.recordSuccess(`2fa|${userId}`);
  });

  test("requests turned away by the slow-down do not use up the ticket", async () => {
    const { twoFactorSignIns } = await import("../src/lib/two-factor-signin");
    const key = `2fa|${userId}`;
    for (let i = 0; i < 6; i++) twoFactorSignIns.throttle.recordFailure(key);
    const { ticket } = await signIn();
    for (let i = 0; i < 6; i++) expect((await call("POST", "/api/auth/login/2fa", { ticket, code: wrongFor(secret) })).status).toBe(429);
    twoFactorSignIns.throttle.recordSuccess(key);
    expect((await call("POST", "/api/auth/login/2fa", { ticket, code: recovery[7] })).status).toBe(200);
  });

  afterAll(() => TwoFactorStore.disable(userId));
});

describe("/api/auth/2fa", () => {
  let cookie: string;
  beforeEach(async () => {
    TwoFactorStore.disable(userId);
    cookie = (await signIn()).cookie!;
  });

  test("turning it on: a fresh session needs no password, the first code proves the app", async () => {
    expect(await json(await call("GET", "/api/auth/2fa", undefined, { cookie }))).toEqual({ enabled: false, recoveryCodesLeft: 0 });
    const setup = await json(await call("POST", "/api/auth/2fa/setup", {}, { cookie }));
    expect(setup.qr).toStartWith("<svg");
    expect(String(setup.uri)).toStartWith("otpauth://totp/");
    expect((await call("POST", "/api/auth/2fa/enable", { setupId: setup.setupId, code: wrongFor(String(setup.secret)) }, { cookie })).status).toBe(400);
    const enabled = await json(await call("POST", "/api/auth/2fa/enable", { setupId: setup.setupId, code: code(String(setup.secret)) }, { cookie }));
    expect(enabled.recoveryCodes).toHaveLength(10);
    expect(await json(await call("GET", "/api/auth/2fa", undefined, { cookie }))).toEqual({ enabled: true, recoveryCodesLeft: 10 });
    expect((await call("POST", "/api/auth/2fa/setup", {}, { cookie })).status).toBe(409);
  });

  test("two tabs setting up each finish the one they show", async () => {
    const first = await json(await call("POST", "/api/auth/2fa/setup", {}, { cookie }));
    const second = await json(await call("POST", "/api/auth/2fa/setup", {}, { cookie }));
    expect(first.setupId).not.toBe(second.setupId);
    const res = await call("POST", "/api/auth/2fa/enable", { setupId: first.setupId, code: code(String(first.secret)) }, { cookie });
    expect(res.status).toBe(200);
    // The other is done with: two-factor sign-in is on.
    expect((await call("POST", "/api/auth/2fa/enable", { setupId: second.setupId, code: code(String(second.secret)) }, { cookie })).status).toBe(409);
  });

  test("a session dated in the future is not taken as new", async () => {
    await db.update(sessions).set({ createdAt: new Date(Date.now() + 60 * 60_000) }).where(eq(sessions.userId, userId));
    expect((await call("POST", "/api/auth/2fa/setup", {}, { cookie })).status).toBe(403);
  });

  test("an older session is asked for the password, and a wrong one is refused", async () => {
    await ageSessions();
    const asked = await call("POST", "/api/auth/2fa/setup", {}, { cookie });
    expect(asked.status).toBe(403);
    expect(await json(asked)).toMatchObject({ passwordRequired: true });
    expect((await call("POST", "/api/auth/2fa/setup", { password: "wrong-password" }, { cookie })).status).toBe(403);
    expect((await call("POST", "/api/auth/2fa/setup", { password }, { cookie })).status).toBe(200);
  });

  test("turning it off and new recovery codes both want a current code", async () => {
    const secret = newTotpSecret();
    const old = newRecoveryCodes();
    TwoFactorStore.enable(userId, secret, stepAt(Date.now()) - 2, old);
    expect((await call("POST", "/api/auth/2fa/recovery-codes", { code: wrongFor(secret) }, { cookie })).status).toBe(400);
    const fresh = await json(await call("POST", "/api/auth/2fa/recovery-codes", { code: old[0] }, { cookie }));
    expect(fresh.recoveryCodes).toHaveLength(10);
    expect(TwoFactorStore.verify(userId, old[1]!)).toBe(false);       // the old set is gone
    expect((await call("POST", "/api/auth/2fa/disable", { code: wrongFor(secret) }, { cookie })).status).toBe(400);
    expect((await call("POST", "/api/auth/2fa/disable", { code: code(secret) }, { cookie })).status).toBe(200);
    expect(await TwoFactorStore.isEnabled(userId)).toBe(false);
  });

  test("a change refused as signed out leaves the wrong-code count alone", async () => {
    const { twoFactorSignIns } = await import("../src/lib/two-factor-signin");
    const { withCode } = await import("../src/plugins/routeTwoFactor");
    const key = `2fa|${userId}`;
    for (let i = 0; i < 5; i++) twoFactorSignIns.throttle.recordFailure(key);   // the free ones
    const answer = withCode(userId, { headers: {} }, () => "signed-out") as { code?: number } | null;
    expect(answer?.code).toBe(401);
    twoFactorSignIns.throttle.recordFailure(key);
    expect(twoFactorSignIns.throttle.retryAfterMs(key)).toBeGreaterThan(0);   // the sixth: counted on
    twoFactorSignIns.throttle.recordSuccess(key);
  });

  test("wrong codes while signed in count against the same limit as signing in", async () => {
    const secret = newTotpSecret();
    TwoFactorStore.enable(userId, secret, stepAt(Date.now()) - 2, newRecoveryCodes());
    let last = 0;
    for (let i = 0; i < 7; i++) last = (await call("POST", "/api/auth/2fa/disable", { code: wrongFor(secret) }, { cookie })).status;
    expect(last).toBe(429);
    const { twoFactorSignIns } = await import("../src/lib/two-factor-signin");
    twoFactorSignIns.throttle.recordSuccess(`2fa|${userId}`);
  });

  test("a second setup cannot replace one turned on meanwhile in another tab", async () => {
    const other = (await signIn()).cookie!;
    const first = await json(await call("POST", "/api/auth/2fa/setup", {}, { cookie }));
    const second = await json(await call("POST", "/api/auth/2fa/setup", {}, { cookie: other }));
    expect((await call("POST", "/api/auth/2fa/enable", { setupId: first.setupId, code: code(String(first.secret)) }, { cookie })).status).toBe(200);
    expect((await call("POST", "/api/auth/2fa/enable", { setupId: second.setupId, code: code(String(second.secret)) }, { cookie: other })).status).toBe(409);
    expect(TwoFactorStore.verify(userId, code(String(first.secret), Date.now() + 30_000))).toBe(true);   // the first one's app still works
  });

  test("a change that does not go through does not use up the code", async () => {
    const codes = newRecoveryCodes();
    TwoFactorStore.disable(userId);
    TwoFactorStore.enable(userId, newTotpSecret(), stepAt(Date.now()) - 2, codes);
    const gone = { sid: "no-such-session", tokenVersion: 0 };
    expect(TwoFactorStore.disableWithCode(userId, codes[0]!, gone)).toBe("signed-out");
    expect(TwoFactorStore.replaceRecoveryCodesWithCode(userId, codes[0]!, newRecoveryCodes(), gone)).toBe("signed-out");
    expect(await TwoFactorStore.status(userId)).toEqual({ enabled: true, recoveryCodesLeft: 10 });
    expect(TwoFactorStore.verify(userId, codes[0]!)).toBe(true);   // still good
  });

  test("a session that runs out while the password is checked cannot make a change", async () => {
    const codes = newRecoveryCodes();
    TwoFactorStore.disable(userId);
    TwoFactorStore.enable(userId, newTotpSecret(), stepAt(Date.now()) - 2, codes);
    const row = db.select().from(sessions).where(eq(sessions.userId, userId)).get()!;
    const tokenVersion = (await UserStore.findById(userId))!.tokenVersion ?? 0;
    await db.update(sessions).set({ createdAt: new Date(SessionStore.cutoff().getTime() - 60_000) }).where(eq(sessions.id, row.id));
    expect(TwoFactorStore.disableWithCode(userId, codes[0]!, { sid: row.id, tokenVersion })).toBe("signed-out");
    expect(await TwoFactorStore.isEnabled(userId)).toBe(true);
  });

  test("a change asked for before a password change does not go through after it", async () => {
    const secret = newTotpSecret();
    TwoFactorStore.enable(userId, secret, stepAt(Date.now()) - 2, newRecoveryCodes());
    const { sessions: table } = await import("../src/db/schema");
    const row = db.select({ id: table.id }).from(table).where(eq(table.userId, userId)).get()!;
    const before = (await UserStore.findById(userId))!.tokenVersion ?? 0;
    UserStore.changePasswordAndRevoke(userId, await Bun.password.hash(password));
    expect(TwoFactorStore.disableWithCode(userId, code(secret), { sid: row.id, tokenVersion: before })).toBe("signed-out");
    expect(TwoFactorStore.replaceRecoveryCodesWithCode(userId, code(secret), newRecoveryCodes(), { sid: row.id, tokenVersion: before })).toBe("signed-out");
    expect(await TwoFactorStore.isEnabled(userId)).toBe(true);
  });

  test("only six digits are read as a code from the app", async () => {
    const digitsOnly = "23456-78923";
    TwoFactorStore.disable(userId);
    TwoFactorStore.enable(userId, newTotpSecret(), stepAt(Date.now()) - 2, [digitsOnly]);
    expect(TwoFactorStore.verify(userId, digitsOnly)).toBe(true);
    expect(TwoFactorStore.verify(userId, digitsOnly)).toBe(false);
  });

  test("only a signed-in browser: no session, an API key, or another site", async () => {
    expect((await call("GET", "/api/auth/2fa")).status).toBe(401);
    expect((await call("GET", "/api/auth/2fa", undefined, { cookie, authorization: "Bearer anpan_0123456789ab_x" })).status).toBe(403);
    expect((await call("POST", "/api/auth/2fa/setup", {}, { cookie, origin: "https://evil.example", host: "localhost" })).status).toBe(403);
  });
});

describe("passkeys", () => {
  let cookie: string;
  const origin = "http://localhost";
  beforeAll(async () => {
    cookie = (await signIn()).cookie!;
    for (const [i, name] of ["Phone", "Laptop"].entries()) {
      await db.insert(passkeys).values({ userId, credentialId: `cred-${username}-${i}`, publicKey: "x", counter: 0, rpId: "localhost", deviceName: name });
    }
  });
  const list = async () => (await json(await call("GET", "/api/auth/passkey/credentials", undefined, { cookie }))) as unknown as { id: number; deviceName: string }[];

  test("a user has several, and each can be renamed", async () => {
    const before = await list();
    expect(before.map(p => p.deviceName).sort()).toEqual(["Laptop", "Phone"]);
    const id = before[0]!.id;
    expect((await call("PATCH", `/api/auth/passkey/credentials/${id}`, { deviceName: "  Work phone " }, { cookie, origin, host: "localhost" })).status).toBe(200);
    expect((await list()).find(p => p.id === id)?.deviceName).toBe("Work phone");
    expect((await call("PATCH", `/api/auth/passkey/credentials/${id}`, { deviceName: "   " }, { cookie, origin, host: "localhost" })).status).toBe(422);
    expect((await call("PATCH", "/api/auth/passkey/credentials/999999", { deviceName: "x" }, { cookie, origin, host: "localhost" })).status).toBe(404);
  });

  test("adding one asks for the password once the session is not new", async () => {
    const fresh = await call("POST", "/api/auth/passkey/register-options", {}, { cookie, origin, host: "localhost" });
    expect(fresh.status).toBe(200);
    await ageSessions();
    const asked = await call("POST", "/api/auth/passkey/register-options", {}, { cookie, origin, host: "localhost" });
    expect(asked.status).toBe(403);
    expect(await json(asked)).toMatchObject({ passwordRequired: true });
    expect((await call("POST", "/api/auth/passkey/register-options", { password }, { cookie, origin, host: "localhost" })).status).toBe(200);
  });

  test("the last one cannot go while password sign-in is off", async () => {
    Object.defineProperty(config, "disabledLoginMethods", { value: new Set(["form"]), configurable: true });
    try {
      const [first, second] = await list();
      // Both at once: one goes, the other is refused, and one passkey is left.
      const statuses = (await Promise.all([first, second].map(pk =>
        call("DELETE", `/api/auth/passkey/credentials/${pk!.id}`, undefined, { cookie, origin, host: "localhost" })))).map(r => r.status).sort();
      expect(statuses).toEqual([200, 409]);
      expect(await list()).toHaveLength(1);
    } finally {
      Reflect.deleteProperty(config, "disabledLoginMethods");
    }
    const [only] = await list();
    expect((await call("DELETE", `/api/auth/passkey/credentials/${only!.id}`, undefined, { cookie, origin, host: "localhost" })).status).toBe(200);
  });

  test("nor the last one for the address in use, while others work elsewhere", async () => {
    const add = (rpId: string, i: number) => db.insert(passkeys).values({ userId, credentialId: `cred-${username}-rp-${i}`, publicKey: "x", counter: 0, rpId, deviceName: rpId });
    await add("localhost", 0); await add("old.example", 1); await add("old.example", 2);
    const at = (rpId: string) => list().then(l => (l as unknown as { id: number; rpId: string }[]).filter(p => p.rpId === rpId));
    Object.defineProperty(config, "disabledLoginMethods", { value: new Set(["form"]), configurable: true });
    try {
      const del = (id: number) => call("DELETE", `/api/auth/passkey/credentials/${id}`, undefined, { cookie, origin, host: "localhost" });
      const [here] = await at("localhost");
      expect((await del(here!.id)).status).toBe(409);
      // Not from a browser page: no header it carries names the address, so none loses its
      // last passkey, whatever X-Forwarded-Host says.
      const bare = new Request(`http://127.0.0.1:3000/api/auth/passkey/credentials/${here!.id}`, { method: "DELETE", headers: { cookie, host: "127.0.0.1:3000", "x-forwarded-host": "old.example" } });
      expect((await app.handle(bare)).status).toBe(409);
      const [elsewhere] = await at("old.example");
      expect((await del(elsewhere!.id)).status).toBe(200);   // one for another address can go
      const [lastOld] = await at("old.example");
      const bareOld = new Request(`http://127.0.0.1:3000/api/auth/passkey/credentials/${lastOld!.id}`, { method: "DELETE", headers: { cookie } });
      expect((await app.handle(bareOld)).status).toBe(409);   // and without an Origin, no address loses its last
    } finally {
      Reflect.deleteProperty(config, "disabledLoginMethods");
    }
    for (const p of await list()) await call("DELETE", `/api/auth/passkey/credentials/${p.id}`, undefined, { cookie, origin, host: "localhost" });
  });
});

test("passkey names know the iPhone's own browsers", async () => {
  const { guessDeviceName } = await import("../src/public/app/lib/device-name");
  const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";
  expect(guessDeviceName(`${iphone} CriOS/131.0 Mobile/15E148 Safari/604.1`)).toBe("Chrome on iPhone");
  expect(guessDeviceName(`${iphone} FxiOS/132.0 Mobile/15E148 Safari/605.1.15`)).toBe("Firefox on iPhone");
  expect(guessDeviceName(`${iphone} EdgiOS/131.0 Mobile/15E148 Safari/605.1.15`)).toBe("Edge on iPhone");
  expect(guessDeviceName(`${iphone} Version/18.0 Mobile/15E148 Safari/604.1`)).toBe("Safari on iPhone");
  expect(guessDeviceName("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36")).toBe("Chrome on Linux");
});

test("--reset-user also forgets the recovery codes", async () => {
  // A table that hangs off users, emptied by hand: SQLite here does not cascade.
  const src = await Bun.file("src/stores/user-store.ts").text();
  expect(src).toMatch(/deleteAll[\s\S]*delete\(recoveryCodes\)[\s\S]*delete\(users\)/);
});
