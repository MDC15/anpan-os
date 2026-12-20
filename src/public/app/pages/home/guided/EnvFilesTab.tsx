import { useState } from "react";
import Editor from "@monaco-editor/react";
import { FolderOpen, Loader2, Plus, RotateCw } from "lucide-react";
import { DEFAULT_ENV_FILE, isEnvFileName } from "../../../../../constants/env-file";
import { useMonacoTheme } from "../../../stores/themeStore";

/** One file the switcher offers. */
export interface EnvFileEntry {
  name:     string;
  /**
   * On disk in the stack folder; false for a file named by `env_file:` or added here that
   * is not; null when that is not known (the folder could not be listed).
   */
  exists:   boolean | null;
  /** Services whose `env_file:` names it, in the compose file as it is being edited. */
  services: string[];
  /** Edited here and not deployed yet. */
  dirty:    boolean;
}

interface Props {
  files:    EnvFileEntry[];
  selected: string;
  onSelect: (name: string) => void;
  /** The selected file's content; null while it loads. */
  value:    string | null;
  /** Why the selected file could not be loaded, if it could not. */
  error?:   string;
  /** Read the selected file again, after `error`. */
  onRetry:  () => void;
  /** Why the stack folder's env files could not be listed, if they could not. */
  listError?: string;
  /** List them again, after `listError`. */
  onRetryList: () => void;
  onChange: (v: string) => void;
  /** Add a file by a name {@link isEnvFileName} accepts and that is not listed yet. */
  onAdd:    (name: string) => void;
  /** Open the stack folder in the file manager; absent when it cannot be (no button). */
  onOpenFolder?: () => void;
}

const EDITOR_OPTIONS = {
  minimap:              { enabled: false },
  fontSize:             13,
  lineNumbers:          "on" as const,
  scrollBeyondLastLine: false,
  wordWrap:             "off" as const,
  tabSize:              2,
  insertSpaces:         true,
  renderLineHighlight:  "line" as const,
  padding:              { top: 12, bottom: 12 },
  scrollbar:            { verticalScrollbarSize: 6, horizontalScrollbarSize: 6 },
};

const mono = "font-mono text-gray-400";

/**
 * The stack's env files: a row of pills to pick one, `.env` first, and an editor for it.
 *
 * `.env` is Compose's interpolation file; the others are files services read through
 * `env_file:`, whatever they are called. Edits are kept by the dialog and written by its
 * Save & Deploy, with the compose file, so a refused deploy puts every file back.
 */
export function EnvFilesTab({ files, selected, onSelect, value, error, onRetry, listError, onRetryList, onChange, onAdd, onOpenFolder }: Props) {
  const monacoTheme = useMonacoTheme();
  const [adding, setAdding]     = useState(false);
  const [newName, setNewName]   = useState("");
  const [nameError, setNameError] = useState("");
  const current = files.find(f => f.name === selected);

  /** Add the typed name, with `.env` appended when it was left off. */
  const submitNew = () => {
    const raw  = newName.trim();
    const name = raw === DEFAULT_ENV_FILE || raw.endsWith(".env") ? raw : `${raw}.env`;
    if (!isEnvFileName(name)) {
      setNameError("Use letters, digits, \".\", \"_\" or \"-\", ending in .env");
      return;
    }
    if (files.some(f => f.name === name)) {
      setNameError(`${name} is already listed`);
      return;
    }
    onAdd(name);
    setAdding(false);
    setNewName("");
    setNameError("");
  };

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="px-1 pb-3 space-y-2">
        <div className="flex items-center gap-1 flex-wrap">
          {files.map(f => (
            <button
              key={f.name}
              type="button"
              onClick={() => onSelect(f.name)}
              aria-pressed={f.name === selected}
              title={f.exists === false ? `${f.name} does not exist yet; the next install or deploy creates it` : f.name}
              className={`flex items-center gap-1.5 text-xs font-mono px-3 py-1 rounded-full transition-colors
                ${f.name === selected
                  ? "bg-amber-500 text-black font-medium"
                  : f.exists !== false || f.name === DEFAULT_ENV_FILE
                    ? "text-gray-400 hover:text-gray-200 hover:bg-gray-800"
                    : "text-gray-600 hover:text-gray-300 hover:bg-gray-800"
                }`}
            >
              {f.name}
              {f.exists === false && f.name !== DEFAULT_ENV_FILE && <span className="font-sans opacity-70">(new)</span>}
              {f.dirty && (
                <span
                  className={`w-1.5 h-1.5 rounded-full ${f.name === selected ? "bg-black/70" : "bg-amber-400"}`}
                  aria-label="unsaved edits"
                />
              )}
            </button>
          ))}

          <div className="flex-1" />

          {adding ? (
            <form
              className="flex items-center gap-1"
              onSubmit={e => { e.preventDefault(); submitNew(); }}
            >
              <input
                autoFocus
                value={newName}
                onChange={e => { setNewName(e.target.value); setNameError(""); }}
                onKeyDown={e => {
                  if (e.key !== "Escape") return;
                  // Only the name field closes. Dialog closes on an Escape reaching window;
                  // React's stopPropagation stops the native event at React's root, below it.
                  e.preventDefault();
                  e.stopPropagation();
                  setAdding(false);
                  setNameError("");
                }}
                placeholder="name.env"
                aria-label="New env file name"
                aria-invalid={nameError !== ""}
                className="w-36 bg-gray-800 border border-gray-700 rounded-lg px-2 py-1 text-xs text-white font-mono placeholder-gray-600 focus:outline-none focus:border-amber-500 aria-invalid:border-red-500/70"
              />
              <button type="submit" className="text-xs px-2 py-1 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-300 hover:text-white transition-colors">
                Add
              </button>
              <button
                type="button"
                onClick={() => { setAdding(false); setNameError(""); }}
                className="text-xs px-2 py-1 text-gray-500 hover:text-gray-300 transition-colors"
              >
                Cancel
              </button>
            </form>
          ) : (
            <button
              type="button"
              onClick={() => setAdding(true)}
              className="flex items-center gap-1 text-xs px-2 py-1 rounded-lg text-gray-500 hover:text-gray-200 hover:bg-gray-800 transition-colors"
            >
              <Plus size={12} /> New file
            </button>
          )}
          {onOpenFolder && (
            <button
              type="button"
              onClick={onOpenFolder}
              title="Open the stack folder in Files, to rename or delete env files"
              className="flex items-center gap-1 text-xs px-2 py-1 rounded-lg text-gray-500 hover:text-gray-200 hover:bg-gray-800 transition-colors"
            >
              <FolderOpen size={12} /> Open in Files
            </button>
          )}
        </div>
        {nameError && <p className="text-xs text-red-400">{nameError}</p>}
        {listError && (
          <p className="flex items-center gap-2 text-xs text-red-400">
            <span>Could not list the stack's env files: {listError}</span>
            <button
              type="button"
              onClick={onRetryList}
              className="flex items-center gap-1 px-2 py-0.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-300 hover:text-white transition-colors"
            >
              <RotateCw size={11} /> Retry
            </button>
          </p>
        )}

        <p className="text-xs text-gray-500 leading-relaxed">
          {selected === DEFAULT_ENV_FILE ? (
            <>
              This <span className={mono}>.env</span> file is used by Docker Compose for variable substitution in{" "}
              <span className={mono}>docker-compose.yml</span> (<span className={mono}>{"${VAR}"}</span>).
              It is separate from container environment variables set in each service.
            </>
          ) : current && current.services.length > 0 ? (
            <>
              Read by {current.services.length === 1 ? "the service" : "the services"}{" "}
              {current.services.map((s, i) => (
                <span key={s}>{i > 0 && ", "}<span className={mono}>{s}</span></span>
              ))}{" "}
              through <span className={mono}>env_file:</span>. Its variables go into the container environment,
              not into <span className={mono}>{"${VAR}"}</span> substitution.
            </>
          ) : (
            <>
              No service lists <span className={mono}>{selected}</span> under{" "}
              <span className={mono}>env_file:</span> in <span className={mono}>docker-compose.yml</span> yet;
              Compose reads it only once one does.
            </>
          )}
        </p>
      </div>

      <div className="flex-1 min-h-0 rounded-lg overflow-hidden border border-gray-700">
        {error ? (
          <div className="h-full bg-(--editor-bg) flex flex-col items-center justify-center gap-3 px-6 text-center text-red-400 text-sm">
            <span>{error}</span>
            <button
              type="button"
              onClick={onRetry}
              className="flex items-center gap-1.5 text-xs px-3 py-1 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-300 hover:text-white transition-colors"
            >
              <RotateCw size={12} /> Retry
            </button>
          </div>
        ) : value === null ? (
          <div className="h-full bg-(--editor-bg) flex items-center justify-center text-gray-600 text-sm">
            <Loader2 size={14} className="animate-spin mr-2" /> Loading {selected}…
          </div>
        ) : (
          <Editor
            // A fresh editor, and with it a fresh model, per file; unmounting disposes it.
            // No `path`: the library keeps a model per path and never disposes the ones not
            // shown, so `app.env` of one stack would come back in another stack's dialog.
            key={selected}
            height="100%"
            defaultLanguage="ini"
            theme={monacoTheme}
            value={value}
            onChange={val => onChange(val ?? "")}
            loading={
              <div className="h-full bg-(--editor-bg) flex items-center justify-center text-gray-600 text-sm">
                Loading editor…
              </div>
            }
            options={EDITOR_OPTIONS}
          />
        )}
      </div>
    </div>
  );
}
