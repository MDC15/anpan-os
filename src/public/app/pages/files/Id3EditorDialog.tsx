import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Disc3, FolderSearch, ImageOff, ImageUp, Loader2, Maximize2, Search, Undo2, X } from "lucide-react";
import { Dialog } from "../../components/Dialog";
import { PathPickerDialog } from "../../components/PathPickerDialog";
import { api } from "../../lib/api";
import { useFileStore } from "../../stores/fileStore";
import { useToastStore } from "../../stores/toastStore";
import { formatSize } from "./helpers";

// ─── Types ────────────────────────────────────────────────────────────────────

/** The text fields of GET /api/files/audio-tags, which POST takes back by the same names. */
const TEXT_FIELDS = [
  "title", "artist", "album", "albumArtist", "year", "genre", "composer", "lyricist",
  "conductor", "publisher", "copyright", "bpm", "comment", "lyrics",
] as const;
type TextField = (typeof TEXT_FIELDS)[number];

/** What GET /api/files/audio-tags answers. */
interface ServerTags extends Record<TextField, string> {
  trackNumber: string;
  discNumber:  string;
  art: { mime: string; size: number } | null;
}

/**
 * The form: the server's fields, with track and disc split into number and total. ID3 keeps
 * each pair in one frame ("3/12"), which is easy to mistype as one box.
 */
type Form = Record<TextField | "track" | "trackTotal" | "disc" | "discTotal", string>;
type FormField = keyof Form;

/** What the dialog will do to the artwork on save. */
type ArtChange =
  | { kind: "keep" }
  | { kind: "remove" }
  | { kind: "replace"; file: File; url: string };

/** A suggestion from GET /api/files/audio-lookup. */
interface LookupCandidate {
  title:  string;
  artist: string;
  album:  string;
  genre:  string | null;
  year:   string | null;
  artworkUrl: string | null;
  source: "itunes" | "musicbrainz";
}

/** Artwork the server accepts: what ID3v2.3 names for readers to expect. */
const ART_TYPES = new Set(["image/jpeg", "image/png"]);
/** Matches the server's limit (lib/id3-tags ART_MAX_BYTES). */
const ART_MAX_BYTES = 10 * 1024 * 1024;

/** Suggestions for the genre field; any text is still accepted. */
const GENRES = [
  "Alternative", "Ambient", "Blues", "Classical", "Country", "Dance", "Electronic", "Folk",
  "Hip-Hop", "Indie", "Jazz", "Latin", "Metal", "Pop", "Punk", "R&B", "Reggae", "Rock",
  "Soul", "Soundtrack", "World",
];

// ─── Form helpers ─────────────────────────────────────────────────────────────

/** "3/12" → ["3", "12"]; "3" → ["3", ""]. */
function splitPosition(value: string): [string, string] {
  const [n = "", of = ""] = value.split("/");
  return [n.trim(), of.trim()];
}

/** The inverse of splitPosition: a number, then the total if there is one. */
function joinPosition(n: string, of: string): string {
  return n && of ? `${n}/${of}` : n;
}

function formFromTags(tags: ServerTags): Form {
  const [track, trackTotal] = splitPosition(tags.trackNumber);
  const [disc, discTotal]   = splitPosition(tags.discNumber);
  const text = Object.fromEntries(TEXT_FIELDS.map(f => [f, tags[f]])) as Record<TextField, string>;
  return { ...text, track, trackTotal, disc, discTotal };
}

const WHOLE = /^\d+$/;

/** A whole number without its leading zeros, as the server spells it ("03" → "3"); anything else as typed. */
function plain(value: string): string {
  const v = value.trim();
  return WHOLE.test(v) ? String(Number(v)) : v;
}

/**
 * The request body fields the form stands for, as the server spells them.
 *
 * Numbers go out without leading zeros, which the server refuses: a track tagged "03/12" reads
 * back as "3/12", so it is not a change until the user makes one.
 */
function bodyFromForm(form: Form): Record<string, string> {
  const text = Object.fromEntries(TEXT_FIELDS.map(f => [f, f === "comment" || f === "lyrics" ? form[f] : form[f].trim()]));
  return {
    ...text,
    bpm:         plain(form.bpm),
    trackNumber: joinPosition(plain(form.track), plain(form.trackTotal)),
    discNumber:  joinPosition(plain(form.disc), plain(form.discTotal)),
  };
}

/** The request body field each form field is written through. */
const BODY_KEY: Partial<Record<FormField, string>> = {
  track: "trackNumber", trackTotal: "trackNumber", disc: "discNumber", discTotal: "discNumber",
};

/**
 * What is wrong with each field, by field; empty when the form can be saved.
 *
 * The server holds every field to the same rules; checking here first puts the message by the
 * field it is about, rather than one line at the bottom of the dialog.
 */
function validate(form: Form): Partial<Record<FormField, string>> {
  const errors: Partial<Record<FormField, string>> = {};
  const year = form.year.trim();
  if (year && !/^\d{4}$/.test(year)) errors.year = "Four digits, like 1999";

  const bpm = form.bpm.trim();
  if (bpm && (!WHOLE.test(bpm) || Number(bpm) < 1 || Number(bpm) > 999)) errors.bpm = "A whole number from 1 to 999";

  for (const [nKey, ofKey, label] of [["track", "trackTotal", "Track"], ["disc", "discTotal", "Disc"]] as const) {
    const n = form[nKey].trim(), of = form[ofKey].trim();
    const valid = (v: string) => WHOLE.test(v) && Number(v) >= 1 && Number(v) <= 9999;
    if (n && !valid(n))   errors[nKey]  = "A whole number from 1";
    if (of && !valid(of)) errors[ofKey] = "A whole number from 1";
    if (errors[nKey] || errors[ofKey]) continue;
    if (of && !n) errors[nKey] = `Enter the ${label.toLowerCase()} number with its total`;
    else if (n && of && Number(n) > Number(of)) errors[nKey] = `${label} ${n} is past the total of ${of}`;
  }
  return errors;
}

/** The error message an Eden error carries, or `fallback`. */
function errorText(error: unknown, fallback: string): string {
  return (error as { value?: { error?: string } } | null)?.value?.error ?? fallback;
}

/** "JPEG", "PNG" — the short name of an image type. */
function typeLabel(mime: string): string {
  return (mime.split("/")[1] ?? mime).toUpperCase();
}

// ─── Artwork lightbox ─────────────────────────────────────────────────────────

/**
 * The artwork at full size over everything else.
 *
 * Escape is stopped here: the dialogs underneath listen on the window, and the press that
 * closes the picture must not also close the editor.
 */
function ArtLightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  // The editor stays mounted underneath and does not look for focus again: hand it back.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    return () => { if (opener?.isConnected) opener.focus(); };
  }, []);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Artwork"
      className="fixed inset-0 z-60 flex items-center justify-center bg-black/90 p-4"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") { e.stopPropagation(); onClose(); }
        // The close button is the only control: Tab stays on it.
        if (e.key === "Tab") e.preventDefault();
      }}
    >
      <img
        src={src}
        alt={alt}
        className="max-w-full max-h-full object-contain rounded shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      />
      <button
        ref={closeRef}
        type="button"
        onClick={onClose}
        aria-label="Close artwork"
        className="absolute top-3 right-3 p-2 rounded-full bg-gray-900/80 text-gray-300 hover:text-white min-h-11 min-w-11 flex items-center justify-center"
      >
        <X size={18} />
      </button>
    </div>
  );
}

// ─── Fields ───────────────────────────────────────────────────────────────────

const INPUT = "w-full min-w-0 bg-gray-800 border border-gray-700 rounded-lg px-2.5 py-1.5 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-blue-500 aria-invalid:border-red-500/70 disabled:opacity-50";
const LABEL = "block text-[11px] uppercase tracking-wider text-gray-500 mb-1";

// ─── Dialog ───────────────────────────────────────────────────────────────────

export interface Id3EditorDialogProps {
  /** The MP3 to edit. */
  path: string;
  onClose: () => void;
  /** After a save wrote anything, before the dialog closes. */
  onSaved?: () => void;
}

/**
 * The ID3 tag editor: every common text frame, comment and lyrics, and the front cover —
 * shown large, opened full size on a click, replaced from an upload or a picture already on
 * the server, or removed.
 *
 * Mount it once per opening (keyed by path): it loads the file's tags when it mounts and keeps
 * nothing between files. Portalled to the body, so it is the same dialog whether it is opened
 * from the Files context menu or from inside the preview.
 *
 * Nothing is written until Save. Only the fields that differ from what was loaded are sent, so
 * a frame the user never touched is never rewritten.
 */
export function Id3EditorDialog({ path, onClose, onSaved }: Id3EditorDialogProps) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dir  = path.slice(0, path.lastIndexOf("/")) || "/";
  const toast = useToastStore(s => s.push);
  const formId = useId();

  const [loaded,   setLoaded]   = useState<ServerTags | null>(null);
  const [loadError, setLoadError] = useState("");
  const [form,     setForm]     = useState<Form | null>(null);
  const [touched,  setTouched]  = useState<Partial<Record<FormField, boolean>>>({});
  const [art,      setArt]      = useState<ArtChange>({ kind: "keep" });
  const [artSize,  setArtSize]  = useState<{ w: number; h: number } | null>(null);
  const [artError, setArtError] = useState("");
  const [enlarged, setEnlarged] = useState(false);
  const [picking,  setPicking]  = useState(false);
  const [saving,   setSaving]   = useState(false);
  const [artLoading, setArtLoading] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [candidates, setCandidates] = useState<LookupCandidate[] | null>(null);
  const [lookingUp,  setLookingUp]  = useState(false);
  const [lookupError, setLookupError] = useState("");

  const fileInputRef = useRef<HTMLInputElement>(null);
  // Whether this editor is still the one on screen: a save that outlives it must not close the next.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // Which server-picture download may still land: each choice of artwork starts a new one.
  const artRequest = useRef(0);
  // The cached cover may predate an edit made since; one opening, one fresh copy.
  const [openedAt] = useState(() => Date.now());

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { data, error } = await api.api.files["audio-tags"].get({ query: { path } });
        if (cancelled) return;
        if (error || !data) { setLoadError(errorText(error, "Could not read the tags of this file")); return; }
        const tags = data as ServerTags;
        setLoaded(tags);
        setForm(formFromTags(tags));
      } catch (e) {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : "Could not read the tags of this file");
      }
    })();
    return () => { cancelled = true; };
  }, [path]);

  // A chosen picture's object URL lives exactly as long as it is the chosen one.
  useEffect(() => {
    if (art.kind !== "replace") return;
    return () => URL.revokeObjectURL(art.url);
  }, [art]);

  const original = loaded ? bodyFromForm(formFromTags(loaded)) : null;
  const changed = form && original
    ? Object.fromEntries(Object.entries(bodyFromForm(form)).filter(([k, v]) => original[k] !== v))
    : {};
  // Only what a save would write is held to the rules: a value the file already had, even one the
  // rules would refuse, stays as it was and must not stand in the way of changing something else.
  // A position's two halves count when either was edited: a total typed beside no number is not in
  // `changed` (nothing is written for it), but it is exactly what the error is there to catch.
  const baseline = loaded ? formFromTags(loaded) : null;
  const edited = (field: FormField) =>
    (BODY_KEY[field as FormField] ?? field) in changed || (!!form && !!baseline && form[field].trim() !== baseline[field].trim());
  const errors = Object.fromEntries(
    Object.entries(form ? validate(form) : {}).filter(([field]) => edited(field as FormField)),
  ) as Partial<Record<FormField, string>>;
  const tagsDirty = Object.keys(changed).length > 0;
  const artDirty = art.kind === "replace" || (art.kind === "remove" && !!loaded?.art);
  const dirty = tagsDirty || artDirty;
  const invalid = Object.keys(errors).length > 0;

  const set = (field: FormField, value: string) => setForm(f => (f ? { ...f, [field]: value } : f));
  /** A field's error, once it has been left or a save attempted: not while the first digit is typed. */
  const shownError = (field: FormField) => (touched[field] ? errors[field] : undefined);

  // ── Artwork ──

  /** Choose what happens to the artwork, dropping any server picture still being fetched. */
  const chooseArt = (next: ArtChange) => {
    artRequest.current++;
    setArtLoading(false);
    setArt(next);
    setArtSize(null);
    setArtError("");
  };

  const takeArtFile = (file: File) => {
    setArtError("");
    if (!ART_TYPES.has(file.type)) { setArtError("Choose a JPEG or PNG image"); return; }
    if (file.size > ART_MAX_BYTES) { setArtError(`The image is larger than ${formatSize(ART_MAX_BYTES)}`); return; }
    chooseArt({ kind: "replace", file, url: URL.createObjectURL(file) });
  };

  /** A picture already on the server, fetched through the download route like any file. */
  const takeServerImage = async (imagePath: string) => {
    setArtError("");
    const lower = imagePath.toLowerCase();
    const type = /\.jpe?g$/.test(lower) ? "image/jpeg" : lower.endsWith(".png") ? "image/png" : null;
    if (!type) { setArtError("Choose a JPEG or PNG file"); return; }
    const request = ++artRequest.current;
    setArtLoading(true);
    try {
      const res = await fetch(`/api/files/download?path=${encodeURIComponent(imagePath)}&inline=1`);
      if (request !== artRequest.current) return;
      if (!res.ok) { setArtError("Could not read that file"); return; }
      // Refuse an oversized picture before downloading it, when the server says how big it is.
      if (Number(res.headers.get("content-length")) > ART_MAX_BYTES) {
        setArtError(`The image is larger than ${formatSize(ART_MAX_BYTES)}`);
        return;
      }
      const blob = await res.blob();
      if (request !== artRequest.current) return;
      takeArtFile(new File([blob], imagePath.slice(imagePath.lastIndexOf("/") + 1), { type }));
    } catch {
      if (request === artRequest.current) setArtError("Could not read that file");
    } finally {
      if (request === artRequest.current) setArtLoading(false);
    }
  };

  const artUrl =
    art.kind === "replace" ? art.url
    : art.kind === "keep" && loaded?.art ? `/api/files/audio-art?path=${encodeURIComponent(path)}&v=${openedAt}`
    : null;
  const artInfo =
    art.kind === "replace" ? { mime: art.file.type, size: art.file.size }
    : art.kind === "keep" ? loaded?.art ?? null
    : null;

  // ── Online lookup ──

  const runLookup = async () => {
    if (!form) return;
    // Track plus artist is what identifies a recording; album alone matches too broadly.
    const q = [form.title, form.artist].map(s => s.trim()).filter(Boolean).join(" ");
    if (!q) { setLookupError("Enter a title or artist first"); return; }
    setLookingUp(true);
    setLookupError("");
    setCandidates(null);
    try {
      const { data, error } = await api.api.files["audio-lookup"].get({ query: { q } });
      // 403 here is the config gate, and its message explains how to turn it on.
      if (error) { setLookupError(errorText(error, "Lookup failed")); return; }
      const found = (data as { candidates?: LookupCandidate[] } | null)?.candidates ?? [];
      if (found.length === 0) setLookupError("No matches found");
      setCandidates(found);
    } catch (e) {
      setLookupError(e instanceof Error ? e.message : "Lookup failed");
    } finally {
      setLookingUp(false);
    }
  };

  /** Fill the form from a candidate, leaving fields the candidate does not carry. */
  const applyCandidate = (c: LookupCandidate) => {
    setForm(f => f && ({
      ...f,
      title:  c.title  || f.title,
      artist: c.artist || f.artist,
      album:  c.album  || f.album,
      genre:  c.genre  ?? f.genre,
      year:   c.year   ?? f.year,
    }));
    setCandidates(null);
  };

  // ── Save ──

  const save = async () => {
    if (!form || !loaded) return;
    if (invalid) {
      setTouched(Object.fromEntries(Object.keys(errors).map(k => [k, true])));
      return;
    }
    if (!dirty) return;
    setSaving(true);
    setSaveError("");
    // Whether anything reached the file this time, even if a later step did not.
    let wrote = false;
    try {
      if (tagsDirty) {
        const { error } = await api.api.files["audio-tags"].post({ path, ...changed });
        if (error) { setSaveError(errorText(error, "Could not save the tags")); return; }
        wrote = true;
        // Saved: a retry after the artwork fails below must not send them again.
        setLoaded(l => l && ({ ...l, ...changed }));
      }
      if (art.kind === "replace") {
        const { error } = await api.api.files["audio-art"].put({ path, file: art.file });
        if (error) { setSaveError(errorText(error, "Could not save the artwork")); return; }
        wrote = true;
      } else if (art.kind === "remove" && loaded.art) {
        const { error } = await api.api.files["audio-art"].delete(undefined, { query: { path } });
        if (error) { setSaveError(errorText(error, "Could not remove the artwork")); return; }
        wrote = true;
      }

      if (mounted.current) {
        toast("Tags saved", "success");
        onClose();
      }
    } catch (e) {
      if (mounted.current) setSaveError(e instanceof Error ? e.message : "Could not save the tags");
    } finally {
      // What was written stays written when a later step fails or the editor was closed: the
      // listing and the preview behind it must show it either way.
      if (wrote) {
        // Rewriting the tag changes the file's size and time: the listing shows them.
        const files = useFileStore.getState();
        if (files.currentPath === dir) void files.loadDirContent(dir, { background: true });
        onSaved?.();
      }
      if (mounted.current) setSaving(false);
    }
  };

  // ── Render ──

  /** Closing mid-save would leave its outcome nowhere to show: the editor stays until it settles. */
  const dismiss = () => { if (!saving) onClose(); };

  /** One labelled text input. */
  const input = (field: FormField, label: string, opts: { numeric?: boolean; placeholder?: string; list?: string; className?: string } = {}) => {
    const id = `${formId}-${field}`;
    const error = shownError(field);
    return (
      <div className={opts.className}>
        <label htmlFor={id} className={LABEL}>{label}</label>
        <input
          id={id}
          value={form?.[field] ?? ""}
          onChange={(e) => set(field, e.target.value)}
          onBlur={() => setTouched(t => ({ ...t, [field]: true }))}
          inputMode={opts.numeric ? "numeric" : undefined}
          placeholder={opts.placeholder}
          list={opts.list}
          disabled={saving}
          aria-invalid={!!error || undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          className={INPUT}
        />
        {error && <p id={`${id}-error`} className="mt-1 text-[11px] text-red-400">{error}</p>}
      </div>
    );
  };

  /** A number and its total ("Track 3 of 12"), as two inputs under one label. */
  const position = (nField: "track" | "disc", ofField: "trackTotal" | "discTotal", label: string) => {
    const id = `${formId}-${nField}`;
    const error = shownError(nField) ?? shownError(ofField);
    return (
      <div role="group" aria-labelledby={`${id}-label`}>
        <span id={`${id}-label`} className={LABEL}>{label}</span>
        <div className="flex items-center gap-1.5">
          {([[nField, label], [ofField, `${label} total`]] as const).map(([field, aria], i) => (
            <span key={field} className="contents">
              {i === 1 && <span className="text-xs text-gray-500" aria-hidden="true">of</span>}
              <input
                value={form?.[field] ?? ""}
                onChange={(e) => set(field, e.target.value)}
                onBlur={() => setTouched(t => ({ ...t, [field]: true }))}
                inputMode="numeric"
                aria-label={aria}
                disabled={saving}
                aria-invalid={!!shownError(field) || undefined}
                aria-describedby={error ? `${id}-error` : undefined}
                className={`${INPUT} text-center`}
              />
            </span>
          ))}
        </div>
        {error && <p id={`${id}-error`} className="mt-1 text-[11px] text-red-400">{error}</p>}
      </div>
    );
  };

  const footer = (
    <>
      <button
        type="button"
        onClick={onClose}
        disabled={saving}
        className="px-4 py-2 rounded-lg text-sm bg-gray-700 hover:bg-gray-600 disabled:opacity-50 text-white transition-colors"
      >
        Cancel
      </button>
      <button
        type="submit"
        form={formId}
        disabled={saving || artLoading || !form || !dirty}
        className="px-4 py-2 rounded-lg text-sm font-semibold bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white transition-colors inline-flex items-center gap-1.5"
      >
        {saving && <Loader2 size={14} className="animate-spin" />}
        {saving ? "Saving…" : "Save"}
      </button>
    </>
  );

  const dialog = (
    <Dialog open title="Edit ID3 tags" onClose={dismiss} disableBackdropClose size="lg" footer={footer}
      notification={saveError ? <p role="alert" className="text-xs text-red-400">{saveError}</p> : undefined}>
      <p className="-mt-1 mb-4 text-xs text-gray-500 font-mono truncate" title={path}>{name}</p>

      {!form && !loadError && (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-gray-500">
          <Loader2 size={16} className="animate-spin" /> Reading tags…
        </div>
      )}
      {loadError && <p role="alert" className="py-8 text-center text-sm text-red-400">{loadError}</p>}

      {form && (
        <form
          id={formId}
          noValidate
          onSubmit={(e) => { e.preventDefault(); void save(); }}
          className="grid gap-5 sm:grid-cols-[13rem_1fr]"
        >
          {/* ── Artwork ── stays in view while the longer column of fields scrolls past. */}
          <div className="space-y-2 sm:sticky sm:top-0 sm:self-start">
            <div className="relative aspect-square w-full max-w-52 sm:max-w-none mx-auto rounded-lg overflow-hidden bg-gray-950 border border-gray-800">
              {artUrl ? (
                <button
                  type="button"
                  onClick={() => setEnlarged(true)}
                  className="group block w-full h-full cursor-zoom-in"
                  aria-label="View the artwork full size"
                >
                  <img
                    src={artUrl}
                    alt=""
                    onLoad={(e) => setArtSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                    className="w-full h-full object-cover"
                  />
                  <span className="absolute bottom-1.5 right-1.5 p-1 rounded bg-black/60 text-gray-200 opacity-70 group-hover:opacity-100 group-focus-visible:opacity-100">
                    <Maximize2 size={14} aria-hidden="true" />
                  </span>
                </button>
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center gap-2 text-gray-700">
                  <Disc3 size={48} aria-hidden="true" />
                  <span className="text-xs text-gray-600">{art.kind === "remove" ? "Artwork will be removed" : "No artwork"}</span>
                </div>
              )}
            </div>

            {artInfo && (
              <p className="text-[11px] text-gray-500 text-center font-mono">
                {typeLabel(artInfo.mime)}
                {artSize && artUrl ? ` · ${artSize.w}×${artSize.h}` : ""}
                {` · ${formatSize(artInfo.size)}`}
                {art.kind === "replace" && <span className="text-amber-400"> · new</span>}
              </p>
            )}

            <div className="flex flex-wrap justify-center gap-1.5">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png"
                className="hidden"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) takeArtFile(f); e.target.value = ""; }}
              />
              <button type="button" disabled={saving} onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 pointer-coarse:min-h-11 rounded-lg text-xs bg-gray-800 hover:bg-gray-700 disabled:opacity-50 text-gray-200 transition-colors">
                <ImageUp size={13} aria-hidden="true" /> Upload…
              </button>
              <button type="button" disabled={saving} aria-busy={artLoading || undefined} onClick={() => setPicking(true)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 pointer-coarse:min-h-11 rounded-lg text-xs bg-gray-800 hover:bg-gray-700 disabled:opacity-50 text-gray-200 transition-colors">
                {artLoading ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <FolderSearch size={13} aria-hidden="true" />}
                {artLoading ? "Fetching picture…" : "From server…"}
              </button>
              {art.kind !== "keep" ? (
                <button type="button" disabled={saving} onClick={() => chooseArt({ kind: "keep" })}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 pointer-coarse:min-h-11 rounded-lg text-xs bg-gray-800 hover:bg-gray-700 disabled:opacity-50 text-gray-200 transition-colors">
                  <Undo2 size={13} aria-hidden="true" /> Undo
                </button>
              ) : loaded?.art && (
                <button type="button" disabled={saving} onClick={() => chooseArt({ kind: "remove" })}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 pointer-coarse:min-h-11 rounded-lg text-xs bg-gray-800 hover:bg-red-900/60 disabled:opacity-50 text-red-300 transition-colors">
                  <ImageOff size={13} aria-hidden="true" /> Remove
                </button>
              )}
            </div>
            {artError && <p role="alert" className="text-[11px] text-red-400 text-center">{artError}</p>}
            <p className="text-[10px] text-gray-600 text-center">JPEG or PNG, up to {formatSize(ART_MAX_BYTES)}</p>
          </div>

          {/* ── Fields ── */}
          <div className="min-w-0 space-y-3">
            {input("title", "Title")}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {input("artist", "Artist")}
              {input("albumArtist", "Album artist")}
            </div>

            {/* Online lookup — only ever reachable from the editor, so a search cannot
                happen merely by previewing a file. */}
            <div>
              <button
                type="button"
                onClick={() => void runLookup()}
                disabled={lookingUp || saving}
                className="inline-flex items-center gap-1.5 text-xs text-gray-400 hover:text-white disabled:opacity-50 transition-colors"
              >
                {lookingUp ? <Loader2 size={12} className="animate-spin" /> : <Search size={12} />}
                {lookingUp ? "Searching…" : "Search online by title and artist"}
              </button>
              {lookupError && <p className="mt-1 text-xs text-amber-400">{lookupError}</p>}
              {candidates && candidates.length > 0 && (
                <ul className="mt-2 max-h-40 overflow-y-auto rounded-lg border border-gray-800 divide-y divide-gray-800">
                  {candidates.map((c, i) => (
                    <li key={`${c.source}-${i}`}>
                      <button
                        type="button"
                        onClick={() => applyCandidate(c)}
                        className="w-full text-left px-2.5 py-2 hover:bg-gray-800 transition-colors"
                      >
                        <p className="text-xs text-gray-200 truncate">{c.title}</p>
                        <p className="text-[11px] text-gray-500 truncate">
                          {c.artist}
                          {c.album ? ` · ${c.album}` : ""}
                          {c.year ? ` · ${c.year}` : ""}
                          <span className="text-gray-700"> · {c.source}</span>
                        </p>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {input("album", "Album")}
            <div className="grid grid-cols-2 sm:grid-cols-[5rem_1fr_1fr] gap-3">
              {input("year", "Year", { numeric: true, placeholder: "YYYY", className: "col-span-2 sm:col-span-1" })}
              {position("track", "trackTotal", "Track")}
              {position("disc", "discTotal", "Disc")}
            </div>
            <div className="grid grid-cols-[1fr_5rem] gap-3">
              {input("genre", "Genre", { list: `${formId}-genres` })}
              {input("bpm", "BPM", { numeric: true })}
              <datalist id={`${formId}-genres`}>
                {GENRES.map(g => <option key={g} value={g} />)}
              </datalist>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {input("composer", "Composer")}
              {input("lyricist", "Lyricist")}
              {input("conductor", "Conductor")}
              {input("publisher", "Publisher")}
            </div>
            {input("copyright", "Copyright", { placeholder: "e.g. 1999 Record Label" })}

            <div>
              <label htmlFor={`${formId}-comment`} className={LABEL}>Comment</label>
              <textarea id={`${formId}-comment`} rows={2} value={form.comment} disabled={saving}
                onChange={(e) => set("comment", e.target.value)} className={`${INPUT} resize-y`} />
            </div>
            <div>
              <label htmlFor={`${formId}-lyrics`} className={LABEL}>Lyrics</label>
              <textarea id={`${formId}-lyrics`} rows={6} value={form.lyrics} disabled={saving}
                onChange={(e) => set("lyrics", e.target.value)} className={`${INPUT} resize-y font-mono text-xs leading-relaxed`} />
            </div>
            <p className="text-[10px] text-gray-600">An emptied field is removed from the file. Nothing is written until Save.</p>
          </div>
        </form>
      )}

      {enlarged && artUrl && (
        <ArtLightbox src={artUrl} alt={form?.album ? `${form.album} cover art` : "Cover art"} onClose={() => setEnlarged(false)} />
      )}
      {picking && (
        <PathPickerDialog
          open
          mode="any"
          title="Choose artwork (JPEG or PNG)"
          initialPath={dir}
          onSelect={(p) => void takeServerImage(p)}
          onClose={() => setPicking(false)}
        />
      )}
    </Dialog>
  );

  return createPortal(dialog, document.body);
}
