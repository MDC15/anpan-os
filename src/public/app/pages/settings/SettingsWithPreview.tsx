import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Eye } from "lucide-react";
import { Dialog } from "../../components/Dialog";
import { Pane } from "../account/Pane";
import { QUIET_BUTTON } from "../account/styles";

/** Tailwind's `xl`: from here the preview has room for a column of its own. */
const WIDE_QUERY = "(min-width: 80rem)";

function subscribeWide(callback: () => void) {
  const query = matchMedia(WIDE_QUERY);
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
}
const isWide = () => matchMedia(WIDE_QUERY).matches;

/**
 * A Server settings page with a live preview of what it sets: the page's heading and settings,
 * and the preview beside them, or behind a button where there is no room.
 *
 * - From `xl` up: two columns. The settings keep their width on the left (up to `max-w-3xl`,
 *   as every settings page), and the preview fills the rest on the right, sticky, so it stays
 *   in view while the settings scroll past in ServerSettingsPage's `<main>`.
 * - Below: one column, and a Preview button at the top of the page opens the preview in a
 *   dialog, as large as the screen allows and edge to edge on a phone.
 *
 * The preview is drawn in one place at a time (the column or the open dialog), so a picture in
 * it is not loaded twice, nor kept while hidden.
 *
 * @param previewTitle - Names the preview: the column's label, and the button's and dialog's
 * @param preview      - The preview; it should fill the height it is given (see SignInPreview)
 */
export function SettingsWithPreview({ title, description, hidden, previewTitle, preview, children }: {
  title: string;
  description?: ReactNode;
  hidden: boolean;
  previewTitle: string;
  preview: ReactNode;
  children: ReactNode;
}) {
  const wide = useSyncExternalStore(subscribeWide, isWide, () => true);
  const [open, setOpen] = useState(false);
  // Widened while the dialog was open: the column shows it now, and the dialog is not opened
  // again when the window narrows.
  useEffect(() => { if (wide) setOpen(false); }, [wide]);

  const button = wide ? undefined : (
    <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" className={QUIET_BUTTON}>
      <Eye size={12} aria-hidden="true" /> {previewTitle}
    </button>
  );

  return (
    <div hidden={hidden} className="xl:grid xl:grid-cols-[minmax(0,48rem)_minmax(20rem,1fr)] xl:gap-8 xl:items-start">
      <Pane title={title} description={description} actions={button} hidden={false}>
        {children}
      </Pane>

      {wide ? (
        // The height is what <main> shows: the window, less the top bar (3rem), the Music
        // Player's bar when it is there, and <main>'s padding (2 × 1.5rem at this width).
        <aside
          aria-label={previewTitle}
          className="sticky top-0 h-[calc(100dvh_-_var(--player-bar-h,0px)_-_6rem)] min-h-80 flex flex-col"
        >
          {preview}
        </aside>
      ) : (
        <Dialog open={open} title={previewTitle} onClose={() => setOpen(false)} size="2xl" height="fill" fullScreenOnPhone trapFocus>
          {preview}
        </Dialog>
      )}
    </div>
  );
}
