import { test, expect, describe, beforeAll, afterAll, beforeEach, spyOn } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { eq } from "drizzle-orm";
import { createApp } from "../src/app";
import { db } from "../src/db/index";
import { passkeys, users } from "../src/db/schema";
import { AuthSettings, defaultAuthSettings } from "../src/lib/auth-settings";
import { UserStore } from "../src/stores/user-store";
import { TEST_JWT, extractCookie } from "./helpers";

/**
 * The passkey verify routes against a software authenticator: a P-256 key, "none" attestation,
 * and assertions signed as a browser's authenticator would. Here for the setting being turned
 * off while a WebAuthn response is verified.
 */

const app = createApp(TEST_JWT);
const ORIGIN = "http://localhost";
const RP_ID = "localhost";
const username = `pkv-${crypto.randomUUID().slice(0, 8)}`;
const password = "passkey-verify-1";
let userId: number;
let session: string;

const call = (path: string, body: unknown, cookie?: string) =>
  app.handle(new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, host: "localhost", ...(cookie && { cookie }) },
    body: JSON.stringify(body),
  }));

const b64url = (b: Uint8Array | Buffer) => Buffer.from(b).toString("base64url");
const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest();

/** A CBOR byte string header (lengths up to 65535). */
const cborBytes = (b: Buffer) => Buffer.concat([b.length < 24 ? Buffer.from([0x40 + b.length]) : b.length < 256 ? Buffer.from([0x58, b.length]) : Buffer.from([0x59, b.length >> 8, b.length & 0xff]), b]);
const cborText = (s: string) => Buffer.concat([Buffer.from([0x60 + s.length]), Buffer.from(s)]);

/** A software authenticator: one P-256 credential for {@link RP_ID}. */
class SoftAuthenticator {
  readonly credentialId = crypto.getRandomValues(new Uint8Array(16));
  private readonly privateKey: KeyObject;
  private readonly x: Buffer;
  private readonly y: Buffer;
  private counter = 0;

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.privateKey = privateKey;
    const jwk = publicKey.export({ format: "jwk" });
    this.x = Buffer.from(jwk.x!, "base64url");
    this.y = Buffer.from(jwk.y!, "base64url");
  }

  /** The COSE public key: {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}. */
  get cose(): Buffer {
    return Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]), cborBytes(this.x), Buffer.from([0x22]), cborBytes(this.y)]);
  }

  private authData(attested: boolean): Buffer {
    const flags = 0x01 | 0x04 | (attested ? 0x40 : 0);   // user present, verified, (attested data)
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(++this.counter);
    const head = Buffer.concat([sha256(RP_ID), Buffer.from([flags]), counter]);
    if (!attested) return head;
    const idLen = Buffer.from([0, this.credentialId.length]);
    return Buffer.concat([head, Buffer.alloc(16), idLen, Buffer.from(this.credentialId), this.cose]);
  }

  private clientData(type: string, challenge: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false }));
  }

  /** A registration response with "none" attestation. */
  create(challenge: string) {
    const authData = this.authData(true);
    const attestationObject = Buffer.concat([Buffer.from([0xa3]), cborText("fmt"), cborText("none"), cborText("attStmt"), Buffer.from([0xa0]), cborText("authData"), cborBytes(authData)]);
    const id = b64url(this.credentialId);
    return {
      id, rawId: id, type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: b64url(this.clientData("webauthn.create", challenge)), attestationObject: b64url(attestationObject), transports: ["internal"] },
    };
  }

  /** An assertion: authData and the client data's hash, signed. */
  get(challenge: string) {
    const authData = this.authData(false);
    const clientDataJSON = this.clientData("webauthn.get", challenge);
    const signature = sign("sha256", Buffer.concat([authData, sha256(clientDataJSON)]), this.privateKey);
    const id = b64url(this.credentialId);
    return {
      id, rawId: id, type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: b64url(clientDataJSON), authenticatorData: b64url(authData), signature: b64url(signature) },
    };
  }
}

/** Passkeys turned off in the saved settings, but on for the next check only: the early one. */
function turnOffAfterEarlyCheck() {
  AuthSettings.save({ ...defaultAuthSettings(), passkeys: false });
  return spyOn(AuthSettings, "passkeysOn").mockReturnValueOnce(true);
}

beforeAll(async () => {
  userId = (await UserStore.create(username, password)).id;
  session = extractCookie(await call("/api/auth/login", { username, password })).cookie;
});
afterAll(async () => {
  AuthSettings.reset();
  await db.delete(passkeys).where(eq(passkeys.userId, userId));
  await db.delete(users).where(eq(users.id, userId));
});
beforeEach(async () => {
  AuthSettings.reset();
  await db.delete(passkeys).where(eq(passkeys.userId, userId));
});

/** Register a passkey and return its authenticator. */
async function register(): Promise<SoftAuthenticator> {
  const authenticator = new SoftAuthenticator();
  const { nonce, options } = (await (await call("/api/auth/passkey/register-options", {}, session)).json()) as { nonce: string; options: { challenge: string } };
  const res = await call("/api/auth/passkey/register-verify", { nonce, response: authenticator.create(options.challenge) }, session);
  expect(res.status).toBe(200);
  return authenticator;
}

describe("passkeys turned off while a response is verified", () => {
  test("the software authenticator registers and signs in while they are on", async () => {
    const authenticator = await register();
    const { nonce, options } = (await (await call("/api/auth/passkey/login-options", {})).json()) as { nonce: string; options: { challenge: string } };
    const res = await call("/api/auth/passkey/login-verify", { nonce, response: authenticator.get(options.challenge) });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("anpan_session=");
  });

  test("a sign-in verified after they were turned off gets no session", async () => {
    const authenticator = await register();
    const { nonce, options } = (await (await call("/api/auth/passkey/login-options", {})).json()) as { nonce: string; options: { challenge: string } };
    const spy = turnOffAfterEarlyCheck();
    try {
      const res = await call("/api/auth/passkey/login-verify", { nonce, response: authenticator.get(options.challenge) });
      expect(res.status).toBe(403);
      expect(res.headers.get("set-cookie") ?? "").not.toContain("anpan_session=");
    } finally {
      spy.mockRestore();
    }
  });

  test("a registration verified after they were turned off stores nothing", async () => {
    const authenticator = new SoftAuthenticator();
    const { nonce, options } = (await (await call("/api/auth/passkey/register-options", {}, session)).json()) as { nonce: string; options: { challenge: string } };
    const spy = turnOffAfterEarlyCheck();
    try {
      const res = await call("/api/auth/passkey/register-verify", { nonce, response: authenticator.create(options.challenge) }, session);
      expect(res.status).toBe(403);
      expect(await db.select().from(passkeys).where(eq(passkeys.userId, userId))).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });
});
