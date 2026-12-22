import { useEffect, useState } from "react";
import { Disc3, Tags } from "lucide-react";
import { api } from "../../lib/api";
import { Id3EditorDialog } from "./Id3EditorDialog";

/** Shape returned by GET /api/files/audio-meta. */
export interface AudioMeta {
  title:  string | null;
  artist: string | null;
  album:  string | null;
  albumArtist: string | null;
  genre:  string | null;
  year:   number | null;
  track:  number | null;
  trackOf: number | null;
  container:  string | null;
  codec:      string | null;
  bitrate:    number | null;
  sampleRate: number | null;
  bitsPerSample: number | null;
  channels:   number | null;
  duration:   number | null;
  lossless:   boolean | null;
  hasArt:     boolean;
}

function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * One-line technical summary, e.g. "FLAC · 24-bit · 96 kHz · stereo · 3:34".
 *
 * Fields are dropped rather than shown empty: bit depth is meaningless for a lossy codec,
 * and a nominal bitrate says little about a VBR file, so each appears only when it
 * actually describes the file in hand.
 */
function technicalSummary(m: AudioMeta): string {
  const parts: string[] = [];
  if (m.container)     parts.push(m.container);
  if (m.bitsPerSample) parts.push(`${m.bitsPerSample}-bit`);
  if (m.sampleRate)    parts.push(`${(m.sampleRate / 1000).toFixed(m.sampleRate % 1000 ? 1 : 0)} kHz`);
  if (m.channels)      parts.push(m.channels === 1 ? "mono" : m.channels === 2 ? "stereo" : `${m.channels}ch`);
  if (m.bitrate && !m.lossless) parts.push(`${Math.round(m.bitrate / 1000)} kbps`);
  if (m.duration)      parts.push(formatDuration(m.duration));
  return parts.join(" · ");
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] uppercase tracking-wider text-gray-600">{label}</dt>
      <dd className="text-xs text-gray-300 truncate" title={value}>{value}</dd>
    </div>
  );
}

/**
 * Tags and cover art for an audio file, shown beneath its player.
 *
 * Read-only: editing is the ID3 editor dialog's, opened from "Edit tags…" here or from the
 * Files context menu, which has room for the whole tag and the artwork at a useful size.
 *
 * Renders nothing at all when a non-MP3 has no readable metadata — an empty card under a
 * working player reads as breakage, where absence reads as "this file simply has no tags".
 * An MP3 always gets the panel, because a tagless MP3 is precisely the file someone opens
 * the editor to fix.
 */
export function AudioMetaPanel({ path }: { path: string }) {
  const [meta, setMeta]     = useState<AudioMeta | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState(false);
  const [savedAt, setSavedAt] = useState(0);

  // ID3 frames are an MP3 concept; FLAC and MP4 use different tagging entirely, and the
  // server refuses them rather than remuxing a whole file to change one string.
  const isMp3 = path.toLowerCase().endsWith(".mp3");

  useEffect(() => {
    let cancelled = false;
    setMeta(null);
    setFailed(false);

    void (async () => {
      try {
        const { data, error } = await api.api.files["audio-meta"].get({ query: { path } });
        if (cancelled) return;
        if (error || !data) { setFailed(true); return; }
        setMeta(data as AudioMeta);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();

    // Guards against a slower response for a previous file overwriting a newer one when
    // the user steps quickly through a directory.
    return () => { cancelled = true; };
    // savedAt re-runs this after the editor saved, so the panel shows what is now on disk.
  }, [path, savedAt]);

  if (failed || !meta) return null;

  const hasTags = meta.title || meta.artist || meta.album;
  const summary = technicalSummary(meta);
  // An MP3 with no tags at all still gets the panel — that is exactly the file someone
  // opens the editor to fix.
  if (!hasTags && !summary && !isMp3) return null;

  // savedAt busts the browser cache: the response carries max-age, so after a write the
  // old art would otherwise persist even though the file changed.
  const artUrl = `/api/files/audio-art?path=${encodeURIComponent(path)}${savedAt ? `&v=${savedAt}` : ""}`;

  return (
    <div className="mt-4 flex gap-4 items-start bg-gray-950 border border-gray-800 rounded-xl p-4">
      <div className="w-24 h-24 shrink-0 rounded-lg overflow-hidden bg-gray-900 border border-gray-800 flex items-center justify-center">
        {meta.hasArt
          ? <img src={artUrl} alt={meta.album ? `${meta.album} cover art` : "Cover art"} className="w-full h-full object-cover" />
          : <Disc3 size={28} className="text-gray-700" aria-hidden="true" />}
      </div>

      <div className="min-w-0 flex-1">
        {meta.title && <p className="text-sm text-gray-100 font-medium truncate" title={meta.title}>{meta.title}</p>}
        {meta.artist && <p className="text-xs text-gray-400 truncate" title={meta.artist}>{meta.artist}</p>}
        {meta.album && (
          <p className="text-xs text-gray-500 truncate" title={meta.album}>
            {meta.album}
            {meta.year ? ` · ${meta.year}` : ""}
            {meta.track ? ` · track ${meta.track}${meta.trackOf ? `/${meta.trackOf}` : ""}` : ""}
          </p>
        )}

        {summary && (
          <p className="mt-2 text-[11px] text-gray-600 font-mono truncate" title={summary}>
            {summary}
            {meta.lossless ? " · lossless" : ""}
          </p>
        )}

        {(meta.albumArtist || meta.genre) && (
          <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1">
            {meta.albumArtist && meta.albumArtist !== meta.artist && (
              <Field label="Album artist" value={meta.albumArtist} />
            )}
            {meta.genre && <Field label="Genre" value={meta.genre} />}
          </dl>
        )}

        {isMp3 && (
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="mt-3 inline-flex items-center gap-1.5 text-xs text-gray-400 hover:text-white transition-colors"
          >
            <Tags size={12} aria-hidden="true" />
            Edit tags…
          </button>
        )}
      </div>

      {editing && (
        <Id3EditorDialog
          key={path}
          path={path}
          onClose={() => setEditing(false)}
          onSaved={() => setSavedAt(Date.now())}
        />
      )}
    </div>
  );
}
