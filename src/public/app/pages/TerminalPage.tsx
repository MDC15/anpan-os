import { useEffect, useRef, useState } from "react";
import { History, Loader2, RotateCw, TriangleAlert, X } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { TopBar } from "./home/TopBar";
import { CommandsDialog } from "./terminal/CommandsDialog";
import { PRIMARY_BUTTON, QUIET_BUTTON } from "./account/styles";
import { TerminalLink, browserTerminalDeps, type TerminalStatus } from "../lib/terminal-link";
import { useStacksStore } from "../stores/stacksStore";
import { useBrandingStore } from "../stores/brandingStore";
import { nextTabTitle, tabTitle } from "../lib/branding";

/** Bundled, see global.css: shell prompts draw with its icons. */
const FONT = '"FiraCode Nerd Font Mono"';
const FONT_SIZE = 14;

/** The app's own colours: Tailwind's gray-950, gray-200 and amber-400. */
const THEME = {
  background:          "#030712",
  foreground:          "#e5e7eb",
  cursor:              "#fbbf24",
  cursorAccent:        "#030712",
  selectionBackground: "#374151",
};

/** The status line's words for a connection, or null when there is nothing to say. */
function statusText(status: TerminalStatus): string | null {
  switch (status.phase) {
    case "connecting":   return "Connecting…";
    case "open":         return "Connected";
    case "reconnecting": return "Connection lost. Reconnecting…";
    case "ended":        return null;
  }
}

/**
 * A terminal on the machine anpan-os runs on. It starts at the system's login prompt, so it
 * is whoever logs in there, not the user of anpan-os.
 *
 * One terminal per browser tab: the menu opens this page in a new one. A reload, or a lost
 * connection, returns to the same terminal — see lib/terminal-link.
 */
export function TerminalPage({ onNavigate }: { onNavigate: (path: string) => void }) {
  const version = useStacksStore(s => s.version);
  const [status, setStatus] = useState<TerminalStatus>({ phase: "connecting" });
  const [commandsOpen, setCommandsOpen] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  const endRef  = useRef<HTMLButtonElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const linkRef = useRef<TerminalLink | null>(null);

  // The top bar's version comes from the stacks store.
  useEffect(() => { useStacksStore.getState().initialize(); }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // The tab's title belongs to this page while it is open, named after the brand. The brand
    // can still change meanwhile (its first load may answer after sign-in), so the title
    // follows it, and on leaving the page the tab gets the brand as it is then.
    const pageTitle = document.title;
    const brandAtStart = useBrandingStore.getState().title;
    document.title = tabTitle(brandAtStart, "Terminal");
    // What the terminal program has set as its title ("vim"), or "Terminal"; the brand after it
    // is added fresh each time, so a brand that changes does not leave the old one in the tab.
    let programTitle = "Terminal";
    const unfollowBrand = useBrandingStore.subscribe((state, previous) => {
      if (state.title !== previous.title) document.title = tabTitle(state.title, programTitle);
    });

    const term = new Terminal({
      fontFamily: `${FONT}, ui-monospace, monospace`,
      fontSize: FONT_SIZE,
      theme: THEME,
      cursorBlink: !matchMedia("(prefers-reduced-motion: reduce)").matches,
      scrollback: 5000,
      minimumContrastRatio: 4.5,
      macOptionIsMeta: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    termRef.current = term;

    // While earlier output is drawn again, the terminal answers the questions in it ("what
    // are you?", "where is the cursor?") a second time. Those answers would be typed into
    // the shell, so nothing is sent until it is done.
    let replaying = 0;
    const link = new TerminalLink(browserTerminalDeps, {
      onStatus: next => {
        setStatus(next);
        // Not away from a control someone is using when the connection comes back.
        const focused = document.activeElement;
        if (next.phase === "open" && (!focused || focused === document.body)) term.focus();
      },
      onOutput: (data, replay) => {
        if (!replay) return term.write(data);
        // Writing is queued: output before the replay may still hold questions to answer.
        term.write("", () => { replaying++; });
        term.write(data, () => { replaying--; });
      },
      onStartedOver: () => term.write("\x1bc\x1b[2mThe earlier session is gone. This is a new login.\x1b[0m\r\n\r\n"),
    });
    linkRef.current = link;

    term.onData(text => { if (!replaying) link.input(text); });
    term.onBinary(binary => { if (!replaying) link.inputBinary(binary); });
    term.onResize(size => link.resize(size));
    term.onTitleChange(title => {
      programTitle = title || "Terminal";
      document.title = tabTitle(useBrandingStore.getState().title, programTitle);
    });
    term.attachCustomKeyEventHandler(e => {
      if (e.type !== "keydown" || !e.ctrlKey || !e.shiftKey) return true;
      // Ctrl+C belongs to the shell. The browser's own paste works with Ctrl+Shift+V; its
      // Ctrl+Shift+C opens the developer tools instead.
      if (e.code === "KeyC" && term.hasSelection()) {
        e.preventDefault();
        document.execCommand("copy");   // xterm puts its selection on the clipboard
        return false;
      }
      // Tab is the shell's as well, so the keyboard needs another way out of the terminal.
      if (e.code === "ArrowUp") {
        e.preventDefault();
        endRef.current?.focus();
        return false;
      }
      return true;
    });

    let left = false;
    const observer = new ResizeObserver(() => fit.fit());
    // The font first: cells measured with the fallback would leave the text misplaced.
    void Promise.allSettled(["", "bold "].map(w => document.fonts.load(`${w}${FONT_SIZE}px ${FONT}`))).then(() => {
      if (left) return;
      term.open(host);
      fit.fit();
      observer.observe(host);
      link.start({ cols: term.cols, rows: term.rows });
    });

    return () => {
      left = true;
      observer.disconnect();
      link.stop();
      term.dispose();
      unfollowBrand();
      document.title = nextTabTitle(pageTitle, brandAtStart, useBrandingStore.getState().title);
    };
  }, []);

  const startAgain = () => {
    const term = termRef.current;
    if (!term) return;
    term.reset();
    linkRef.current?.start({ cols: term.cols, rows: term.rows });
    term.focus();
  };

  const text = statusText(status);
  return (
    <div className="h-app flex flex-col bg-gray-950">
      <TopBar version={version} onNavigate={onNavigate} currentPath="/terminal" showUpdates={false} />
      <main className="flex-1 min-h-0 flex flex-col">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-2 border-b border-gray-800">
          <h1 className="text-sm font-semibold text-white">Terminal</h1>
          <p role="status" className="text-xs text-gray-400 inline-flex items-center gap-1.5">
            {(status.phase === "connecting" || status.phase === "reconnecting") &&
              <Loader2 size={12} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
            {text}
          </p>
          {!window.isSecureContext && (
            <p className="text-xs text-amber-300 inline-flex items-center gap-1.5">
              <TriangleAlert size={12} aria-hidden="true" className="shrink-0" />
              This page is not on HTTPS: others on the network could read the password you type.
            </p>
          )}
          <p className="ml-auto text-xs text-gray-500 hidden md:block">
            <kbd className="font-mono">Ctrl+Shift+↑</kbd> leaves the terminal
          </p>
          <button type="button" onClick={() => setCommandsOpen(true)} className={`${QUIET_BUTTON} ml-auto md:ml-0`}>
            <History size={12} aria-hidden="true" /> Commands
          </button>
          <button
            ref={endRef}
            type="button"
            onClick={() => linkRef.current?.end()}
            aria-disabled={status.phase !== "open"}
            className={`${QUIET_BUTTON} aria-disabled:opacity-50`}
          >
            <X size={12} aria-hidden="true" /> End session
          </button>
        </div>

        {status.phase === "ended" && (
          <div role="alert" className="flex flex-wrap items-center gap-3 px-5 py-3 border-b border-gray-800 bg-gray-900">
            <p className="flex-1 min-w-60 text-sm text-gray-200 wrap-anywhere">{status.reason}</p>
            <button type="button" onClick={startAgain} className={PRIMARY_BUTTON}>
              <RotateCw size={12} aria-hidden="true" /> {status.next === "new" ? "New session" : "Try again"}
            </button>
          </div>
        )}

        {/* The padding is outside the element xterm measures, or the last row would be cut off. */}
        {/* Dark in both themes: programs in a terminal pick their colors for a dark screen. */}
        <div data-theme="dark" className="flex-1 min-h-0 p-2 bg-gray-950">
          <div ref={hostRef} className="h-full overflow-hidden [font-variant-ligatures:none]" />
        </div>
      </main>
      <CommandsDialog open={commandsOpen} onClose={() => setCommandsOpen(false)} />
    </div>
  );
}
