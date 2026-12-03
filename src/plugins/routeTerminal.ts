import { Elysia, t, status } from "elysia";
import { jwt } from "@elysiajs/jwt";
import { config } from "../config";
import { bearerCredential } from "../lib/api-key-auth";
import { crossSiteSocketRefusal } from "../lib/origin-check";
import { verifySession } from "../lib/session-auth";
import { terminals, terminalUnavailable } from "../lib/terminals";
import { TerminalCommandStore } from "../stores/terminal-command-store";
import type { TerminalOwner, TerminalSocket } from "../lib/terminals";
import type { TerminalEvent } from "../lib/terminal-protocol";
import { originGuard } from "./originGuard";

const cookieSchema = t.Cookie({ anpan_session: t.Optional(t.String()) });

const PONG = JSON.stringify({ type: "pong" } satisfies TerminalEvent);

/**
 * Bun's own socket, which is used directly: Elysia's wrapper would send bytes as JSON. Its
 * type for the socket it wraps leaves out getBufferedAmount, hence the cast in socketOf.
 */
type RawSocket = Bun.ServerWebSocket<unknown>;

/** One {@link TerminalSocket} per connection; Elysia hands each event a new wrapper. */
const sockets = new WeakMap<RawSocket, TerminalSocket>();

function socketOf(ws: { raw: object }): TerminalSocket {
  const raw = ws.raw as RawSocket;
  let socket = sockets.get(raw);
  if (!socket) {
    socket = {
      send: data => { raw.send(data); },
      buffered: () => raw.getBufferedAmount(),
      close: (code, reason) => raw.close(code, reason),
    };
    sockets.set(raw, socket);
  }
  return socket;
}

/** A control message from the browser; anything else is ignored. */
function handleRequest(socket: TerminalSocket, message: unknown): void {
  if (typeof message !== "object" || message === null || !("type" in message)) return;
  if (message.type === "ping") socket.send(PONG);
  else if (message.type === "end") terminals.end(socket);
  else if (message.type === "resize" && "cols" in message && "rows" in message) {
    const { cols, rows } = message;
    if (typeof cols === "number" && typeof rows === "number") terminals.resize(socket, { cols, rows });
  }
}

/**
 * Terminals in the browser — see lib/terminals for what runs in them and lib/terminal-protocol
 * for the messages.
 *
 * Routes — browser session only:
 *   POST /api/terminal/check → { ok: true }, or why a terminal cannot be opened. A browser is
 *                              not told why a WebSocket was refused; this is how it finds out.
 *   WS   /api/terminal       → ?cols&rows, and ?id to return to a terminal
 *   GET    /api/terminal/commands → the commands run in terminals, newest first; ?search, and
 *                                   ?before=<id> for older ones
 *   DELETE /api/terminal/commands → forget them all
 *                                   (the whole record: anpan-os has one account)
 *
 * Not behind authGuard, which accepts API keys: a key is for managing apps, and a Bearer
 * credential is refused here whatever its scope.
 */
export function terminalPlugin(jwtSecret: string) {
  return new Elysia({ prefix: "/api/terminal" })
    .use(originGuard())
    // A WebSocket opens with a GET, which originGuard lets through as harmless. This one is
    // not, and browsers let any site open one with the user's cookie attached.
    .onTransform(({ request }) => {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return;
      const refusal = crossSiteSocketRefusal(request, config.allowedOrigins);
      if (refusal) throw status(403, { error: refusal });
    })
    .use(jwt({ name: "jwt", secret: jwtSecret, exp: "7d" }))
    .guard({ cookie: cookieSchema })
    .resolve(async ({ jwt: jwtCtx, cookie: { anpan_session }, request }) => {
      if (bearerCredential(request) !== null) {
        return status(403, { error: "API keys cannot open a terminal — sign in to the web UI" });
      }
      const session = await verifySession(jwtCtx, anpan_session.value);
      if (!session) return status(401, { error: "Not authenticated" });
      const owner: TerminalOwner = { sid: session.sid, userId: session.user.id, username: session.user.username };
      return { owner };
    })

    .get("/commands", async ({ query }) => ({
      recording: config.recordCommands,
      ...(await TerminalCommandStore.list(query)),
    }), {
      query: t.Object({
        search: t.Optional(t.String({ maxLength: 200 })),
        before: t.Optional(t.Numeric()),
      }),
    })
    .delete("/commands", async () => {
      await TerminalCommandStore.clear();
      return { ok: true };
    })

    // For the routes below only: the record can still be read where terminals are turned off.
    .resolve(() => {
      const unavailable = terminalUnavailable();
      return unavailable ? status(409, { error: unavailable }) : {};
    })

    .post("/check", () => ({ ok: true }))

    .ws("/", {
      query: t.Object({
        cols: t.Numeric(),
        rows: t.Numeric(),
        id:   t.Optional(t.String({ maxLength: 64 })),
      }),
      open(ws) {
        const { cols, rows, id } = ws.data.query;
        void terminals.connect(ws.data.owner, socketOf(ws), { cols, rows }, id);
      },
      message(ws, message) {
        const socket = socketOf(ws);
        if (message instanceof Uint8Array) terminals.input(socket, message);
        else handleRequest(socket, message);
      },
      drain(ws) { terminals.drained(socketOf(ws)); },
      close(ws) { terminals.disconnect(socketOf(ws)); },
    });
}
