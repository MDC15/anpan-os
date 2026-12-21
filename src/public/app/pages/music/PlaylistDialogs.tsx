import { useEffect, useId, useRef, useState } from "react";
import { ListMusic, Plus } from "lucide-react";
import { Dialog } from "../../components/Dialog";
import { useMusicStore } from "../../stores/musicStore";

const INPUT = "w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-amber-500";
const PRIMARY = "px-4 py-2 text-sm bg-amber-500 hover:bg-amber-400 text-black font-semibold rounded-lg transition-colors disabled:opacity-50";
const SECONDARY = "px-4 py-2 text-sm text-gray-400 hover:text-white transition-colors disabled:opacity-50";

function ErrorNote({ error }: { error: string }) {
  return error
    ? <p role="alert" className="text-red-400 text-sm bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">{error}</p>
    : null;
}

/**
 * A name field and a submit button, for creating or renaming a playlist. `onSubmit` answers
 * null on success, or the message to show.
 */
export function PlaylistNameDialog({ open, title, initialName, submitLabel, onSubmit, onClose }: {
  open: boolean;
  title: string;
  initialName: string;
  submitLabel: string;
  onSubmit: (name: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const fieldId = useId();
  /** Which opening of the dialog this is; an answer for an earlier one is not for this one. */
  const opening = useRef(0);

  useEffect(() => {
    if (open) opening.current++;
  }, [open]);
  useEffect(() => {
    if (open) { setName(initialName); setError(""); setBusy(false); }
  }, [open, initialName]);

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) { setError("Enter a name"); return; }
    const mine = opening.current;
    setBusy(true);
    let failure: string | null;
    try {
      failure = await onSubmit(trimmed);
    } catch (err) {
      failure = err instanceof Error ? err.message : "Something went wrong";
    }
    // Closed and opened again while waiting: that dialog is a new one, with its own state.
    if (mine !== opening.current) return;
    setBusy(false);
    if (failure) setError(failure);
    else onClose();
  };

  return (
    <Dialog
      open={open}
      title={title}
      onClose={onClose}
      disableBackdropClose
      footer={<>
        <button type="button" onClick={onClose} disabled={busy} className={SECONDARY}>Cancel</button>
        <button type="submit" form={`${fieldId}-form`} disabled={busy} className={PRIMARY}>{busy ? "Saving…" : submitLabel}</button>
      </>}
      notification={error ? <ErrorNote error={error} /> : undefined}
    >
      <form id={`${fieldId}-form`} onSubmit={e => { e.preventDefault(); void submit(); }} className="space-y-1">
        <label htmlFor={fieldId} className="block text-xs text-gray-400 font-medium">Playlist name</label>
        <input id={fieldId} type="text" value={name} maxLength={100} autoFocus
          onChange={e => setName(e.target.value)} placeholder="My playlist" className={INPUT} />
      </form>
    </Dialog>
  );
}

/** "Save as playlist…": names the current queue and stores it as a playlist. */
export function SaveQueueDialog() {
  const open = useMusicStore(s => s.saveDialogOpen);
  const source = useMusicStore(s => s.source);
  const initial = source?.name ?? "";
  return (
    <PlaylistNameDialog
      open={open}
      title="Save as playlist"
      initialName={initial}
      submitLabel="Save"
      onSubmit={name => useMusicStore.getState().saveQueueAs(name)}
      onClose={() => useMusicStore.getState().closeSaveDialog()}
    />
  );
}

/** "Add to Playlist…": picks one of the saved playlists, or a new one, for the paths waiting. */
export function AddToPlaylistDialog() {
  const paths = useMusicStore(s => s.addToPlaylistPaths);
  const playlists = useMusicStore(s => s.playlists);
  const state = useMusicStore(s => s.playlistsState);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const open = paths !== null;
  /** Which opening of this dialog a request belongs to, as in PlaylistNameDialog. */
  const opening = useRef(0);
  /** The same for the "New playlist" dialog inside it, which opens and closes on its own. */
  const creation = useRef(0);
  useEffect(() => {
    if (open && creating) creation.current++;
  }, [open, creating]);

  useEffect(() => {
    if (!open) return;
    opening.current++;
    setError(""); setBusy(false); setCreating(false);
    void useMusicStore.getState().loadPlaylists();
  }, [open]);

  const close = () => useMusicStore.getState().closeAddToPlaylist();
  const count = paths?.length ?? 0;

  const addTo = async (id: number) => {
    if (!paths) return;
    const mine = opening.current;
    setBusy(true);
    let failure: string | null;
    try {
      failure = await useMusicStore.getState().addToPlaylist(id, paths);
    } catch (err) {
      failure = err instanceof Error ? err.message : "Something went wrong";
    }
    if (mine !== opening.current) return;
    setBusy(false);
    if (failure) setError(failure);
    else close();
  };

  return (
    <>
      <Dialog
        open={open && !creating}
        title={count === 1 ? "Add 1 track to a playlist" : `Add ${count} tracks to a playlist`}
        onClose={close}
        footer={<>
          <button type="button" onClick={() => setCreating(true)} disabled={busy}
            className="mr-auto inline-flex items-center gap-1.5 px-3 py-2 text-sm text-amber-400 hover:text-amber-300 disabled:opacity-50">
            <Plus size={14} aria-hidden="true" /> New playlist…
          </button>
          <button type="button" onClick={close} disabled={busy} className={SECONDARY}>Cancel</button>
        </>}
        notification={error ? <ErrorNote error={error} /> : undefined}
      >
        {state === "loading" && playlists.length === 0 && <p className="text-sm text-gray-500">Loading playlists…</p>}
        {state === "error" && <p className="text-sm text-red-400">Could not load the playlists.</p>}
        {state === "loaded" && playlists.length === 0 && (
          <p className="text-sm text-gray-500">No playlists yet. Create one with “New playlist…”.</p>
        )}
        <ul className="space-y-1">
          {playlists.map(p => (
            <li key={p.id}>
              <button type="button" disabled={busy} onClick={() => void addTo(p.id)}
                className="w-full flex items-center gap-3 px-3 py-2 rounded-lg text-left hover:bg-gray-800 focus-visible:outline-2 focus-visible:outline-amber-500 disabled:opacity-50">
                <ListMusic size={16} className="text-gray-500 shrink-0" aria-hidden="true" />
                <span className="flex-1 min-w-0 truncate text-sm text-gray-200">{p.name}</span>
                <span className="text-xs text-gray-500 tabular-nums">{p.trackCount} {p.trackCount === 1 ? "track" : "tracks"}</span>
              </button>
            </li>
          ))}
        </ul>
      </Dialog>
      <PlaylistNameDialog
        open={open && creating}
        title="New playlist"
        initialName=""
        submitLabel="Create"
        onSubmit={async name => {
          const mine = opening.current;
          const child = creation.current;
          const failure = await useMusicStore.getState().createPlaylist(name, paths ?? []);
          // Only the openings that asked, of both dialogs, may close them; a newer one keeps its
          // selection and its draft.
          if (!failure && mine === opening.current && child === creation.current) useMusicStore.getState().closeAddToPlaylist();
          return failure;
        }}
        onClose={() => setCreating(false)}
      />
    </>
  );
}
