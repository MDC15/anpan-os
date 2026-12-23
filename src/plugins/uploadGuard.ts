import { config } from "../config";
import { bearerCredential } from "../lib/api-key-auth";
import { crossSiteRefusal } from "../lib/origin-check";
import { verifySession, type JwtCtx } from "../lib/session-auth";

/**
 * Turning an oversized or unauthorised image upload away BEFORE its body is read.
 *
 * Elysia parses a multipart body before it runs `resolve`, `transform` or the handler, so a
 * size check in the handler (`body.file.size`) comes after the whole upload has been read into
 * memory, and the session check after that. A route that takes `imageUploadParse` as its
 * `parse` hook is judged first, from the request's headers alone:
 *
 *  1. a request another site's page sent (the origin guard's rule, which would otherwise run
 *     only after the body was read);
 *  2. an API key, which can never change server settings;
 *  3. no valid session: 401, whatever the size;
 *  4. a body of unknown length (`Transfer-Encoding: chunked`, or no Content-Length at all): 411.
 *     Browsers send a Content-Length with a form upload, and so does a proxy that buffers one;
 *     a body that does not announce its size cannot be bounded before it is read;
 *  5. a Content-Length above the file's limit plus {@link MULTIPART_OVERHEAD}: 413.
 *
 * The server reads exactly Content-Length bytes of an HTTP/1.1 body, so what passes (3) to (5)
 * is at most the limit plus the overhead. The handler still checks the file itself, to the
 * byte; this check only keeps the cost of a refusal small.
 */

/** What the multipart framing of a valid upload may add to the file: boundaries, headers, a long file name. */
export const MULTIPART_OVERHEAD = 64 * 1024;

/** A refusal thrown from the parse hook, carried to {@link uploadRefusalResponse} inside Elysia's ParseError. */
export class UploadRefusal extends Error {
  constructor(readonly code: 400 | 401 | 403 | 411 | 413, message: string) {
    super(message);
    this.name = "UploadRefusal";
  }
}

/** The value of the session cookie in a Cookie header, or undefined. */
function sessionToken(request: Request): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at !== -1 && part.slice(0, at).trim() === "anpan_session") return part.slice(at + 1).trim();
  }
  return undefined;
}

/**
 * The `parse` hook for a route that takes one image of at most `maxFileBytes`; `noun` names
 * it in the refusal ("logo", "wallpaper"). Returns nothing when the request may go on to be
 * parsed, and throws an {@link UploadRefusal} when it may not.
 */
export function imageUploadParse(maxFileBytes: number, noun: string) {
  return async ({ request, jwt }: { request: Request; jwt: JwtCtx }): Promise<void> => {
    const forged = crossSiteRefusal(request, config.allowedOrigins);
    if (forged) throw new UploadRefusal(403, forged);
    if (bearerCredential(request) !== null) {
      throw new UploadRefusal(403, "API keys cannot change server settings — sign in to the web UI");
    }
    if (!(await verifySession(jwt, sessionToken(request)))) throw new UploadRefusal(401, "Not authenticated");

    const length = request.headers.get("content-length");
    if (request.headers.has("transfer-encoding") || length === null) {
      throw new UploadRefusal(411, "The upload must state its size (a Content-Length); a chunked body is not accepted");
    }
    if (!/^\d{1,15}$/.test(length.trim())) throw new UploadRefusal(400, "The upload's Content-Length is not a number");
    if (Number(length) > maxFileBytes + MULTIPART_OVERHEAD) {
      throw new UploadRefusal(413, `The ${noun} is larger than ${maxFileBytes / (1024 * 1024)} MB`);
    }
  };
}

/**
 * The answer for an {@link UploadRefusal}, or undefined for any other error. A throw in a parse
 * hook reaches `onError` wrapped in a 400 "Bad Request"; the app's error handler (app.ts) asks
 * this first, so the client gets the refusal's own status and message.
 */
export function uploadRefusalResponse(code: string | number, error: unknown): Response | undefined {
  if (code !== "PARSE" || !(error instanceof Error) || !(error.cause instanceof UploadRefusal)) return undefined;
  return Response.json({ error: error.cause.message }, { status: error.cause.code });
}
