import { create } from "zustand";
import { runPowerFlow, type PowerAction, type PowerStatus } from "../lib/power-flow";

interface PowerState {
  /** The restart or shutdown being followed, or null. */
  current: { action: PowerAction; status: PowerStatus } | null;
  /** Restart or shut down the machine and follow it. Ignored while one is being followed. */
  start: (action: PowerAction) => void;
  /** Stop following it. Does not stop the machine going down. */
  dismiss: () => void;
}

let watching: AbortController | null = null;

/**
 * A restart or shutdown in progress, for the PowerDialog at the root of the app. A store
 * rather than the top bar's state: every page has its own top bar, so the browser's Back
 * button would take the dialog, and the reload it is waiting for, away with the page.
 */
export const usePowerStore = create<PowerState>((set, get) => ({
  current: null,

  start: (action) => {
    if (get().current) return;
    const controller = new AbortController();
    watching = controller;
    void runPowerFlow(action, controller.signal, {
      onStatus: status => { if (!controller.signal.aborted) set({ current: { action, status } }); },
    });
  },

  dismiss: () => {
    watching?.abort();
    watching = null;
    set({ current: null });
  },
}));
