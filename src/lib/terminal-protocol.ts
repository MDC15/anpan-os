/**
 * What the browser and the server say to each other over /api/terminal.
 *
 * Binary frames are terminal bytes, both ways. Text frames are the JSON messages below. The
 * two never mix: typing `{"type":"end"}` into a shell arrives as bytes, and stays that.
 *
 * Imported by both sides, so it must not import anything.
 */

/** From the browser. */
export type TerminalRequest =
  | { type: "resize"; cols: number; rows: number }
  /** End the terminal now, rather than keep it for a reconnect. */
  | { type: "end" }
  /** Answered with `pong`: proves the link is alive, and keeps a proxy from closing it. */
  | { type: "ping" };

/** From the server. */
export type TerminalEvent =
  /** The first message. `resumed` is false for a new login. */
  | { type: "ready"; id: string; resumed: boolean }
  /**
   * The next binary frame, and only that one, is output a browser was already sent, after a
   * reconnect or when the browser fell behind. It begins with a full reset. Programs' questions
   * to the terminal are in it too, so what the terminal answers while drawing it must not be
   * sent. Output that no browser was sent yet follows as usual.
   */
  | { type: "replay" }
  | { type: "pong" };

/** Why the server closed the connection. Any other code is a lost connection. */
export const TERMINAL_CLOSE = {
  /** The login or shell ended, or the user ended it. */
  ended: 4000,
  /** The browser session was signed out, expired, or its password was changed. */
  signedOut: 4001,
  /** The same terminal was opened in another tab. */
  takenOver: 4002,
  /** Too many terminals are open. */
  limit: 4003,
  /** The login program could not be started. */
  failed: 4004,
} as const;

/** How long a terminal without a browser is kept, so a reload or a network drop can return to it. */
export const TERMINAL_KEEP_MS = 10 * 60 * 1000;

/** The sizes accepted; a terminal outside them is not a real window. */
export const TERMINAL_MAX_COLS = 1000;
export const TERMINAL_MAX_ROWS = 500;
