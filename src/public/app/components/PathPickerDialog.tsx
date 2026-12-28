import { FolderBrowserDialog } from "../pages/files/FolderBrowserDialog";

interface Props {
  open:         boolean;
  title?:       string;
  /** "dir" (default) = only directories selectable; "any" = files too. */
  mode?:        "dir" | "any";
  /**
   * The folder to start in. A path that cannot be opened (one outside the files root, or a
   * volume's host folder that does not exist yet) stays what Select hands back until another
   * folder is opened.
   */
  initialPath?: string;
  /**
   * Allow Select only for a folder that has been listed: not while the first listing is on
   * its way, and not after it failed. For a choice that acts at once (extract here); a host
   * path for a volume may well not exist yet, so that picker leaves it off.
   */
  requireListed?: boolean;
  onSelect:     (path: string) => void;
  onClose:      () => void;
}

/**
 * Choose a folder (or, with `mode` "any", a file) on the server: the Files folder browser in
 * a dialog, with its address bar, history, bookmarks and drives. Each opening starts afresh
 * from `initialPath`, so the last opening's folder never lingers as what Select hands back.
 */
export function PathPickerDialog({
  open,
  title = "Select folder",
  mode = "dir",
  initialPath = "/",
  requireListed = false,
  onSelect,
  onClose,
}: Props) {
  if (!open) return null;
  const start = initialPath || "/";
  return (
    <FolderBrowserDialog
      key={start}
      title={title}
      initialPath={start}
      mode={mode}
      requireListed={requireListed}
      onChoose={onSelect}
      onClose={onClose}
    />
  );
}
