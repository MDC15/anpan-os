export interface FileEntry {
  name:     string;
  path:     string;
  isDir:    boolean;
  size:     number;
  modified: number;
  ext:      string;
  mode:     string;
  uid:      number;
  gid:      number;
}

export type ViewMode = "list" | "grid";

export interface UploadItem {
  name:   string;
  loaded: number;
  total:  number;
  done:   boolean;
  error:  boolean;
  /** Why it failed or stopped, shown under the item. */
  message?: string;
}

export interface CtxMenu {
  x:     number;
  y:     number;
  entry: FileEntry | null;
  /**
   * What the menu's multi-entry actions act on, taken when it opened: every checked entry,
   * the right-clicked one included. A snapshot, so a listing refresh while the menu is open
   * cannot leave them acting on nothing.
   */
  targets?: FileEntry[];
  /** Opened from the keyboard (the menu key, Shift+F10): its first item takes the focus. */
  keyboard?: boolean;
}

export interface SambaShare {
  name:        string;
  path:        string;
  comment:     string;
  readOnly:    boolean;
  browseable:  boolean;
  guestOk:     boolean;
  /** "anpan" = managed by anpan-os | "external" = from another config (casaos, etc.) */
  source:      "anpan" | "external";
  sourceFile?: string;
}

/**
 * What the server's share backend can actually honour.
 *
 * The UI renders against these rather than assuming Samba: a backend with no place to put
 * a comment should not be offered one, because the value would be accepted and dropped.
 */
export interface ShareCapabilities {
  comment:        boolean;
  browseable:     boolean;
  masks:          boolean;
  requiresSetup:  boolean;
  serviceControl: boolean;
}

/** Which backend is publishing shares, and whether it is ready to. */
export interface ShareBackend {
  provider:     "samba" | "apple" | null;
  providerName?: string;
  capabilities?: ShareCapabilities;
  ready:        boolean;
  detail:       string;
  fixable:      boolean;
  /** An SMB server anpan-os can drive is installed. */
  installed:    boolean;
  /** Its daemon is running now. */
  active:       boolean;
  /** It starts at boot; null where the server cannot say. */
  enabled:      boolean | null;
}

export interface FileBookmark {
  name: string;
  path: string;
}

export interface FileBrowserConfig {
  startPath:       string;
  persistLastPath: boolean;
  lastPath:        string;
  bookmarks:       FileBookmark[];
}
