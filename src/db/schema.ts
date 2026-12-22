import { sqliteTable, integer, text, primaryKey, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  tokenVersion: integer("token_version").notNull().default(0),
  /**
   * MIME type of the avatar stored at RUNTIME_CONFIG_DIR/avatars/<id> — image/png, image/jpeg
   * or image/webp, sniffed from the bytes rather than taken from the upload. Null = none.
   */
  avatarType: text("avatar_type"),
  /** When the avatar last changed; its unix seconds version the avatar URL for caching. */
  avatarUpdatedAt: integer("avatar_updated_at", { mode: "timestamp" }),
  /**
   * The authenticator app's shared secret, in base32, once two-factor sign-in is on; null
   * when it is off. See lib/totp.
   */
  totpSecret: text("totp_secret"),
  /** The 30-second step of the last code accepted: no code of it or before is taken again. */
  totpLastStep: integer("totp_last_step"),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
});

/** Generic key-value store for app-level settings (JWT secret, etc.). */
export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/**
 * Persistent metadata for Docker stacks/compose projects.
 * Keyed by compose project name (or container name for standalones).
 * Synced from Docker on every /api/docker/stacks call; enriched manually or via CasaOS import.
 */
export const stacks = sqliteTable("stacks", {
  id:          text("id").primaryKey(),
  title:       text("title"),
  icon:        text("icon"),
  tagline:     text("tagline"),
  portMap:     text("port_map"),
  scheme:      text("scheme").default("http"),
  indexPath:   text("index_path").default("/"),
  mainService: text("main_service"),
  /** Custom host/address for the web UI (e.g. "npm.home.lan"). Blank = use current browser host. */
  address:     text("address"),
  /**
   * Where the web UI is, by how anpan-os itself was opened: a JSON array of
   * `{ host, url }`, where `host` is the hostname the anpan-os page is served from
   * (e.g. "anpan.example.com") and `url` the full URL to open from there. The first row
   * whose host matches the page wins; with none, `address` and the published port are
   * used as before. Null = no rows.
   */
  hostLinks:   text("host_links"),
  /** Freeform markdown/text note for this stack. */
  note:        text("note"),
  /** How the web UI is opened: "new-page" (_blank), "here" (_self), "contained" (in-app dialog). */
  openMode:    text("open_mode"),
  /** true = installed via this app or imported from CasaOS; false = discovered from Docker only. */
  managed:     integer("managed", { mode: "boolean" }).notNull().default(false),
  /** User-defined display order (null = unset, sorted last). */
  orderNo:     integer("order_no"),
  /**
   * Back this app up while it runs, instead of stopping it while its data is copied. Off by
   * default: a database written to mid-copy may not restore.
   */
  backupLive:  integer("backup_live", { mode: "boolean" }).notNull().default(false),
  updatedAt:   integer("updated_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
});

/**
 * WebAuthn / Passkey credentials bound to a user.
 * rpId is stored per-credential so registrations from different hostnames
 * (e.g. anpan.home.lan vs 192.168.1.x) coexist without conflict.
 */
export const passkeys = sqliteTable("passkeys", {
  id:           integer("id").primaryKey({ autoIncrement: true }),
  userId:       integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  credentialId: text("credential_id").notNull().unique(),
  publicKey:    text("public_key").notNull(),
  counter:      integer("counter").notNull().default(0),
  rpId:         text("rp_id").notNull(),
  deviceName:   text("device_name"),
  createdAt:    integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  lastUsedAt:   integer("last_used_at", { mode: "timestamp" }),
});

/**
 * One row per signed-in browser. Its id travels in the session JWT as `sid`.
 *
 * Logging out deletes this row, which ends that device's session and no other. Without it a
 * logout could only clear the cookie, leaving a copied token valid until it expired, or bump
 * the user's tokenVersion and end every device's session at once.
 */
export const sessions = sqliteTable("sessions", {
  id:        text("id").primaryKey(),
  userId:    integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
});

/**
 * Bearer tokens that let a script or agent call the API without a browser session.
 *
 * The token is `anpan_<id>_<secret>`. Only a SHA-256 of the secret is kept: the secret is
 * 32 random bytes, so there is nothing for a slow hash to protect against, and a fast one
 * keeps every keyed request from paying bcrypt's cost. A leaked database therefore yields
 * no usable key. `scope` limits what a key may do — see lib/api-key-scope.
 */
export const apiKeys = sqliteTable("api_keys", {
  /** 12 lowercase hex chars, random; also the token's public half. */
  id:         text("id").primaryKey(),
  userId:     integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name:       text("name").notNull(),
  /** "read" | "operate" | "full" */
  scope:      text("scope").notNull(),
  /** Hex SHA-256 of the token's secret half. */
  secretHash: text("secret_hash").notNull(),
  createdAt:  integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  /** Null = never expires. */
  expiresAt:  integer("expires_at", { mode: "timestamp" }),
  lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
  lastUsedIp: text("last_used_ip"),
});

/**
 * Commands run in browser terminals, as the shell reported them — see lib/command-recorder.
 *
 * `username` is the anpan-os user by name, not by reference: the record should outlive the
 * account. `systemUser` is who was logged in to the terminal.
 */
export const terminalCommands = sqliteTable("terminal_commands", {
  id:         integer("id").primaryKey({ autoIncrement: true }),
  terminalId: text("terminal_id").notNull(),
  username:   text("username").notNull(),
  systemUser: text("system_user").notNull(),
  cwd:        text("cwd").notNull(),
  command:    text("command").notNull(),
  startedAt:  integer("started_at", { mode: "timestamp_ms" }).notNull(),
  /** Null while it runs, and for good if the terminal ended first. */
  endedAt:    integer("ended_at", { mode: "timestamp_ms" }),
  exitCode:   integer("exit_code"),
});

export type TerminalCommand    = typeof terminalCommands.$inferSelect;
export type NewTerminalCommand = typeof terminalCommands.$inferInsert;

/**
 * One-time recovery codes, for signing in when the authenticator app is not at hand. Only a
 * SHA-256 of each is kept; see lib/totp.
 */
export const recoveryCodes = sqliteTable("recovery_codes", {
  id:        integer("id").primaryKey({ autoIncrement: true }),
  userId:    integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  codeHash:  text("code_hash").notNull(),
  /** Set when it is used; a code works once. */
  usedAt:    integer("used_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
});

/**
 * An OpenID Connect identity (e.g. a Pocket ID account) linked to a user. Signing in with OIDC
 * works only for an identity linked here, by a user who was already signed in: the provider's
 * claims (email, username) are never matched to an account.
 */
export const oidcLinks = sqliteTable("oidc_links", {
  id:        integer("id").primaryKey({ autoIncrement: true }),
  userId:    integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** The provider's `iss`, exactly as its ID tokens carry it. */
  issuer:    text("issuer").notNull(),
  /** The provider's `sub` for this person: stable, unlike email or username. */
  subject:   text("subject").notNull(),
  /** What to show for the identity (email or preferred username at link time). Display only. */
  label:     text("label"),
  /** Last successful sign-in with this identity. */
  lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [uniqueIndex("oidc_links_issuer_subject").on(t.issuer, t.subject)]);

export type OidcLink    = typeof oidcLinks.$inferSelect;
export type NewOidcLink = typeof oidcLinks.$inferInsert;

export type User    = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type Stack    = typeof stacks.$inferSelect;
export type NewStack = typeof stacks.$inferInsert;

export type Session = typeof sessions.$inferSelect;

export type Passkey    = typeof passkeys.$inferSelect;
export type NewPasskey = typeof passkeys.$inferInsert;

export type ApiKey    = typeof apiKeys.$inferSelect;
export type NewApiKey = typeof apiKeys.$inferInsert;

/**
 * Samba shares managed by anpan-os.
 * This is the source of truth — the flat-file samba.conf is regenerated from this table.
 */
export const sambaShares = sqliteTable("samba_shares", {
  id:         integer("id").primaryKey({ autoIncrement: true }),
  name:       text("name").notNull().unique(),
  path:       text("path").notNull(),
  comment:    text("comment").notNull().default(""),
  readOnly:   integer("read_only", { mode: "boolean" }).notNull().default(false),
  browseable: integer("browseable", { mode: "boolean" }).notNull().default(true),
  guestOk:    integer("guest_ok",   { mode: "boolean" }).notNull().default(true),
  createdAt:  integer("created_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
});

export type SambaShareRow    = typeof sambaShares.$inferSelect;
export type NewSambaShareRow = typeof sambaShares.$inferInsert;

/**
 * External app bookmarks — user-curated links to external websites/services.
 * Supports a freeform note per bookmark (e.g. credentials, usage hints).
 */
export const bookmarks = sqliteTable("bookmarks", {
  id:        integer("id").primaryKey({ autoIncrement: true }),
  title:     text("title").notNull(),
  url:       text("url").notNull(),
  /** Optional icon URL. Falls back to favicon.ico at the bookmark's origin. */
  icon:      text("icon"),
  /** Freeform markdown/text note (e.g. credentials, hints). */
  note:      text("note"),
  /** User-defined display order (null = unset, sorted last). */
  orderNo:   integer("order_no"),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
});

export type BookmarkRow    = typeof bookmarks.$inferSelect;
export type NewBookmarkRow = typeof bookmarks.$inferInsert;

/**
 * App Store repositories — user-managed list of CasaOS-compatible GitHub repos.
 * The three default repos are seeded on first run via AppRepoStore.seedDefaults().
 */
export const appRepos = sqliteTable("app_repos", {
  id:        integer("id").primaryKey({ autoIncrement: true }),
  name:      text("name").notNull(),
  url:       text("url").notNull().unique(),
  enabled:   integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
});

export type AppRepoRow    = typeof appRepos.$inferSelect;
export type NewAppRepoRow = typeof appRepos.$inferInsert;

/**
 * One row per image-update sweep.
 *
 * Only a summary is kept — the per-image outcome lives in {@link imageUpdateState}, which
 * holds current state rather than history. Old runs are pruned to a small number, since
 * nothing in the product asks a question about a sweep from last month.
 */
export const updateCheckRuns = sqliteTable("update_check_runs", {
  id:         integer("id").primaryKey({ autoIncrement: true }),
  /** running | done | failed | cancelled | interrupted */
  status:     text("status").notNull().default("running"),
  total:      integer("total").notNull().default(0),
  completed:  integer("completed").notNull().default(0),
  updatesFound: integer("updates_found").notNull().default(0),
  /** Manifest GETs used because a registry rejected HEAD — these cost pull budget. */
  getFallbacks: integer("get_fallbacks").notNull().default(0),
  /** Whether the sweep was started automatically on dashboard open, or by the user. */
  auto:       integer("auto", { mode: "boolean" }).notNull().default(false),
  /** Stack this run was limited to, or null for a full sweep. */
  scopeStack: text("scope_stack"),
  error:      text("error"),
  startedAt:  integer("started_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  /** Last time a result was written — lets the UI say "no progress for 6 minutes". */
  progressAt: integer("progress_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  finishedAt: integer("finished_at", { mode: "timestamp" }),
});

export type UpdateCheckRunRow    = typeof updateCheckRuns.$inferSelect;
export type NewUpdateCheckRunRow = typeof updateCheckRuns.$inferInsert;

/**
 * Current update state for one image within one stack.
 *
 * Keyed by (stack, image) and upserted each sweep, so the table stays the size of the
 * user's library rather than growing with every check. `firstSeenAt` carries the one
 * genuinely historical fact worth keeping — how long an update has been waiting — without
 * a history table behind it.
 */
export const imageUpdateState = sqliteTable("image_update_state", {
  stack:        text("stack").notNull(),
  image:        text("image").notNull(),
  localDigest:  text("local_digest"),
  remoteDigest: text("remote_digest"),
  hasUpdate:    integer("has_update", { mode: "boolean" }).notNull().default(false),
  /** Set when the image could not be checked at all (network, auth, unparseable ref). */
  error:        text("error"),
  /** Set when a check is not meaningful — digest-pinned, or never pulled from a registry. */
  skippedReason: text("skipped_reason"),
  /** When hasUpdate first became true for this pair; cleared once the digests agree again. */
  firstSeenAt:  integer("first_seen_at", { mode: "timestamp" }),
  checkedAt:    integer("checked_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  runId:        integer("run_id"),
}, (t) => [primaryKey({ columns: [t.stack, t.image] })]);

export type ImageUpdateStateRow    = typeof imageUpdateState.$inferSelect;
export type NewImageUpdateStateRow = typeof imageUpdateState.$inferInsert;

/**
 * A user's saved music playlists (the Music Player's "Save as playlist…"). Each belongs to
 * one user and is seen only by them; names are unique per user, case aside (checked in
 * MusicPlaylistStore, the index below is exact-case only).
 */
export const musicPlaylists = sqliteTable("music_playlists", {
  id:        integer("id").primaryKey({ autoIncrement: true }),
  userId:    integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name:      text("name").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [uniqueIndex("music_playlists_user_name").on(t.userId, t.name)]);

/**
 * The tracks of a playlist, in order. A track is an absolute file path, kept as written: it
 * goes through the files root's path guard each time it is read, so a file that is gone or
 * now outside the root shows as unavailable instead of failing the playlist.
 */
export const musicPlaylistItems = sqliteTable("music_playlist_items", {
  playlistId: integer("playlist_id").notNull().references(() => musicPlaylists.id, { onDelete: "cascade" }),
  /** 0-based place in the playlist. */
  position:   integer("position").notNull(),
  path:       text("path").notNull(),
}, (t) => [primaryKey({ columns: [t.playlistId, t.position] })]);

export type MusicPlaylistRow     = typeof musicPlaylists.$inferSelect;
export type MusicPlaylistItemRow = typeof musicPlaylistItems.$inferSelect;
