import { useEffect, useId, useRef, useState } from "react";
import { ImageUp, Loader2, Trash2, Upload } from "lucide-react";
import { InlineConfirm } from "../account/InlineConfirm";
import { PRIMARY_BUTTON, QUIET_BUTTON } from "../account/styles";
import { AnpanLogo } from "../../components/AnpanLogo";
import { formatSize } from "../files/helpers";
import { api } from "../../lib/api";

/** The login-screen view the admin endpoints answer with (what the settings page adopts). */
export type BrandingView = NonNullable<Awaited<ReturnType<typeof api.api.settings.branding.get>>["data"]>;
import { shrinkImage, type ShrinkOptions } from "../../lib/image-resize";
import {
  BACKGROUND_MAX_BYTES, LOGO_MAX_BYTES, type BrandingImageKind,
} from "../../../../constants/branding";

/** Types the server accepts; the picker offers only these. */
const ACCEPTED_TYPES = ["image/png", "image/jpeg", "image/webp"];

/** Everything that differs between the logo and the background. */
const KINDS = {
  logo: {
    noun: "logo",
    title: "Logo",
    description: "Shown above the title in place of the anpan icon. PNG, JPEG or WebP, up to 1 MB; a larger picture is shrunk here to at most 512 px first. Removing it brings the anpan icon back.",
    shrink: {
      maxEdge: 512,
      keepBelowBytes: LOGO_MAX_BYTES,
      maxBytes: LOGO_MAX_BYTES,
      // WebP and PNG both keep transparency, which a logo often has.
      encodings: [{ type: "image/webp", quality: 0.9 }, { type: "image/png" }],
    },
  },
  background: {
    noun: "background",
    title: "Background image",
    description: "Fills the screen behind the sign-in card, under a dark layer that keeps the card and heading readable in the light and the dark theme. PNG, JPEG or WebP, up to 5 MB; it is shrunk here to at most 1920 px on its longer side first, so a large photo does not slow every sign-in.",
    shrink: {
      maxEdge: 1920,
      // Anything over 1 MB is redrawn even when small in pixels: it loads on every sign-in.
      keepBelowBytes: 1024 * 1024,
      maxBytes: BACKGROUND_MAX_BYTES,
      encodings: [{ type: "image/webp", quality: 0.82 }, { type: "image/jpeg", quality: 0.82 }],
    },
  },
} as const satisfies Record<BrandingImageKind, { noun: string; title: string; description: string; shrink: ShrinkOptions }>;

/** The darkening layer over a background, so a preview shows what the screen will. */
function Scrim() {
  return <div aria-hidden="true" className="absolute inset-0 bg-black/45" />;
}

/**
 * One image of the login screen: what it is now, Choose / Replace, and Remove. A picked file is
 * shrunk in the browser and shown as a preview, and only sent when the admin confirms it.
 *
 * @param current   - The image's versioned URL, or null when there is none
 * @param onChanged - Called after the server accepted a change, for the page to refresh its copy
 *                    and the branding the screens and the tab use
 * @param onPending - Told the object URL of the image chosen but not uploaded, or null when
 *                    there is none, for the page's preview. Valid until the next call: it is
 *                    released when replaced, and when this slot goes away.
 */
export function BrandingImageSlot({ kind, current, onChanged, onPending }: {
  kind: BrandingImageKind;
  current: string | null;
  /** Called with the complete view the server answered with, to adopt it as it is. */
  onChanged: (view: BrandingView | undefined) => void;
  onPending?: (url: string | null) => void;
}) {
  const spec = KINDS[kind];
  const [preview, setPreview] = useState<{ blob: Blob; url: string } | null>(null);
  const [busy, setBusy] = useState<"prepare" | "upload" | "remove" | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const noteId = useId();
  // Shrinking is async: if the page is left meanwhile, a URL created afterwards would never
  // be released.
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // The preview's object URL is released when it is replaced and when the page is left.
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.url); }, [preview]);
  // Read through a ref, so a new callback each render does not tell the page again.
  const onPendingRef = useRef(onPending);
  useEffect(() => { onPendingRef.current = onPending; }, [onPending]);
  useEffect(() => {
    onPendingRef.current?.(preview?.url ?? null);
  }, [preview]);
  useEffect(() => () => onPendingRef.current?.(null), []);

  const endpoint = kind === "logo" ? api.api.settings.branding.logo : api.api.settings.branding.background;

  const onPick = async (file: File | undefined) => {
    // Cleared at once so picking the same file again still fires a change.
    if (inputRef.current) inputRef.current.value = "";
    if (!file) return;
    setError("");
    setDone("");
    if (!ACCEPTED_TYPES.includes(file.type)) {
      setError("Choose a PNG, JPEG or WebP image. SVG and other formats are not accepted.");
      return;
    }
    setConfirmRemove(false);
    setBusy("prepare");
    try {
      const blob = await shrinkImage(file, spec.shrink);
      if (mounted.current) setPreview({ blob, url: URL.createObjectURL(blob) });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read the image");
    } finally {
      setBusy(null);
    }
  };

  const upload = async () => {
    if (!preview) return;
    setBusy("upload");
    setError("");
    try {
      const extension = preview.blob.type === "image/jpeg" ? "jpg" : preview.blob.type.replace("image/", "") || "png";
      const file = new File([preview.blob], `${kind}.${extension}`, { type: preview.blob.type });
      const { data, error: failed } = await endpoint.put({ file });
      if (failed) {
        setError((failed.value as { error?: string } | null)?.error ?? `Could not upload the ${spec.noun}`);
        return;
      }
      setPreview(null);
      setDone(`The ${spec.noun} was updated.`);
      onChanged(data ?? undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : `Could not upload the ${spec.noun}`);
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    setBusy("remove");
    setError("");
    setDone("");
    try {
      const { data, error: failed } = await endpoint.delete();
      if (failed) {
        setError((failed.value as { error?: string } | null)?.error ?? `Could not remove the ${spec.noun}`);
        return;
      }
      setConfirmRemove(false);
      setDone(kind === "logo" ? "The logo was removed: the anpan icon is shown again." : "The background was removed.");
      onChanged(data ?? undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : `Could not remove the ${spec.noun}`);
    } finally {
      setBusy(null);
    }
  };

  const shown = preview?.url ?? current;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start gap-4 flex-wrap">
        {kind === "logo" ? (
          <div className="size-20 shrink-0 flex items-center justify-center rounded-lg border border-gray-800 bg-gray-950">
            {shown
              ? <img src={shown} alt={preview ? "Preview of the new logo" : "The current logo"} className="size-16 object-contain" />
              : <AnpanLogo size={48} label="The anpan icon, shown while there is no logo" />}
          </div>
        ) : (
          <div className="relative w-48 max-w-full aspect-video shrink-0 overflow-hidden rounded-lg border border-gray-800 bg-gray-950 flex items-center justify-center">
            {shown ? (
              <>
                <img src={shown} alt={preview ? "Preview of the new background" : "The current background"} className="absolute inset-0 size-full object-cover" />
                <Scrim />
              </>
            ) : (
              <span className="px-2 text-center text-[11px] text-gray-500">No background: the plain page colour</span>
            )}
          </div>
        )}

        <div className="flex-1 min-w-52 flex flex-col gap-2">
          {preview ? (
            <>
              <p id={noteId} className="text-[11px] text-gray-500">
                {preview.blob.type.replace("image/", "").toUpperCase()}, {formatSize(preview.blob.size)}. Not saved yet.
              </p>
              <div className="flex items-center gap-1.5 flex-wrap">
                <button type="button" autoFocus onClick={() => void upload()} disabled={busy !== null} aria-describedby={noteId} className={PRIMARY_BUTTON}>
                  {busy === "upload" ? <Loader2 size={12} aria-hidden="true" className="animate-spin" /> : <Upload size={12} aria-hidden="true" />}
                  {busy === "upload" ? "Uploading…" : `Use this ${spec.noun}`}
                </button>
                <button type="button" onClick={() => setPreview(null)} disabled={busy !== null} className={QUIET_BUTTON}>
                  Cancel
                </button>
              </div>
            </>
          ) : (
            <div className="flex items-center gap-1.5 flex-wrap">
              {/* A label styled as a button, so the native picker opens from click, Enter or
                  Space and the visible text names the control. */}
              <label className={`${QUIET_BUTTON} cursor-pointer focus-within:ring-2 focus-within:ring-blue-500 ${busy !== null ? "opacity-40 pointer-events-none" : ""}`}>
                <input
                  ref={inputRef}
                  type="file"
                  accept={ACCEPTED_TYPES.join(",")}
                  disabled={busy !== null}
                  onChange={e => void onPick(e.target.files?.[0])}
                  className="sr-only"
                />
                {busy === "prepare" ? <Loader2 size={12} aria-hidden="true" className="animate-spin" /> : <ImageUp size={12} aria-hidden="true" />}
                {busy === "prepare" ? "Preparing…" : current ? `Replace ${spec.noun}` : `Choose ${spec.noun}`}
              </label>

              {current && (
                <InlineConfirm
                  label="Remove"
                  icon={<Trash2 size={12} aria-hidden="true" />}
                  confirmLabel={`Remove ${spec.noun}`}
                  busyLabel="Removing…"
                  subject={`the ${spec.noun}`}
                  confirming={confirmRemove}
                  busy={busy === "remove"}
                  disabled={busy !== null}
                  onAsk={() => setConfirmRemove(true)}
                  onCancel={() => setConfirmRemove(false)}
                  onConfirm={() => void remove()}
                />
              )}
            </div>
          )}
          <p className="text-[11px] text-gray-500 leading-relaxed">{spec.description}</p>
        </div>
      </div>

      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
      {/* Always in the page, so a screen reader hears the text when it appears. */}
      <p role="status" className="text-xs text-green-400 empty:hidden">{done}</p>
    </div>
  );
}
