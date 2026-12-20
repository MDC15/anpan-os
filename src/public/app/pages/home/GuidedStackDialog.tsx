import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Editor from "@monaco-editor/react";
import { FileCode, FileText, Loader2, Wand2 } from "lucide-react";
import { Dialog } from "../../components/Dialog";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { api } from "../../lib/api";
import { useToastStore } from "../../stores/toastStore";
import { useMonacoTheme } from "../../stores/themeStore";
import { useFileStore } from "../../stores/fileStore";
import { useRouter } from "../../router";
import { useJobsStore, runningJobFor, readStartAnswer, type JobSummary } from "../../stores/jobsStore";
import type { InstallMeta } from "../../stores/appStoreStore";
import { JobView } from "../../components/JobView";
import type { Stack } from "./types";
import { AppConfigTab }   from "./guided/AppConfigTab";
import { EnvFilesTab, type EnvFileEntry } from "./guided/EnvFilesTab";
import { ServiceTab }     from "./guided/ServiceTab";
import { StackConfigTab } from "./guided/StackConfigTab";
import { parseComposeDoc, parseService, parseStackConfig } from "./guided/composeUtils";
import { applyFormChanges, type FormSnapshot } from "./guided/composePatch";
import type { AppConfigState, OpenMode, ServiceForm, StackConfig } from "./guided/types";
import { parse as parseYaml } from "yaml";
import { DEFAULT_ENV_FILE, envFileRefs, sortEnvFiles } from "../../../../constants/env-file";

/** What Docker Compose accepts as a project name; the server applies the same rule. */
const NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

function toSlug(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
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

const DEFAULT_YAML = `services:
  app:
    image: nginx:latest
    ports:
      - "8080:80"
    restart: unless-stopped
`;

function initForms(yaml: string, projectName = ""): FormSnapshot {
  try {
    const doc   = parseComposeDoc(yaml);
    const names = Object.keys(doc.services ?? {});
    const cfg   = parseStackConfig(doc);
    if (!cfg.name && projectName) cfg.name = projectName;
    return {
      serviceNames: names,
      serviceForms: Object.fromEntries(names.map(n => [n, parseService(doc.services[n])])),
      stackConfig:  cfg,
    };
  } catch {
    return {
      serviceNames: [] as string[],
      serviceForms: {} as Record<string, ServiceForm>,
      stackConfig:  { name: projectName, networks: [], volumes: [] } as StackConfig,
    };
  }
}

/**
 * Build the initial AppConfigState: from an existing stack's metadata, from an App Store
 * app's x-casaos metadata, or defaults for a new stack.
 */
function initAppConfig(stack: Stack | null, initial?: InstallMeta): AppConfigState {
  const m = stack?.meta ?? initial;
  return {
    title:     m?.title     ?? "",
    tagline:   m?.tagline   ?? "",
    icon:      m?.icon      ?? "",
    scheme:    m?.scheme    ?? "http",
    portMap:   m?.portMap   ?? "",
    indexPath: m?.indexPath ?? "/",
    address:   stack?.meta?.address ?? "",
    hostLinks: stack?.meta?.hostLinks?.map(r => ({ ...r })) ?? [],
    note:      m?.note      ?? "",
    openMode:  (stack?.meta?.openMode as OpenMode | undefined) ?? "new-page",
  };
}

/** `record` without `key`; the same object when it has none. */
function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const { [key]: _gone, ...rest } = record;
  return rest;
}

/** The env files other than .env edited in the dialog, as a deploy sends them; undefined for none. */
function touchedEnvFiles(files: Record<string, { content: string; touched: boolean }>): Record<string, string> | undefined {
  const touched = Object.entries(files).filter(([, f]) => f.touched);
  return touched.length > 0 ? Object.fromEntries(touched.map(([name, f]) => [name, f.content])) : undefined;
}

type TabId = "app-config" | "stack-config" | "env-file" | "yaml" | "action-log" | "install-log" | string;

// ─── Outer wrapper ────────────────────────────────────────────────────────────

/**
 * Outer guard — returns null when closed or in edit mode without a stack.
 * Forces a full remount via `key` when the target changes so all draft
 * state is reset cleanly between different stacks or App Store installs.
 */
export function GuidedStackDialog({ mode, stack, open, onClose, onDone, initialContent, initialMeta, initialAppId }: {
  mode:             "create" | "edit";
  stack?:           Stack | null;
  open:             boolean;
  /**
   * Close the dialog. Called after a successful install or deploy only when no edit is left
   * unsent, and on Cancel only once the user has agreed to discard any such edits.
   */
  onClose:          () => void;
  /**
   * The stack changed on the server: refresh what shows it. Must not close or unmount the
   * dialog. It is also called when edits made while the job ran are still unsent, and the
   * dialog then stays open with them (after an install, as the new stack's editor, which
   * deploys them there); closing is `onClose`'s job alone.
   */
  onDone:           () => void;
  /** Pre-fill the YAML editor with this content when creating a new stack (e.g. from App Store). */
  initialContent?:  string;
  /** Pre-fill App Config with this metadata when creating (from the App Store's x-casaos). */
  initialMeta?:     InstallMeta;
  /** Unique key for the app being installed; forces remount between different App Store installs. */
  initialAppId?:    string;
}) {
  if (!open) return null;
  if (mode === "edit" && !stack) return null;
  return (
    <GuidedStackDialogInner
      key={mode === "edit" ? stack!.name : (initialAppId ?? "new")}
      mode={mode}
      stack={stack ?? null}
      onClose={onClose}
      onDone={onDone}
      initialContent={initialContent}
      initialMeta={initialMeta}
    />
  );
}

// ─── Inner component ──────────────────────────────────────────────────────────

function GuidedStackDialogInner({ mode, stack, onClose, onDone, initialContent, initialMeta }: {
  mode:             "create" | "edit";
  stack:            Stack | null;
  onClose:          () => void;
  onDone:           () => void;
  initialContent?:  string;
  initialMeta?:     InstallMeta;
}) {
  const monacoTheme = useMonacoTheme();
  // The stack this dialog's install created, once it is done. Edits made while the install
  // ran are only in this dialog, so it stays open as that stack's editor: Deploy sends them.
  const [installed, setInstalled] = useState<string | null>(null);
  const isEdit     = mode === "edit" || installed !== null;
  /** The stack a deploy targets: the one being edited, or the one this dialog installed. */
  const target     = mode === "edit" ? stack?.name ?? null : installed;
  const startYaml  = mode === "edit" ? "" : (initialContent ?? DEFAULT_YAML);
  const init       = mode === "edit" ? initForms("", stack?.name ?? "") : initForms(startYaml);

  const [loading,              setLoading]              = useState(mode === "edit");
  const [yamlContent,          setYamlContent]          = useState(startYaml);
  const [envContent,           setEnvContent]           = useState("");
  const [envTouched,           setEnvTouched]           = useState(false);
  // Whether `.env` is known: read, or found missing. Editing a stack, it is not until the
  // read answers, and while it is not there is no editor for it and a deploy leaves the
  // file alone: shown empty, it would be saved empty over the real one.
  const [envLoaded,            setEnvLoaded]            = useState(mode !== "edit");
  // Why `.env` could not be read, when it could not.
  const [envLoadError,         setEnvLoadError]         = useState("");
  // Env files other than .env. `extraEnv` holds those loaded or edited here, `touched`
  // marking the ones a deploy must write; `serverEnvFiles` those known to exist on the
  // server (listed, or read); `addedEnv` those added with "New file".
  const [extraEnv,             setExtraEnv]             = useState<Record<string, { content: string; touched: boolean }>>({});
  const [extraEnvErrors,       setExtraEnvErrors]       = useState<Record<string, string>>({});
  const [serverEnvFiles,       setServerEnvFiles]       = useState<string[]>([]);
  const [addedEnv,             setAddedEnv]             = useState<string[]>([]);
  // Why the stack folder could not be listed: not the same as a folder with no env files.
  const [envListError,         setEnvListError]         = useState("");
  // The stack folder, when the file manager may open it.
  const [envFolder,            setEnvFolder]            = useState<string | null>(null);
  const [pickedEnv,            setPickedEnv]            = useState(DEFAULT_ENV_FILE);
  const [serviceNames,         setServiceNames]         = useState<string[]>(init.serviceNames);
  const [serviceForms,         setServiceForms]         = useState<Record<string, ServiceForm>>(init.serviceForms);
  const [stackConfig,          setStackConfig]          = useState<StackConfig>(init.stackConfig);
  const [stackNameDirty,       setStackNameDirty]       = useState(false);
  const [appConfig,            setAppConfig]            = useState<AppConfigState>(() => initAppConfig(stack, initialMeta));
  const [activeTab,            setActiveTab]            = useState<TabId>("app-config");
  const [parseErrors,          setParseErrors]          = useState<string[]>([]);
  // `starting`: a request is on its way. The work itself is a server job, `jobId`, which
  // carries on if this dialog closes; reopening the stack's editor shows it again.
  const [starting,             setStarting]             = useState(false);
  const [jobId,                setJobId]                = useState<string | null>(
    () => (stack ? runningJobFor(useJobsStore.getState().jobs, stack.name)?.id ?? null : null),
  );
  const [installLog,           setInstallLog]           = useState<string | null>(null);
  const [installLogBusy,       setInstallLogBusy]       = useState(false);
  const [error,                setError]                = useState("");
  // Track whether anything beyond App Config has been modified (yaml, services, env, stack config)
  const [nonAppConfigTouched,  setNonAppConfigTouched]  = useState(false);
  // App Config edits, which the flag above leaves out. Only Open in Files asks about them:
  // the Save button still picks a settings-only save from that flag alone.
  const [appConfigTouched,     setAppConfigTouched]     = useState(false);

  const jobRunning = useJobsStore(s => (jobId ? s.jobs[jobId]?.status === "running" : false));
  /** The job this dialog's own request started; other jobs it shows are someone else's. */
  const ownJobRef = useRef<string | null>(null);

  // The draft as it stands, and as it was when the own job was started. Editing stays open
  // while a job runs, so a draft changed since then holds work the job did not apply, and
  // the job's end must not close the dialog over it. The sent draft is taken when the
  // request is made, from the YAML it sends: read once the answer is back, it would count
  // an edit made while the request was under way as sent. `.env` counts only once edited:
  // read late (a retry after a failed read, while a job sent without it runs), it is no
  // work of the user's, and must not keep the dialog open as unsent.
  const draftOf = (yaml: string) =>
    JSON.stringify([yaml, envTouched ? envContent : null, touchedEnvFiles(extraEnv), serviceNames, serviceForms, stackConfig, appConfig]);
  const draft = useMemo(
    () => draftOf(yamlContent),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [yamlContent, envContent, envTouched, extraEnv, serviceNames, serviceForms, stackConfig, appConfig],
  );
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const sentDraftRef = useRef<string | null>(null);
  // The env files other than .env the own job was sent, to tell which edits it applied.
  const sentEnvFilesRef = useRef<Record<string, string> | null>(null);
  // Set when the own job finished without the edits made meanwhile. From then on the
  // dialog holds work that is on the server only once a job applies all of it, and that
  // job closes the dialog. Until then closing asks first: a later deploy that fails, is
  // cancelled, or is still running when the dialog closes would otherwise lose them.
  const [unsent,       setUnsent]       = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);

  // Reopened while this stack's job still runs: show its log first.
  useEffect(() => {
    if (jobId) setActiveTab("action-log");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const busy = starting || jobRunning;
  // The forms as last read from (or written to) the YAML. Writing back diffs
  // the current forms against this, so only fields the user changed are
  // touched and everything else in the file is left as it is.
  const formsBaseRef = useRef<FormSnapshot>(init);

  // Closing is always allowed: an install or deploy runs on the server and continues.
  // Edits a finished job left unapplied are asked about first.
  const handleClose = useCallback(() => {
    if (starting) return;
    if (unsent) setConfirmClose(true);
    else onClose();
  }, [starting, unsent, onClose]);

  // Open in Files leaves the dialog too: the same question when edits would be lost, and
  // also for edits never sent at all, as a button in the tab is easier to press unawares.
  const { navigate } = useRouter();
  const [confirmFiles, setConfirmFiles] = useState(false);
  const openInFiles = () => {
    if (starting || !envFolder) return;
    if (unsent || nonAppConfigTouched || appConfigTouched) setConfirmFiles(true);
    else goToFiles();
  };
  const goToFiles = () => {
    if (!envFolder) return;
    const files = useFileStore.getState();
    // `.env` is a dotfile, which Files hides unless asked to show them.
    if (!files.showHidden) files.toggleShowHidden();
    files.setPendingPath(envFolder);
    onClose();
    navigate("/files");
  };

  /**
   * List the stack folder's env files (edit mode). A failure is kept apart from an empty
   * folder, so the tab says so and offers a retry rather than showing files as missing.
   */
  const loadEnvList = useCallback(async () => {
    if (mode !== "edit" || !stack) return;
    setEnvListError("");
    try {
      const { data, error: err } = await api.api.compose.stacks({ name: stack.name }).envfiles.get();
      if (err) {
        setEnvListError((err.value as { error?: string } | null)?.error ?? `HTTP ${err.status}`);
        return;
      }
      const listed = data as { files?: string[]; dir?: string; browsable?: boolean };
      // Merged: a file read since the dialog opened is known to exist whatever a retry lists.
      setServerEnvFiles(prev => [...new Set([...(listed.files ?? []), ...prev])]);
      setEnvFolder(listed.browsable === true && listed.dir ? listed.dir : null);
    } catch (e) {
      setEnvListError(e instanceof Error ? e.message : String(e));
    }
  }, [mode, stack]);

  /**
   * Read the stack's `.env` (edit mode). A 404 is a stack with no `.env` yet, offered empty;
   * any other failure is kept, so the tab shows it with a retry instead of an editor.
   */
  const loadDotEnv = useCallback(async () => {
    if (mode !== "edit" || !stack) return;
    setEnvLoadError("");
    try {
      const { data, error: err } = await api.api.compose.stacks({ name: stack.name }).envfile.get();
      const content = (data as { content?: string } | null)?.content;
      // Widened: the route's own type does not list the 404 it sets for a missing file.
      const status: number | undefined = err?.status;
      if (content !== undefined || status === 404) {
        if (content !== undefined) setEnvContent(content);
        setEnvLoaded(true);
        return;
      }
      setEnvLoadError((err?.value as { error?: string } | null)?.error ?? `Could not read ${DEFAULT_ENV_FILE}`);
    } catch {
      // The request or its body failed (network, a reply that is not JSON).
      setEnvLoadError(`Could not read ${DEFAULT_ENV_FILE}`);
    }
  }, [mode, stack]);

  // Edit mode: load existing YAML + env file on mount. Not after this dialog's own install:
  // the draft it holds is the point, and loading would replace it.
  useEffect(() => {
    if (mode !== "edit" || !stack) return;
    void (async () => {
      try {
        const { data: fileData, error: fileErr } =
          await api.api.compose.stacks({ name: stack.name }).file.get();
        if (fileErr) {
          setError((fileErr.value as { error?: string })?.error ?? "Failed to load compose file");
          setLoading(false);
          return;
        }
        const yaml = fileData as unknown as string;
        setYamlContent(yaml);

        try {
          // On a parse error this is the same empty state the dialog started with
          const loaded = initForms(yaml, stack?.name ?? "");
          setServiceNames(loaded.serviceNames);
          setServiceForms(loaded.serviceForms);
          setStackConfig(loaded.stackConfig);
          formsBaseRef.current = loaded;
        } catch { /* ignore parse errors on load */ }

        await loadDotEnv();

        // The other env files are only listed here; each is read when it is first opened.
        await loadEnvList();

        // Reset dirty flag — nothing has changed yet
        setNonAppConfigTouched(false);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to load stack data");
      } finally {
        setLoading(false);
      }
    })();
  }, [mode, stack, loadEnvList, loadDotEnv]);

  // ── Env files ─────────────────────────────────────────────────────────────

  /**
   * The files the Env Files tab offers: `.env`, those on the server, then those named by
   * `env_file:` in the compose file being edited or added here, which do not exist yet.
   */
  const envFileEntries = useMemo((): EnvFileEntry[] => {
    let refs = new Map<string, string[]>();
    try { refs = envFileRefs(parseYaml(yamlContent)); } catch { /* YAML mid-edit: nothing named */ }
    const existing = new Set(serverEnvFiles);
    const entry = (name: string): EnvFileEntry => ({
      name,
      // Unknown when the folder could not be listed and the file has not been read yet.
      exists: existing.has(name) ? true : envListError && !extraEnv[name] ? null : false,
      services: refs.get(name) ?? [],
      dirty: name === DEFAULT_ENV_FILE ? envTouched : extraEnv[name]?.touched ?? false,
    });
    const others = [...serverEnvFiles, ...refs.keys(), ...Object.keys(extraEnv), ...addedEnv].filter(n => n !== DEFAULT_ENV_FILE);
    const sorted = sortEnvFiles(others);
    return [
      entry(DEFAULT_ENV_FILE),
      ...sorted.filter(n => existing.has(n)).map(entry),
      ...sorted.filter(n => !existing.has(n)).map(entry),
    ];
  }, [yamlContent, serverEnvFiles, extraEnv, addedEnv, envTouched, envListError]);
  // The file picked, while it is still offered: one named only by an `env_file:` line that
  // has since been deleted from the YAML falls back to .env rather than staying open unlisted.
  const selectedEnv = envFileEntries.some(e => e.name === pickedEnv) ? pickedEnv : DEFAULT_ENV_FILE;

  // An env file other than .env is read the first time it is opened, whether or not the
  // listing showed it: the listing is a moment's view (or failed), and a file it did not
  // show may exist. Until the read answers there is no editor, so an empty one is never
  // offered, and saved, over a file that exists. Not after this dialog's own install: it
  // wrote them from what is held here, and any other is new in the folder it made.
  useEffect(() => {
    if (mode !== "edit" || !stack) return;
    const name = selectedEnv;
    if (name === DEFAULT_ENV_FILE || extraEnv[name] || extraEnvErrors[name]) return;
    let cancelled = false;
    void (async () => {
      let failure: string;
      try {
        const { data, error: err } = await api.api.compose.stacks({ name: stack.name }).envfiles({ file: name }).get();
        if (cancelled) return;
        const content = (data as { content?: string } | null)?.content;
        if (content !== undefined) {
          setServerEnvFiles(prev => (prev.includes(name) ? prev : [...prev, name]));
          // An edit made while it loaded is kept: the file is set only if still unseen.
          setExtraEnv(prev => (prev[name] ? prev : { ...prev, [name]: { content, touched: false } }));
          setExtraEnvErrors(prev => without(prev, name));
          return;
        }
        // Widened: the route's own type does not list the 404 it sets for a missing file.
        const status: number | undefined = err?.status;
        if (status === 404) {
          // Known not to exist: an empty new file, written by a deploy once edited, or at
          // once if it was added with "New file" (as in create mode).
          const added = addedEnv.includes(name);
          setExtraEnv(prev => (prev[name] ? prev : { ...prev, [name]: { content: "", touched: added } }));
          if (added) setNonAppConfigTouched(true);
          return;
        }
        failure = (err?.value as { error?: string } | null)?.error ?? `Could not read ${name}`;
      } catch {
        // The request or its body failed (network, a reply that is not JSON).
        if (cancelled) return;
        failure = `Could not read ${name}`;
      }
      setExtraEnvErrors(prev => ({ ...prev, [name]: failure }));
    })();
    return () => { cancelled = true; };
  }, [mode, stack, selectedEnv, extraEnv, extraEnvErrors, addedEnv]);

  /**
   * Read the selected file again after a failure. For a file other than .env, clearing the
   * error is what starts it.
   */
  const retryEnvRead = () => {
    if (selectedEnv === DEFAULT_ENV_FILE) void loadDotEnv();
    else setExtraEnvErrors(prev => without(prev, selectedEnv));
  };

  /** An edit in the Env Files tab, to whichever file is selected. */
  const handleEnvChange = (v: string) => {
    if (selectedEnv === DEFAULT_ENV_FILE) {
      // No editor is shown for an unread .env; this only makes sure.
      if (!envLoaded) return;
      setEnvContent(v);
      setEnvTouched(true);
    } else {
      const name = selectedEnv;
      setExtraEnv(prev => ({ ...prev, [name]: { content: v, touched: true } }));
    }
    if (isEdit) setNonAppConfigTouched(true);
  };

  /**
   * A file added with "New file": created empty by the next install or deploy. Editing a
   * stack, it is read first all the same (see above), as it may exist unlisted: then it
   * opens with its content rather than an empty file that would replace it.
   */
  const handleEnvAdd = (name: string) => {
    setAddedEnv(prev => (prev.includes(name) ? prev : [...prev, name]));
    if (mode !== "edit") {
      setExtraEnv(prev => ({ ...prev, [name]: { content: "", touched: true } }));
      if (isEdit) setNonAppConfigTouched(true);
    }
    setPickedEnv(name);
  };

  /** What the selected file's editor shows: null until a file of the stack being edited is read. */
  const selectedEnvValue = selectedEnv === DEFAULT_ENV_FILE
    ? (envLoaded ? envContent : null)
    : extraEnv[selectedEnv]?.content ?? (mode === "edit" ? null : "");

  // ── Sync helpers ──────────────────────────────────────────────────────────

  const handleParseToForms = () => {
    try {
      const doc    = parseComposeDoc(yamlContent);
      const names  = Object.keys(doc.services ?? {});
      const parsed: FormSnapshot = {
        serviceNames: names,
        serviceForms: Object.fromEntries(names.map(n => [n, parseService(doc.services[n])])),
        stackConfig:  parseStackConfig(doc),
      };
      setServiceNames(parsed.serviceNames);
      setServiceForms(parsed.serviceForms);
      setStackConfig(parsed.stackConfig);
      formsBaseRef.current = parsed;
      setParseErrors([]);
      if (isEdit) setNonAppConfigTouched(true);
      if (names[0]) setActiveTab(names[0]);
    } catch (e) {
      setParseErrors([e instanceof Error ? e.message : "Invalid YAML"]);
    }
  };

  /**
   * Patch the current form edits into the YAML text in place and make the
   * result the new base. Throws when the YAML does not parse.
   */
  const writeFormsToYaml = (): string => {
    const now: FormSnapshot = { serviceNames, serviceForms, stackConfig };
    const yaml = applyFormChanges(yamlContent, formsBaseRef.current, now);
    formsBaseRef.current = now;
    setYamlContent(yaml);
    return yaml;
  };

  const handleFormsToYaml = () => {
    try {
      writeFormsToYaml();
      setActiveTab("yaml");
    } catch (e) {
      setParseErrors([e instanceof Error ? e.message : "Failed to apply forms to YAML"]);
    }
  };

  /**
   * Write the forms into the YAML and return it, or null when the forms cannot be written
   * (an unbalanced quote in a command, say). The error is shown and the caller must stop:
   * falling back to the YAML as it was would deploy without the user's form edits, and say
   * nothing about it.
   */
  const syncYaml = (): string | null => {
    if (serviceNames.length === 0) return yamlContent;
    try {
      return writeFormsToYaml();
    } catch (e) {
      setParseErrors([e instanceof Error ? e.message : "Failed to apply forms to YAML"]);
      return null;
    }
  };

  // ── App config change with soft-binding ──────────────────────────────────

  const handleAppConfigChange = (v: AppConfigState) => {
    setAppConfig(v);
    setAppConfigTouched(true);
    if (!isEdit && !stackNameDirty) {
      setStackConfig(prev => ({ ...prev, name: toSlug(v.title) }));
    }
  };

  /** The tile metadata, sent with the install or deploy so it is saved before the first start. */
  const appMeta = () => ({
    title:     appConfig.title     || undefined,
    tagline:   appConfig.tagline   || undefined,
    icon:      appConfig.icon      || undefined,
    scheme:    appConfig.scheme    || undefined,
    portMap:   appConfig.portMap   || undefined,
    indexPath: appConfig.indexPath || undefined,
    address:   appConfig.address   || undefined,
    // Always sent, so removing the last row clears them. Rows left wholly blank are
    // unfinished additions, not something to refuse the save over.
    hostLinks: appConfig.hostLinks
      .map(r => ({ host: r.host.trim(), url: r.url.trim() }))
      .filter(r => r.host || r.url),
    note:      appConfig.note      || undefined,
    openMode:  appConfig.openMode  || undefined,
  });

  /**
   * Show a started job, or the job already working on this stack, or the refusal.
   * `sentDraft` is the draft the request sent, and `envFiles` what it sent of the env files
   * other than .env.
   */
  const takeAnswer = (data: unknown, err: unknown, sentDraft: string, envFiles: Record<string, string> | undefined) => {
    const answer = readStartAnswer(data, err);
    if (answer.job) {
      ownJobRef.current = answer.started ? answer.job.id : null;
      sentDraftRef.current = answer.started ? sentDraft : null;
      sentEnvFilesRef.current = answer.started ? envFiles ?? {} : null;
      setJobId(answer.job.id);
      setActiveTab("action-log");
    }
    if (answer.error) setError(answer.error);
  };

  /**
   * A job ended. Only the job this dialog's own Install or Deploy started closes it on
   * success. A job that was already running, or that blocked the request, says nothing
   * about this draft: the dialog stays open so it can be sent again.
   */
  const onJobFinished = (job: JobSummary) => {
    if (job.id !== ownJobRef.current) {
      if (job.status === "done") setError(`"${job.title}" has finished. Your changes have not been applied yet: ${isEdit ? "deploy" : "install"} again to apply them.`);
      return;
    }
    if (job.status !== "done") return;
    // The env files it wrote are on the server now. Their marks are cleared where the file
    // still holds what was sent; one edited again while the job ran keeps its mark.
    const sentEnv = sentEnvFilesRef.current;
    if (sentEnv) {
      setExtraEnv(prev => {
        const next = { ...prev };
        for (const [name, content] of Object.entries(sentEnv)) {
          const f = next[name];
          if (f?.touched && f.content === content) next[name] = { content, touched: false };
        }
        return next;
      });
      setServerEnvFiles(prev => [...new Set([...prev, ...Object.keys(sentEnv)])]);
    }
    useToastStore.getState().push(isEdit ? "Stack updated and deployed" : "Stack installed", "success");
    onDone();
    if (draftRef.current !== sentDraftRef.current) {
      // The edits are in this dialog only (the stack's editor reads the files on the
      // server), so it stays open with them, and after an install it becomes the new
      // stack's editor: Deploy sends them there.
      if (!isEdit && job.stack) {
        const name = job.stack;
        setInstalled(name);
        setStackConfig(prev => ({ ...prev, name }));
        setNonAppConfigTouched(true);
      }
      setUnsent(true);
      setError(isEdit
        ? "Deployed. The edits you made while it ran are not applied yet: deploy again to apply them."
        : "Installed. The edits you made while it ran are still here and not applied yet: Deploy to apply them to the new stack.");
      return;
    }
    onClose();
  };

  // Watched here, not through JobView: that is mounted only while the action-log tab is
  // open, so a job that ended while the user was on another tab went unnoticed (and was
  // reported again on each return to the tab). This runs once per job, whatever the tab.
  const shownJob = useJobsStore(s => (jobId ? s.jobs[jobId] : undefined));
  const settledRef = useRef<string | null>(null);
  const onJobFinishedRef = useRef(onJobFinished);
  onJobFinishedRef.current = onJobFinished;
  useEffect(() => {
    if (!shownJob || shownJob.status === "running" || settledRef.current === shownJob.id) return;
    settledRef.current = shownJob.id;
    onJobFinishedRef.current(shownJob);
  }, [shownJob]);

  // ── Create action ─────────────────────────────────────────────────────────

  const handleCreate = async () => {
    setError("");
    setParseErrors([]);

    const name = stackConfig.name.trim();
    if (!name || !NAME_RE.test(name)) {
      setError("Stack Name is required: lowercase letters, numbers, dashes or underscores, starting with a letter or number.");
      return;
    }

    const yaml = syncYaml();
    if (yaml === null) return;
    if (!yaml.trim()) { setError("Compose content cannot be empty."); return; }

    setStarting(true);
    try {
      // One request: the server writes the compose file, .env and tile settings, then deploys.
      const envFiles = touchedEnvFiles(extraEnv);
      const sentDraft = draftOf(yaml);
      const { data, error: err } = await api.api.compose.stacks.post({
        name,
        content: yaml,
        env:     envContent.trim() ? envContent : undefined,
        envFiles,
        meta:    appMeta(),
      });
      takeAnswer(data, err, sentDraft, envFiles);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  // ── Save-only action (edit mode, only App Config changed) ────────────────

  const handleSaveOnly = async () => {
    setError("");
    setStarting(true);
    try {
      // A refused save (a bad host link, say) must stay open with the reason, not report success.
      const { error: err } = await api.api.docker.stacks({ name: target! }).patch(appMeta());
      if (err) {
        setError((err.value as { error?: string } | null)?.error ?? "Saving the settings failed");
        return;
      }
      useToastStore.getState().push("Settings saved", "success");
      onDone();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  // ── Deploy action (edit mode) ─────────────────────────────────────────────

  const handleDeploy = async () => {
    if (!yamlContent.trim()) { setError("Compose content cannot be empty."); return; }
    setError("");
    setParseErrors([]);

    const yaml = syncYaml();
    if (yaml === null) return;
    setStarting(true);
    try {
      // Only the files edited here; the others stay as they are on the server.
      const envFiles = touchedEnvFiles(extraEnv);
      const sentDraft = draftOf(yaml);
      const { data, error: err } = await api.api.compose.stacks({ name: target! }).file.put({
        content: yaml,
        // Omitted keeps the stack's current .env on the server, as it must when it was
        // never read here.
        env:     envTouched && envLoaded ? envContent : undefined,
        envFiles,
        meta:    appMeta(),
      });
      takeAnswer(data, err, sentDraft, envFiles);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  // ── UI ────────────────────────────────────────────────────────────────────

  const title = mode === "edit"
    ? `Edit (Guided) — ${stack!.meta?.title ?? stack!.name}`
    : installed !== null ? `Edit (Guided) — ${appConfig.title || installed}` : "New Stack";

  const staticTabs: Array<{ id: TabId; label: string; icon: React.ReactNode }> = [
    { id: "app-config",   label: "App Config",   icon: <Wand2 size={12} /> },
    { id: "stack-config", label: "Stack Config", icon: <FileCode size={12} /> },
    { id: "env-file",     label: "Env Files",    icon: <FileText size={12} /> },
    { id: "yaml",         label: "YAML",         icon: <FileCode size={12} /> },
  ];

  const errorNotif = (error || parseErrors.length > 0) ? (
    <p className="text-red-400 text-sm bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2 whitespace-pre-wrap">
      {error || parseErrors.join("\n")}
    </p>
  ) : undefined;

  const footer = (
    <div className="flex items-center gap-2 w-full">
      <button
        type="button"
        onClick={handleParseToForms}
        disabled={busy || loading}
        className="px-3 py-2 text-xs bg-gray-800 hover:bg-gray-700 text-gray-300 hover:text-white rounded-lg transition-colors disabled:opacity-40"
      >
        Parse YAML → Forms
      </button>
      <button
        type="button"
        onClick={handleFormsToYaml}
        disabled={busy || loading || serviceNames.length === 0}
        className="px-3 py-2 text-xs bg-gray-800 hover:bg-gray-700 text-gray-300 hover:text-white rounded-lg transition-colors disabled:opacity-40"
      >
        Forms → Apply to YAML
      </button>

      <div className="flex-1" />

      <button
        type="button"
        onClick={handleClose}
        disabled={busy}
        className="px-4 py-2 text-sm text-gray-400 hover:text-white transition-colors"
      >
        Cancel
      </button>
      <button
        type="button"
        onClick={() => void (isEdit
          ? (nonAppConfigTouched ? handleDeploy() : handleSaveOnly())
          : handleCreate()
        )}
        disabled={busy || loading || (!isEdit && !stackConfig.name)}
        className="px-4 py-2 text-sm bg-amber-500 hover:bg-amber-400 text-black font-semibold rounded-lg transition-colors disabled:opacity-50"
      >
        {busy
          ? <><Loader2 size={13} className="inline animate-spin mr-1" />{isEdit ? (nonAppConfigTouched ? "Deploying…" : "Saving…") : "Installing…"}</>
          : isEdit ? (nonAppConfigTouched ? "Save & Deploy" : "Save") : "Install"
        }
      </button>
    </div>
  );

  if (loading) {
    return (
      <Dialog open title={title} onClose={handleClose} size="2xl" disableBackdropClose footer={footer}>
        <div className="h-64 flex items-center justify-center text-gray-600 text-sm">
          <Loader2 size={18} className="animate-spin mr-2" /> Loading stack data…
        </div>
      </Dialog>
    );
  }

  return (
    <>
    <Dialog
      open
      title={title}
      onClose={handleClose}
      size="2xl"
      disableBackdropClose
      notification={errorNotif}
      footer={footer}
    >
      <div className="flex flex-col h-[64vh] min-h-0">

        {/* Tab bar */}
        <div className="flex items-center gap-1 border-b border-gray-700 mb-4 overflow-x-auto shrink-0">
          {staticTabs.map(({ id, label, icon }) => (
            <button
              key={id}
              onClick={() => setActiveTab(id)}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-t-md whitespace-nowrap transition-colors
                ${activeTab === id
                  ? "bg-gray-800 text-white border border-b-0 border-gray-700"
                  : "text-gray-500 hover:text-gray-300"
                }`}
            >
              {icon} {label}
            </button>
          ))}

          {serviceNames.map(svcName => (
            <button
              key={svcName}
              onClick={() => setActiveTab(svcName)}
              className={`px-3 py-1.5 text-xs font-medium rounded-t-md whitespace-nowrap transition-colors
                ${activeTab === svcName
                  ? "bg-gray-800 text-white border border-b-0 border-gray-700"
                  : "text-gray-500 hover:text-gray-300"
                }`}
            >
              {svcName}
            </button>
          ))}

          {(starting || jobId) && (
            <button
              onClick={() => setActiveTab("action-log")}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-t-md whitespace-nowrap transition-colors
                ${activeTab === "action-log"
                  ? "bg-gray-800 text-white border border-b-0 border-gray-700"
                  : "text-gray-500 hover:text-gray-300"
                }`}
            >
              {busy && <Loader2 size={11} className="animate-spin" />}
              {isEdit ? "Deploy Log" : "Install Log"}
            </button>
          )}

          {isEdit && (
            <button
              onClick={() => {
                setActiveTab("install-log");
                if (installLog === null && !installLogBusy) {
                  setInstallLogBusy(true);
                  api.api.compose.stacks({ name: target! })["install-log"].get()
                    .then(({ data }) => {
                      const d = data as { log?: string; error?: string } | null;
                      setInstallLog(d?.log ?? d?.error ?? "(empty)");
                    })
                    .catch(() => setInstallLog("(failed to load)"))
                    .finally(() => setInstallLogBusy(false));
                }
              }}
              className={`px-3 py-1.5 text-xs font-medium rounded-t-md whitespace-nowrap transition-colors
                ${activeTab === "install-log"
                  ? "bg-gray-800 text-white border border-b-0 border-gray-700"
                  : "text-gray-500 hover:text-gray-300"
                }`}
            >
              Install Logs
            </button>
          )}
        </div>

        {/* Tab body */}
        <div className="flex-1 min-h-0 overflow-y-auto">

          {/* App Config */}
          {activeTab === "app-config" && (
            <AppConfigTab
              value={appConfig}
              onChange={handleAppConfigChange}
            />
          )}

          {/* Stack Config (name, named networks / volumes) */}
          {activeTab === "stack-config" && (
            <StackConfigTab
              value={stackConfig}
              onChange={v => { setStackConfig(v); if (isEdit) setNonAppConfigTouched(true); }}
              isEdit={isEdit}
              onNameChange={name => {
                setStackNameDirty(true);
                setStackConfig(prev => ({ ...prev, name }));
                if (isEdit) setNonAppConfigTouched(true);
              }}
            />
          )}

          {/* Env File */}
          {activeTab === "env-file" && (
            <div className="flex flex-col h-full">
              <EnvFilesTab
                files={envFileEntries}
                selected={selectedEnv}
                onSelect={setPickedEnv}
                value={selectedEnvValue}
                error={selectedEnv === DEFAULT_ENV_FILE ? envLoadError || undefined : extraEnvErrors[selectedEnv]}
                onRetry={retryEnvRead}
                listError={envListError || undefined}
                onRetryList={() => void loadEnvList()}
                onChange={handleEnvChange}
                onAdd={handleEnvAdd}
                onOpenFolder={mode === "edit" && envFolder ? openInFiles : undefined}
              />
            </div>
          )}

          {/* YAML editor — kept mounted to preserve edits */}
          <div style={{ display: activeTab === "yaml" ? "flex" : "none" }} className="flex-col h-full">
            <div className="flex-1 rounded-lg overflow-hidden border border-gray-700">
              <Editor
                height="100%"
                defaultLanguage="yaml"
                theme={monacoTheme}
                value={yamlContent}
                onChange={val => { setYamlContent(val ?? ""); if (isEdit) setNonAppConfigTouched(true); }}
                loading={
                  <div className="h-full bg-(--editor-bg) flex items-center justify-center text-gray-600 text-sm">
                    Loading editor…
                  </div>
                }
                options={EDITOR_OPTIONS}
              />
            </div>
          </div>

          {/* Per-service tabs */}
          {serviceNames.map(svcName => (
            <div key={svcName} style={{ display: activeTab === svcName ? "block" : "none" }}>
              {serviceForms[svcName] && (
                <ServiceTab
                  value={serviceForms[svcName]!}
                  onChange={v => { setServiceForms(prev => ({ ...prev, [svcName]: v })); if (isEdit) setNonAppConfigTouched(true); }}
                />
              )}
            </div>
          ))}

          {/* The install or deploy job: install for create, deploy for edit */}
          {activeTab === "action-log" && (
            jobId
              ? <JobView jobId={jobId} logHeight="h-[50vh]" />
              : <p className="flex items-center gap-2 text-sm text-gray-400"><Loader2 size={14} className="animate-spin" /> Starting…</p>
          )}

          {/* Persisted install log — edit mode only */}
          {isEdit && activeTab === "install-log" && (
            <pre data-theme="dark" className="h-full bg-black rounded-lg border border-gray-700 p-3 text-xs text-green-400 font-mono overflow-y-auto whitespace-pre-wrap">
              {installLogBusy
                ? <span className="text-gray-600">Loading…</span>
                : installLog ?? <span className="text-gray-600">No install log found.</span>
              }
            </pre>
          )}
        </div>
      </div>
    </Dialog>
    {/* After the editor: dialogs stack in page order, so this one shows on top. */}
    <ConfirmDialog
      open={confirmClose}
      title="Discard unsent edits?"
      message="This editor holds edits that are not applied to the stack yet, and they are kept nowhere else. Closing discards them."
      confirmLabel="Discard"
      cancelLabel="Keep editing"
      danger
      onConfirm={() => { setConfirmClose(false); onClose(); }}
      onCancel={() => setConfirmClose(false)}
    />
    <ConfirmDialog
      open={confirmFiles}
      title="Discard edits and open Files?"
      message="Opening the stack folder in Files closes this editor. Its edits are not applied to the stack yet and are kept nowhere else, so they are discarded."
      confirmLabel="Discard and open"
      cancelLabel="Keep editing"
      danger
      onConfirm={() => { setConfirmFiles(false); goToFiles(); }}
      onCancel={() => setConfirmFiles(false)}
    />
    </>
  );
}
